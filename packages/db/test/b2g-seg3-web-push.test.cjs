// B2-G X-W6: Web Push — subscription management, worker fan-out from
// the notifications table (planner merge point AND a direct insert
// path), RFC 8291 payload encryption round-trip, VAPID JWT validity,
// 404/410 subscription cleanup, retry/backoff, unsubscribe stop.
// The push transport is a fake in-process endpoint; the payload is
// decrypted with an independent receiver-side implementation.
const assert = require('node:assert/strict');
const {
  createDecipheriv, createECDH, createHmac, createVerify, randomBytes, randomUUID,
} = require('node:crypto');
const { test } = require('node:test');
const { Client } = require('pg');
const { configureRuntime, addField, createApp, expectRequest, login, provision, publish } = require('./support.cjs');
const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
const { processPush } = require('../../../apps/api/dist/push-worker.js');
const { generateVapidKeys, vapidKeysFromEnv } = require('../../../apps/api/dist/web-push.js');

configureRuntime();

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

function hmac(key, data) { return createHmac('sha256', key).update(data).digest(); }

// Receiver-side RFC 8291/8188 decryption (independent of the sender
// implementation under test).
function decryptPush(body, uaPrivate, uaPublic, authSecret) {
  const salt = body.subarray(0, 16);
  const idLength = body[20];
  const asPublic = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const shared = ecdh.computeSecret(asPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([
    Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([0x01]),
  ]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([0x01])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([0x01])])).subarray(0, 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final(),
  ]);
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end--;
  assert.equal(plain[end - 1], 0x02, 'final record delimiter');
  return plain.subarray(0, end - 1).toString('utf8');
}

function verifyVapid(authorization, endpoint, serverPublicKey) {
  const match = /^vapid t=([^,]+), k=(\S+)$/.exec(authorization);
  assert.ok(match, 'vapid authorization shape');
  const [, jwt, key] = match;
  assert.equal(key, serverPublicKey);
  const [header, payload, signature] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  assert.equal(claims.aud, new URL(endpoint).origin);
  assert.ok(claims.exp > Math.floor(Date.now() / 1000), 'JWT not expired');
  const publicBytes = Buffer.from(key, 'base64url');
  const verifier = createVerify('SHA256');
  verifier.update(header + '.' + payload);
  const ok = verifier.verify({
    key: {
      kty: 'EC', crv: 'P-256',
      x: publicBytes.subarray(1, 33).toString('base64url'),
      y: publicBytes.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk', dsaEncoding: 'ieee-p1363',
  }, Buffer.from(signature, 'base64url'));
  assert.ok(ok, 'VAPID signature verifies');
}

function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey(),
    privateKey: ecdh.getPrivateKey(),
    auth: randomBytes(16),
  };
}

