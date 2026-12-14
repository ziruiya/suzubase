'use strict';
// J4 (X-O1 mail sharing) directed coverage for closing items C1-C15.
// Self-contained: a minimal IMAP server stub (imapflow-compatible) and
// an SMTP stub run in-process; the real worker binary is spawned for
// pull runs. No real mailbox is ever touched (brief discipline).
const assert = require('node:assert/strict');
const test = require('node:test');
const net = require('node:net');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const {
  addField, configureRuntime, createApp, expectRequest, login, provision,
  publish, request, stopChildProcess,
} = require('./support.cjs');

configureRuntime();
const repoRoot = path.resolve(__dirname, '../../..');

// ---------------------------------------------------------------------------
// IMAP stub: LOGIN (password-checked), SELECT/EXAMINE, UID FETCH with
// BODY.PEEK[], LIST/STATUS/CAPABILITY/ID/NOOP/LOGOUT.
// ---------------------------------------------------------------------------
function startImapStub(messages, expectedPassword) {
  const state = { logins: 0, fetches: 0 };
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.write('* OK [CAPABILITY IMAP4rev1 UIDPLUS] stub ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const parts = line.split(' ');
        const tag = parts[0];
        const command = (parts[1] ?? '').toUpperCase();
        if (command === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1 UIDPLUS\r\n' + tag + ' OK Capability completed\r\n');
        } else if (command === 'LOGIN') {
          state.logins += 1;
          const quoted = [...line.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
          const password = quoted[quoted.length - 1] ?? '';
          if (password !== expectedPassword) {
            socket.write(tag + ' NO [AUTHENTICATIONFAILED] Authentication failed\r\n');
          } else {
            socket.write(tag + ' OK [CAPABILITY IMAP4rev1 UIDPLUS] Logged in\r\n');
          }
        } else if (command === 'ID') {
          socket.write('* ID NIL\r\n' + tag + ' OK ID completed\r\n');
        } else if (command === 'ENABLE') {
          socket.write(tag + ' OK Enabled\r\n');
        } else if (command === 'SELECT' || command === 'EXAMINE') {
          socket.write('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n');
          socket.write('* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft *)] Flags permitted\r\n');
          socket.write(`* ${messages.length} EXISTS\r\n* 0 RECENT\r\n`);
          socket.write('* OK [UIDVALIDITY 777] UIDs valid\r\n');
          socket.write(`* OK [UIDNEXT ${messages.length + 1}] Predicted next UID\r\n`);
          socket.write(tag + (command === 'EXAMINE' ? ' OK [READ-ONLY] Examine completed\r\n' : ' OK [READ-WRITE] Select completed\r\n'));
        } else if (command === 'LIST') {
          socket.write('* LIST (\\HasNoChildren) "/" INBOX\r\n' + tag + ' OK List completed\r\n');
        } else if (command === 'STATUS') {
          socket.write(`* STATUS INBOX (MESSAGES ${messages.length} UIDNEXT ${messages.length + 1} UIDVALIDITY 777)\r\n` + tag + ' OK Status completed\r\n');
        } else if (command === 'UID' && (parts[2] ?? '').toUpperCase() === 'FETCH') {
          state.fetches += 1;
          const range = parts[3] ?? '1:*';
          const [fromRaw, toRaw] = range.split(':');
          const from = Number(fromRaw) || 1;
          const to = toRaw === '*' || toRaw === undefined ? messages.length : Number(toRaw);
          messages.forEach((raw, i) => {
            const uid = i + 1;
            if (uid < from || uid > to) return;
            socket.write(`* ${uid} FETCH (UID ${uid} BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`);
          });
          socket.write(tag + ' OK Fetch completed\r\n');
        } else if (command === 'FETCH') {
          state.fetches += 1;
          messages.forEach((raw, i) => {
            socket.write(`* ${i + 1} FETCH (UID ${i + 1} BODY[] {${Buffer.byteLength(raw)}}\r\n${raw})\r\n`);
          });
          socket.write(tag + ' OK Fetch completed\r\n');
        } else if (command === 'LOGOUT') {
          socket.write('* BYE Logging out\r\n' + tag + ' OK Logout completed\r\n');
          socket.end();
        } else if (command === 'NOOP') {
          socket.write(tag + ' OK NOOP completed\r\n');
        } else {
          socket.write(tag + ' OK completed\r\n');
        }
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port, state }));
  });
}

// ---------------------------------------------------------------------------
// SMTP stub: EHLO/AUTH PLAIN+LOGIN, MAIL/RCPT/DATA capture, QUIT.
// ---------------------------------------------------------------------------
function startSmtpStub() {
  const captured = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let mode = 'command';
    let authStage = 0;
    let current = null;
    socket.write('220 stub ESMTP ready\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (mode === 'data') {
          if (line === '.') {
            captured.push(current);
            current = null;
            mode = 'command';
            socket.write('250 2.0.0 Ok queued\r\n');
          } else if (current) {
            current.data += line + '\n';
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-stub greets\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('AUTH LOGIN')) {
          authStage = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (authStage === 1) {
          authStage = 2;
          socket.write('334 UGFzc3dvcmQ6\r\n');
        } else if (authStage === 2) {
          authStage = 0;
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM')) {
          current = { mailFrom: line, rcptTo: [], data: '' };
          socket.write('250 2.1.0 Ok\r\n');
        } else if (upper.startsWith('RCPT TO')) {
          if (current) current.rcptTo.push(line);
          socket.write('250 2.1.5 Ok\r\n');
        } else if (upper === 'DATA') {
          mode = 'data';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'RSET') {
          current = null;
          socket.write('250 2.0.0 Ok\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 2.0.0 Ok\r\n');
        }
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port, captured }));
  });
}

function mime({ from, to, subject, messageId, body, extra = '', attachment }) {
  const head = [
    `From: ${from}`, `To: ${to}`, `Subject: ${subject}`,
    `Message-ID: ${messageId}`, 'Date: Mon, 08 Dec 2026 10:00:00 +0900',
    'MIME-Version: 1.0',
  ];
  if (attachment) {
    const boundary = 'j4-boundary-1';
    return [
      ...head,
      `Content-Type: multipart/mixed; boundary="${boundary}"`, '', '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8', '', body,
      `--${boundary}`,
      `Content-Type: ${attachment.type}; name="${attachment.name}"`,
      `Content-Disposition: attachment; filename="${attachment.name}"`,
      'Content-Transfer-Encoding: base64', '',
      (Buffer.isBuffer(attachment.content) ? attachment.content : Buffer.from(attachment.content)).toString('base64'),
      `--${boundary}--`, '',
    ].join('\r\n');
  }
  return [...head, 'Content-Type: text/plain; charset=utf-8', ...(extra ? [extra] : []), '', body, ''].join('\r\n');
}

