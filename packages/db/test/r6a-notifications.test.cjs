const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const { addField, configureRuntime, createApp, expectRequest, login, provision, publish } = require('./support.cjs');

async function sqlQuery(text, params) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, params)).rows;
  } finally {
    await client.end();
  }
}

const notificationsFor = (tenantId, userId) => sqlQuery(
  `SELECT id, title, body, purpose, priority, sources, email_state AS "emailState", merge_key AS "mergeKey"
   FROM notifications WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at, id`, [tenantId, userId]);

const ownerAppAcl = (identity, userFn) => ['view', 'create', 'edit', 'delete', 'import', 'export', 'manage']
  .map((action) => ({ action, subject: userFn(identity) }));
const ownerRecordAcl = (identity, userFn) => ['view', 'edit', 'delete']
  .map((action) => ({ action, subject: userFn(identity), conditions: [] }));

async function makeAutomationRule(token, base, name, config, grant) {
  const saved = await expectRequest(201, base + '/automation/rules', { token, method: 'POST', body: { name, config } });
  const version = saved.version.version;
  await expectRequest(201, `${base}/automation/rules/${saved.rule.id}/grants`, { token, method: 'POST', body: { version, ...grant } });
  const preflight = await expectRequest(201, `${base}/automation/rules/${saved.rule.id}/preflight`, { token, method: 'POST', body: { version } });
  assert.equal(preflight.publishable, true, 'automation rule must be publishable');
  await expectRequest(201, `${base}/automation/rules/${saved.rule.id}/publish`, { token, method: 'POST', body: { version } });
  await expectRequest(201, `${base}/automation/rules/${saved.rule.id}/enable`, { token, method: 'POST', body: { enabled: true } });
  return saved.rule.id;
}

const emptyGroup = { operator: 'and', groups: [] };

