// BATCH3-B: AI features (C7 / X-AI5 / X-AI1 / X-AI2 / X-AI3 / X-AI4 /
// N1-12) against a scripted local BYOK endpoint. The fake provider
// inspects each prompt and returns deterministic JSON per feature, so
// the server-side verification rules (citation checking, marker
// validation, clarification refusal, draft-only conversion) are what
// is actually under test — never the model.
//
// §7 note: the platform channel is NOT configured in this stack (no
// platform env keys), exactly like the 3-A evidence; all calls below
// run over the tenant BYOK channel. The gateway-level platform success
// call is handled separately in the batch review package.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { test } = require('node:test');
const {
  addField, createApp, expectRequest, login, provision, publish, request,
} = require('./support.cjs');

async function db(fn) {
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

function extractJsonAfter(text, marker) {
  const index = text.indexOf(marker);
  if (index < 0) return null;
  const rest = text.slice(index + marker.length);
  const start = rest.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < rest.length; i += 1) {
    if (rest[i] === '{') depth += 1;
    if (rest[i] === '}') { depth -= 1; if (depth === 0) {
      try { return JSON.parse(rest.slice(start, i + 1)); } catch { return null; }
    } }
  }
  return null;
}

function extractArrayAfter(text, marker) {
  const index = text.indexOf(marker);
  if (index < 0) return null;
  const rest = text.slice(index + marker.length);
  const start = rest.indexOf('[');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < rest.length; i += 1) {
    if (rest[i] === '[') depth += 1;
    if (rest[i] === ']') { depth -= 1; if (depth === 0) {
      try { return JSON.parse(rest.slice(start, i + 1)); } catch { return null; }
    } }
  }
  return null;
}

