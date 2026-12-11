'use strict';
// X-M1-S -- tenant-custom SMTP aligned with the official system-mail
// matrix (U09 evidence): mode selection, sender address + reserved
// domain guard, host, port + encryption (plain / ssl / starttls),
// auth toggle + account + password, test mail. Sending is proven on
// the wire against local fake SMTP servers (plain, implicit TLS and
// STARTTLS), never just config storage. B2C-P3-5 (mail surface is
// administrator-only) is asserted here too.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync } = require('node:fs');
const net = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const tls = require('node:tls');
const { Client } = require('pg');
const { test, before, after } = require('node:test');
const { configureRuntime, createApp, expectRequest, login, provision, request } = require('./support.cjs');
const { deliverNotificationEmail, resolveTenantSender, tenantSmtpSender } =
  require('../../../apps/api/dist/notification-worker.js');

const unique = (prefix) => prefix + Math.random().toString(36).slice(2, 10);

async function sql(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

// ---------------------------------------------------------------------------
// Minimal fake SMTP server: plain, implicit-TLS and STARTTLS flavours,
// optional AUTH PLAIN/LOGIN with one expected credential pair. Captures
// every accepted message as { mailFrom, rcptTo, data }.
// ---------------------------------------------------------------------------
class FakeSmtp {
  constructor({ mode, auth } = {}) {
    this.mode = mode ?? 'plain';
    this.auth = auth ?? null; // { user, pass }
    this.messages = [];
    this.server = null;
    this.port = 0;
    this.sockets = new Set();
  }

  async listen(key, cert) {
    const onSocket = (socket) => this.handle(socket, this.mode === 'ssl');
    this.server = this.mode === 'ssl'
      ? tls.createServer({ key, cert }, onSocket)
      : net.createServer(onSocket);
    await new Promise((resolvePromise) => this.server.listen(0, '127.0.0.1', resolvePromise));
    this.port = this.server.address().port;
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    if (this.server) await new Promise((resolvePromise) => this.server.close(resolvePromise));
  }

  handle(socket, secure, greet = true) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.setEncoding('utf8');
    const conn = { secure, greeted: false, mailFrom: null, rcptTo: [], dataMode: false, data: '', authStage: null, authUser: '' };
    let buffer = '';
    const send = (line) => socket.write(line + '\r\n');
    // No second greeting after a STARTTLS upgrade: the client goes
    // straight to EHLO on the secured socket.
    if (greet) send('220 fake.smtp ESMTP ready');
    const extensions = () => {
      const lines = ['250-fake.smtp greets'];
      if (this.mode === 'starttls' && !conn.secure) lines.push('250-STARTTLS');
      if (this.auth) lines.push('250-AUTH PLAIN LOGIN');
      lines.push('250 8BITMIME');
      return lines;
    };
    const checkAuth = (user, pass) => {
      if (this.auth && user === this.auth.user && pass === this.auth.pass) {
        send('235 2.7.0 Authentication successful');
      } else {
        send('535 5.7.8 Authentication credentials invalid');
      }
    };
    const onLine = (line) => {
      if (conn.dataMode) {
        conn.data += line + '\r\n';
        if (line === '.') {
          conn.dataMode = false;
          this.messages.push({ mailFrom: conn.mailFrom, rcptTo: [...conn.rcptTo], data: conn.data });
          conn.mailFrom = null; conn.rcptTo = []; conn.data = '';
          send('250 2.0.0 Ok queued');
        }
        return;
      }
      if (conn.authStage === 'plain-response') {
        conn.authStage = null;
        const [user, pass] = Buffer.from(line, 'base64').toString('utf8').split('\0').slice(1);
        checkAuth(user, pass);
        return;
      }
      if (conn.authStage === 'login-user') {
        conn.authUser = Buffer.from(line, 'base64').toString('utf8');
        conn.authStage = 'login-pass';
        send('334 UGFzc3dvcmQ6');
        return;
      }
      if (conn.authStage === 'login-pass') {
        conn.authStage = null;
        checkAuth(conn.authUser, Buffer.from(line, 'base64').toString('utf8'));
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        conn.greeted = true;
        for (const ext of extensions()) send(ext);
      } else if (upper === 'STARTTLS') {
        send('220 2.0.0 Ready to start TLS');
        socket.removeListener('data', onData);
        const secureSocket = new tls.TLSSocket(socket, { isServer: true, key: this.tlsKey, cert: this.tlsCert });
        this.handle(secureSocket, true, false);
      } else if (upper.startsWith('AUTH PLAIN')) {
        const rest = line.slice('AUTH PLAIN'.length).trim();
        if (rest) {
          const [user, pass] = Buffer.from(rest, 'base64').toString('utf8').split('\0').slice(1);
          checkAuth(user, pass);
        } else {
          conn.authStage = 'plain-response';
          send('334 ');
        }
      } else if (upper === 'AUTH LOGIN') {
        conn.authStage = 'login-user';
        send('334 VXNlcm5hbWU6');
      } else if (upper.startsWith('MAIL FROM:')) {
        conn.mailFrom = line.slice(line.indexOf(':') + 1).trim();
        send('250 2.1.0 Ok');
      } else if (upper.startsWith('RCPT TO:')) {
        conn.rcptTo.push(line.slice(line.indexOf(':') + 1).trim());
        send('250 2.1.5 Ok');
      } else if (upper === 'DATA') {
        conn.dataMode = true;
        send('354 End data with <CR><LF>.<CR><LF>');
      } else if (upper === 'RSET' || upper === 'NOOP') {
        send('250 2.0.0 Ok');
      } else if (upper === 'QUIT') {
        send('221 2.0.0 Bye');
        socket.end();
      } else {
        send('502 5.5.2 Command not recognized');
      }
    };
    const onData = (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        onLine(line);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
  }
}

let keyPem; let certPem;
let plainAuth; let plainOpen; let sslServer; let starttlsServer;

before(async () => {
  configureRuntime();
  const dir = mkdtempSync(join(tmpdir(), 'xm1s-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    '-days', '2', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  keyPem = readFileSync(join(dir, 'key.pem'));
  certPem = readFileSync(join(dir, 'cert.pem'));
  plainAuth = new FakeSmtp({ mode: 'plain', auth: { user: 'tenant-user', pass: 's3cret-pw' } });
  plainOpen = new FakeSmtp({ mode: 'plain' });
  sslServer = new FakeSmtp({ mode: 'ssl' });
  starttlsServer = new FakeSmtp({ mode: 'starttls', auth: { user: 'tenant-user', pass: 's3cret-pw' } });
  starttlsServer.tlsKey = keyPem; starttlsServer.tlsCert = certPem;
  await plainAuth.listen();
  await plainOpen.listen();
  await sslServer.listen(keyPem, certPem);
  await starttlsServer.listen();
});

after(async () => {
  await Promise.all([plainAuth.close(), plainOpen.close(), sslServer.close(), starttlsServer.close()]);
});

const smtpBody = (overrides = {}) => ({
  fromAddress: 'notify@tenant.example',
  host: '127.0.0.1',
  port: plainAuth.port,
  encryption: 'plain',
  authEnabled: true,
  authUser: 'tenant-user',
  password: 's3cret-pw',
  ...overrides,
});

test('XM1S API: admin gate (P3-5), reserved domains, validation, encrypted storage', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const memberToken = await login(member);

  // B2C-P3-5: the mail surface is administrator-only.
  assert.equal((await request('/tenant/mail-settings', { token: memberToken })).status, 403);
  assert.equal((await request('/tenant/mail-settings/smtp', {
    method: 'PUT', token: memberToken, body: { mode: 'platform-relay' },
  })).status, 403);
  assert.equal((await request('/tenant/mail-settings/test', {
    method: 'POST', token: memberToken, body: { recipient: 'a@example.test', smtp: smtpBody() },
  })).status, 403);

  const initial = await expectRequest(200, '/tenant/mail-settings', { token: adminToken });
  assert.equal(initial.mode, 'platform-relay');
  assert.equal(initial.sendingMode, 'platform-relay');
  assert.equal(initial.tenantSmtp.passwordSet, false);
  assert.equal(initial.tenantSmtp.fromAddress, null);

  // The platform-reserved domain guard (own-brand counterpart of the
  // official cybozu-domain ban): exact and subdomain forms both refuse.
  for (const fromAddress of ['admin@suzubase.local', 'admin@mail.suzubase.local']) {
    const refused = await request('/tenant/mail-settings/smtp', {
      method: 'PUT', token: adminToken,
      body: { mode: 'tenant-smtp', smtp: smtpBody({ fromAddress }) },
    });
    assert.equal(refused.status, 400, fromAddress);
    assert.equal(refused.body.code, 'mail_from_domain_reserved');
  }

  // Auth on without account / password is incomplete.
  const incomplete = await request('/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken,
    body: { mode: 'tenant-smtp', smtp: smtpBody({ authUser: undefined, password: undefined }) },
  });
  assert.equal(incomplete.status, 400);
  assert.equal(incomplete.body.code, 'mail_smtp_incomplete');

  const saved = await expectRequest(200, '/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken, body: { mode: 'tenant-smtp', smtp: smtpBody() },
  });
  assert.equal(saved.sendingMode, 'tenant-smtp');
  assert.equal(saved.tenantSmtp.fromAddress, 'notify@tenant.example');
  assert.equal(saved.tenantSmtp.port, plainAuth.port);
  assert.equal(saved.tenantSmtp.encryption, 'plain');
  assert.equal(saved.tenantSmtp.passwordSet, true);
  assert.ok(!JSON.stringify(saved).includes('s3cret-pw'), 'password never leaves the API');
  assert.ok(!JSON.stringify(saved).includes('passwordCiphertext'), 'ciphertext never leaves the API');

  const [row] = await sql('SELECT password_ciphertext FROM tenant_mail_configs WHERE tenant_id = $1',
    [admin.tenantId]);
  assert.ok(row.password_ciphertext.startsWith('gcm1.'), 'stored via the credential channel');
  assert.ok(!row.password_ciphertext.includes('s3cret-pw'), 'no plaintext in storage');

  const view = await expectRequest(200, '/tenant/mail-settings', { token: adminToken });
  assert.equal(view.sendingMode, 'tenant-smtp');
  assert.equal(view.tenantSmtp.authUser, 'tenant-user');
});