test('R6A-1 L8 merge: planner + automation merge per event/purpose, late-source and concurrency gates', async (t) => {
  configureRuntime();
  const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
  const { AutomationService } = require('../../../apps/api/dist/automation.js');
  const { AppSchemaService } = require('../../../apps/api/dist/app-schema.js');
  const { AuthorizationService } = require('../../../apps/api/dist/authorization.js');
  const { FeatureGateService } = require('../../../apps/api/dist/feature-gates.js');
  const { mergeNotification } = require('../../../apps/api/dist/notification-merge.js');
  const { withTenantTransaction } = require('../../../packages/db/dist/index.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const memberToken = await login(member);
  const app = await createApp(token, 'r6a-merge');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: {
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: [],
  } });
  await publish(token, app.id);
  const rules = [
    { id: randomUUID(), enabled: true, trigger: 'created', recipients: [user(member)], conditions: [], title: 'CONDITION', body: 'condition body' },
    { id: randomUUID(), enabled: true, trigger: 'comment-created', recipients: [user(member)], conditions: [], title: 'COMMENT', body: 'comment body' },
  ];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  const grant = { sourceAppId: app.id, readableFieldIds: [], targetAppIds: [], writableFieldIds: [], allowedOperations: ['NOTIFY'] };
  const notifyAction = { actionId: randomUUID(), type: 'NOTIFY', notify: { recipientUserIds: [member.userId], title: 'AUTO', body: 'auto body' } };
  await makeAutomationRule(token, base, 'created-notify', {
    schemaVersion: 1, trigger: { eventType: 'record.created' },
    conditions: { eventSnapshot: emptyGroup, currentState: emptyGroup }, actions: [notifyAction],
  }, grant);

  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const engine = new AutomationService(new AppSchemaService(new AuthorizationService(), new FeatureGateService()), new AuthorizationService());
  const write = (path, body, method = 'POST', status = 201, bearer = token) =>
    expectRequest(status, base + path, { token: bearer, method, ...(body === undefined ? {} : { body }) });

  // Event 1: automation runs FIRST, planner second -- late higher priority
  // must replace the primary content while unread/unsent.
  const first = await write('/records', { data: { [field.fieldId]: 'one' } });
  await engine.processOutbox(context);
  await deliverNotifications(owner, false);
  let rows = await notificationsFor(owner.tenantId, member.userId);
  assert.equal(rows.length, 1, 'one logical notification for the created event');
  assert.equal(rows[0].title, 'CONDITION');
  assert.equal(rows[0].purpose, 'created');
  assert.equal(rows[0].sources.length, 2, 'both sources preserved');
  assert.deepEqual(rows[0].sources.map(({ kind }) => kind).sort(), ['automation', 'condition']);

  // Event 2: planner first, automation second -- same merged outcome.
  const second = await write('/records', { data: { [field.fieldId]: 'two' } });
  await deliverNotifications(owner, false);
  await engine.processOutbox(context);
  rows = await notificationsFor(owner.tenantId, member.userId);
  assert.equal(rows.length, 2);
  const secondRow = rows.find(({ id }) => id !== rows[0].id);
  assert.equal(secondRow.title, 'CONDITION');
  assert.equal(secondRow.sources.length, 2);

  // Different purpose on the same event does NOT merge: a comment that
  // mentions the member yields a comment row AND a mention row.
  await write(`/records/${first.id}/comments`, {
    parts: [{ kind: 'text', text: 'hi ' }, { kind: 'mention', userId: member.userId }],
  });
  await deliverNotifications(owner, false);
  rows = await notificationsFor(owner.tenantId, member.userId);
  const commentRows = rows.filter(({ purpose }) => purpose === 'comment-created');
  const mentionRows = rows.filter(({ purpose }) => purpose === 'mention');
  assert.equal(commentRows.length, 1);
  assert.equal(mentionRows.length, 1);

  // Direct merge-point gates: concurrency, late-after-read, late-after-sent,
  // distinct manual operation identities.
  const direct = (overrides) => withTenantTransaction(context, (tx) => mergeNotification(tx, {
    tenantId: owner.tenantId, userId: member.userId, appId: app.id, recordId: first.id, eventId: null,
    ruleKey: 'rule-x', title: 'X', body: 'x', logicalEvent: 'op:test:1', purpose: 'created',
    priority: 2, sourceKind: 'condition', emailState: 'skipped', ...overrides,
  }));
  await Promise.all(Array.from({ length: 12 }, () => direct({})));
  rows = await notificationsFor(owner.tenantId, member.userId);
  const opRows = rows.filter(({ mergeKey }) => mergeKey?.includes('op:test:1'));
  assert.equal(opRows.length, 1, 'concurrent identical merges collapse to one row');
  assert.equal(opRows[0].sources.length, 1, 'same ruleKey source is not duplicated');

  await direct({ logicalEvent: 'op:test:2' });
  rows = await notificationsFor(owner.tenantId, member.userId);
  assert.equal(rows.filter(({ mergeKey }) => mergeKey?.includes('op:test:')).length, 2,
    'distinct manual operation identities never merge');

  const target = opRows[0];
  await expectRequest(201, `/notifications/${target.id}/read`, { token: memberToken, method: 'POST' });
  await direct({ ruleKey: 'rule-late', title: 'LATE', priority: 3, sourceKind: 'workflow' });
  rows = await notificationsFor(owner.tenantId, member.userId);
  const afterRead = rows.find(({ id }) => id === target.id);
  assert.equal(afterRead.title, 'X', 'late source must not rewrite a read notification');
  assert.equal(afterRead.sources.length, 2, 'late source is still recorded for audit');

  await sqlQuery('UPDATE notifications SET email_state = $1 WHERE id = $2', ['sent', target.id]);
  await direct({ ruleKey: 'rule-later', title: 'LATER', priority: 3, sourceKind: 'workflow', logicalEvent: 'op:test:1' });
  rows = await notificationsFor(owner.tenantId, member.userId);
  const afterSent = rows.find(({ id }) => id === target.id);
  assert.equal(afterSent.title, 'X', 'late source must not rewrite a sent notification');
  assert.equal(afterSent.emailState, 'sent');

  // P1-03: skipped and failed are terminal email dispositions -- a late
  // pending source only appends to sources, never reactivates the row.
  await direct({ logicalEvent: 'op:test:3', emailState: 'skipped', title: 'ORIG3', payload: { templateFieldIds: [] } });
  await direct({ logicalEvent: 'op:test:3', emailState: 'pending', priority: 3, ruleKey: 'rule-late-pending',
    title: 'LATE3', payload: { templateFieldIds: ['zzz'] } });
  rows = await notificationsFor(owner.tenantId, member.userId);
  const skippedRow = rows.find(({ mergeKey }) => mergeKey?.includes('op:test:3'));
  assert.equal(skippedRow.emailState, 'skipped', 'late pending must not reactivate a skipped row');
  assert.equal(skippedRow.title, 'ORIG3', 'P1-03-R1: a skipped row\'s primary content is frozen');
  assert.equal(skippedRow.sources.length, 2, 'late source is still recorded');
  const [skippedPayload] = await sqlQuery('SELECT payload FROM notifications WHERE id = $1', [skippedRow.id]);
  assert.deepEqual(skippedPayload.payload.templateFieldIds, [], 'a skipped row\'s payload is frozen too');
  const failedSeed = await direct({ logicalEvent: 'op:test:4', emailState: 'pending', title: 'ORIG4' });
  await sqlQuery('UPDATE notifications SET email_state = $1 WHERE id = $2', ['failed', failedSeed.id]);
  await direct({ logicalEvent: 'op:test:4', emailState: 'pending', priority: 3, ruleKey: 'rule-late-pending', title: 'LATE4' });
  rows = await notificationsFor(owner.tenantId, member.userId);
  const failedRow = rows.find(({ id }) => id === failedSeed.id);
  assert.equal(failedRow.emailState, 'failed',
    'late pending must not reactivate a failed row past its retry cap');
  assert.equal(failedRow.title, 'ORIG4', 'P1-03-R1: a failed row\'s primary content is frozen');

  // P0-01 (merge side): the payload follows the primary content when a
  // higher-priority source replaces it, and stays when it does not.
  await direct({ logicalEvent: 'op:test:5', title: 'plain', priority: 1, sourceKind: 'automation',
    emailState: 'pending', payload: { templateFieldIds: [], runId: 'r1' } });
  await direct({ logicalEvent: 'op:test:5', title: 'rich', priority: 3, sourceKind: 'workflow',
    ruleKey: 'rule-rich', payload: { templateFieldIds: ['field-1'] } });
  const [payloadRow] = await sqlQuery(
    'SELECT title, payload FROM notifications WHERE merge_key LIKE $1', ['%op:test:5%']);
  assert.equal(payloadRow.title, 'rich');
  assert.deepEqual(payloadRow.payload.templateFieldIds, ['field-1'],
    'payload (template field evidence) must describe the displayed content');
  t.diagnostic(JSON.stringify({ mergedRows: rows.length, sources: afterSent.sources.length }));
});

