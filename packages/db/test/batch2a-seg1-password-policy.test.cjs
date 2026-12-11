'use strict';
// Batch2-A seg1: X-S3 password policy (new build) + U-15 disable revocation.
// Permanent regression. Every case drives the live API over fetch; direct
// DB access (admin role) is used only to arrange time (backdating
// password_changed_at / the grace window), to re-enable a member (there
// is no product re-enable route) and to read back ground truth.
const assert = require('node:assert/strict');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { describe, it } = require('node:test');
const { configureRuntime, createApp, expectRequest, login, provision, request } = require('./support.cjs');

configureRuntime();

const RECOMMENDED = { minimum: 15, complexity: false, forbidLoginName: true, maxAgeDays: null, history: 5 };

async function adminQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return (await client.query(text, params)).rows; } finally { await client.end(); }
}

async function tenantAdmin() {
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  return { admin, token: await login(admin) };
}

async function rawLogin(email, password) {
  return request('/auth/login', { method: 'POST', body: { email, password } });
}

async function createMember(token, suffix, password, extra = {}) {
  const loginName = (extra.loginName ?? `m${suffix}`).toLowerCase();
  const email = `${loginName}-${randomUUID().slice(0, 8)}@example.test`;
  const body = { email, loginName, displayName: 'Member ' + suffix, password };
  const user = await expectRequest(201, '/tenant/users', { method: 'POST', token, body });
  return { ...user, email, loginName, password };
}

async function putPolicy(token, body, status = 200) {
  return expectRequest(status, '/tenant/password-policy', { method: 'PUT', token, body });
}