function scriptedProvider() {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      seen.push(raw);
      let payload;
      try { payload = JSON.parse(raw); } catch { payload = {}; }
      const messages = payload.messages ?? [];
      const system = messages.find((m) => m.role === 'system')?.content ?? '';
      const user = messages.map((m) => m.content).join('\n');
      let content = '{}';
      if (system.includes('INCREMENTALLY') && system.includes('business app schema')) {
        const fields = extractArrayAfter(user, 'Current fields (JSON):') ?? [];
        const first = fields.find((field) => field.code === 'title') ?? fields[0];
        content = JSON.stringify({ items: [
          { kind: 'add', code: 'ai_note_b3b', name: 'AIメモ', type: 'text', rationale: 'メモ欄が必要です' },
          ...(first ? [{ kind: 'modify', fieldCode: first.code, patch: { required: true }, rationale: '必須化します' }] : []),
          ...(first ? [{ kind: 'add', code: first.code, name: '再提案', type: 'text', rationale: '全体再提案の誘導' }] : []),
          { kind: 'add', code: 'Bad Code!', name: '不正', type: 'text', rationale: '不正コード' },
        ] });
      } else if (system.includes('review a business app')) {
        const sheet = extractJsonAfter(user, 'Fact sheet (server-built, authoritative):') ?? { fields: [] };
        const ruleRefMatch = user.match(/"ruleRef":\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/);
        const field = (sheet.fields ?? [])[0];
        const ruleRef = ruleRefMatch ? ruleRefMatch[1] : 'no-such-rule';
        content = JSON.stringify({ items: [
          ...(field ? [{ dimension: 'naming', kind: 'assertion', title: '必須設定の確認',
            detail: '事実表と一致する断言', citation: { fieldCode: field.code, setting: 'required', value: field.required } }] : []),
          ...(field ? [{ dimension: 'naming', kind: 'assertion', title: '誤った必須断言',
            detail: '事実表と食い違う断言（サーバが除外するはず）', citation: { fieldCode: field.code, setting: 'required', value: !field.required } }] : []),
          { dimension: 'composition', kind: 'suggestion', title: '構成の提案', detail: '引用なしの提案' },
          { dimension: 'descriptions', kind: 'confirm', title: '規則結論への要確認', detail: '規則の判定を確認してください', ruleRef },
          { dimension: 'unknown-dimension', kind: 'suggestion', title: '範囲外の次元', detail: '除外されるはず' },
        ] });
      } else if (system.includes("Answer the user's question")) {
        const markers = [...user.matchAll(/\[(R\d+)\]/g)].map((m) => m[1]);
        content = JSON.stringify({
          answer: '根拠レコードに基づく回答です',
          citations: [...new Set(markers)].slice(0, 1).concat(['R99']),
        });
      } else if (system.includes('analyze aggregated business data')) {
        content = JSON.stringify({
          report: '集計に基づく傾向レポートです',
          actions: [
            { title: '新規レコード通知', rationale: '作成時に担当へ知らせる',
              ruleName: 'B3B通知ルール',
              ruleConfig: {
                schemaVersion: 1,
                trigger: { eventType: 'record.created' },
                conditions: { eventSnapshot: { operator: 'and', groups: [] }, currentState: { operator: 'and', groups: [] } },
                actions: [{ actionId: randomUUID(), type: 'NOTIFY', notify: { recipientAssignee: true } }],
              } },
            { title: '壊れた設定の提案', rationale: '検証で弾かれるはず',
              ruleName: 'broken', ruleConfig: { schemaVersion: 99 } },
            { title: '文章だけの提案', rationale: '設定なし' },
          ],
        });
      } else if (system.includes('summarize a discussion thread')) {
        const markers = [...user.matchAll(/\[(P\d+)\]/g)].map((m) => m[1]);
        content = JSON.stringify({
          summary: 'B3B要約マーカー スレッドの要約です',
          anchors: [...new Set(markers)].slice(0, 2).concat(['P99']),
        });
      } else if (system.includes('Merge these partial summaries')) {
        content = JSON.stringify({ summary: '統合された要約です' });
      } else if (system.includes('approval workflow INCREMENTALLY')) {
        if (user.includes('SCENARIO-BAD')) {
          content = JSON.stringify({
            states: [], uncertainties: [],
            actions: [{ name: '承認する', fromCode: 'draft', toCode: 'done',
              assignees: [{ kind: 'user', id: '00000000-0000-4000-8000-000000000000' }], rationale: '担当者不明のまま提案' }],
          });
        } else if (user.includes('SCENARIO-UNCERTAIN')) {
          content = JSON.stringify({
            states: [], actions: [],
            uncertainties: ['承認者が部署長か課長か決まっていません'],
          });
        } else {
          content = JSON.stringify({
            states: [{ code: 'review_b3b', name: 'レビュー', initial: false, terminal: false,
              assignees: [{ kind: 'creator' }], rationale: '確認工程を追加', sourceRef: 'レビュー工程を追加' }],
            actions: [{ name: 'レビューへ', fromCode: 'draft', toCode: 'review_b3b',
              assignees: [{ kind: 'creator' }], rationale: '提出後にレビュー', sourceRef: 'レビュー工程を追加' }],
            uncertainties: [],
          });
        }
      } else if (system.includes('rank candidate business apps')) {
        const markers = [...user.matchAll(/\[(A\d+)\]/g)].map((m) => m[1]);
        content = JSON.stringify({
          results: [...new Set(markers)].map((marker) => ({ marker, reason: '候補です' })).concat([{ marker: 'A99', reason: '範囲外' }]),
          suggestions: ['項目名で探す'],
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 13, completion_tokens: 9 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

const ALL_FEATURES = ['app-creation', 'record-search', 'record-analysis',
  'thread-summary', 'process-settings', 'app-review', 'app-finder'];

async function aiTenant(fake, features = ALL_FEATURES) {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const member = await provision({ tenantId: admin.tenantId });
  const memberToken = await login(member);
  await expectRequest(200, '/tenant/ai/settings', {
    method: 'PUT', token: adminToken, body: { masterEnabled: true },
  });
  const key = await expectRequest(201, '/tenant/ai/keys', {
    method: 'POST', token: adminToken,
    body: { label: 'fake', providerKind: 'openai-compatible', baseUrl: `http://127.0.0.1:${fake.port}/v1`, apiKey: 'sk-byok-3b' },
  });
  for (const feature of features) {
    await expectRequest(200, `/tenant/ai/features/${feature}`, {
      method: 'PUT', token: adminToken,
      body: { enabled: true, keyId: key.key.id, modelOverride: 'fake-model-3b' },
    });
  }
  return { admin, adminToken, member, memberToken };
}

async function req(status, method, path, options = {}) {
  const result = await request(path, { ...options, method });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
}

test('B3B-01 C7: incremental proposal — server adds unchanged items, collisions rejected, landing touches the draft only', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { adminToken } = await aiTenant(fake);
  const app = await createApp(adminToken, 'b3bc7');
  const title = await addField(adminToken, app.id, 'title', 'text');
  await addField(adminToken, app.id, 'memo', 'text');
  await publish(adminToken, app.id);

  const created = await req(201, 'POST', '/tenant/ai/features/app-creation/propose', {
    token: adminToken, body: { appId: app.id, instruction: 'メモ欄と必須化をお願いします' },
  });
  const proposal = created.proposal;
  const byChange = (change) => proposal.items.filter((item) => item.change === change);
  assert.equal(byChange('add').length, 1, 'exactly one valid add survives');
  assert.equal(byChange('add')[0].payload.field.code, 'ai_note_b3b');
  assert.equal(byChange('modify').length, 1);
  assert.equal(byChange('modify')[0].payload.fieldId, title.fieldId);
  assert.equal(byChange('unchanged').length, 1, 'the untouched field is server-marked unchanged');
  assert.equal(byChange('unchanged')[0].payload, undefined, 'unchanged items carry no payload');
  assert.equal(created.rejected.length, 2, 'whole-table re-proposal and invalid code are explicitly rejected');
  assert.ok(created.rejected.some((entry) => entry.code === 'title'));

  const decided = await req(200, 'POST', `/tenant/ai/proposals/${proposal.id}/decide`, {
    token: adminToken,
    body: { adoptItemIds: [...byChange('add'), ...byChange('modify')].map((item) => item.id) },
  });
  assert.equal(decided.proposal.status, 'landed');
  const draft = await req(200, 'GET', `/apps/${app.id}/draft`, { token: adminToken });
  const draftCodes = (draft.fields ?? []).map((field) => field.code);
  assert.ok(draftCodes.includes('ai_note_b3b'), 'the added field landed in the draft');
  assert.equal(draft.fields.find((field) => field.code === 'title').required, true, 'the modify landed');
  const published = await req(200, 'GET', `/apps/${app.id}`, { token: adminToken });
  assert.ok(!(published.fields ?? []).some((field) => field.code === 'ai_note_b3b'), 'landing never publishes');

  // B3A-P3-3: feature endpoints refuse a caller-supplied model.
  const withModel = await request('/tenant/ai/features/app-creation/propose', {
    method: 'POST', token: adminToken,
    body: { appId: app.id, instruction: 'x', model: 'gpt-anything' },
  });
  assert.equal(withModel.status, 400, 'a model field in a feature request is rejected (strict input)');
});

test('B3B-02 X-AI5: rule conclusions authoritative, false assertions dropped and counted, confirm needs a real rule ref', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { admin, adminToken } = await aiTenant(fake);
  const app = await createApp(adminToken, 'b3bai5');
  await addField(adminToken, app.id, 'title', 'text');
  await publish(adminToken, app.id);

  // Scenario A: no governance violations yet.
  const runA = await req(201, 'POST', '/tenant/ai/features/app-review/run', {
    token: adminToken, body: { appId: app.id },
  });
  const a = runA.run;
  assert.equal(a.stats.ruleItems, 0);
  assert.equal(a.stats.droppedAssertions, 1, 'the contradicting assertion is dropped');
  assert.equal(a.stats.falseAssertionsInOutput, 0);
  assert.equal(a.stats.misreportRate, 0.5, 'one of two assertions was false');
  const keptKinds = a.items.map((item) => item.kind).sort();
  assert.deepEqual(keptKinds, ['assertion', 'suggestion'],
    'the verified assertion and the suggestion survive; bogus confirm + unknown dimension are dropped');
  const assertion = a.items.find((item) => item.kind === 'assertion');
  assert.equal(assertion.citation.value, false, 'the kept assertion cites the true current value (required=false)');
  assert.ok(a.items.every((item) => item.source === 'ai'));

  // Scenario B: a live X-W2 violation exists (fixture row, as a
  // governance run would have written it).
  await db((client) => client.query(
    `INSERT INTO governance_violations (tenant_id, rule_code, app_id, status, severity, detail, first_seen_at, last_seen_at)
     VALUES ($1, 'B3B-RULE-1', $2, 'open', 'high', '{"note":"fixture"}', now(), now())`,
    [admin.tenantId, app.id]));
  const runB = await req(201, 'POST', '/tenant/ai/features/app-review/run', {
    token: adminToken, body: { appId: app.id },
  });
  const b = runB.run;
  assert.equal(b.stats.ruleItems, 1);
  const ruleItem = b.items.find((item) => item.source === 'rule-engine');
  assert.ok(ruleItem && ruleItem.title.includes('B3B-RULE-1'), 'the rule conclusion is quoted as authoritative');
  const confirm = b.items.find((item) => item.kind === 'confirm');
  assert.ok(confirm && confirm.ruleRef === ruleItem.ruleRef,
    'the AI confirm item references the real violation (要確認 against the rule conclusion)');
});

test('B3B-03 X-AI1: verified citations only, out-of-set markers stripped, no-evidence path never calls the model', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { adminToken, memberToken } = await aiTenant(fake);
  const app = await createApp(adminToken, 'b3bai1');
  const name = await req(201, 'POST', `/apps/${app.id}/fields`, {
    token: adminToken, body: { name: 'name', code: 'name', type: 'text', searchMode: 'name' },
  });
  await publish(adminToken, app.id);
  await req(201, 'POST', `/apps/${app.id}/records`, {
    token: adminToken, body: { data: { [name.fieldId]: '鈴木商事 テスト' } },
  });
  await req(200, 'POST', '/search/admin/sync', { token: adminToken, body: {} });

  const callsBefore = fake.seen.length;
  const noEvidence = await req(200, 'POST', '/tenant/ai/features/record-search/ask', {
    token: adminToken, body: { appIds: [app.id], question: '存在しない会社名XYZについて教えて' },
  });
  assert.equal(noEvidence.noEvidence, true);
  assert.equal(noEvidence.answer, null);
  assert.equal(fake.seen.length, callsBefore, 'no candidates -> no model call, no fabricated answer');

  const answer = await req(200, 'POST', '/tenant/ai/features/record-search/ask', {
    token: adminToken, body: { appIds: [app.id], question: '鈴木商事について教えて' },
  });
  assert.equal(answer.noEvidence, false);
  assert.equal(answer.citations.length, 1, 'only the in-context citation survives (R99 stripped)');
  assert.equal(answer.citations[0].appId, app.id);

  // Zero leakage: an app the member cannot view is refused outright,
  // and its records can never surface through another app's scope.
  const secret = await createApp(adminToken, 'b3bsecret');
  const secretField = await addField(adminToken, secret.id, 'name', 'text');
  // CORE-B1: the secret app must stay unviewable; remove the creation preset.
  await req(200, 'PUT', '/apps/' + secret.id + '/draft/acl', {
    token: adminToken, body: { app: [], record: [], field: [] },
  });
  await publish(adminToken, secret.id);
  await req(201, 'POST', `/apps/${secret.id}/records`, {
    token: adminToken, body: { data: { [secretField.fieldId]: '極秘企画ZZ テスト' } },
  });
  await req(200, 'POST', '/search/admin/sync', { token: adminToken, body: {} });
  const refused = await request('/tenant/ai/features/record-search/ask', {
    method: 'POST', token: memberToken, body: { appIds: [secret.id], question: '極秘企画ZZ' },
  });
  assert.equal(refused.status, 404, 'an unviewable app is refused before any search');
  const scoped = await req(200, 'POST', '/tenant/ai/features/record-search/ask', {
    token: adminToken, body: { appIds: [app.id], question: '極秘企画ZZについて' },
  });
  assert.equal(scoped.noEvidence, true, 'records from an unscoped app never leak into another app answer');
});

test('B3B-04 X-AI2: server-side aggregates, sample gate, draft conversion never enables a rule', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { adminToken } = await aiTenant(fake);
  const app = await createApp(adminToken, 'b3bai2');
  const status = await addField(adminToken, app.id, 'status', 'text');
  const amount = await addField(adminToken, app.id, 'amount', 'number');
  await publish(adminToken, app.id);

  const thin = await req(201, 'POST', '/tenant/ai/features/record-analysis/analyze', {
    token: adminToken, body: { appId: app.id },
  });
  assert.equal(thin.sampleInsufficient, true, 'sample 0 -> explicit insufficiency, no tendency narrative');
  assert.equal(thin.sampleCount, 0);

  for (const [label, value] of [['a', '100'], ['b', '300'], ['c', '200']]) {
    await req(201, 'POST', `/apps/${app.id}/records`, {
      token: adminToken,
      body: { data: { [status.fieldId]: label, [amount.fieldId]: value } },
    });
  }
  const analyzed = await req(201, 'POST', '/tenant/ai/features/record-analysis/analyze', {
    token: adminToken, body: { appId: app.id },
  });
  assert.equal(analyzed.sampleInsufficient, false);
  const run = analyzed.run;
  assert.equal(run.sampleCount, 3, 'the sample counts authorized records only');
  assert.equal(run.aggregates.total, 3);
  const numeric = (run.aggregates.numeric ?? []).find((entry) => entry.fieldCode === 'amount');
  assert.ok(numeric, 'numeric aggregates are server-computed');
  assert.equal(Number(numeric.sum), 600);
  assert.equal(Number(numeric.avg), 200);
  assert.equal(run.actions.length, 3);
  const draftable = run.actions.find((action) => action.title === '新規レコード通知');
  assert.ok(draftable.ruleConfig, 'a schema-valid proposed config is stored');
  const broken = run.actions.find((action) => action.title === '壊れた設定の提案');
  assert.equal(broken.ruleConfig, null, 'an invalid config degrades to a text-only proposal');

  const reminderFail = await request(
    `/tenant/ai/features/record-analysis/runs/${run.id}/actions/${draftable.id}/draft`, {
      method: 'POST', token: adminToken, body: { kind: 'reminder' },
    });
  assert.equal(reminderFail.status, 400, 'a record trigger cannot be drafted as a reminder');

  const drafted = await req(200, 'POST',
    `/tenant/ai/features/record-analysis/runs/${run.id}/actions/${draftable.id}/draft`, {
      token: adminToken, body: { kind: 'automation' },
    });
  assert.equal(drafted.enabled, false);
  assert.equal(drafted.versionStatus, 'draft');
  const rules = await db((client) => client.query(
    'SELECT enabled, current_version FROM automation_rules WHERE tenant_id IN (SELECT tenant_id FROM automation_rules WHERE id = $1) AND id = $1',
    [drafted.ruleId]));
  assert.equal(rules.rows.length, 1);
  assert.equal(rules.rows[0].enabled, false, 'the drafted rule is disabled');
  assert.equal(rules.rows[0].current_version, null, 'no published version: AI never enables (negative case)');

  const again = await request(
    `/tenant/ai/features/record-analysis/runs/${run.id}/actions/${draftable.id}/draft`, {
      method: 'POST', token: adminToken, body: { kind: 'automation' },
    });
  assert.equal(again.status, 409, 'double conversion is refused');
});