test('XM1S API: test mail really sends, failures land in the history', async () => {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  await expectRequest(200, '/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken, body: { mode: 'tenant-smtp', smtp: smtpBody() },
  });

  const recipient = unique('test') + '@example.test';
  const before1 = plainAuth.messages.length;
  const sent = await expectRequest(200, '/tenant/mail-settings/test', {
    method: 'POST', token: adminToken, body: { recipient, smtp: smtpBody() },
  });
  assert.equal(sent.sent, true);
  assert.equal(sent.server, `127.0.0.1:${plainAuth.port}`);
  assert.equal(plainAuth.messages.length, before1 + 1, 'the fake server really received the test mail');
  const message = plainAuth.messages[plainAuth.messages.length - 1];
  assert.equal(message.mailFrom, '<notify@tenant.example>');
  assert.deepEqual(message.rcptTo, [`<${recipient}>`]);
  assert.ok(message.data.includes('Subject: SuzuBase test mail'));

  // Omitting the password reuses the stored one.
  const { password: _omitted, ...storedOnly } = smtpBody();
  const resent = await expectRequest(200, '/tenant/mail-settings/test', {
    method: 'POST', token: adminToken, body: { recipient, smtp: storedOnly },
  });
  assert.equal(resent.sent, true);

  // Wrong password: refused by the server, reported, and recorded.
  const failed = await request('/tenant/mail-settings/test', {
    method: 'POST', token: adminToken,
    body: { recipient, smtp: smtpBody({ password: 'wrong-pw' }) },
  });
  assert.equal(failed.status, 400);
  assert.equal(failed.body.code, 'mail_test_send_failed');
  const failures = await expectRequest(200, '/tenant/mail-failures', { token: adminToken });
  assert.ok(failures.failures.some((failure) => failure.recipient === recipient
    && failure.server === `127.0.0.1:${plainAuth.port}`), 'test failure is in the history');

  // Unreachable server: same recording path.
  const unreachable = await request('/tenant/mail-settings/test', {
    method: 'POST', token: adminToken,
    body: { recipient, smtp: smtpBody({ port: 1 }) },
  });
  assert.equal(unreachable.status, 400);
  assert.equal(unreachable.body.code, 'mail_test_send_failed');
});