test('B2G-S3 web push: fan-out from both insert paths, encrypted delivery, cleanup, retry, unsubscribe', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const context = { tenantId: owner.tenantId, userId: owner.userId };

  // The API process in the test stack has no platform VAPID keys:
  // The public-key surface is honest in both configurations: it never
  // serves a key it does not hold. (The configured:true half is covered
  // end-to-end by the browser test, which runs a VAPID-configured API.)
  const keySurface = await expectRequest(200, '/notifications/push/public-key', { token });
  assert.equal(typeof keySurface.configured, 'boolean');
  if (keySurface.configured) assert.equal(typeof keySurface.publicKey, 'string');
  else assert.equal(keySurface.publicKey, null);

  const server = generateVapidKeys();
  const vapidKeys = vapidKeysFromEnv({
    SUZUBASE_WEB_PUSH_VAPID_PUBLIC_KEY: server.publicKey,
    SUZUBASE_WEB_PUSH_VAPID_PRIVATE_KEY: server.privateKey,
    SUZUBASE_WEB_PUSH_SUBJECT: 'mailto:push-probe@example.test',
  });
  assert.ok(vapidKeys);

  const ua = browserKeys();
  const endpoint = 'https://push.example.test/sub/b2g-main';
  const sent = [];
  const deps = {
    vapidKeys, now: () => new Date(), random: () => 0,
    transport: async (target, init) => {
      sent.push({ target, headers: init.headers, body: init.body });
      return { status: 201, retryAfterMs: null };
    },
  };

  const subscribed = await expectRequest(201, '/notifications/push/subscriptions', {
    method: 'POST', token,
    body: {
      endpoint, userAgent: 'b2g-probe',
      keys: { p256dh: ua.publicKey.toString('base64url'), auth: ua.auth.toString('base64url') },
    },
  });
  assert.equal(subscribed.subscription.endpoint, endpoint);
  const invalid = await fetch(new URL('/notifications/push/subscriptions', process.env.TEST_API_URL ?? 'http://api:3000'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'http://insecure.example.test/x', keys: { p256dh: ua.publicKey.toString('base64url'), auth: ua.auth.toString('base64url') } }),
  });
  assert.equal(invalid.status, 400, 'non-https endpoints are refused');

  // Path 1: planner merge point (record event -> notification rule).
  const app = await createApp(token, 'b2g-push');
  const kindField = await addField(token, app.id, 'kind', 'text');
  await publish(token, app.id);
  await expectRequest(200, '/apps/' + app.id + '/notification-rules', {
    method: 'PUT', token,
    body: {
      rules: [{
        id: randomUUID(), enabled: true, trigger: 'created',
        recipients: [{ kind: 'user', id: owner.userId }], conditions: [],
        title: 'Push probe title', body: 'Push probe body',
      }],
    },
  });
  await publish(token, app.id);
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [kindField.fieldId]: 'x' } },
  });
  assert.equal((await deliverNotifications(context, false)).inserted, 1);

  // Path 2: a direct insert site (system notification endpoint).
  const systemSecret = process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET;
  assert.ok(systemSecret);
  await expectRequest(201, '/notifications/system/deliver', {
    method: 'POST', headers: { 'x-suzubase-system-secret': systemSecret },
    body: {
      tenantId: owner.tenantId, sourceEventId: randomUUID(), dedupKey: 'b2g-push:' + randomUUID(),
      eventType: 'BACKUP_FAILED', occurredAt: new Date().toISOString(), targetRole: 'TENANT_ADMIN',
      payload: { operation: 'create', status: 'failed' },
    },
  });

  const first = await processPush(context, deps);
  assert.equal(first.created, 2, 'one delivery per notification from both insert paths');
  assert.equal(first.attempted, 2);
  assert.equal(sent.length, 2);
  const payloads = sent.map((call) => {
    verifyVapid(call.headers.Authorization, call.target, server.publicKey);
    assert.equal(call.headers['Content-Encoding'], 'aes128gcm');
    return JSON.parse(decryptPush(call.body, ua.privateKey, ua.publicKey, ua.auth));
  });
  assert.deepEqual(payloads.map((p) => p.title).sort(), ['Deployment backup failed', 'Push probe title']);
  for (const payload of payloads) assert.match(payload.url, /^\/\#notice=[0-9a-f-]{36}$/);
  await db(async (client) => {
    const { rows } = await client.query(
      "SELECT status, count(*)::int AS n FROM push_deliveries WHERE tenant_id = $1 GROUP BY status", [owner.tenantId]);
    assert.deepEqual(rows, [{ status: 'sent', n: 2 }]);
  });

  // Idempotent scan: nothing new is created or sent twice.
  const again = await processPush(context, deps);
  assert.equal(again.created, 0);
  assert.equal(sent.length, 2);

  // 410: the subscription is deleted at the source and locally.
  const uaGone = browserKeys();
  const goneEndpoint = 'https://push.example.test/sub/b2g-gone';
  await expectRequest(201, '/notifications/push/subscriptions', {
    method: 'POST', token,
    body: { endpoint: goneEndpoint, keys: { p256dh: uaGone.publicKey.toString('base64url'), auth: uaGone.auth.toString('base64url') } },
  });
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [kindField.fieldId]: 'y' } },
  });
  await deliverNotifications(context, false);
  const goneDeps = {
    ...deps,
    transport: async (target, init) => {
      if (target === goneEndpoint) return { status: 410, retryAfterMs: null };
      sent.push({ target, headers: init.headers, body: init.body });
      return { status: 201, retryAfterMs: null };
    },
  };
  await processPush(context, goneDeps);
  await db(async (client) => {
    const { rows } = await client.query(
      'SELECT count(*)::int AS n FROM push_subscriptions WHERE tenant_id = $1 AND endpoint = $2', [owner.tenantId, goneEndpoint]);
    assert.equal(rows[0].n, 0, 'a 410 removes the subscription (deliveries cascade)');
  });

  // Retry: a 500 leaves the delivery pending with backoff; once the
  // endpoint recovers and the due time passes, delivery succeeds.
  const uaRetry = browserKeys();
  const retryEndpoint = 'https://push.example.test/sub/b2g-retry';
  await expectRequest(201, '/notifications/push/subscriptions', {
    method: 'POST', token,
    body: { endpoint: retryEndpoint, keys: { p256dh: uaRetry.publicKey.toString('base64url'), auth: uaRetry.auth.toString('base64url') } },
  });
  // Scope the retry assertions to the NEW notification: a fresh
  // subscription legitimately fans out the unread backlog, so mark the
  // earlier notifications read first (the scan only fans out unread).
  await db((client) => client.query(
    'UPDATE notifications SET read_at = now() WHERE tenant_id = $1 AND user_id = $2 AND read_at IS NULL',
    [owner.tenantId, owner.userId]));
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [kindField.fieldId]: 'z' } },
  });
  await deliverNotifications(context, false);
  let retryCalls = 0;
  const retryDeps = {
    ...deps,
    transport: async (target, init) => {
      if (target !== retryEndpoint) { sent.push({ target, headers: init.headers, body: init.body }); return { status: 201, retryAfterMs: null }; }
      retryCalls++;
      return retryCalls === 1 ? { status: 500, retryAfterMs: null } : { status: 201, retryAfterMs: null };
    },
  };
  await processPush(context, retryDeps);
  assert.equal(retryCalls, 1);
  await db(async (client) => {
    const { rows } = await client.query(
      "SELECT status, attempts FROM push_deliveries d JOIN push_subscriptions s ON s.tenant_id = d.tenant_id AND s.id = d.subscription_id WHERE d.tenant_id = $1 AND s.endpoint = $2",
      [owner.tenantId, retryEndpoint]);
    assert.deepEqual(rows, [{ status: 'pending', attempts: 1 }]);
    await client.query(
      "UPDATE push_deliveries SET next_attempt_at = now() - interval '1 minute' WHERE tenant_id = $1 AND status = 'pending'", [owner.tenantId]);
  });
  await processPush(context, retryDeps);
  assert.equal(retryCalls, 2);
  await db(async (client) => {
    const { rows } = await client.query(
      "SELECT status FROM push_deliveries d JOIN push_subscriptions s ON s.tenant_id = d.tenant_id AND s.id = d.subscription_id WHERE d.tenant_id = $1 AND s.endpoint = $2",
      [owner.tenantId, retryEndpoint]);
    assert.deepEqual(rows, [{ status: 'sent' }]);
  });

  // Unsubscribe: no further fan-out for that endpoint.
  await expectRequest(200, '/notifications/push/subscriptions', {
    method: 'DELETE', token, body: { endpoint: retryEndpoint },
  });
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [kindField.fieldId]: 'w' } },
  });
  await deliverNotifications(context, false);
  const before = await db((client) => client.query(
    'SELECT count(*)::int AS n FROM push_deliveries WHERE tenant_id = $1', [owner.tenantId]));
  const last = await processPush(context, retryDeps);
  assert.equal(last.created, 1, 'only the still-subscribed main endpoint fans out');
  assert.equal(retryCalls, 2, 'the removed subscription receives nothing further');
  const afterCount = await db((client) => client.query(
    'SELECT count(*)::int AS n FROM push_deliveries WHERE tenant_id = $1', [owner.tenantId]));
  assert.equal(afterCount.rows[0].n, before.rows[0].n + 1);
});