const PASSWORD = 'j4-stub-password';
const MESSAGES = [
  mime({
    from: 'Alice <alice@example.test>', to: 'support@example.test', subject: 'Hello',
    messageId: '<m1@test>', body: 'first body',
    attachment: {
      name: 'hello.png', type: 'image/png',
      content: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
    },
  }),
  mime({
    from: 'Bob <bob@example.test>', to: 'support@example.test', subject: 'Re: Hello',
    messageId: '<m2@test>', body: 'second body',
    extra: 'In-Reply-To: <m1@test>\r\nReferences: <m1@test>',
  }),
  mime({
    from: 'Carol <carol@example.test>', to: 'support@example.test', subject: 'Other topic',
    messageId: '<m3@test>', body: 'third body',
  }),
  mime({
    from: 'Boss <boss@example.test>', to: 'support@example.test', subject: 'Urgent request',
    messageId: '<m4@test>', body: 'please handle this',
  }),
];

async function sql(query, params = []) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query(query, params);
    return result.rows;
  } finally {
    await client.end();
  }
}

async function until(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) { lastError = error; }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
  }
  throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function runWorkerUntil(predicate, label) {
  const child = spawn('node', ['apps/api/dist/worker.js'], {
    cwd: repoRoot, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  try {
    await until(predicate, 600000, label);
  } catch (error) {
    throw new Error(`${error.message}\nworker output tail: ${output.slice(-1500)}`);
  } finally {
    await stopChildProcess(child);
  }
}

const world = {};
async function buildWorld() {
  if (world.ready) return world;
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const member = await provision({ tenantId: admin.tenantId });
  const outsider = await provision({ tenantId: admin.tenantId });
  world.admin = admin;
  world.member = member;
  world.outsider = outsider;
  world.adminToken = await login(admin);
  world.memberToken = await login(member);
  world.outsiderToken = await login(outsider);
  world.imap = await startImapStub(MESSAGES, PASSWORD);
  world.smtp = await startSmtpStub();
  world.ready = true;
  return world;
}

// The world IMAP/SMTP stub servers are never closed by the subtests
// that use them; a listening server (plus any socket the API process
// still holds against it) keeps this file's event loop alive after
// every subtest has passed, so the file process never exits and the
// runner records the file as failed (C17 / F1-rerun hang). Close them
// deterministically once the file's tests are done.
test.after(async () => {
  for (const stub of [world.imap, world.smtp]) {
    if (!stub || !stub.server) continue;
    stub.server.closeAllConnections?.();
    await new Promise((resolvePromise) => stub.server.close(() => resolvePromise()));
  }
});

async function openGate(w) {
  await expectRequest(200, '/tenant/feature-gates/j4-mail-sharing', {
    method: 'PUT', token: w.adminToken, body: { state: 'available' },
  });
}

async function makeApplication(w, name = '問い合わせ共有') {
  return expectRequest(201, '/mail/applications', {
    method: 'POST', token: w.adminToken,
    body: { name, description: 'shared inbox', customStatuses: [], htmlAllowed: true, attachmentsAllowed: true, keepAttachments: true },
  });
}

async function makeAccount(w, applicationId, overrides = {}) {
  return expectRequest(201, `/mail/applications/${applicationId}/accounts`, {
    method: 'POST', token: w.adminToken,
    body: {
      address: 'support@example.test', displayName: 'Support',
      imapHost: '127.0.0.1', imapPort: w.imap.port, imapEncryption: 'plain', imapAuthUser: 'support@example.test',
      smtpHost: '127.0.0.1', smtpPort: w.smtp.port, smtpEncryption: 'plain', smtpAuthUser: 'support@example.test',
      imapPassword: PASSWORD, ...overrides,
    },
  });
}

async function grant(w, applicationId, subjectId, level, subjectType = 'user') {
  return expectRequest(201, `/mail/applications/${applicationId}/grants`, {
    method: 'POST', token: w.adminToken, body: { subjectType, subjectId, level },
  });
}

async function foldersOf(w, applicationId, token) {
  const { folders } = await expectRequest(200, `/mail/applications/${applicationId}/folders`, { token: token ?? w.adminToken });
  return folders;
}

test('J4 gate: factory deferred answers 404 until the tenant gate opens (C1)', async () => {
  const w = await buildWorld();
  const before = await request('/mail/applications', { token: w.adminToken });
  assert.equal(before.status, 404);
  await openGate(w);
  const after = await expectRequest(200, '/mail/applications', { token: w.adminToken });
  assert.deepEqual(after, { applications: [] });
  // Non-admin cannot create mail applications.
  const refused = await request('/mail/applications', {
    method: 'POST', token: w.memberToken, body: { name: 'x' },
  });
  assert.equal(refused.status, 404);
});

test('J4 accounts: gcm1-only storage, passwords never returned (C2/C3)', async () => {
  const w = await buildWorld();
  await openGate(w);
  const application = await makeApplication(w);
  w.application = application;
  const account = await makeAccount(w, application.id);
  w.account = account;
  assert.equal(account.imapPasswordConfigured, true);
  assert.equal(account.smtpPasswordConfigured, false);
  assert.ok(!JSON.stringify(account).includes(PASSWORD), 'password leaked in account view');
  const rows = await sql('SELECT imap_credential_cipher FROM mail_accounts WHERE id = $1', [account.id]);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].imap_credential_cipher.startsWith('gcm1.'), 'cipher is not gcm1');
  assert.ok(!rows[0].imap_credential_cipher.includes(PASSWORD));
  const folders = await foldersOf(w, application.id);
  assert.deepEqual(folders.map((folder) => folder.systemKey), ['inbox', 'sent', 'drafts', 'trash']);
  // Connection tests are separated probes (P2-3): IMAP and SMTP each
  // answer on their own endpoint.
  const testedImap = await expectRequest(201, `/mail/applications/${application.id}/accounts/${account.id}/test-imap`, {
    method: 'POST', token: w.adminToken,
  });
  assert.equal(testedImap.ok, true);
  assert.equal(testedImap.probe, 'imap');
  const testedSmtp = await expectRequest(201, `/mail/applications/${application.id}/accounts/${account.id}/test-smtp`, {
    method: 'POST', token: w.adminToken,
  });
  assert.equal(testedSmtp.ok, true);
  assert.equal(testedSmtp.probe, 'smtp');
});