test('R6A-2 L1: all five app notification triggers fire (create/edit/comment/status/import)', async (t) => {
  configureRuntime();
  const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'r6a-triggers');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: {
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: [],
  } });
  await publish(token, app.id);
  const initial = { id: randomUUID(), code: 'open', name: 'Open', initial: true, terminal: false, assignees: [{ kind: 'creator' }] };
  const done = { id: randomUUID(), code: 'done', name: 'Done', initial: false, terminal: true, assignees: [] };
  const finish = { id: randomUUID(), name: 'Finish', fromStateId: initial.id, toStateId: done.id, assignees: [], conditions: [] };
  await expectRequest(200, base + '/workflow/draft', { token, method: 'PUT', body: { states: [initial, done], actions: [finish] } });
  await expectRequest(201, base + '/workflow/publish', { token, method: 'POST', body: {} });
  await expectRequest(200, base + '/workflow/enabled', { token, method: 'PATCH', body: { enabled: true } });
  const rule = (trigger, extra = {}) => ({
    id: randomUUID(), enabled: true, trigger, recipients: [user(member)], conditions: [],
    title: 'T-' + trigger, body: 'body', ...extra,
  });
  const rules = [
    rule('created'), rule('updated'), rule('comment-created'),
    rule('workflow-action', { actionId: finish.id }),
    rule('workflow-state', { stateCode: 'done' }),
    rule('import'),
  ];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  const write = (path, body, method = 'POST', status = 201, bearer = token) =>
    expectRequest(status, base + path, { token: bearer, method, ...(body === undefined ? {} : { body }) });

  const record = await write('/records', { data: { [field.fieldId]: 'alpha' } });
  await write(`/records/${record.id}`, { revision: record.revision, data: { [field.fieldId]: 'beta' } }, 'PUT', 200);
  await write(`/records/${record.id}/comments`, { parts: [{ kind: 'text', text: 'note' }] });
  const current = await write(`/records/${record.id}`, undefined, 'GET', 200);
  await write(`/records/${record.id}/workflow/actions`, { action_id: finish.id, revision: current.revision });
  await deliverNotifications(owner, false);
  // CSV import completion fires the import trigger exactly once.
  const csv = await write('/csv/preflight', { csv: 'Title\nImported\n', mapping: { Title: field.fieldId } });
  await write(`/csv/${csv.id}/apply`, { offset: 0, size: 50 });
  await write(`/csv/${csv.id}/apply`, { offset: 1, size: 50 });

  const rows = await notificationsFor(owner.tenantId, member.userId);
  const byPurpose = new Map();
  for (const row of rows) byPurpose.set(row.purpose, [...(byPurpose.get(row.purpose) ?? []), row]);
  assert.equal(byPurpose.get('created')?.length, 1, 'created trigger');
  assert.equal(byPurpose.get('updated')?.length, 1, 'updated trigger');
  assert.equal(byPurpose.get('comment-created')?.length, 1, 'comment trigger');
  assert.equal(byPurpose.get('import')?.length, 1, 'import trigger fires once per completed job');
  const workflowRows = byPurpose.get('workflow-action') ?? [];
  assert.equal(workflowRows.length, 1, 'status update merges action+state rules into one row');
  assert.equal(workflowRows[0].sources.length, 2, 'workflow-action and workflow-state sources both recorded');
  t.diagnostic(JSON.stringify({ purposes: [...byPurpose.keys()] }));
});