test('XM1S worker path: tenant sender delivers notifications, mode switch falls back', async () => {
  const admin = await provision({ isAdmin: true });
  const member = await provision({ tenantId: admin.tenantId });
  const adminToken = await login(admin);
  const memberToken = await login(member);
  await expectRequest(200, '/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken, body: { mode: 'tenant-smtp', smtp: smtpBody() },
  });

  const context = { tenantId: admin.tenantId, userId: admin.userId };
  const sender = await resolveTenantSender(context, undefined);
  assert.ok(sender, 'tenant-smtp mode resolves a sender');
  assert.equal(sender.from, 'notify@tenant.example');
  assert.equal(sender.server, `127.0.0.1:${plainAuth.port}`);

  const app = await createApp(memberToken, unique('mailapp'));
  const [notification] = await sql(
    `INSERT INTO notifications (tenant_id, user_id, app_id, rule_key, source_type, title, body, email_state)
     VALUES ($1, $2, $3, 'test', 'RECORD', 'Tenant SMTP notice', 'Body', 'pending') RETURNING id`,
    [admin.tenantId, member.userId, app.id]);
  const beforeCount = plainAuth.messages.length;
  const progressed = await deliverNotificationEmail(context, sender);
  assert.equal(progressed, true);
  assert.equal(plainAuth.messages.length, beforeCount + 1, 'notification mail left through the tenant server');
  const delivered = plainAuth.messages[plainAuth.messages.length - 1];
  assert.ok(delivered.data.includes('Subject: Tenant SMTP notice'));
  const [state] = await sql('SELECT email_state FROM notifications WHERE id = $1', [notification.id]);
  assert.equal(state.email_state, 'sent');

  // Back to the platform relay: resolution returns the fallback as-is.
  await expectRequest(200, '/tenant/mail-settings/smtp', {
    method: 'PUT', token: adminToken, body: { mode: 'platform-relay' },
  });
  const fallback = Object.assign(async () => undefined, { server: 'platform', from: 'p@example.test' });
  assert.equal(await resolveTenantSender(context, fallback), fallback);
});