async function backdate(tenantId, userId, days) {
  await adminQuery(`UPDATE authentication.login_credentials
    SET password_changed_at = clock_timestamp() - make_interval(days => $3)
    WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId, days]);
}

async function changeOwn(token, currentPassword, newPassword, status = 200) {
  return expectRequest(status, '/auth/password', { method: 'POST', token, body: { currentPassword, newPassword } });
}

const uniquePassword = (prefix = 'pw') => `${prefix}-${randomBytes(9).toString('hex')}`;

// Leave the administrator-set temporary password: log in (restricted,
// must_change) and set the member's own password. Returns the member with
// the new password.
async function ownPassword(member) {
  const restricted = await rawLogin(member.email, member.password);
  assert.equal(restricted.body.passwordChangeRequired, true);
  assert.equal(restricted.body.reason, 'must_change');
  const password = uniquePassword('own');
  await changeOwn(restricted.body.accessToken, member.password, password);
  return { ...member, password };
}

describe('Batch2-A seg1 X-S3 password policy', () => {
  it('XS3-01 new-baseline defaults (15 / complexity off / history 5) apply to a new tenant', async () => {
    const { admin, token } = await tenantAdmin();
    const view = await expectRequest(200, '/tenant/password-policy', { token });
    assert.deepEqual(view.member, RECOMMENDED);
    assert.deepEqual(view.admin, RECOMMENDED);
    assert.equal(view.expiryGraceUntil, null);
    // Column defaults are the new baseline (new tenants inherit them).
    const defaults = await adminQuery(`SELECT column_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tenants'
        AND column_name IN ('password_minimum', 'password_complexity', 'password_history', 'admin_password_minimum',
          'admin_password_complexity', 'admin_password_history', 'password_max_age_days', 'password_forbid_login_name')`);
    const byName = Object.fromEntries(defaults.map((row) => [row.column_name, row.column_default]));
    assert.equal(byName.password_minimum, '15');
    assert.equal(byName.password_complexity, 'false');
    assert.equal(byName.password_history, '5');
    assert.equal(byName.admin_password_minimum, '15');
    assert.equal(byName.admin_password_complexity, 'false');
    assert.equal(byName.admin_password_history, '5');
    assert.equal(byName.password_max_age_days, null);
    assert.equal(byName.password_forbid_login_name, 'true');
    // Behavioural: 14 characters rejected, 15 lowercase-only characters
    // accepted (complexity is off by default).
    const short = await request('/tenant/users', { method: 'POST', token, body: {
      email: `short-${randomUUID().slice(0, 8)}@example.test`, loginName: 'shortpw', displayName: 'S', password: 'abcdefghijklmn' } });
    assert.equal(short.status, 400, JSON.stringify(short.body));
    assert.deepEqual(short.body.reasons, ['too_short']);
    const ok = await createMember(token, 'plain', 'abcdefghijklmno');
    const session = await rawLogin(ok.email, 'abcdefghijklmno');
    assert.equal(session.status, 200);
    // seg1b: the administrator-set initial password is temporary -> must-change.
    assert.equal(session.body.passwordChangeRequired, true);
    assert.equal(session.body.reason, 'must_change');
    // password_changed_at is real and history holds exactly the first generation.
    const [cred] = await adminQuery(`SELECT password_changed_at, must_change_password,
      (SELECT count(*)::int FROM authentication.password_history h WHERE h.tenant_id = c.tenant_id AND h.user_id = c.user_id) AS generations
      FROM authentication.login_credentials c WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, ok.id]);
    assert.ok(Date.now() - new Date(cred.password_changed_at).getTime() < 60_000);
    assert.equal(cred.must_change_password, true);
    assert.equal(cred.generations, 1);
  });

  it('XS3-02 an administrator policy weaker than the member policy is rejected field by field', async () => {
    const { admin, token } = await tenantAdmin();
    const member = { minimum: 16, complexity: true, forbidLoginName: true, maxAgeDays: 90, history: 6 };
    const strong = { ...member, minimum: 20 };
    const cases = [
      ['minimum', { ...strong, minimum: 15 }],
      ['complexity', { ...strong, complexity: false }],
      ['forbidLoginName', { ...strong, forbidLoginName: false }],
      ['maxAgeDays', { ...strong, maxAgeDays: 120 }],
      ['maxAgeDays', { ...strong, maxAgeDays: null }],
      ['history', { ...strong, history: 5 }],
    ];
    for (const [field, weakAdmin] of cases) {
      const rejected = await putPolicy(token, { member, admin: weakAdmin, previewedExpiredCount: 0 }, 400);
      assert.equal(rejected.code, 'admin_password_policy_weaker');
      assert.deepEqual(rejected.fields, [field]);
      assert.match(rejected.message, new RegExp(field));
    }
    const unchanged = await expectRequest(200, '/tenant/password-policy', { token });
    assert.deepEqual(unchanged.admin, RECOMMENDED, 'a rejected save writes nothing');
    const saved = await putPolicy(token, { member, admin: strong, previewedExpiredCount: 0 });
    assert.deepEqual(saved.member, member);
    assert.deepEqual(saved.admin, strong);
    const [audit] = await adminQuery(`SELECT detail FROM tenant_audit_events
      WHERE tenant_id = $1 AND action = 'tenant.password_policy.update'`, [admin.tenantId]);
    assert.deepEqual(audit.detail.after.admin, strong);
    // Range limits: history 0..24.
    await putPolicy(token, { member: { ...member, history: 25 }, admin: { ...strong, history: 25 } }, 400);
  });

  it('XS3-03 setting a password rejects length, complexity (when on), login name and history reuse individually', async () => {
    const { token } = await tenantAdmin();
    // Login name (case-insensitive), with complexity off.
    const named = await request('/tenant/users', { method: 'POST', token, body: {
      email: `named-${randomUUID().slice(0, 8)}@example.test`, loginName: 'alicewonderland1', displayName: 'A',
      password: 'AliceWonderLand1' } });
    assert.equal(named.status, 400, JSON.stringify(named.body));
    assert.deepEqual(named.body.reasons, ['login_name']);
    // Email as password is the same ban.
    const email = `bobthebuilder-${randomUUID().slice(0, 4)}@example.test`;
    const byEmail = await request('/tenant/users', { method: 'POST', token, body: {
      email, loginName: 'bobbuilder', displayName: 'B', password: email.toUpperCase() } });
    assert.deepEqual(byEmail.body.reasons, ['login_name']);
    // Complexity off: a long single-class password is fine; on: rejected.
    const user = await createMember(token, 'cx', 'onlylowercaseletters');
    await putPolicy(token, { member: { ...RECOMMENDED, complexity: true }, admin: { ...RECOMMENDED, complexity: true } });
    const complex = await request(`/tenant/users/${user.id}/password`, { method: 'PUT', token, body: { password: 'onlylowercaselettersagain' } });
    assert.equal(complex.status, 400);
    assert.deepEqual(complex.body.reasons, ['complexity']);
    // Length.
    const short = await request(`/tenant/users/${user.id}/password`, { method: 'PUT', token, body: { password: 'Sh0rt!Pw' } });
    assert.deepEqual(short.body.reasons, ['too_short']);
    // History: the user's own change back to a previous password.
    const first = 'Complex!Password-0001';
    await expectRequest(200, `/tenant/users/${user.id}/password`, { method: 'PUT', token, body: { password: first } });
    const restricted = await rawLogin(user.email, first);
    assert.equal(restricted.body.passwordChangeRequired, true);
    const second = 'Complex!Password-0002';
    const full = await changeOwn(restricted.body.accessToken, first, second);
    const reused = await request('/auth/password', { method: 'POST', token: full.accessToken,
      body: { currentPassword: second, newPassword: first } });
    assert.equal(reused.status, 400, JSON.stringify(reused.body));
    assert.deepEqual(reused.body.reasons, ['reused']);
    const same = await request('/auth/password', { method: 'POST', token: full.accessToken,
      body: { currentPassword: second, newPassword: second } });
    assert.deepEqual(same.body.reasons, ['same_as_current']);
    // The admin reset path checks the same history.
    const resetReuse = await request(`/tenant/users/${user.id}/password`, { method: 'PUT', token, body: { password: second } });
    assert.deepEqual(resetReuse.body.reasons, ['reused']);
  });

  it('XS3-04 expired password -> restricted session (business refused, auth endpoints allowed) -> change restores a full session', async () => {
    const { admin, token: adminToken } = await tenantAdmin();
    await createApp(adminToken, 'xs3exp');
    // Shortening to 30 days: preview first, then save with the previewed count.
    const proposal = { member: { ...RECOMMENDED, maxAgeDays: 30 }, admin: { ...RECOMMENDED, maxAgeDays: 30 } };
    const preview = await expectRequest(200, '/tenant/password-policy/preview', { method: 'POST', token: adminToken, body: proposal });
    await putPolicy(adminToken, { ...proposal, previewedExpiredCount: preview.expiredTotal });
    // The administrator's own full session, then the password ages out.
    const fullBefore = await login(admin);
    await backdate(admin.tenantId, admin.userId, 31);
    // DB-authoritative: the already-issued full session is now restricted too.
    const stale = await request('/apps', { token: fullBefore });
    assert.equal(stale.status, 403);
    assert.equal(stale.body.code, 'password_change_required');
    const response = await rawLogin(admin.email, admin.password);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.passwordChangeRequired, true);
    assert.equal(response.body.reason, 'expired');
    const restricted = response.body.accessToken;
    // Business / management / credential-minting surfaces: refused.
    for (const [method, path, body] of [
      ['GET', '/apps'], ['GET', '/auth/profile'], ['GET', '/tenant/directory'], ['GET', '/tenant/password-policy'],
      ['POST', '/apps', { code: 'blocked', name: 'Blocked' }], ['GET', '/notifications'], ['GET', '/oauth/grants'],
      ['GET', '/workflow/tasks'],
    ]) {
      const result = await request(path, { method, token: restricted, body });
      assert.equal(result.status, 403, `${method} ${path} ${JSON.stringify(result.body)}`);
      assert.equal(result.body.code, 'password_change_required', `${method} ${path}`);
    }
    // Authentication surfaces: allowed (TOTP status + enrollment).
    assert.deepEqual(await expectRequest(200, '/auth/totp', { token: restricted }), { enabled: false });
    const enrollment = await expectRequest(201, '/auth/totp/enrollment', { method: 'POST', token: restricted, body: { password: admin.password } });
    assert.match(enrollment.secret, /^[A-Z2-7]{32}$/);
    const changed = await changeOwn(restricted, admin.password, uniquePassword('renewed'));
    assert.equal(changed.expiresIn, 3600);
    assert.equal((await request('/apps', { token: changed.accessToken })).status, 200);
    // Every older session died with the change.
    assert.equal((await request('/auth/totp', { token: restricted })).status, 401);
    assert.equal((await request('/apps', { token: fullBefore })).status, 401);
    const [cred] = await adminQuery(`SELECT password_changed_at FROM authentication.login_credentials
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, admin.userId]);
    assert.ok(Date.now() - new Date(cred.password_changed_at).getTime() < 60_000);
    const audits = await adminQuery(`SELECT action, detail FROM tenant_audit_events WHERE tenant_id = $1
      AND action IN ('auth.password_change_required', 'auth.password.changed') ORDER BY created_at`, [admin.tenantId]);
    assert.deepEqual(audits.map((row) => row.action), ['auth.password_change_required', 'auth.password.changed']);
    assert.equal(audits[0].detail.reason, 'expired');
  });

  it('XS3-05 administrator reset marks must-change; login is restricted until the user changes it', async () => {
    const { admin, token } = await tenantAdmin();
    const user = await createMember(token, 'reset', uniquePassword('initial'));
    const temporary = uniquePassword('temporary');
    await expectRequest(200, `/tenant/users/${user.id}/password`, { method: 'PUT', token, body: { password: temporary } });
    const [cred] = await adminQuery(`SELECT must_change_password FROM authentication.login_credentials
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, user.id]);
    assert.equal(cred.must_change_password, true);
    const response = await rawLogin(user.email, temporary);
    assert.equal(response.body.passwordChangeRequired, true);
    assert.equal(response.body.reason, 'must_change');
    const restricted = response.body.accessToken;
    assert.equal((await request('/apps', { token: restricted })).body.code, 'password_change_required');
    // A wrong current password does not leave the restricted state.
    const wrong = await request('/auth/password', { method: 'POST', token: restricted,
      body: { currentPassword: 'not-the-password-1', newPassword: uniquePassword('x') } });
    assert.equal(wrong.status, 401);
    const own = uniquePassword('own');
    const changed = await changeOwn(restricted, temporary, own);
    assert.equal((await request('/apps', { token: changed.accessToken })).status, 200);
    const again = await rawLogin(user.email, own);
    assert.equal(again.body.passwordChangeRequired, undefined, 'the marker is cleared by the change');
    const [after] = await adminQuery(`SELECT must_change_password FROM authentication.login_credentials
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, user.id]);
    assert.equal(after.must_change_password, false);
    const [audit] = await adminQuery(`SELECT detail FROM tenant_audit_events WHERE tenant_id = $1
      AND action = 'tenant.member.password_reset' AND target_id = $2`, [admin.tenantId, user.id]);
    assert.deepEqual(audit.detail, { mustChange: true });
    assert.ok(!JSON.stringify(audit.detail).includes(temporary));
  });

  it('XS3-09 (seg1b) administrator-created initial password marks must-change; first login restricted until the user changes it', async () => {
    const { admin, token } = await tenantAdmin();
    const initial = uniquePassword('initial');
    const user = await createMember(token, 'newbie', initial);
    const [cred] = await adminQuery(`SELECT must_change_password FROM authentication.login_credentials
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, user.id]);
    assert.equal(cred.must_change_password, true, 'the initial password is an administrator-set temporary password');
    const response = await rawLogin(user.email, initial);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.passwordChangeRequired, true);
    assert.equal(response.body.reason, 'must_change');
    const restricted = response.body.accessToken;
    // Business surfaces refused, authentication surfaces allowed.
    for (const path of ['/apps', '/auth/profile', '/notifications']) {
      const result = await request(path, { token: restricted });
      assert.equal(result.status, 403, `${path} ${JSON.stringify(result.body)}`);
      assert.equal(result.body.code, 'password_change_required', path);
    }
    // The SessionGuard lets the authentication surface through for a
    // restricted session; TOTP itself is administrator-only (pre-existing
    // handler rule), so an ordinary member gets that refusal -- never the
    // password_change_required one.
    const totp = await request('/auth/totp', { token: restricted });
    assert.equal(totp.status, 403, JSON.stringify(totp.body));
    assert.notEqual(totp.body.code, 'password_change_required');
    const own = uniquePassword('own');
    const changed = await changeOwn(restricted, initial, own);
    assert.equal((await request('/apps', { token: changed.accessToken })).status, 200);
    assert.equal((await request('/auth/totp', { token: restricted })).status, 401, 'the restricted session died with the change');
    const again = await rawLogin(user.email, own);
    assert.equal(again.body.passwordChangeRequired, undefined, 'the marker is cleared by the change');
    const [after] = await adminQuery(`SELECT must_change_password FROM authentication.login_credentials
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, user.id]);
    assert.equal(after.must_change_password, false);
  });

  it('XS3-06 shortening the validity period: preview counts, preview-gated save, grace window', async () => {
    const { admin, token } = await tenantAdmin();
    const members = [];
    // seg1b: an administrator-created member starts on a must-change
    // temporary password; each member first sets their own password so the
    // only restriction source left in this case is expiry.
    for (const suffix of ['g1', 'g2', 'g3']) members.push(await ownPassword(await createMember(token, suffix, uniquePassword(suffix))));
    await backdate(admin.tenantId, members[0].id, 100);
    await backdate(admin.tenantId, members[1].id, 50);
    await backdate(admin.tenantId, admin.userId, 70);
    const proposal = { member: { ...RECOMMENDED, maxAgeDays: 60 }, admin: { ...RECOMMENDED, maxAgeDays: 60 } };
    const preview = await expectRequest(200, '/tenant/password-policy/preview', { method: 'POST', token, body: proposal });
    assert.deepEqual(preview, { expiredMembers: 1, expiredAdmins: 1, expiredTotal: 2, newlyExpired: 2 });
    // Shortening without a preview, or with a stale count: refused.
    const missing = await putPolicy(token, proposal, 409);
    assert.equal(missing.code, 'password_policy_preview_required');
    assert.equal(missing.expiredTotal, 2);
    await putPolicy(token, { ...proposal, previewedExpiredCount: 1 }, 409);
    const saved = await putPolicy(token, { ...proposal, previewedExpiredCount: 2, graceDays: 7 });
    const graceMs = new Date(saved.expiryGraceUntil).getTime() - Date.now();
    assert.ok(graceMs > 6.9 * 86_400_000 && graceMs <= 7 * 86_400_000, String(saved.expiryGraceUntil));
    // Inside the grace window an expired user is NOT restricted.
    const inGrace = await rawLogin(members[0].email, members[0].password);
    assert.equal(inGrace.status, 200);
    assert.equal(inGrace.body.passwordChangeRequired, undefined);
    assert.equal((await request('/apps', { token: inGrace.body.accessToken })).status, 200);
    // Grace ends -> the same user is restricted; an unexpired user is not.
    await adminQuery(`UPDATE tenants SET password_expiry_grace_until = clock_timestamp() - interval '1 minute' WHERE id = $1`, [admin.tenantId]);
    const afterGrace = await rawLogin(members[0].email, members[0].password);
    assert.equal(afterGrace.body.passwordChangeRequired, true);
    assert.equal(afterGrace.body.reason, 'expired');
    assert.equal((await rawLogin(members[2].email, members[2].password)).body.passwordChangeRequired, undefined);
    // (The administrator's own password is also past 60 days; renew it at
    // the data layer so the remaining policy calls run on a full session.)
    await backdate(admin.tenantId, admin.userId, 0);
    // Lengthening needs no preview, and grace without shortening is refused.
    await putPolicy(token, { member: { ...RECOMMENDED, maxAgeDays: 90 }, admin: { ...RECOMMENDED, maxAgeDays: 90 } });
    const graceOnly = await putPolicy(token, { member: { ...RECOMMENDED, maxAgeDays: 90 }, admin: { ...RECOMMENDED, maxAgeDays: 90 }, graceDays: 3 }, 400);
    assert.equal(graceOnly.code, 'password_policy_grace_without_shortening');
    const [audit] = await adminQuery(`SELECT detail FROM tenant_audit_events WHERE tenant_id = $1
      AND action = 'tenant.password_policy.update' AND (detail->>'shortened')::boolean ORDER BY created_at LIMIT 1`, [admin.tenantId]);
    assert.equal(audit.detail.graceDays, 7);
    assert.equal(audit.detail.expiredAtSave, 2);
  });

  it('XS3-07 history keeps exactly N generations (older ones deleted) and has no query surface', async () => {
    const { admin, token } = await tenantAdmin();
    await putPolicy(token, { member: { ...RECOMMENDED, history: 2 }, admin: { ...RECOMMENDED, history: 2 } });
    const passwords = [uniquePassword('h0')];
    const user = await createMember(token, 'hist', passwords[0]);
    let session = await login({ email: user.email, password: passwords[0] });
    for (let index = 1; index <= 3; index += 1) {
      passwords.push(uniquePassword('h' + index));
      session = (await changeOwn(session, passwords[index - 1], passwords[index])).accessToken;
    }
    const rows = await adminQuery(`SELECT password_hash FROM authentication.password_history
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, user.id]);
    assert.equal(rows.length, 2, 'only the newest N generations are kept');
    assert.ok(rows.every((row) => row.password_hash.startsWith('$2')), 'bcrypt hashes only');
    assert.ok(rows.every((row) => !passwords.some((password) => row.password_hash.includes(password))));
    // Newest two (h3 current, h2) refused; h1 fell out of the window -> allowed.
    const refused = await request('/auth/password', { method: 'POST', token: session, body: { currentPassword: passwords[3], newPassword: passwords[2] } });
    assert.deepEqual(refused.body.reasons, ['reused']);
    await changeOwn(session, passwords[3], passwords[1]);
    // No query surface: the runtime role holds no privilege on the table,
    // and no API path exposes password history.
    const runtime = new Client({ connectionString: process.env.DATABASE_URL });
    await runtime.connect();
    try {
      await runtime.query('BEGIN');
      await runtime.query(`SET LOCAL suzubase.tenant_id = '${admin.tenantId}'`);
      await assert.rejects(runtime.query('SELECT * FROM authentication.password_history'), { code: '42501' });
      await runtime.query('ROLLBACK');
    } finally { await runtime.end(); }
    const openapi = await fetch(new URL('/docs-json', process.env.TEST_API_URL)).then((response) => response.json());
    assert.deepEqual(Object.keys(openapi.paths).filter((path) => /history/i.test(path) && /password|credential/i.test(path)), []);
    // Lowering N to 0 deletes the remaining generations at the next set.
    await putPolicy(token, { member: { ...RECOMMENDED, history: 0 }, admin: { ...RECOMMENDED, history: 0 } });
    await expectRequest(200, `/tenant/users/${user.id}/password`, { method: 'PUT', token, body: { password: uniquePassword('zero') } });
    const none = await adminQuery(`SELECT count(*)::int AS n FROM authentication.password_history
      WHERE tenant_id = $1 AND user_id = $2`, [admin.tenantId, user.id]);
    assert.equal(none[0].n, 0);
  });

  it('XS3-08 legacy /tenant/settings password fields set the member policy and never weaken the admin policy', async () => {
    const { token } = await tenantAdmin();
    await expectRequest(200, '/tenant/settings', { method: 'PUT', token, body: {
      allowAppCreation: true, passwordMinimum: 18, passwordComplexity: true, timeZone: 'UTC' } });
    let view = await expectRequest(200, '/tenant/password-policy', { token });
    assert.equal(view.member.minimum, 18); assert.equal(view.member.complexity, true);
    assert.equal(view.admin.minimum, 18); assert.equal(view.admin.complexity, true);
    await expectRequest(200, '/tenant/settings', { method: 'PUT', token, body: {
      allowAppCreation: true, passwordMinimum: 10, passwordComplexity: false, timeZone: 'UTC' } });
    view = await expectRequest(200, '/tenant/password-policy', { token });
    assert.equal(view.member.minimum, 10); assert.equal(view.member.complexity, false);
    assert.equal(view.admin.minimum, 18, 'admin policy is never lowered by the legacy fields');
    assert.equal(view.admin.complexity, true);
  });
});