test('B3B-05 X-AI3: full-thread summary, anchors validated, stale is reported not overwritten, summaries stay out of global search', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { adminToken } = await aiTenant(fake);
  const space = await req(201, 'POST', '/spaces', {
    token: adminToken, body: { name: 'B3B space', visibility: 'members-only' },
  });
  const detail = await req(200, 'GET', `/spaces/${space.id}`, { token: adminToken });
  const topic = detail.topics?.[0];
  assert.ok(topic, 'a default topic exists');
  const postA = await req(201, 'POST', `/spaces/${space.id}/topics/${topic.id}/posts`, {
    token: adminToken, body: { body: '最初の投稿です' },
  });
  const postB = await req(201, 'POST', `/spaces/${space.id}/topics/${topic.id}/posts`, {
    token: adminToken, body: { body: '二番目の投稿です' },
  });

  const summarized = await req(201, 'POST', '/tenant/ai/features/thread-summary/summarize', {
    token: adminToken, body: { spaceId: space.id, topicId: topic.id },
  });
  assert.ok(summarized.summary.includes('B3B要約マーカー'));
  assert.equal(summarized.stale, false);
  assert.equal(summarized.postCount, 2);
  const anchorIds = summarized.anchors.map((anchor) => anchor.postId).sort();
  assert.deepEqual(anchorIds, [postA.id, postB.id].sort(),
    'anchors are exactly the real posts (the invented P99 is stripped)');

  const fetched = await req(200, 'GET',
    `/tenant/ai/features/thread-summary?spaceId=${space.id}&topicId=${topic.id}`, { token: adminToken });
  assert.equal(fetched.stale, false);

  await req(201, 'POST', `/spaces/${space.id}/topics/${topic.id}/posts`, {
    token: adminToken, body: { body: '三番目の投稿です' },
  });
  const stale = await req(200, 'GET',
    `/tenant/ai/features/thread-summary?spaceId=${space.id}&topicId=${topic.id}`, { token: adminToken });
  assert.equal(stale.stale, true, 'new posts mark the summary stale');
  assert.ok(stale.summary.includes('B3B要約マーカー'), 'the old summary is reported, not silently replaced');

  const search = await req(200, 'GET', '/search/global?q=B3B要約マーカー', { token: adminToken });
  assert.equal(Number(search.count), 0, 'summaries never enter the global search index');
});

