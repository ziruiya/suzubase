// J3-P3-1 regression: the global-search attachment LEFT JOIN cast
// split_part(d.doc_key, ":", 2)::uuid was evaluated by the planner on
// record/comment documents (whose doc_key has no uuid second segment),
// failing the whole search with "invalid input syntax for type uuid".
// The cast now sits behind a CASE on source_kind in both query sites
// (matched-documents query and snippets()). This test pins the exact
// data combination that crashed: an app with a text field AND an
// attachment field, a record hit in its field text and in a comment,
// an uploaded file on a sibling record, plus a second application in
// the tenant. Both the session path and the sbg1_ search-token path
// must return 200 with identical result sets.
//
// SF-P3-1 (hygiene batch 2026-12-14): a note on this test's pinning
// power -- it is plan-dependent. The unfixed code fails only when
// the planner evaluates the cast on non-attachment documents; under
// a benign plan the unfixed code passes this test too. The mutation
// evidence (the unfixed code failing under the forced plan) is
// preserved in exceed-evidence/searchfix/mutation-unfixed.log; a
// green run here alone is not proof the guard is load-bearing.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { configureRuntime, createApp, addField, publish, expectRequest, login, provision, request } = require("./support.cjs");

configureRuntime();

function canonical(body) {
  return (body.items || []).map((it) => ({
    recordId: it.recordId,
    appId: it.appId,
    sources: (it.sources || []).map((s) => s.kind).sort(),
  })).sort((a, b) => a.recordId.localeCompare(b.recordId));
}

async function search(token, q) {
  return request("/search/global?q=" + encodeURIComponent(q), { token });
}

test("SEARCHFIX-1 token and session global search survive comment docs beside an attachment field (two apps)", async () => {
  const admin = await provision({ isAdmin: true, canCreateApps: true });
  const token = await login(admin);
  const app = await createApp(token, "sfxapp1");
  const title = await expectRequest(201, "/apps/" + app.id + "/fields", { method: "POST", token,
    body: { name: "title", code: "title", type: "text", searchMode: "name" } });
  const attach = await expectRequest(201, "/apps/" + app.id + "/fields", { method: "POST", token,
    body: { name: "docs", code: "docs", type: "attachment" } });
  await publish(token, app.id);
  const rec = await expectRequest(201, "/apps/" + app.id + "/records", { method: "POST", token,
    body: { data: { [title.fieldId]: "sfx needle record" } } });
  const payload = Buffer.from("%PDF-1.4\nsfx probe\n%%EOF\n");
  const posted = await fetch(new URL(`/apps/${app.id}/files?` + new URLSearchParams({ name: "r.pdf", type: "application/pdf" }), process.env.TEST_API_URL), {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream", "x-forwarded-for": "127.0.0.1" }, body: payload });
  assert.equal(posted.status, 201);
  const file = await posted.json();
  await expectRequest(201, "/apps/" + app.id + "/records", { method: "POST", token,
    body: { data: { [title.fieldId]: "with attachment", [attach.fieldId]: JSON.stringify([file.id]) } } });
  await expectRequest(201, "/apps/" + app.id + "/records/" + rec.id + "/comments", { method: "POST", token,
    body: { parts: [{ kind: "text", text: "sfx needle comment uniqueword" }] } });
  const app2 = await createApp(token, "sfxapp2");
  await addField(token, app2.id, "note", "text");
  await publish(token, app2.id);
  await expectRequest(200, "/search/admin/sync", { method: "POST", token, body: {} });

  const issued = await expectRequest(201, "/search/admin/tokens", { method: "POST", token, body: { label: "searchfix regression" } });

  // Field + comment hit on the same record: the crash combination.
  const sessionHit = await search(token, "sfx needle");
  assert.equal(sessionHit.status, 200, JSON.stringify(sessionHit.body));
  const tokenHit = await search(issued.token, "sfx needle");
  assert.equal(tokenHit.status, 200, JSON.stringify(tokenHit.body));
  assert.deepEqual(canonical(tokenHit.body), canonical(sessionHit.body));
  const hit = canonical(sessionHit.body).find((it) => it.recordId === rec.id);
  assert.ok(hit, "the needle record is returned");
  assert.deepEqual(hit.sources, ["comment", "field"]);

  // Comment-only hit: exercises the snippets() query site on its own.
  const sessionComment = await search(token, "uniqueword");
  assert.equal(sessionComment.status, 200, JSON.stringify(sessionComment.body));
  const tokenComment = await search(issued.token, "uniqueword");
  assert.equal(tokenComment.status, 200, JSON.stringify(tokenComment.body));
  assert.deepEqual(canonical(tokenComment.body), canonical(sessionComment.body));
  assert.ok(canonical(sessionComment.body).some((it) => it.recordId === rec.id && it.sources.includes("comment")));
});