test('J4 pull: worker pulls by UID, threads by References, idempotent (C4)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const folders = await foldersOf(w, application.id);
  const inbox = folders.find((folder) => folder.systemKey === 'inbox');
  await runWorkerUntil(async () => {
    const { threads } = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${inbox.id}`, { token: w.adminToken });
    return threads.length === 3;
  }, 'initial pull');
  const { threads } = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${inbox.id}`, { token: w.adminToken });
  assert.equal(threads.length, 3);
  const hello = threads.find((thread) => thread.subject === 'Hello');
  assert.ok(hello, 'hello thread exists');
  assert.equal(hello.messageCount, 2);
  const detail = await expectRequest(200, `/mail/applications/${application.id}/threads/${hello.id}`, { token: w.adminToken });
  assert.equal(detail.messages.length, 2);
  const first = detail.messages.find((message) => message.subject === 'Hello');
  assert.equal(first.files.length, 1);
  assert.equal(first.files[0].name, 'hello.png');
  w.helloThread = hello;
  w.firstMessage = first;
  w.inboxFolder = inbox;
  const [accountRow] = await sql('SELECT last_uid, last_pull_status FROM mail_accounts WHERE id = $1', [w.account.id]);
  assert.equal(Number(accountRow.last_uid), 4);
  assert.equal(accountRow.last_pull_status, 'ok');
  // Idempotency: force the cursor gate open and pull again -- the UID
  // dedupe keeps exactly the same shape.
  await sql('UPDATE mail_accounts SET last_pull_at = now() - interval \'10 minutes\' WHERE id = $1', [w.account.id]);
  await runWorkerUntil(async () => {
    const [row] = await sql('SELECT last_pull_at FROM mail_accounts WHERE id = $1', [w.account.id]);
    return Date.now() - new Date(row.last_pull_at).getTime() < 60000;
  }, 'second pull');
  const after = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${inbox.id}`, { token: w.adminToken });
  assert.equal(after.threads.length, 3);
  const [count] = await sql('SELECT count(*)::int AS n FROM mail_messages WHERE tenant_id = $1', [w.admin.tenantId]);
  assert.equal(count.n, 4);
});

test('J4 sort rules apply at pull time (C6)', async () => {
  const w = await buildWorld();
  const application = await makeApplication(w, '振り分け用');
  const folder = await expectRequest(201, `/mail/applications/${application.id}/folders`, {
    method: 'POST', token: w.adminToken, body: { name: '対応中' },
  });
  const itemDef = await expectRequest(201, `/mail/applications/${application.id}/item-defs`, {
    method: 'POST', token: w.adminToken, body: { name: '優先度', type: 'choice', options: ['high', 'low'] },
  });
  await expectRequest(201, `/mail/applications/${application.id}/sort-rules`, {
    method: 'POST', token: w.adminToken,
    body: {
      conditions: { match: 'all', clauses: [{ field: 'from', op: 'contains', value: 'boss@example.test' }] },
      actions: { folderId: folder.id, status: 'in_progress', itemValues: { [itemDef.id]: 'high' } },
      enabled: true,
    },
  });
  const account = await makeAccount(w, application.id);
  const folders = await foldersOf(w, application.id);
  const custom = folders.find((entry) => entry.id === folder.id);
  assert.ok(custom);
  await runWorkerUntil(async () => {
    const { threads } = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${folder.id}`, { token: w.adminToken });
    return threads.length === 1;
  }, 'sorted pull');
  const { threads } = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${folder.id}`, { token: w.adminToken });
  assert.equal(threads[0].subject, 'Urgent request');
  assert.equal(threads[0].status, 'in_progress');
  assert.deepEqual(threads[0].itemValues[itemDef.id], ['high']);
  assert.ok(account.id);
});

test('J4 levels: 4-bit grants enforced server-side (C5)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const threadId = w.helloThread.id;
  // No grant: invisible (404).
  const hidden = await request(`/mail/applications/${application.id}/threads`, { token: w.memberToken });
  assert.equal(hidden.status, 404);
  // view only: list works, writes refused.
  await grant(w, application.id, w.member.userId, 1);
  await expectRequest(200, `/mail/applications/${application.id}/threads`, { token: w.memberToken });
  const patchRefused = await request(`/mail/applications/${application.id}/threads/${threadId}`, {
    method: 'PATCH', token: w.memberToken, body: { status: 'in_progress' },
  });
  assert.equal(patchRefused.status, 400);
  const draftRefused = await request(`/mail/applications/${application.id}/drafts`, {
    method: 'POST', token: w.memberToken,
    body: { accountId: w.account.id, to: [{ address: 'a@example.test' }], subject: 'x', bodyText: 'y' },
  });
  assert.equal(draftRefused.status, 400);
  // Inclusion model (P2-4): inconsistent grants are setting-time
  // errors -- send without view+edit (9), send alone (8) and edit
  // without view (2) are all refused and change nothing.
  for (const badLevel of [9, 8, 2]) {
    const refused = await request(`/mail/applications/${application.id}/grants`, {
      method: 'POST', token: w.adminToken,
      body: { subjectType: 'user', subjectId: w.member.userId, level: badLevel },
    });
    assert.equal(refused.status, 400, `level ${badLevel} refused`);
    assert.equal(refused.body.code, 'mail_grant_inconsistent');
  }
  const stillViewOnly = await request(`/mail/applications/${application.id}/drafts`, {
    method: 'POST', token: w.memberToken,
    body: { accountId: w.account.id, to: [{ address: 'a@example.test' }], subject: 'x', bodyText: 'y' },
  });
  assert.equal(stillViewOnly.status, 400);
  // view+edit (3): drafts are an edit act and work; sending is refused.
  await grant(w, application.id, w.member.userId, 3);
  const draft = await expectRequest(201, `/mail/applications/${application.id}/drafts`, {
    method: 'POST', token: w.memberToken,
    body: { accountId: w.account.id, to: [{ address: 'a@example.test' }], subject: 'member draft', bodyText: 'y' },
  });
  assert.equal(draft.direction, 'draft');
  const sendRefused = await request(`/mail/applications/${application.id}/messages/send`, {
    method: 'POST', token: w.memberToken,
    body: { accountId: w.account.id, to: [{ address: 'a@example.test' }], subject: 'x', bodyText: 'y' },
  });
  assert.equal(sendRefused.status, 400);
  // view+edit+send (11): sending works; trash (delete) still refused.
  await grant(w, application.id, w.member.userId, 11);
  const sentByMember = await expectRequest(201, `/mail/applications/${application.id}/messages/send`, {
    method: 'POST', token: w.memberToken,
    body: { accountId: w.account.id, to: [{ address: 'a@example.test' }], subject: 'member sent', bodyText: 'y' },
  });
  assert.equal(sentByMember.direction, 'out');
  const trashRefused = await request(`/mail/applications/${application.id}/threads/trash`, {
    method: 'POST', token: w.memberToken, body: { threadIds: [threadId] },
  });
  assert.equal(trashRefused.status, 400);
  // Full 15 via a group grant.
  const groupId = randomUUID();
  await sql('INSERT INTO member_groups (tenant_id, id, name, code) VALUES ($1, $2, $3, $4)',
    [w.admin.tenantId, groupId, 'mail-ops', `g-${groupId.slice(0, 8)}`]);
  await sql('INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)',
    [w.admin.tenantId, groupId, w.outsider.userId]);
  await grant(w, application.id, groupId, 15, 'group');
  await expectRequest(200, `/mail/applications/${application.id}/threads`, { token: w.outsiderToken });
  const patched = await expectRequest(200, `/mail/applications/${application.id}/threads/${threadId}`, {
    method: 'PATCH', token: w.outsiderToken, body: { memo: 'group edit ok' },
  });
  assert.equal(patched.memo, 'group edit ok');
});

test('J4 processing: patch notifies assignee; bulk; trash/restore (C6/C13)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const threadId = w.helloThread.id;
  const patched = await expectRequest(200, `/mail/applications/${application.id}/threads/${threadId}`, {
    method: 'PATCH', token: w.adminToken,
    body: { status: 'completed', assigneeUserId: w.member.userId, urgency: 1, memo: 'done' },
  });
  assert.equal(patched.status, 'completed');
  const notices = await sql(
    "SELECT title FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND source_type = 'MAIL'",
    [w.admin.tenantId, w.member.userId]);
  assert.ok(notices.some((row) => row.title.includes('割り当て')), 'assignment notification exists');
  // Trash + restore round trip.
  const folders = await foldersOf(w, application.id);
  const trash = folders.find((folder) => folder.systemKey === 'trash');
  await expectRequest(201, `/mail/applications/${application.id}/threads/trash`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [threadId] },
  });
  const inTrash = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${trash.id}`, { token: w.adminToken });
  assert.ok(inTrash.threads.some((thread) => thread.id === threadId));
  await expectRequest(201, `/mail/applications/${application.id}/threads/restore`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [threadId] },
  });
  const inInbox = await expectRequest(200, `/mail/applications/${application.id}/threads?folderId=${w.inboxFolder.id}`, { token: w.adminToken });
  assert.ok(inInbox.threads.some((thread) => thread.id === threadId));
});