test('R6A-3 L4: email preferences, tenant kill switch, format, and retry idempotency', async (t) => {
  configureRuntime();
  const { deliverNotifications, deliverNotificationEmail } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const memberToken = await login(member);
  const app = await createApp(token, 'r6a-email');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: {
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: [],
  } });
  await publish(token, app.id);
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'created', recipients: [user(member)], conditions: [], title: 'Hello {{' + field.fieldId + '}}', body: 'Body text' }];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const calls = [];
  let failNext = false;
  const send = async (email, deliveryId, content) => {
    calls.push({ email, deliveryId, content });
    if (failNext) { failNext = false; throw new Error('smtp down'); }
  };
  const drain = async () => { for (let i = 0; i < 10 && await deliverNotificationEmail(context, send); i++); };
  const createAndQueue = async (title) => {
    await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [field.fieldId]: title } } });
    await deliverNotifications(owner, true);
  };
  const states = async () => (await notificationsFor(owner.tenantId, member.userId)).map(({ emailState }) => emailState);

  // Default preferences: sent, subject is the rendered title.
  await createAndQueue('first');
  await drain();
  assert.deepEqual(await states(), ['sent']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content.subject, 'Hello first');
  assert.match(calls[0].content.text, /Body text/);
  assert.equal(calls[0].html, undefined);

  // Retry: a transient failure keeps the row pending with the same
  // delivery id (message id), the retry succeeds -- no duplicate send.
  failNext = true;
  await createAndQueue('second');
  await deliverNotificationEmail(context, send);
  assert.deepEqual(await states(), ['sent', 'pending']);
  // The failure scheduled a backoff; simulate the window passing.
  await sqlQuery('UPDATE notifications SET email_next_at = now() - interval \'1 minute\' WHERE email_state = \'pending\'');
  await drain();
  assert.deepEqual(await states(), ['sent', 'sent']);
  assert.equal(calls.length, 3);
  assert.equal(calls[1].deliveryId, calls[2].deliveryId);

  // Personal switch off: skipped without calling send.
  await expectRequest(200, '/notification-preferences', { token: memberToken, method: 'PUT',
    body: { emailEnabled: false, emailScope: 'all', emailFormat: 'text' } });
  await createAndQueue('third');
  await drain();
  assert.deepEqual(await states(), ['sent', 'sent', 'skipped']);
  assert.equal(calls.length, 3);

  // Scope 'direct': record-created mail is skipped, a mention still sends.
  await expectRequest(200, '/notification-preferences', { token: memberToken, method: 'PUT',
    body: { emailEnabled: true, emailScope: 'direct', emailFormat: 'text' } });
  await createAndQueue('fourth');
  await drain();
  assert.deepEqual(await states(), ['sent', 'sent', 'skipped', 'skipped']);
  const records = await sqlQuery('SELECT id FROM records WHERE tenant_id = $1 ORDER BY record_no DESC LIMIT 1', [owner.tenantId]);
  await expectRequest(201, `${base}/records/${records[0].id}/comments`, { token, method: 'POST', body: {
    parts: [{ kind: 'text', text: 'ping ' }, { kind: 'mention', userId: member.userId }],
  } });
  await deliverNotifications(owner, true);
  await drain();
  assert.equal(calls.length, 4, 'mention is a direct purpose and still sends');

  // HTML format.
  await expectRequest(200, '/notification-preferences', { token: memberToken, method: 'PUT',
    body: { emailEnabled: true, emailScope: 'all', emailFormat: 'html' } });
  await createAndQueue('fifth');
  await drain();
  const htmlCall = calls[calls.length - 1];
  assert.ok(htmlCall.content.html?.includes('<p>Body text</p>'), 'html format produces html body');

  // Tenant-wide kill switch wins over personal preferences.
  await expectRequest(200, '/tenant/settings', { token, method: 'PUT', body: {
    allowAppCreation: true, passwordMinimum: 12, passwordComplexity: true, notificationEmailDisabled: true,
  } });
  const before = calls.length;
  await createAndQueue('sixth');
  await drain();
  assert.equal(calls.length, before, 'tenant kill switch blocks all notification email');
  const finalStates = await states();
  assert.equal(finalStates[finalStates.length - 1], 'skipped');
  t.diagnostic(JSON.stringify({ calls: calls.length, states: finalStates }));
});

