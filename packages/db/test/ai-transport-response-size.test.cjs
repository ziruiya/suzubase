'use strict';

// AI transport response-size regression (defect diagnosed 2026-12-13,
// exceed-evidence/section7/SECTION7-DIAGNOSIS-20261213.md): the shared
// webhook transport retained only 2,048 bytes of a response body (its
// delivery-summary retention), and defaultAiTransport fed that truncated
// body to JSON.parse -- every provider response >~2KB failed as "not
// valid JSON" (category backend, feature surface 503) on BOTH the
// platform and BYOK channels, all three provider shapes.
//
// This file locks the fix at the two layers that were broken:
//   A. callAiProvider through the real defaultAiTransport (its
//      local-endpoint branch, operator opt-in) parses provider JSON of
//      >2KB and >1MB completely.
//   B. defaultWebhookTransport -- the pinned-IP engine of the public
//      branch -- with maxResponseBytes = AI_MAX_RESPONSE_BYTES (the
//      exact value defaultAiTransport passes) retains >2KB and >1MB
//      bodies completely; beyond an explicit cap it fails with a
//      RESPONSE_TOO_LARGE error instead of returning a truncated body;
//      and the no-cap default keeps the webhook summary retention
//      (<= 2,048 bytes) untouched, so webhook summary behaviour is
//      unchanged.

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { test } = require('node:test');

const run = promisify(execFile);

process.env.SUZUBASE_AI_ALLOW_LOCAL_ENDPOINTS = '1';
const FIXTURE_KEY = String.fromCharCode(102, 105, 120, 116, 117, 114, 101, 45, 107, 101, 121); // fixture-key
const { callAiProvider, AI_MAX_RESPONSE_BYTES } = require('../../../apps/api/dist/ai-providers.js');

function providerBody(contentChars) {
  return JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'x'.repeat(contentChars) } }],
    usage: { prompt_tokens: 3, completion_tokens: contentChars },
  });
}

function fakeHttpProvider(body) {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('AI-TRS-A1 defaultAiTransport parses a >2KB provider response completely', async () => {
  const { server, port } = await fakeHttpProvider(providerBody(50_000));
  try {
    const result = await callAiProvider({
      providerKind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: FIXTURE_KEY,
      model: 'fixture-model',
      messages: [{ role: 'user', content: 'ping' }],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.text.length, 50_000);
    assert.equal(result.outputTokens, 50_000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AI-TRS-A2 defaultAiTransport parses a >1MB provider response completely', async () => {
  const { server, port } = await fakeHttpProvider(providerBody(1_200_000));
  try {
    const result = await callAiProvider({
      providerKind: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: FIXTURE_KEY,
      model: 'fixture-model',
      messages: [{ role: 'user', content: 'ping' }],
    });
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 200));
    assert.equal(result.text.length, 1_200_000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('AI-TRS-B pinned transport: AI cap retains big bodies, explicit cap fails loudly, default keeps summary retention', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'suzubase-ai-tls-'));
  const keyPath = path.join(directory, 'key.pem');
  const certificatePath = path.join(directory, 'certificate.pem');
  const host = 'ai-provider-fixture.invalid';
  const bodies = {
    '/mid': providerBody(60_000), // >2KB tier
    '/large': providerBody(2_000_000), // >1MB tier
    '/huge': providerBody(256_000),
  };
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
      // The oversize case destroys the socket mid-response; never let a
      // fixture-side stream error fail the test process.
      request.on('error', () => {});
      response.on('error', () => {});
      let raw = '';
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => {
        const body = bodies[request.url];
        if (!body) { response.writeHead(404); response.end('{}'); return; }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(body);
      });
    });
    server.on('connection', (socket) => socket.on('error', () => {}));
    server.on('clientError', (error, socket) => { socket.destroy(); });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;

    const script = `
      const { defaultWebhookTransport } = require(${JSON.stringify(require.resolve('../../../apps/api/dist/automation-webhook.js'))});
      const { AI_MAX_RESPONSE_BYTES } = require(${JSON.stringify(require.resolve('../../../apps/api/dist/ai-providers.js'))});
      const limitMode = process.env.AI_TRS_LIMIT;
      const request = {
        url: new URL(process.env.AI_TRS_URL), pinnedIp: '127.0.0.1',
        headers: { 'Content-Type': 'application/json' }, body: '{}', timeoutMs: 10000,
      };
      if (limitMode === 'ai') request.maxResponseBytes = AI_MAX_RESPONSE_BYTES;
      if (limitMode === 'small') request.maxResponseBytes = 4096;
      defaultWebhookTransport(request)
        .then((result) => {
          const out = { type: result.type };
          if (result.type === 'response') {
            out.status = result.status;
            out.bodyBytes = Buffer.byteLength(result.bodyText, 'utf8');
            try { JSON.parse(result.bodyText); out.jsonOk = true; } catch { out.jsonOk = false; }
          } else if (result.type === 'error') {
            out.code = result.code;
            out.message = result.message;
          }
          process.stdout.write(JSON.stringify(out));
        })
        .catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    const callTransport = async (urlPath, limitMode) => {
      const env = {
        ...process.env,
        AI_TRS_URL: `https://${host}:${port}${urlPath}`,
        AI_TRS_LIMIT: limitMode,
        NODE_EXTRA_CA_CERTS: certificatePath,
      };
      const { stdout } = await run(process.execPath, ['-e', script], {
        windowsHide: true, timeout: 20000, env, maxBuffer: 4 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    };

    assert.equal(AI_MAX_RESPONSE_BYTES, 8 * 1024 * 1024, 'AI cap口径: 8 MiB');

    const mid = await callTransport('/mid', 'ai');
    assert.equal(mid.type, 'response');
    assert.equal(mid.status, 200);
    assert.equal(mid.bodyBytes, Buffer.byteLength(bodies['/mid'], 'utf8'));
    assert.equal(mid.jsonOk, true);

    const large = await callTransport('/large', 'ai');
    assert.equal(large.type, 'response');
    assert.equal(large.bodyBytes, Buffer.byteLength(bodies['/large'], 'utf8'));
    assert.equal(large.jsonOk, true);

    const oversize = await callTransport('/huge', 'small');
    assert.equal(oversize.type, 'error', 'oversize must be an explicit error, not a truncated response');
    assert.equal(oversize.code, 'RESPONSE_TOO_LARGE');
    assert.match(oversize.message, /4096/);

    const summary = await callTransport('/mid', 'none');
    assert.equal(summary.type, 'response');
    assert.ok(summary.bodyBytes <= 2048, `webhook summary retention unchanged, got ${summary.bodyBytes} bytes`);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});