test('J4 compose/send: account SMTP only; failures recorded with account (C8)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const before = w.smtp.captured.length;
  const sent = await expectRequest(201, `/mail/applications/${application.id}/messages/send`, {
    method: 'POST', token: w.adminToken,
    body: {
      accountId: w.account.id, to: [{ address: 'dest@example.test', name: 'Dest' }],
      subject: 'Outbound one', bodyText: 'hello out',
    },
  });
  assert.equal(sent.direction, 'out');
  assert.equal(w.smtp.captured.length, before + 1);
  const mail = w.smtp.captured[w.smtp.captured.length - 1];
  assert.ok(mail.data.includes('Subject: Outbound one'), 'smtp stub captured the subject');
  assert.ok(mail.mailFrom.includes('support@example.test'));
  // Reply lands in the same thread.
  const reply = await expectRequest(201, `/mail/applications/${application.id}/messages/${w.firstMessage.id}/reply`, {
    method: 'POST', token: w.adminToken,
    body: {
      accountId: w.account.id, to: [{ address: 'alice@example.test' }],
      subject: 'Re: Hello', bodyText: 'reply body',
    },
  });
  assert.equal(reply.threadId, w.helloThread.id);
  // Failing SMTP: the attempt is recorded against the account.
  const badAccount = await makeAccount(w, application.id, {
    address: 'bad@example.test', smtpHost: '127.0.0.1', smtpPort: 1,
  });
  const failed = await request(`/mail/applications/${application.id}/messages/send`, {
    method: 'POST', token: w.adminToken,
    body: { accountId: badAccount.id, to: [{ address: 'x@example.test' }], subject: 'boom', bodyText: 'x' },
  });
  assert.equal(failed.status, 400);
  const failures = await sql('SELECT account_id FROM mail_send_failures WHERE account_id = $1', [badAccount.id]);
  assert.equal(failures.length, 1);
  // Draft + attachment staging + download round trip.
  const draft = await expectRequest(201, `/mail/applications/${application.id}/drafts`, {
    method: 'POST', token: w.adminToken,
    body: { accountId: w.account.id, to: [{ address: 'd@example.test' }], subject: 'draft one', bodyText: 'draft body' },
  });
  const staged = await fetch(`${process.env.TEST_API_URL}/mail/applications/${application.id}/drafts/${draft.id}/attachments?name=hello.txt&type=text/plain`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${w.adminToken}`, 'Content-Type': 'application/octet-stream', 'x-forwarded-for': '127.0.0.1' },
    body: Buffer.from('draft attachment bytes'),
  });
  assert.equal(staged.status, 201);
  const stagedBody = await staged.json();
  const download = await fetch(`${process.env.TEST_API_URL}/mail/applications/${application.id}/files/${stagedBody.id}`, {
    headers: { Authorization: `Bearer ${w.adminToken}`, 'x-forwarded-for': '127.0.0.1' },
  });
  assert.equal(download.status, 200);
  assert.equal(Buffer.from(await download.arrayBuffer()).toString(), 'draft attachment bytes');
  await expectRequest(200, `/mail/applications/${application.id}/drafts/${draft.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
});

test('J4 transfer: manual transfer creates records with source mail; failure + retry (C9)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const app = await createApp(w.adminToken, 'inquiries');
  const subject = await addField(w.adminToken, app.id, 'subject', 'text');
  const from = await addField(w.adminToken, app.id, 'from', 'text');
  const docs = await addField(w.adminToken, app.id, 'docs', 'attachment');
  const received = await addField(w.adminToken, app.id, 'received', 'datetime');
  await publish(w.adminToken, app.id);
  const mapping = [
    { source: 'subject', targetFieldId: subject.fieldId },
    { source: 'from', targetFieldId: from.fieldId },
    { source: 'attachments', targetFieldId: docs.fieldId },
    { source: 'receivedAt', targetFieldId: received.fieldId },
  ];
  const result = await expectRequest(201, `/mail/applications/${application.id}/transfers`, {
    method: 'POST', token: w.adminToken,
    body: { messageId: w.firstMessage.id, targets: [{ appId: app.id, fieldMapping: mapping }] },
  });
  assert.equal(result.logs.length, 1);
  assert.equal(result.logs[0].status, 'succeeded');
  const recordId = result.logs[0].recordId;
  assert.ok(recordId);
  const [event] = await sql('SELECT source FROM record_events WHERE record_id = $1', [recordId]);
  assert.equal(event.source, 'mail');
  // P3-1: the transferred sender value is the bare lowercased address
  // (brief 2.5 frozen table), not "Name <address>".
  const [recordRow] = await sql('SELECT data FROM records WHERE id = $1', [recordId]);
  assert.equal(recordRow.data[from.fieldId], 'alice@example.test');
  // P2-5: the created record's URL is written back into the thread memo.
  const threadAfter = await expectRequest(200,
    `/mail/applications/${application.id}/threads/${w.helloThread.id}`, { token: w.adminToken });
  assert.ok(threadAfter.memo.includes(`#/records/${app.id}/${recordId}`),
    `memo carries the record URL: ${threadAfter.memo}`);
  const recordMail = await expectRequest(200, `/records/${recordId}/mail?appId=${app.id}`, { token: w.adminToken });
  assert.equal(recordMail.items.length, 1);
  assert.equal(recordMail.items[0].subject, 'Hello');
  w.targetApp = app;
  w.mapping = mapping;
  // Failure + retry: the member holds edit on the mail application but
  // the second target app is not published yet, so the transfer fails
  // and is logged; after publishing, the frozen retry succeeds.
  await grant(w, application.id, w.member.userId, 3);
  const app2 = await createApp(w.adminToken, 'retrytarget');
  const subject2 = await addField(w.adminToken, app2.id, 'subject', 'text');
  await expectRequest(200, `/apps/${app2.id}/draft/acl`, {
    method: 'PUT', token: w.adminToken,
    body: {
      app: [
        { action: 'view', subject: { kind: 'everyone' } },
        { action: 'create', subject: { kind: 'everyone' } },
      ],
      record: [], field: [],
    },
  });
  const mapping2 = [{ source: 'subject', targetFieldId: subject2.fieldId }];
  const failed = await expectRequest(201, `/mail/applications/${application.id}/transfers`, {
    method: 'POST', token: w.memberToken,
    body: { messageId: w.firstMessage.id, targets: [{ appId: app2.id, fieldMapping: mapping2 }] },
  });
  assert.equal(failed.logs.length, 1);
  assert.equal(failed.logs[0].status, 'failed');
  assert.ok(failed.logs[0].error);
  await publish(w.adminToken, app2.id);
  const retried = await request(`/mail/transfer-logs/${failed.logs[0].id}/retry`, {
    method: 'POST', token: w.memberToken,
  });
  assert.equal(retried.status, 201);
  assert.equal(retried.body.logs[0].status, 'succeeded');
  assert.ok(retried.body.logs[0].recordId);
});