test('R6A-4 hardening: planner re-checks recipient authorization at delivery time', async () => {
  configureRuntime();
  const { deliverNotifications } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const app = await createApp(token, 'r6a-authz-filter');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  const aclWithMember = {
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: [],
  };
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: aclWithMember });
  await publish(token, app.id);
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'created', recipients: [user(member)], conditions: [], title: 'N', body: 'b' }];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [field.fieldId]: 'first' } } });
  await deliverNotifications(owner, false);
  assert.equal((await notificationsFor(owner.tenantId, member.userId)).length, 1, 'authorized recipient is notified');

  // Revoke the member's record access in a new published version: the
  // next event must NOT be delivered to them (evaluated at delivery).
  const aclWithoutMember = {
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user)],
    field: [],
  };
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: aclWithoutMember });
  await publish(token, app.id);
  await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [field.fieldId]: 'second' } } });
  await deliverNotifications(owner, false);
  assert.equal((await notificationsFor(owner.tenantId, member.userId)).length, 1,
    'recipient whose record access was revoked receives nothing new');
});

test('R6A-5 P0-01: template field evidence gates list display and email after revocation', async (t) => {
  configureRuntime();
  const { deliverNotifications, deliverNotificationEmail } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const memberToken = await login(member);
  const app = await createApp(token, 'r6a-field-evidence');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'secret', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  const acl = (fieldEntries) => ({
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: fieldEntries,
  });
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: acl([]) });
  await publish(token, app.id);
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'created', recipients: [user(member)], conditions: [],
    title: 'Value: {{' + field.fieldId + '}}', body: 'The value is {{' + field.fieldId + '}}' }];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const calls = [];
  const send = async (email, deliveryId, content) => { calls.push({ email, deliveryId, content }); };
  const drain = async () => { for (let i = 0; i < 10 && await deliverNotificationEmail(context, send); i++); };
  const memberList = async () => (await expectRequest(200, '/notifications', { token: memberToken })).items;

  // Baseline: while the member may view the field, the rendered value is
  // visible in the list and goes out by email.
  await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [field.fieldId]: 'topsecret' } } });
  await deliverNotifications(owner, true);
  let items = await memberList();
  assert.equal(items.length, 1);
  assert.match(items[0].title, /topsecret/);
  await drain();
  assert.equal(calls.length, 1);
  assert.match(calls[0].content.text, /topsecret/);

  // Second notice rendered while access still holds; then the field is
  // revoked for the member in a new published version.
  await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [field.fieldId]: 'secondsecret' } } });
  await deliverNotifications(owner, true);
  const [row2] = await sqlQuery(
    'SELECT id, email_state AS "emailState" FROM notifications WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 1',
    [owner.tenantId, member.userId]);
  assert.equal(row2.emailState, 'pending');
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: acl([
    { fieldId: field.fieldId, action: 'view', subject: user(owner) },
    { fieldId: field.fieldId, action: 'edit', subject: user(owner) },
  ]) });
  await publish(token, app.id);

  items = await memberList();
  const masked = items.find(({ id }) => id === row2.id);
  assert.ok(masked, 'revoked notice still listed in masked form');
  assert.equal(masked.title, 'Notification', 'title must be masked after field revocation');
  assert.equal(masked.body, '', 'body must be masked after field revocation');
  await drain();
  assert.equal(calls.length, 1, 'email must not carry revoked field content');
  const [row2After] = await sqlQuery('SELECT email_state AS "emailState" FROM notifications WHERE id = $1', [row2.id]);
  assert.equal(row2After.emailState, 'skipped');
  t.diagnostic(JSON.stringify({ calls: calls.length, masked: masked.title }));
});

