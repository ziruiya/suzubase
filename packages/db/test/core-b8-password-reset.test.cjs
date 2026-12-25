// CORE-B8 U-02 (P-04): self-service password reset.
// Covers: anti-enumeration (unknown / known / disabled / SAML-only /
// break-glass all share one response), issuance + supersede, the mail
// link shape, single use, expiry, policy rejection leaving the token
// pending, session invalidation on success, per-email rate limiting
// and send-failure recording. The reset mail is captured by a fake
// plain-SMTP server wired in as the tenant's own SMTP (X-M1-S), and
// the tenant's public base URL comes from its SAML config row, so the
// shared test API needs no special environment.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { Client } = require('pg');
const { login, provision, request, waitFor } = require('./support.cjs');

const api = process.env.TEST_API_URL ?? 'http://api:3000';
const unique = (prefix) => prefix + Math.random().toString(36).slice(2, 10);
async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

class FakeSmtp {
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
          socket.write('250 2.0.0 Ok queued\r\n');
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

const smtp = new FakeSmtp();
before(async () => { await smtp.listen(); });
after(async () => { await smtp.close(); });

let ipCounter = 0;
const nextIp = () => `10.8.0.${(ipCounter += 1)}`;

async function post(path, body, ip) {
  const response = await fetch(`${api}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
}

async function configureTenant(tenantId, adminToken, smtpPort) {
  await request('/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken,
    body: {
      mode: 'tenant-smtp',
      smtp: {
        fromAddress: 'notify@tenant.example', host: '127.0.0.1', port: smtpPort,
        encryption: 'plain', authEnabled: false,
      },
    },
  });
  await sql('INSERT INTO tenant_saml_configs (tenant_id, public_base_url) VALUES ($1, $2)',
    [tenantId, 'https://reset.example.test']);
}

const tokensOf = (tenantId, userId) => sql(
  'SELECT status, token_hash FROM password_reset_tokens WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at',
  [tenantId, userId]);

function tokenFromMail(beforeCount) {
  const message = smtp.messages[smtp.messages.length - 1];
  assert.ok(smtp.messages.length > beforeCount, 'a reset mail was sent');
  // The body travels quoted-printable: soft line breaks split the
  // link (and the token) across lines, so decode before matching.
  const decoded = message.data.replace(/=\r\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  const match = /#reset-password=(sbr1_[A-Za-z0-9_-]{43})/.exec(decoded);
  assert.ok(match, 'mail carries the reset link with an sbr1_ token');
  return match[1];
}

test('B8 reset: anti-enumeration, issuance, supersede, mail link', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  await configureTenant(admin.tenantId, adminToken, smtp.port);

  const unknown = await post('/auth/password-reset/request', { email: unique('ghost') + '@example.test' }, nextIp());
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, { accepted: true });

  const beforeCount = smtp.messages.length;
  const known = await post('/auth/password-reset/request', { email: admin.email }, nextIp());
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, unknown.body, 'known and unknown addresses are indistinguishable');

  const firstToken = await waitFor('reset mail arrives', async () => {
    try { return tokenFromMail(beforeCount); } catch { return undefined; }
  });
  let rows = await tokensOf(admin.tenantId, admin.userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending');
  const [audit] = await sql(
    `SELECT 1 FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'auth.password.reset_requested'`,
    [admin.tenantId]);
  assert.ok(audit, 'issuance is audited');

  // A second request supersedes the first token; the old link dies.
  const beforeCount2 = smtp.messages.length;
  await post('/auth/password-reset/request', { email: admin.email }, nextIp());
  const secondToken = await waitFor('second reset mail arrives', async () => {
    try { return tokenFromMail(beforeCount2); } catch { return undefined; }
  });
  assert.notEqual(secondToken, firstToken);
  rows = await tokensOf(admin.tenantId, admin.userId);
  assert.deepEqual(rows.map((row) => row.status), ['superseded', 'pending']);
  const stale = await post('/auth/password-reset/confirm',
    { token: firstToken, newPassword: 'Reset!Passw0rd9' }, nextIp());
  assert.equal(stale.status, 401);
});

test('B8 reset: confirm rotates the password and kills existing sessions', async () => {
  const member = await provision({ isAdmin: true });
  const adminToken = await login(member);
  await configureTenant(member.tenantId, adminToken, smtp.port);
  const oldSession = await login(member);

  const beforeCount = smtp.messages.length;
  await post('/auth/password-reset/request', { email: member.email }, nextIp());
  const token = await waitFor('reset mail arrives', async () => {
    try { return tokenFromMail(beforeCount); } catch { return undefined; }
  });

  // A policy-rejected password leaves the token pending for a retry.
  const weak = await post('/auth/password-reset/confirm', { token, newPassword: 'short' }, nextIp());
  assert.equal(weak.status, 400);
  let rows = await tokensOf(member.tenantId, member.userId);
  assert.equal(rows[0].status, 'pending', 'policy rejection does not consume the token');

  const done = await post('/auth/password-reset/confirm',
    { token, newPassword: 'Reset!Passw0rd9' }, nextIp());
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, { reset: true });
  rows = await tokensOf(member.tenantId, member.userId);
  assert.equal(rows[0].status, 'used');

  const oldLogin = await post('/auth/login', { email: member.email, password: member.password }, nextIp());
  assert.equal(oldLogin.status, 401, 'the old password no longer works');
  const newLogin = await post('/auth/login', { email: member.email, password: 'Reset!Passw0rd9' }, nextIp());
  assert.equal(newLogin.status, 200, 'the new password works');
  const staleSession = await request('/auth/profile', { token: oldSession });
  assert.equal(staleSession.status, 401, 'pre-reset sessions are invalidated');

  const reuse = await post('/auth/password-reset/confirm',
    { token, newPassword: 'Reset!Passw0rd9' }, nextIp());
  assert.equal(reuse.status, 401, 'a consumed token cannot be replayed');
  const [audit] = await sql(
    `SELECT 1 FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'auth.password.reset_completed'`,
    [member.tenantId]);
  assert.ok(audit, 'completion is audited');
});

test('B8 reset: expired token is refused and marked expired', async () => {
  const member = await provision({ isAdmin: true });
  const adminToken = await login(member);
  await configureTenant(member.tenantId, adminToken, smtp.port);
  const beforeCount = smtp.messages.length;
  await post('/auth/password-reset/request', { email: member.email }, nextIp());
  const token = await waitFor('reset mail arrives', async () => {
    try { return tokenFromMail(beforeCount); } catch { return undefined; }
  });
  await sql(`UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute'
             WHERE tenant_id = $1 AND user_id = $2`, [member.tenantId, member.userId]);
  const expired = await post('/auth/password-reset/confirm',
    { token, newPassword: 'Reset!Passw0rd9' }, nextIp());
  assert.equal(expired.status, 401);
  const rows = await tokensOf(member.tenantId, member.userId);
  assert.equal(rows[0].status, 'expired');
});

test('B8 reset: disabled, SAML-only and break-glass members get the same silent response', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  await configureTenant(admin.tenantId, adminToken, smtp.port);

  const disabled = await provision({ tenantId: admin.tenantId });
  await sql(`UPDATE tenant_members SET disabled_at = now(), status = 'inactive'
             WHERE tenant_id = $1 AND user_id = $2`,
    [admin.tenantId, disabled.userId]);
  const breakGlass = await provision({ tenantId: admin.tenantId, isAdmin: true });
  await sql('UPDATE tenant_members SET break_glass = true WHERE tenant_id = $1 AND user_id = $2',
    [admin.tenantId, breakGlass.userId]);

  for (const target of [disabled, breakGlass]) {
    const response = await post('/auth/password-reset/request', { email: target.email }, nextIp());
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { accepted: true });
    assert.equal((await tokensOf(admin.tenantId, target.userId)).length, 0, 'no token is issued');
  }

  // SAML-only tenant: password sign-in is closed by policy, so no
  // reset is issued either (configureTenant already wrote a config row
  // with enabled=false; flip it to an enforced SAML configuration).
  const samlAdmin = await provision({ isAdmin: true });
  const samlToken = await login(samlAdmin);
  await configureTenant(samlAdmin.tenantId, samlToken, smtp.port);
  await sql(`UPDATE tenant_saml_configs SET enabled = true, enforce_saml_only = true,
               idp_entity_id = 'https://idp.example.test', idp_sso_url = 'https://idp.example.test/sso'
             WHERE tenant_id = $1`, [samlAdmin.tenantId]);
  const samlResponse = await post('/auth/password-reset/request', { email: samlAdmin.email }, nextIp());
  assert.deepEqual(samlResponse.body, { accepted: true });
  assert.equal((await tokensOf(samlAdmin.tenantId, samlAdmin.userId)).length, 0);
});

test('B8 reset: per-email rate limit silently stops issuance', async () => {
  const member = await provision({ isAdmin: true });
  const adminToken = await login(member);
  await configureTenant(member.tenantId, adminToken, smtp.port);
  // Five issues are allowed per address per window; each supersedes
  // the previous one. The sixth request still answers identically but
  // writes no further token.
  for (let index = 0; index < 6; index += 1) {
    const response = await post('/auth/password-reset/request', { email: member.email }, nextIp());
    assert.deepEqual(response.body, { accepted: true });
  }
  const rows = await tokensOf(member.tenantId, member.userId);
  assert.equal(rows.length, 5, 'issuance stopped at the per-email limit');
  assert.equal(rows.filter((row) => row.status === 'pending').length, 1);
});

test('B8 reset: an SMTP failure is recorded in the tenant mail failure history', async () => {
  const member = await provision({ isAdmin: true });
  const adminToken = await login(member);
  await configureTenant(member.tenantId, adminToken, 1); // port 1: unreachable
  const response = await post('/auth/password-reset/request', { email: member.email }, nextIp());
  assert.deepEqual(response.body, { accepted: true });
  const failure = await waitFor('mail failure row is recorded', async () => {
    const [row] = await sql(
      `SELECT recipient, server FROM mail_send_failures
       WHERE tenant_id = $1 AND notification_id IS NULL ORDER BY attempted_at DESC LIMIT 1`,
      [member.tenantId]);
    return row;
  });
  assert.equal(failure.recipient, member.email);
  assert.equal(failure.server, '127.0.0.1:1');
});