test('J4 address book + CSV + pull failure classification (C10/C12/C2)', async () => {
  const w = await buildWorld();
  // Address book: a records app designated in the mail settings.
  const book = await createApp(w.adminToken, 'addressbook');
  const nameField = await addField(w.adminToken, book.id, 'name', 'text');
  const emailField = await addField(w.adminToken, book.id, 'email', 'text');
  await publish(w.adminToken, book.id);
  await expectRequest(201, `/apps/${book.id}/records`, {
    method: 'POST', token: w.adminToken,
    body: { data: { [nameField.fieldId]: 'Yamada Taro', [emailField.fieldId]: 'yamada@example.test' } },
  });
  await expectRequest(200, '/mail/settings', {
    method: 'PUT', token: w.adminToken,
    body: { addressBookAppId: book.id, addressBookNameFieldId: nameField.fieldId, addressBookEmailFieldId: emailField.fieldId },
  });
  const found = await expectRequest(200, '/mail/address-book?q=yamada', { token: w.adminToken });
  assert.deepEqual(found.entries, [{ name: 'Yamada Taro', email: 'yamada@example.test' }]);
  // CSV export carries the processing list.
  const csvResponse = await fetch(`${process.env.TEST_API_URL}/mail/applications/${w.application.id}/export.csv`, {
    headers: { Authorization: `Bearer ${w.adminToken}`, 'x-forwarded-for': '127.0.0.1' },
  });
  assert.equal(csvResponse.status, 200);
  const csv = await csvResponse.text();
  assert.ok(csv.startsWith('subject,status,assignee,urgency,last_at,message_count'));
  assert.ok(csv.includes('Hello'));
  // Pull failure: wrong password -> auth classification + pull log.
  const failApplication = await makeApplication(w, '失敗用');
  const badAccount = await makeAccount(w, failApplication.id, { imapPassword: 'wrong-password' });
  await runWorkerUntil(async () => {
    const [row] = await sql('SELECT last_pull_status FROM mail_accounts WHERE id = $1', [badAccount.id]);
    return row && row.last_pull_status === 'auth';
  }, 'auth failure pull');
  const logs = await expectRequest(200, `/mail/applications/${failApplication.id}/pull-logs`, { token: w.adminToken });
  assert.ok(logs.logs.some((entry) => entry.kind === 'error'));
});

test('J4 maintenance: storage cap stops pulling + notifies admins (C2)', async () => {
  const w = await buildWorld();
  await expectRequest(200, '/mail/settings', {
    method: 'PUT', token: w.adminToken, body: { storageCap: 1 },
  });
  const application = await makeApplication(w, '上限用');
  const account = await makeAccount(w, application.id);
  await runWorkerUntil(async () => {
    const rows = await sql(
      "SELECT id FROM notifications WHERE tenant_id = $1 AND source_type = 'MAIL' AND event_type = 'MAIL_STORAGE_CAP'",
      [w.admin.tenantId]);
    return rows.length >= 1;
  }, 'storage cap notice');
  const [count] = await sql('SELECT count(*)::int AS n FROM mail_messages WHERE account_id = $1', [account.id]);
  assert.equal(count.n, 0, 'cap stopped the pull');
  await expectRequest(200, '/mail/settings', {
    method: 'PUT', token: w.adminToken, body: { storageCap: 100000 },
  });
});

test('J4 extras: bulk, confirmer notice, audit trail (C7/C12/C14)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const { threads } = await expectRequest(200,
    `/mail/applications/${application.id}/threads?folderId=${w.inboxFolder.id}`, { token: w.adminToken });
  const other = threads.find((thread) => thread.id !== w.helloThread.id);
  assert.ok(other);
  const bulked = await expectRequest(201, `/mail/applications/${application.id}/threads/bulk`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [other.id], status: 'waiting' },
  });
  assert.equal(bulked.threads[0].status, 'waiting');
  // Confirmer assignment notifies the confirmer.
  await expectRequest(200, `/mail/applications/${application.id}/threads/${other.id}`, {
    method: 'PATCH', token: w.adminToken, body: { confirmerUserId: w.outsider.userId },
  });
  const notices = await sql(
    "SELECT event_type FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND source_type = 'MAIL'",
    [w.admin.tenantId, w.outsider.userId]);
  assert.ok(notices.some((row) => row.event_type === 'MAIL_CONFIRMATION'), 'confirmation notification exists');
  // Audit trail carries mail actions of each kind written so far.
  const audits = await sql(
    "SELECT DISTINCT action FROM tenant_audit_events WHERE tenant_id = $1 AND action LIKE 'mail.%'",
    [w.admin.tenantId]);
  const actions = new Set(audits.map((row) => row.action));
  for (const expected of ['mail.application.created', 'mail.account.created',
    'mail.thread.bulk_updated', 'mail.thread.updated']) {
    assert.ok(actions.has(expected), `audit action present: ${expected}`);
  }
});

test('J4 extras: third consecutive pull failure notifies admins (C2)', async () => {
  const w = await buildWorld();
  const failApplication = await makeApplication(w, '連続失敗用');
  const badAccount = await makeAccount(w, failApplication.id, { imapPassword: 'wrong-password' });
  await sql('UPDATE mail_accounts SET fail_streak = 2 WHERE id = $1', [badAccount.id]);
  await runWorkerUntil(async () => {
    const [row] = await sql('SELECT fail_streak FROM mail_accounts WHERE id = $1', [badAccount.id]);
    return row && row.fail_streak >= 3;
  }, 'third failure');
  const notices = await sql(
    "SELECT id FROM notifications WHERE tenant_id = $1 AND user_id = $2 AND event_type = 'MAIL_PULL_FAILED'",
    [w.admin.tenantId, w.admin.userId]);
  assert.ok(notices.length >= 1, 'admin notified at the third failure');
});