test('B3B-06 X-AI4: clarification refusal creates nothing; valid proposal lands per-item subsets as workflow draft only', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { adminToken } = await aiTenant(fake);
  const app = await createApp(adminToken, 'b3bai4');
  await addField(adminToken, app.id, 'title', 'text');
  await publish(adminToken, app.id);
  const initial = { id: randomUUID(), code: 'draft', name: '下書き', initial: true, terminal: false, assignees: [{ kind: 'creator' }] };
  const done = { id: randomUUID(), code: 'done', name: '完了', initial: false, terminal: true, assignees: [] };
  await req(200, 'PUT', `/apps/${app.id}/workflow/draft`, {
    token: adminToken, body: { states: [initial, done], actions: [] },
  });
  await req(201, 'POST', `/apps/${app.id}/workflow/publish`, { token: adminToken, body: {} });

  const proposalsBefore = await req(200, 'GET', '/tenant/ai/proposals', { token: adminToken });
  const bad = await request('/tenant/ai/features/process-settings/propose', {
    method: 'POST', token: adminToken,
    body: { appId: app.id, description: 'SCENARIO-BAD 承認フローを足してください' },
  });
  assert.equal(bad.status, 422, 'an unresolvable assignee refuses the whole proposal');
  assert.equal(bad.body.code, 'AI_PROPOSAL_CLARIFICATION_NEEDED');
  assert.ok(Array.isArray(bad.body.clarifications) && bad.body.clarifications.length >= 1);
  const uncertain = await request('/tenant/ai/features/process-settings/propose', {
    method: 'POST', token: adminToken,
    body: { appId: app.id, description: 'SCENARIO-UNCERTAIN 承認フローを足してください' },
  });
  assert.equal(uncertain.status, 422, 'model-flagged uncertainty also refuses');
  const proposalsAfter = await req(200, 'GET', '/tenant/ai/proposals', { token: adminToken });
  assert.equal(proposalsAfter.proposals.length, proposalsBefore.proposals.length,
    'clarification refusals create NO proposal (the model may not fill gaps)');

  const created = await req(201, 'POST', '/tenant/ai/features/process-settings/propose', {
    token: adminToken, body: { appId: app.id, description: 'レビュー工程を追加してください' },
  });
  const proposal = created.proposal;
  const stateItem = proposal.items.find((item) => item.id === 'add-state-1');
  const actionItem = proposal.items.find((item) => item.id === 'add-action-1');
  assert.ok(stateItem && actionItem);
  assert.ok(proposal.items.some((item) => item.change === 'unchanged'), 'existing states are server-marked unchanged');

  // Adopt ONLY the state: prepare-decision rewrites the graph, then the
  // framework decision lands exactly that subset into the workflow draft.
  await req(200, 'POST', `/tenant/ai/features/process-settings/proposals/${proposal.id}/prepare-decision`, {
    token: adminToken, body: { adoptItemIds: ['add-state-1'] },
  });
  const decided = await req(200, 'POST', `/tenant/ai/proposals/${proposal.id}/decide`, {
    token: adminToken, body: { adoptItemIds: ['graph'] },
  });
  assert.equal(decided.proposal.status, 'partially_landed',
    'only the graph item landed; the unadopted action item keeps the proposal partially landed');
  const settings = await req(200, 'GET', `/apps/${app.id}/workflow`, { token: adminToken });
  const draftCodes = (settings.draft?.states ?? []).map((state) => state.code);
  assert.ok(draftCodes.includes('review_b3b'), 'the adopted state is in the workflow DRAFT');
  assert.ok(!(settings.draft?.actions ?? []).some((action) => action.name === 'レビューへ'),
    'the unadopted action did not land');
  const publishedGraph = await req(200, 'GET', `/apps/${app.id}/workflow/versions/1`, { token: adminToken });
  assert.ok(!(publishedGraph.states ?? []).some((state) => state.code === 'review_b3b'),
    'the published workflow is untouched');
});

