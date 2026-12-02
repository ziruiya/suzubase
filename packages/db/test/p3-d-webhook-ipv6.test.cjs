'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { test } = require('node:test');
const {
  checkWebhookUrl, defaultWebhookTransport, isPublicIp, resolvePublicIps,
} = require('../../../apps/api/dist/automation-webhook.js');

const run = promisify(execFile);

test('P3-D SSRF IP classification uses binary CIDRs for public, special-use, and embedded IPv4 forms', () => {
  const blocked = [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '192.0.2.1', '192.168.1.1', '198.51.100.1', '203.0.113.1',
    '::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fd12::1', 'ff02::1',
    '100::1', '100:0:0:1::1', '2001::1', '2001:1::4', '2001:2::1', '2001:10::1',
    '2001:db8::1', '3fff::1', '5f00::1', '2002:0a00:0001::1',
    '2001:0000:4136:e378:8000:63bf:f5fe:fdfc', '::ffff:10.0.0.1',
    '::ffff:cb00:7107', '64:ff9b::a00:1', '64:ff9b:1::a00:1',
    '2606:4700:0:0:0:5efe:0a00:0001', '2001:4:111::1', '2001:40::1',
  ];
  for (const address of blocked) assert.equal(isPublicIp(address), false, address);

  const publicAddresses = [
    '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888',
    '2620:4f:8000::1', '2001:1::1', '2001:1::2', '2001:1::3', '2001:3::1',
    '2001:4:112::1', '2001:20::1', '2001:2f::1', '2001:30::1', '2001:3f::1',
  ];
  for (const address of publicAddresses) assert.equal(isPublicIp(address), true, address);

  assert.equal(isPublicIp('2001:0db8:0000:0000:0000:0000:0000:0001'), isPublicIp('2001:db8::1'));
  assert.equal(isPublicIp('2606:4700:4700:0000:0000:0000:0000:1111'), isPublicIp('2606:4700:4700::1111'));
});

test('P3-D checkWebhookUrl accepts public IPv6 and rejects compressed or expanded special-use literals', () => {
  assert.equal(checkWebhookUrl('https://[2606:4700:4700::1111]/hook').ok, true);
  for (const address of ['2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001',
    '::ffff:10.0.0.1', '2002:0a00:1::1', '64:ff9b::a00:1']) {
    const result = checkWebhookUrl(`https://[${address}]/hook`);
    assert.equal(result.ok, false, address);
    assert.equal(result.code, 'WEBHOOK_URL_PRIVATE_IP', address);
  }
});

test('P3-D resolvePublicIps rejects the whole DNS result set when any answer is non-public', async () => {
  const lookups = [];
  const resolver = async (host) => {
    lookups.push(host);
    return ['93.184.216.34', '2606:4700:4700::1111'];
  };
  const publicResult = await resolvePublicIps('https://hooks.example.test/path', resolver);
  assert.deepEqual(publicResult, { ips: ['93.184.216.34', '2606:4700:4700::1111'] });
  assert.deepEqual(lookups, ['hooks.example.test']);

  const mixedResult = await resolvePublicIps('https://hooks.example.test/path', async () => [
    '93.184.216.34', '10.0.0.9', '2001:0db8:0000:0000:0000:0000:0000:0001',
  ]);
  assert.equal(mixedResult.error.code, 'WEBHOOK_SSRF_BLOCKED');
});

test('P3-D default transport pins the IP, verifies TLS, and never follows redirects', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'suzubase-webhook-tls-'));
  const keyPath = path.join(directory, 'key.pem');
  const certificatePath = path.join(directory, 'certificate.pem');
  const host = 'webhook-fixture.invalid';
  const hits = [];
  const serverNames = [];
  let server;
  try {
    await run('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certificatePath, '-days', '1',
      '-subj', `/CN=${host}`,
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,digitalSignature,keyCertSign,cRLSign',
      '-addext', `subjectAltName=DNS:${host}`,
    ], { windowsHide: true });

    server = https.createServer({
      key: readFileSync(keyPath), cert: readFileSync(certificatePath),
    }, (request, response) => {
      hits.push(request.url);
      response.writeHead(302, { Location: 'https://127.0.0.1/private' });
      response.end();
    });
    server.on('secureConnection', (socket) => serverNames.push(socket.servername));
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    const url = `https://${host}:${server.address().port}/redirect`;
    const script = `
      const { defaultWebhookTransport } = require(${JSON.stringify(require.resolve('../../../apps/api/dist/automation-webhook.js'))});
      defaultWebhookTransport({
        url: new URL(process.env.WEBHOOK_TEST_URL), pinnedIp: '127.0.0.1',
        headers: {}, body: '{}', timeoutMs: 2000,
      }).then((result) => process.stdout.write(JSON.stringify(result)))
        .catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    const request = async (trustFixtureCertificate) => {
      const env = { ...process.env, WEBHOOK_TEST_URL: url };
      delete env.NODE_EXTRA_CA_CERTS;
      if (trustFixtureCertificate) env.NODE_EXTRA_CA_CERTS = certificatePath;
      const { stdout } = await run(process.execPath, ['-e', script], {
        windowsHide: true, timeout: 5000, env,
      });
      return JSON.parse(stdout);
    };
    const untrustedResult = await request(false);
    assert.equal(untrustedResult.type, 'error');
    assert.equal(hits.length, 0, 'an untrusted TLS certificate must prevent the HTTP request');

    const result = await request(true);
    assert.equal(result.type, 'response');
    assert.equal(result.status, 302);
    assert.deepEqual(hits, ['/redirect']);
    assert.ok(serverNames.includes(host), 'the URL hostname must be used for TLS SNI');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});