test('J4 extras: auto transfer at pull time + trash purge (C9/C13)', async () => {
  // Fresh tenant: the shared world already holds five applications and
  // the per-tenant cap (P2-1) refuses a sixth.
  const shared = await buildWorld();
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const w = { ...shared, admin, adminToken: await login(admin) };
  await openGate(w);
  const app = await createApp(w.adminToken, 'autoinbox');
  const subject = await addField(w.adminToken, app.id, 'subject', 'text');
  await publish(w.adminToken, app.id);
  const application = await makeApplication(w, '自動転記用');
  await expectRequest(201, `/mail/applications/${application.id}/transfer-configs`, {
    method: 'POST', token: w.adminToken,
    body: {
      targets: [{ appId: app.id, fieldMapping: [{ source: 'subject', targetFieldId: subject.fieldId }] }],
      conditions: { groups: [{ match: 'all', clauses: [{ field: 'subject', op: 'contains', value: 'Urgent' }] }] },
      enabled: true,
    },
  });
  const account = await makeAccount(w, application.id);
  assert.ok(account.id);
  const [configRow] = await sql(
    "SELECT id FROM mail_transfer_configs WHERE tenant_id = $1 AND application_id = $2",
    [w.admin.tenantId, application.id]);
  await runWorkerUntil(async () => {
    const rows = await sql(
      "SELECT status FROM mail_transfer_logs WHERE tenant_id = $1 AND kind = 'auto' AND config_id = $2",
      [w.admin.tenantId, configRow.id]);
    return rows.some((row) => row.status === 'succeeded');
  }, 'auto transfer success');
  const logs = await sql(
    "SELECT status, error FROM mail_transfer_logs WHERE tenant_id = $1 AND kind = 'auto' AND config_id = $2",
    [w.admin.tenantId, configRow.id]);
  assert.ok(logs.some((row) => row.status === 'succeeded'),
    `auto transfer succeeded (logs: ${JSON.stringify(logs)})`);
  // Trash purge: age a trashed thread past the retention and let the
  // worker maintenance remove it entirely.
  const folders = await foldersOf(w, application.id);
  const inbox = folders.find((folder) => folder.systemKey === 'inbox');
  const { threads } = await expectRequest(200,
    `/mail/applications/${application.id}/threads?folderId=${inbox.id}`, { token: w.adminToken });
  assert.ok(threads.length >= 1);
  const victim = threads[0];
  await expectRequest(201, `/mail/applications/${application.id}/threads/trash`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [victim.id] },
  });
  await sql("UPDATE mail_threads SET updated_at = now() - interval '40 days' WHERE id = $1", [victim.id]);
  await runWorkerUntil(async () => {
    const res = await request(`/mail/applications/${application.id}/threads/${victim.id}`, { token: w.adminToken });
    return res.status === 404;
  }, 'trash purge');
});

// ---------------------------------------------------------------------------
// Rework batch (2026-12-14): review P2-1..P2-9 and P3-1, item by item.
// ---------------------------------------------------------------------------

test('J4 rework: count caps enforced at the service and DB layers (P2-1)', async () => {
  const shared = await buildWorld();
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const w = { ...shared, admin, adminToken: await login(admin) };
  await openGate(w);
  let first;
  for (let i = 0; i < 5; i += 1) {
    const created = await makeApplication(w, `上限アプリ${i}`);
    if (!first) first = created;
  }
  const sixthApp = await request('/mail/applications', {
    method: 'POST', token: w.adminToken,
    body: { name: '上限アプリ6', description: '', customStatuses: [], htmlAllowed: true, attachmentsAllowed: true, keepAttachments: true },
  });
  assert.equal(sixthApp.status, 400);
  assert.equal(sixthApp.body.code, 'mail_application_limit');
  for (let i = 0; i < 5; i += 1) await makeAccount(w, first.id);
  const sixthAccount = await request(`/mail/applications/${first.id}/accounts`, {
    method: 'POST', token: w.adminToken,
    body: {
      address: 'sixth@example.test', displayName: 'Sixth',
      imapHost: '127.0.0.1', imapPort: w.imap.port, imapEncryption: 'plain', imapAuthUser: 'sixth@example.test',
      smtpHost: '127.0.0.1', smtpPort: w.smtp.port, smtpEncryption: 'plain', smtpAuthUser: 'sixth@example.test',
      imapPassword: PASSWORD,
    },
  });
  assert.equal(sixthAccount.status, 400);
  assert.equal(sixthAccount.body.code, 'mail_account_limit');
  for (let i = 0; i < 20; i += 1) {
    await expectRequest(201, `/mail/applications/${first.id}/item-defs`, {
      method: 'POST', token: w.adminToken, body: { name: `項目${i}`, type: 'text' },
    });
  }
  const item21 = await request(`/mail/applications/${first.id}/item-defs`, {
    method: 'POST', token: w.adminToken, body: { name: '項目21', type: 'text' },
  });
  assert.equal(item21.status, 400);
  assert.equal(item21.body.code, 'mail_item_def_limit');
  // DB layer: a direct insert past the cap is rejected by the trigger,
  // whose message is exactly the stable code.
  await assert.rejects(sql(
    "INSERT INTO mail_applications (tenant_id, name, created_by) VALUES ($1, 'direct', $2)",
    [admin.tenantId, admin.userId]), /mail_application_limit/);
});

test('J4 rework: connection probes categorize failures, never raw text (P2-3)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const badAuth = await makeAccount(w, application.id, { imapPassword: 'wrong-password' });
  const imapFail = await request(`/mail/applications/${application.id}/accounts/${badAuth.id}/test-imap`, {
    method: 'POST', token: w.adminToken,
  });
  assert.equal(imapFail.status, 400);
  assert.equal(imapFail.body.code, 'mail_connection_failed');
  assert.equal(imapFail.body.probe, 'imap');
  assert.equal(imapFail.body.category, 'auth');
  assert.equal(imapFail.body.message, '認証に失敗しました');
  assert.ok(!JSON.stringify(imapFail.body).includes('AUTHENTICATIONFAILED'),
    'raw server text never leaks into the failure body');
  const dead = await makeAccount(w, application.id, { imapPort: 1, smtpPort: 1 });
  const imapDead = await request(`/mail/applications/${application.id}/accounts/${dead.id}/test-imap`, {
    method: 'POST', token: w.adminToken,
  });
  assert.equal(imapDead.body.code, 'mail_connection_failed');
  assert.equal(imapDead.body.category, 'connection');
  const smtpDead = await request(`/mail/applications/${application.id}/accounts/${dead.id}/test-smtp`, {
    method: 'POST', token: w.adminToken,
  });
  assert.equal(smtpDead.body.code, 'mail_connection_failed');
  assert.equal(smtpDead.body.probe, 'smtp');
  assert.equal(smtpDead.body.category, 'connection');
});