// ---- U-15: disable revokes sessions, API tokens and OAuth grants ----

const REDIRECT = 'https://client.example/callback';
const s256 = (verifier) => createHash('sha256').update(verifier, 'ascii').digest('base64url');
const basic = (clientId, secret) => 'Basic ' + Buffer.from(clientId + ':' + secret, 'utf8').toString('base64');

async function oauthTokens(adminToken, memberToken, appId) {
  const client = await expectRequest(201, '/tenant/oauth-clients', { method: 'POST', token: adminToken,
    body: { name: 'U15 client', clientType: 'confidential', redirectUris: [REDIRECT], allowedScopes: ['records:view'] } });
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({ client_id: client.clientId, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: s256(verifier), code_challenge_method: 'S256', scope: 'records:view', app_ids: appId });
  const consent = await expectRequest(200, '/oauth/authorize?' + params, { token: memberToken });
  const decision = await request('/oauth/authorize/decision', { method: 'POST', token: memberToken,
    headers: { 'x-consent-mode': 'json' },
    body: { transactionId: consent.transactionId, csrfToken: consent.csrfToken, approve: true, appIds: [appId] } });
  assert.equal(decision.status, 200, JSON.stringify(decision.body));
  const code = new URL(decision.body.location).searchParams.get('code');
  const tokens = await request('/oauth/token', { method: 'POST', headers: { Authorization: basic(client.clientId, client.clientSecret) },
    body: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier } });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return { client, ...tokens.body };
}