test('XM1S sender: ssl / starttls / plain-no-auth real sends, auth refusal', async () => {
  const base = { fromAddress: 'notify@tenant.example', host: '127.0.0.1' };
  const tlsOverride = { rejectUnauthorized: false };

  const sslSend = tenantSmtpSender(
    { ...base, port: sslServer.port, encryption: 'ssl', authEnabled: false }, tlsOverride);
  await sslSend('rcpt@example.test', 'xm1s-ssl-1', { subject: 'SSL path', text: 'via implicit TLS' });
  assert.ok(sslServer.messages.some((message) => message.data.includes('Subject: SSL path')));

  const starttlsSend = tenantSmtpSender(
    { ...base, port: starttlsServer.port, encryption: 'starttls', authEnabled: true, authUser: 'tenant-user', password: 's3cret-pw' },
    tlsOverride);
  await starttlsSend('rcpt@example.test', 'xm1s-starttls-1', { subject: 'STARTTLS path', text: 'via upgrade' });
  assert.ok(starttlsServer.messages.some((message) => message.data.includes('Subject: STARTTLS path')));

  const openSend = tenantSmtpSender({ ...base, port: plainOpen.port, encryption: 'plain', authEnabled: false });
  await openSend('rcpt@example.test', 'xm1s-plain-1', { subject: 'Plain path', text: 'no auth' });
  assert.ok(plainOpen.messages.some((message) => message.data.includes('Subject: Plain path')));

  const badAuth = tenantSmtpSender(
    { ...base, port: plainAuth.port, encryption: 'plain', authEnabled: true, authUser: 'tenant-user', password: 'nope' });
  await assert.rejects(() => badAuth('rcpt@example.test', 'xm1s-bad-1', { subject: 'x', text: 'y' }));
});