test('J4 rework: one pull cycle caps at 200, the next resumes by UID (P2-2)', async () => {
  const shared = await buildWorld();
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const w = { ...shared, admin, adminToken: await login(admin) };
  await openGate(w);
  const many = [];
  for (let i = 1; i <= 205; i += 1) {
    many.push(mime({
      from: 'Bulk <bulk@example.test>', to: 'support@example.test',
      subject: `Bulk ${i}`, messageId: `<bulk-${i}@test>`, body: `bulk body ${i}`,
    }));
  }
  const bulkImap = await startImapStub(many, PASSWORD);
  try {
    const application = await makeApplication(w, '大量取込用');
    const account = await expectRequest(201, `/mail/applications/${application.id}/accounts`, {
      method: 'POST', token: w.adminToken,
      body: {
        address: 'support@example.test', displayName: 'Support',
        imapHost: '127.0.0.1', imapPort: bulkImap.port, imapEncryption: 'plain', imapAuthUser: 'support@example.test',
        smtpHost: '127.0.0.1', smtpPort: w.smtp.port, smtpEncryption: 'plain', smtpAuthUser: 'support@example.test',
        imapPassword: PASSWORD,
      },
    });
    const countFor = async () => {
      const [row] = await sql('SELECT count(*)::int AS n FROM mail_messages WHERE account_id = $1', [account.id]);
      return row.n;
    };
    const lastUid = async () => {
      const [row] = await sql('SELECT last_uid FROM mail_accounts WHERE id = $1', [account.id]);
      return Number(row.last_uid);
    };
    await runWorkerUntil(async () => (await countFor()) === 200, 'first cycle stops at 200');
    assert.equal(await lastUid(), 200, 'cursor advanced exactly over the stored 200');
    // Rewind the five-minute pull gate so the next worker run is a new cycle.
    await sql('UPDATE mail_accounts SET last_pull_at = NULL WHERE id = $1', [account.id]);
    await runWorkerUntil(async () => (await countFor()) === 205, 'second cycle resumes');
    assert.equal(await lastUid(), 205, 'remaining five arrived, none lost or duplicated');
  } finally {
    bulkImap.server.closeAllConnections?.();
    bulkImap.server.close();
  }
});

test('J4 rework: thread list filters cover every brief dimension (P2-8)', async () => {
  const w = await buildWorld();
  const application = w.application;
  const threadId = w.helloThread.id;
  const itemDef = await expectRequest(201, `/mail/applications/${application.id}/item-defs`, {
    method: 'POST', token: w.adminToken, body: { name: '種別', type: 'text' },
  });
  await expectRequest(200, `/mail/applications/${application.id}/threads/${threadId}`, {
    method: 'PATCH', token: w.adminToken,
    body: {
      assigneeUserId: w.member.userId, confirmerUserId: w.outsider.userId,
      urgency: 2, itemValues: { [itemDef.id]: 'special' },
    },
  });
  const list = async (qs) => {
    const { threads } = await expectRequest(200,
      `/mail/applications/${application.id}/threads?${qs}`, { token: w.adminToken });
    return threads.map((thread) => thread.id);
  };
  assert.ok((await list(`assigneeUserId=${w.member.userId}`)).includes(threadId), 'assignee match');
  assert.ok(!(await list(`assigneeUserId=${w.outsider.userId}`)).includes(threadId), 'assignee mismatch');
  assert.ok((await list(`confirmerUserId=${w.outsider.userId}`)).includes(threadId), 'confirmer match');
  assert.ok(!(await list(`confirmerUserId=${w.member.userId}`)).includes(threadId), 'confirmer mismatch');
  assert.ok((await list('urgency=2')).includes(threadId), 'urgency match');
  assert.ok(!(await list('urgency=3')).includes(threadId), 'urgency mismatch');
  assert.ok((await list(`itemDefId=${itemDef.id}&itemValue=special`)).includes(threadId), 'item value match');
  assert.ok(!(await list(`itemDefId=${itemDef.id}&itemValue=other`)).includes(threadId), 'item value mismatch');
  assert.ok((await list('from=2000-01-01&to=2999-01-01')).includes(threadId), 'period contains');
  assert.ok(!(await list('from=2999-01-01')).includes(threadId), 'period excludes');
  assert.ok((await list('body=first%20body')).includes(threadId), 'body text match');
  assert.ok(!(await list('body=no-such-text-xyz')).includes(threadId), 'body text mismatch');
});

test('J4 rework: audit covers the API-side section 7 surface (P2-6)', async () => {
  const shared = await buildWorld();
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const member = await provision({ tenantId: admin.tenantId });
  const w = { ...shared, admin, adminToken: await login(admin) };
  await openGate(w);
  const application = await makeApplication(w, '監査用');
  const account = await makeAccount(w, application.id);
  const folder = await expectRequest(201, `/mail/applications/${application.id}/folders`, {
    method: 'POST', token: w.adminToken, body: { name: '監査フォルダ' },
  });
  await expectRequest(200, `/mail/applications/${application.id}/folders/${folder.id}`, {
    method: 'PUT', token: w.adminToken, body: { name: '監査フォルダ改' },
  });
  await expectRequest(200, `/mail/applications/${application.id}/folders/${folder.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
  const ruleBody = (value) => ({
    conditions: { match: 'all', clauses: [{ field: 'subject', op: 'contains', value }] },
    actions: {}, enabled: true,
  });
  const rule = await expectRequest(201, `/mail/applications/${application.id}/sort-rules`, {
    method: 'POST', token: w.adminToken, body: ruleBody('x'),
  });
  await expectRequest(200, `/mail/applications/${application.id}/sort-rules/${rule.id}`, {
    method: 'PUT', token: w.adminToken, body: ruleBody('y'),
  });
  await expectRequest(200, `/mail/applications/${application.id}/sort-rules/${rule.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
  const app = await createApp(w.adminToken, 'audit-target');
  const subject = await addField(w.adminToken, app.id, 'subject', 'text');
  await publish(w.adminToken, app.id);
  const configBody = {
    targets: [{ appId: app.id, fieldMapping: [{ source: 'subject', targetFieldId: subject.fieldId }] }],
    conditions: { groups: [{ match: 'all', clauses: [{ field: 'subject', op: 'contains', value: 'Hello' }] }] },
    enabled: true,
  };
  const config = await expectRequest(201, `/mail/applications/${application.id}/transfer-configs`, {
    method: 'POST', token: w.adminToken, body: configBody,
  });
  await expectRequest(200, `/mail/applications/${application.id}/transfer-configs/${config.id}`, {
    method: 'PUT', token: w.adminToken, body: { ...configBody, enabled: false },
  });
  await expectRequest(200, `/mail/applications/${application.id}/transfer-configs/${config.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
  const draft = await expectRequest(201, `/mail/applications/${application.id}/drafts`, {
    method: 'POST', token: w.adminToken,
    body: { accountId: account.id, to: [{ address: 'a@example.test' }], subject: 'audit draft', bodyText: 'body' },
  });
  // A draft update replaces the row, so the update answers the new id.
  const updatedDraft = await expectRequest(200, `/mail/applications/${application.id}/drafts/${draft.id}`, {
    method: 'PUT', token: w.adminToken,
    body: { accountId: account.id, to: [{ address: 'a@example.test' }], subject: 'audit draft 2', bodyText: 'body2' },
  });
  await expectRequest(200, `/mail/applications/${application.id}/drafts/${updatedDraft.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
  const granted = await grant(w, application.id, member.userId, 1);
  await expectRequest(200, `/mail/applications/${application.id}/grants/${granted.id}`, {
    method: 'DELETE', token: w.adminToken,
  });
  // Thread-side: pull the stub mail in, then view / export / restore.
  await runWorkerUntil(async () => {
    const rows = await sql('SELECT count(*)::int AS n FROM mail_messages WHERE tenant_id = $1 AND account_id = $2',
      [admin.tenantId, account.id]);
    return rows[0].n >= 4;
  }, 'audit tenant pull');
  const folders = await foldersOf(w, application.id);
  const inbox = folders.find((entry) => entry.systemKey === 'inbox');
  const { threads } = await expectRequest(200,
    `/mail/applications/${application.id}/threads?folderId=${inbox.id}`, { token: w.adminToken });
  assert.ok(threads.length >= 1);
  const thread = threads[0];
  await expectRequest(200, `/mail/applications/${application.id}/threads/${thread.id}`, { token: w.adminToken });
  const exported = await fetch(`${process.env.TEST_API_URL}/mail/applications/${application.id}/export.csv`, {
    headers: { Authorization: `Bearer ${w.adminToken}`, 'x-forwarded-for': '127.0.0.1' },
  });
  assert.equal(exported.status, 200);
  assert.ok((await exported.text()).startsWith('subject,'), 'CSV export streams');
  await expectRequest(201, `/mail/applications/${application.id}/threads/trash`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [thread.id] },
  });
  await expectRequest(201, `/mail/applications/${application.id}/threads/restore`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [thread.id] },
  });
  const audits = await sql(
    "SELECT DISTINCT action FROM tenant_audit_events WHERE tenant_id = $1 AND action LIKE 'mail.%'",
    [admin.tenantId]);
  const actions = new Set(audits.map((row) => row.action));
  for (const expected of [
    'mail.folder.created', 'mail.folder.renamed', 'mail.folder.deleted',
    'mail.sort_rule.created', 'mail.sort_rule.updated', 'mail.sort_rule.deleted',
    'mail.transfer_config.created', 'mail.transfer_config.updated', 'mail.transfer_config.deleted',
    'mail.draft.created', 'mail.draft.updated', 'mail.draft.deleted',
    'mail.grant.deleted', 'mail.thread.viewed', 'mail.thread.exported', 'mail.thread.restored',
  ]) {
    assert.ok(actions.has(expected), `audit action present: ${expected}`);
  }
});