test('R6A-6 P1-01/P1-02: import notice is visible/openable, import-only operator completes, import mail sends', async (t) => {
  configureRuntime();
  const { deliverNotificationEmail } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const importer = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const memberToken = await login(member);
  const importerToken = await login(importer);
  const app = await createApp(token, 'r6a-import-visibility');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'title', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: {
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }, { action: 'import', subject: user(importer) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: [],
  } });
  await publish(token, app.id);
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'import', recipients: [user(member)], conditions: [], title: 'IMPORT-DONE', body: 'Import finished' }];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);

  // The operator holds ONLY the import action (no view): the final batch
  // must still succeed end to end (P1-02).
  const csv = await expectRequest(201, base + '/csv/preflight', { token: importerToken, method: 'POST',
    body: { csv: 'Title\nImported row\n', mapping: { Title: field.fieldId } } });
  await expectRequest(201, `${base}/csv/${csv.id}/apply`, { token: importerToken, method: 'POST', body: { offset: 0, size: 50 } });
  const applied = await expectRequest(201, `${base}/csv/${csv.id}/apply`, { token: importerToken, method: 'POST', body: { offset: 1, size: 50 } });
  assert.equal(applied.imported, 1);

  const rows = await notificationsFor(owner.tenantId, member.userId);
  assert.equal(rows.length, 1, 'recipient notified once');
  assert.equal(rows[0].purpose, 'import');
  assert.equal(rows[0].emailState, 'pending', 'import mail is governed by L4 preferences, not hard-skipped');

  // P1-01: the notice is actually visible in the member's list and opens
  // onto the app.
  const list = await expectRequest(200, '/notifications', { token: memberToken });
  const item = list.items.find(({ id }) => id === rows[0].id);
  assert.ok(item, 'import notification must appear in the notification center');
  assert.equal(item.title, 'IMPORT-DONE');
  const opened = await expectRequest(201, `/notifications/${rows[0].id}/open`, { token: memberToken, method: 'POST' });
  assert.equal(opened.appId, app.id);
  assert.equal(opened.recordId, null);

  // Import mail sends under default preferences.
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const calls = [];
  const send = async (email, deliveryId, content) => { calls.push({ email, deliveryId, content }); };
  for (let i = 0; i < 10 && await deliverNotificationEmail(context, send); i++);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content.subject, 'IMPORT-DONE');
  const [after] = await sqlQuery('SELECT email_state AS "emailState" FROM notifications WHERE id = $1', [rows[0].id]);
  assert.equal(after.emailState, 'sent');
  t.diagnostic(JSON.stringify({ calls: calls.length }));
});