describe('Batch2-A seg1 U-15 disable revocation', () => {
  it('U15-01 disable revokes session, API token and OAuth grant; re-enable does not revive them; audit is written', async () => {
    const { admin, token: adminToken } = await tenantAdmin();
    const member = await provision({ tenantId: admin.tenantId, canCreateApps: true });
    const memberToken = await login(member);
    const app = await createApp(memberToken, 'u15app');
    const recordsPath = `/apps/${app.id}/records`;
    const issued = await expectRequest(201, `/apps/${app.id}/tokens`, { method: 'POST', token: memberToken,
      body: { label: 'U15 integration', actions: ['view'] } });
    const oauth = await oauthTokens(adminToken, memberToken, app.id);
    // All three credentials work before the disable.
    assert.equal((await request(recordsPath, { token: issued.token })).status, 200);
    assert.equal((await request(recordsPath, { token: oauth.access_token })).status, 200);
    assert.equal((await request('/apps', { token: memberToken })).status, 200);

    await expectRequest(201, `/tenant/users/${member.userId}/disable`, { method: 'POST', token: adminToken });
    const [state] = await adminQuery(`SELECT m.disabled_at, m.session_version,
      (SELECT count(*)::int FROM authentication.api_tokens t WHERE t.tenant_id = m.tenant_id AND t.issued_by = m.user_id AND t.revoked_at IS NULL) AS live_tokens,
      (SELECT count(*)::int FROM oauth_grants g WHERE g.tenant_id = m.tenant_id AND g.user_id = m.user_id AND g.status = 'active') AS live_grants,
      (SELECT count(*)::int FROM oauth_tokens o JOIN oauth_grants g ON g.tenant_id = o.tenant_id AND g.id = o.grant_id
        WHERE g.tenant_id = m.tenant_id AND g.user_id = m.user_id AND o.revoked_at IS NULL) AS live_oauth_tokens
      FROM tenant_members m WHERE m.tenant_id = $1 AND m.user_id = $2`, [admin.tenantId, member.userId]);
    assert.ok(state.disabled_at);
    assert.equal(state.session_version, 1, 'sessionVersion bumped by the disable');
    assert.equal(state.live_tokens, 0);
    assert.equal(state.live_grants, 0);
    assert.equal(state.live_oauth_tokens, 0);
    const audits = await adminQuery(`SELECT actor_id, target_id, detail FROM tenant_audit_events
      WHERE tenant_id = $1 AND action = 'tenant.member.disabled'`, [admin.tenantId]);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actor_id, admin.userId);
    assert.equal(audits[0].target_id, member.userId);
    assert.deepEqual(audits[0].detail, { sessionsRevoked: true, revokedApiTokens: 1, revokedOAuthGrants: 1, revokedCertificates: 0 });
    // The audit row is visible through the tenant audit surface.
    const trail = await expectRequest(200, '/tenant/audit-events?action=tenant.member.disabled', { token: adminToken });
    assert.equal(trail.items.length, 1);

    // Re-enable (no product route exists; done at the data layer, which is
    // exactly the "reactivated member" state the gap was about).
    await adminQuery('UPDATE tenant_members SET disabled_at = NULL, status = \'active\' WHERE tenant_id = $1 AND user_id = $2',
      [admin.tenantId, member.userId]);
    assert.equal((await request(recordsPath, { token: issued.token })).status, 401, 'old API token stays dead');
    assert.equal((await request(recordsPath, { token: oauth.access_token })).status, 401, 'old OAuth access token stays dead');
    const refreshed = await request('/oauth/token', { method: 'POST',
      headers: { Authorization: basic(oauth.client.clientId, oauth.client.clientSecret) },
      body: { grant_type: 'refresh_token', refresh_token: oauth.refresh_token } });
    assert.notEqual(refreshed.status, 200, 'old OAuth grant cannot mint new tokens');
    assert.equal((await request('/apps', { token: memberToken })).status, 401, 'old session stays dead (sessionVersion moved)');
    // The re-enabled member can sign in again with a fresh session.
    assert.equal((await request('/apps', { token: await login(member) })).status, 200);
  });
});