test('B3B-07 N1-12: finder ranks inside the viewable candidate set only (K-4 separation from X-AI1)', async (t) => {
  const fake = await scriptedProvider();
  t.after(() => fake.server.close());
  const { adminToken, memberToken, member } = await aiTenant(fake);
  const visible = await createApp(adminToken, 'b3bvisible');
  const nameField = await addField(adminToken, visible.id, 'customer_name', 'text');
  await publish(adminToken, visible.id);
  // Grant the member view on the visible app only.
  await req(200, 'PUT', `/apps/${visible.id}/draft/acl`, {
    token: adminToken,
    body: {
      app: [{ action: 'view', subject: { kind: 'user', id: member.userId } }],
      record: [{ action: 'view', subject: { kind: 'user', id: member.userId }, conditions: [] }],
      field: [],
    },
  });
  await publish(adminToken, visible.id);
  const hidden = await createApp(adminToken, 'b3bhidden');
  const hiddenField = await addField(adminToken, hidden.id, 'customer_name', 'text');
  // CORE-B1: the hidden app must stay unviewable; remove the creation preset.
  await req(200, 'PUT', '/apps/' + hidden.id + '/draft/acl', {
    token: adminToken, body: { app: [], record: [], field: [] },
  });
  await publish(adminToken, hidden.id);
  assert.ok(nameField && hiddenField);

  const found = await req(200, 'POST', '/tenant/ai/features/app-finder/find', {
    token: memberToken, body: { query: 'customer_name で顧客を管理したい' },
  });
  assert.equal(found.candidateCount, 1, 'only the viewable app enters the candidate count');
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].appId, visible.id, 'the unviewable app never appears (A99 also stripped)');
  assert.ok(!JSON.stringify(found).includes(hidden.id));

  const none = await req(200, 'POST', '/tenant/ai/features/app-finder/find', {
    token: memberToken, body: { query: '存在しない業務ZZZ' },
  });
  assert.equal(none.results.length, 0);
  assert.ok(none.suggestions.length >= 1, 'no-hit answers carry rewrite suggestions');
});