test('B2G-P3-3 remainder: a persistently failing endpoint exhausts its attempts into the terminal dead state and is never retried', async () => {
  const owner = await provision({ isAdmin: true });
  const token = await login(owner);
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const server = generateVapidKeys();
  const vapidKeys = vapidKeysFromEnv({
    SUZUBASE_WEB_PUSH_VAPID_PUBLIC_KEY: server.publicKey,
    SUZUBASE_WEB_PUSH_VAPID_PRIVATE_KEY: server.privateKey,
    SUZUBASE_WEB_PUSH_SUBJECT: 'mailto:push-probe@example.test',
  });
  assert.ok(vapidKeys);
  const ua = browserKeys();
  const endpoint = 'https://push.example.test/sub/b2g-fail';
  await expectRequest(201, '/notifications/push/subscriptions', {
    method: 'POST', token,
    body: { endpoint, keys: { p256dh: ua.publicKey.toString('base64url'), auth: ua.auth.toString('base64url') } },
  });
  const systemSecret = process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET;
  assert.ok(systemSecret);
  await expectRequest(201, '/notifications/system/deliver', {
    method: 'POST', headers: { 'x-suzubase-system-secret': systemSecret },
    body: {
      tenantId: owner.tenantId, sourceEventId: randomUUID(), dedupKey: 'b2g-fail:' + randomUUID(),
      eventType: 'BACKUP_FAILED', occurredAt: new Date().toISOString(), targetRole: 'TENANT_ADMIN',
      payload: { operation: 'create', status: 'failed' },
    },
  });
  let calls = 0;
  const deps = {
    vapidKeys, now: () => new Date(), random: () => 0,
    transport: async () => { calls += 1; return { status: 500, retryAfterMs: null }; },
  };
  await processPush(context, deps);
  for (let i = 0; i < 6; i += 1) {
    await db((client) => client.query(
      "UPDATE push_deliveries SET next_attempt_at = now() - interval '1 minute' WHERE tenant_id = $1 AND status = 'pending'",
      [owner.tenantId]));
    await processPush(context, deps);
  }
  // The terminal state of the retry ladder is 'dead' (the status
  // vocabulary has no 'failed'; the B2G review's ".failed path" is
  // this state). WEBHOOK_MAX_ATTEMPTS is 6: the first attempt plus
  // at most 5 retries.
  assert.equal(calls, 6, 'exactly WEBHOOK_MAX_ATTEMPTS attempts before the terminal state');
  await db(async (client) => {
    const { rows } = await client.query(
      'SELECT status, attempts, last_error FROM push_deliveries WHERE tenant_id = $1', [owner.tenantId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'dead');
    assert.equal(rows[0].attempts, 6);
    assert.match(rows[0].last_error, /500/);
  });
  const settled = await processPush(context, deps);
  assert.equal(calls, 6, 'a dead delivery is never attempted again');
  assert.equal(settled.attempted, 0);
});

test('B2G-P3-4: re-subscribing an endpoint under another member transfers it, drops queued deliveries, and audits the transfer', async () => {
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const ownerToken = await login(owner);
  const memberToken = await login(member);
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const server = generateVapidKeys();
  const vapidKeys = vapidKeysFromEnv({
    SUZUBASE_WEB_PUSH_VAPID_PUBLIC_KEY: server.publicKey,
    SUZUBASE_WEB_PUSH_VAPID_PRIVATE_KEY: server.privateKey,
    SUZUBASE_WEB_PUSH_SUBJECT: 'mailto:push-probe@example.test',
  });
  assert.ok(vapidKeys);
  const ua = browserKeys();
  const endpoint = 'https://push.example.test/sub/b2g-transfer';
  const body = {
    endpoint, userAgent: 'b2g-transfer',
    keys: { p256dh: ua.publicKey.toString('base64url'), auth: ua.auth.toString('base64url') },
  };
  const first = await expectRequest(201, '/notifications/push/subscriptions', {
    method: 'POST', token: ownerToken, body,
  });
  // Queue a delivery for the owner: the push service answers 500, so
  // the delivery stays pending (still queued for retry).
  const systemSecret = process.env.SUZUBASE_SYSTEM_NOTIFICATION_SECRET;
  assert.ok(systemSecret);
  await expectRequest(201, '/notifications/system/deliver', {
    method: 'POST', headers: { 'x-suzubase-system-secret': systemSecret },
    body: {
      tenantId: owner.tenantId, sourceEventId: randomUUID(), dedupKey: 'b2g-transfer:' + randomUUID(),
      eventType: 'BACKUP_FAILED', occurredAt: new Date().toISOString(), targetRole: 'TENANT_ADMIN',
      payload: { operation: 'create', status: 'failed' },
    },
  });
  const deps = {
    vapidKeys, now: () => new Date(), random: () => 0,
    transport: async () => ({ status: 500, retryAfterMs: null }),
  };
  await processPush(context, deps);
  await db(async (client) => {
    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM push_deliveries WHERE tenant_id = $1 AND subscription_id = $2 AND status = 'pending'",
      [owner.tenantId, first.subscription.id]);
    assert.equal(rows[0].n, 1, 'premise: one queued delivery for the owner');
  });

  // The member subscribes the SAME browser endpoint.
  const second = await expectRequest(201, '/notifications/push/subscriptions', {
    method: 'POST', token: memberToken, body,
  });
  assert.equal(second.subscription.id, first.subscription.id, 'the endpoint is the identity: same subscription row');
  await db(async (client) => {
    const sub = await client.query(
      'SELECT user_id FROM push_subscriptions WHERE tenant_id = $1 AND id = $2',
      [owner.tenantId, first.subscription.id]);
    assert.equal(sub.rows[0].user_id, member.userId, 'the binding moved to the member');
    const queued = await client.query(
      'SELECT count(*)::int AS n FROM push_deliveries WHERE tenant_id = $1 AND subscription_id = $2',
      [owner.tenantId, first.subscription.id]);
    assert.equal(queued.rows[0].n, 0, "the previous owner's queued deliveries were dropped, not inherited");
    const audit = await client.query(
      "SELECT detail FROM tenant_audit_events WHERE tenant_id = $1 AND action = 'push.subscription.transferred'",
      [owner.tenantId]);
    assert.equal(audit.rows.length, 1, 'the transfer is in the tenant audit trail');
    assert.equal(audit.rows[0].detail.fromUserId, owner.userId);
    assert.equal(audit.rows[0].detail.droppedDeliveries, 1);
  });
});