test('R6A-7 P0-01-R1: uppercase template placeholders render, enter evidence, and mask on revocation', async (t) => {
  configureRuntime();
  const { deliverNotifications, deliverNotificationEmail } = require('../../../apps/api/dist/notification-worker.js');
  const owner = await provision({ isAdmin: true });
  const member = await provision({ tenantId: owner.tenantId });
  const token = await login(owner);
  const memberToken = await login(member);
  const app = await createApp(token, 'r6a-uppercase');
  const base = '/apps/' + app.id;
  const field = await addField(token, app.id, 'secret', 'text');
  const user = (identity) => ({ kind: 'user', id: identity.userId });
  const acl = (fieldEntries) => ({
    app: [...ownerAppAcl(owner, user), { action: 'view', subject: user(member) }],
    record: [...ownerRecordAcl(owner, user), { action: 'view', subject: user(member), conditions: [] }],
    field: fieldEntries,
  });
  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: acl([]) });
  await publish(token, app.id);
  const upper = field.fieldId.toUpperCase();
  const rules = [{ id: randomUUID(), enabled: true, trigger: 'created', recipients: [user(member)], conditions: [],
    title: 'Value: {{' + upper + '}}', body: 'The value is {{' + upper + '}}' }];
  await expectRequest(200, base + '/notification-rules', { token, method: 'PUT', body: { rules } });
  await publish(token, app.id);
  const context = { tenantId: owner.tenantId, userId: owner.userId };
  const calls = [];
  const send = async (email, deliveryId, content) => { calls.push({ email, deliveryId, content }); };
  const drain = async () => { for (let i = 0; i < 10 && await deliverNotificationEmail(context, send); i++); };

  await expectRequest(201, base + '/records', { token, method: 'POST', body: { data: { [field.fieldId]: 'casevalue' } } });
  await deliverNotifications(owner, true);
  const items = (await expectRequest(200, '/notifications', { token: memberToken })).items;
  assert.equal(items.length, 1);
  assert.match(items[0].title, /casevalue/, 'uppercase placeholder must render the field value');
  const [stored] = await sqlQuery('SELECT payload FROM notifications WHERE tenant_id = $1 AND user_id = $2',
    [owner.tenantId, member.userId]);
  assert.deepEqual(stored.payload.templateFieldIds, [field.fieldId],
    'evidence must carry the canonical lowercase field id');

  await expectRequest(200, base + '/draft/acl', { token, method: 'PUT', body: acl([
    { fieldId: field.fieldId, action: 'view', subject: user(owner) },
    { fieldId: field.fieldId, action: 'edit', subject: user(owner) },
  ]) });
  await publish(token, app.id);
  const masked = (await expectRequest(200, '/notifications', { token: memberToken })).items;
  assert.equal(masked[0].title, 'Notification', 'uppercase-placeholder content must mask after revocation');
  await drain();
  assert.equal(calls.length, 0, 'email must not carry the revoked field value');
  t.diagnostic(JSON.stringify({ rendered: items[0].title, masked: masked[0].title }));
});