test('J4 rework: worker-side audit, purge audit, new-arrival notices (P2-6/P2-9)', async () => {
  const shared = await buildWorld();
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const member = await provision({ tenantId: admin.tenantId });
  const w = { ...shared, admin, adminToken: await login(admin) };
  await openGate(w);
  const application = await makeApplication(w, '通知用');
  await grant(w, application.id, member.userId, 1);
  await expectRequest(201, `/mail/applications/${application.id}/sort-rules`, {
    method: 'POST', token: w.adminToken,
    body: {
      conditions: { match: 'all', clauses: [{ field: 'from', op: 'contains', value: 'boss@example.test' }] },
      actions: { status: 'in_progress' }, enabled: true,
    },
  });
  const app = await createApp(w.adminToken, 'notify-target');
  const subject = await addField(w.adminToken, app.id, 'subject', 'text');
  await publish(w.adminToken, app.id);
  await expectRequest(201, `/mail/applications/${application.id}/transfer-configs`, {
    method: 'POST', token: w.adminToken,
    body: {
      targets: [{ appId: app.id, fieldMapping: [{ source: 'subject', targetFieldId: subject.fieldId }] }],
      conditions: { groups: [{ match: 'all', clauses: [{ field: 'subject', op: 'contains', value: 'Hello' }] }] },
      enabled: true,
    },
  });
  const account = await makeAccount(w, application.id);
  await runWorkerUntil(async () => {
    const rows = await sql('SELECT count(*)::int AS n FROM mail_messages WHERE tenant_id = $1 AND account_id = $2',
      [admin.tenantId, account.id]);
    return rows[0].n >= 4;
  }, 'notify tenant pull');
  const audits = await sql(
    "SELECT DISTINCT action FROM tenant_audit_events WHERE tenant_id = $1 AND action LIKE 'mail.%'",
    [admin.tenantId]);
  const actions = new Set(audits.map((row) => row.action));
  assert.ok(actions.has('mail.sort.applied'), 'automatic sort execution audited');
  assert.ok(actions.has('mail.transfer.executed'), 'automatic transfer execution audited');
  const notices = await sql(
    "SELECT user_id FROM notifications WHERE tenant_id = $1 AND source_type = 'MAIL' AND event_type = 'MAIL_NEW_MAIL'",
    [admin.tenantId]);
  assert.ok(notices.some((row) => row.user_id === admin.userId), 'admin notified of new mail');
  assert.ok(notices.some((row) => row.user_id === member.userId), 'viewing member notified of new mail');
  // Purge: trash a thread, age it past retention, and let the worker
  // remove it -- the purge itself lands in the audit trail.
  const folders = await foldersOf(w, application.id);
  const inbox = folders.find((entry) => entry.systemKey === 'inbox');
  const { threads } = await expectRequest(200,
    `/mail/applications/${application.id}/threads?folderId=${inbox.id}`, { token: w.adminToken });
  assert.ok(threads.length >= 1);
  const victim = threads[0];
  await expectRequest(201, `/mail/applications/${application.id}/threads/trash`, {
    method: 'POST', token: w.adminToken, body: { threadIds: [victim.id] },
  });
  await sql("UPDATE mail_threads SET updated_at = now() - interval '40 days' WHERE id = $1", [victim.id]);
  await runWorkerUntil(async () => {
    const res = await request(`/mail/applications/${application.id}/threads/${victim.id}`, { token: w.adminToken });
    return res.status === 404;
  }, 'purge removes the thread');
  const purged = await sql(
    "SELECT count(*)::int AS n FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'mail.thread.purged'",
    [admin.tenantId]);
  assert.ok(purged[0].n >= 1, 'purge audited');
});

test('J4 rework: record mail surface links threads by address value (P2-7)', async () => {
  const w = await buildWorld();
  const app = await createApp(w.adminToken, 'history');
  const email = await addField(w.adminToken, app.id, 'contact', 'email');
  await publish(w.adminToken, app.id);
  const record = await expectRequest(201, `/apps/${app.id}/records`, {
    method: 'POST', token: w.adminToken, body: { data: { [email.fieldId]: 'Alice@Example.Test' } },
  });
  const result = await expectRequest(200, `/records/${record.id}/mail?appId=${app.id}`, { token: w.adminToken });
  assert.deepEqual(result.emailAddresses, ['alice@example.test']);
  const thread = result.threads.find((entry) => entry.threadId === w.helloThread.id);
  assert.ok(thread, 'the hello thread is linked through the record address');
  assert.ok(thread.messages.some((message) => message.matched && message.subject === 'Hello'),
    'the touching message is marked');
  assert.ok(thread.messages.some((message) => !message.matched),
    'the thread tree carries the non-touching messages too');
  assert.deepEqual(result.items, []);
});
