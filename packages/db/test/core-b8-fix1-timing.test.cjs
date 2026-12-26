// CORE-B8 B8-F1: the password-reset request arm must not be
// timing-distinguishable. The reviewer measured the pre-fix code with
// a fake SMTP that delays its DATA response by 700ms: known address
// median 791ms vs unknown 6ms -- the send was awaited on the response
// path, so the SMTP round trip leaked whether a token was issued.
// The fix sends the mail off the response path (failures still land
// in mail_send_failures; that behavior is covered by
// core-b8-password-reset.test.cjs). This test repeats the reviewer's
// measurement: seven known addresses (one request each, so the
// per-email limiter never engages) interleaved with seven unknown
// addresses, every request from a fresh client IP. Both medians must
// sit far below the SMTP delay and within an indistinguishable band
// of each other, while the mail still actually arrives.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Client } = require('pg');
const { login, provision, request, waitFor } = require('./support.cjs');

const api = process.env.TEST_API_URL ?? 'http://api:3000';
const SMTP_DELAY_MS = 700;
const SAMPLES = 7;
const unique = (prefix) => prefix + Math.random().toString(36).slice(2, 10);
async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

class DelayedFakeSmtp {
  constructor() { this.messages = []; }
  async listen() {
    this.server = net.createServer((socket) => this.handle(socket));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
  }
  async close() { await new Promise((resolve) => this.server.close(resolve)); }
  handle(socket) {
    socket.setEncoding('utf8');
    let buffer = ''; let dataMode = false; let data = ''; let mailFrom = ''; let rcptTo = '';
    socket.write('220 fake.local ESMTP ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        if (dataMode) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          dataMode = false;
          this.messages.push({ mailFrom, rcptTo, data });
          // The reviewer condition: the DATA response is delayed, so a
          // caller awaiting sendMail() pays the full delay.
          setTimeout(() => socket.write('250 2.0.0 Ok queued\r\n'), SMTP_DELAY_MS);
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol === -1) return;
        const line = buffer.slice(0, eol); buffer = buffer.slice(eol + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) socket.write('250-fake.local\r\n250 8BITMIME\r\n');
        else if (upper.startsWith('MAIL FROM:')) { mailFrom = line.slice(10).trim(); data = ''; socket.write('250 2.1.0 Ok\r\n'); }
        else if (upper.startsWith('RCPT TO:')) { rcptTo = line.slice(8).trim(); socket.write('250 2.1.5 Ok\r\n'); }
        else if (upper === 'DATA') { dataMode = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (upper === 'RSET') socket.write('250 2.0.0 Ok\r\n');
        else if (upper === 'NOOP') socket.write('250 2.0.0 Ok\r\n');
        else if (upper === 'QUIT') { socket.write('221 2.0.0 Bye\r\n'); socket.end(); }
        else socket.write('502 5.5.2 Command not recognized\r\n');
      }
    });
    socket.on('error', () => {});
  }
}

const smtp = new DelayedFakeSmtp();
before(async () => { await smtp.listen(); });
after(async () => { await smtp.close(); });

let ipCounter = 0;
const nextIp = () => `10.9.0.${(ipCounter += 1)}`;

async function timedPost(email) {
  const started = performance.now();
  const response = await fetch(`${api}/auth/password-reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': nextIp() },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json();
  return { status: response.status, body, ms: performance.now() - started };
}

async function configureTenant(tenantId, adminToken) {
  await request('/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken,
    body: {
      mode: 'tenant-smtp',
      smtp: {
        fromAddress: 'notify@tenant.example', host: '127.0.0.1', port: smtp.port,
        encryption: 'plain', authEnabled: false,
      },
    },
  });
  await sql('INSERT INTO tenant_saml_configs (tenant_id, public_base_url) VALUES ($1, $2)',
    [tenantId, 'https://reset.example.test']);
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

test('B8-F1: reset request timing is indistinguishable with a slow SMTP', { timeout: 180000 }, async () => {
  const members = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const member = await provision({ isAdmin: true });
    const adminToken = await login(member);
    await configureTenant(member.tenantId, adminToken);
    members.push(member);
  }

  const knownMs = [];
  const unknownMs = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const known = await timedPost(members[index].email);
    assert.equal(known.status, 200);
    assert.deepEqual(known.body, { accepted: true });
    knownMs.push(known.ms);
    const unknown = await timedPost(unique('ghost') + '@example.test');
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, { accepted: true });
    unknownMs.push(unknown.ms);
  }

  // The async send still completes for every issued token.
  await waitFor('all reset mails arrive', async () =>
    smtp.messages.length >= SAMPLES ? true : undefined);

  const knownMedian = median(knownMs);
  const unknownMedian = median(unknownMs);
  console.log(`B8-F1 timing samples (SMTP delay ${SMTP_DELAY_MS}ms):`,
    `\n  known   ms = [${knownMs.map((value) => value.toFixed(0)).join(', ')}] median ${knownMedian.toFixed(0)}`,
    `\n  unknown ms = [${unknownMs.map((value) => value.toFixed(0)).join(', ')}] median ${unknownMedian.toFixed(0)}`);
  assert.ok(knownMedian < SMTP_DELAY_MS,
    `known-address median ${knownMedian.toFixed(0)}ms must not carry the ${SMTP_DELAY_MS}ms SMTP delay`);
  assert.ok(Math.abs(knownMedian - unknownMedian) < 150,
    `median gap ${Math.abs(knownMedian - unknownMedian).toFixed(0)}ms must be indistinguishable (< 150ms)`);
});
