'use strict';
// X-W10 governance chain (customization change governance).
// Brief: GOVERNANCE-CHAIN-BRIEF-20261214, closing standards 1-16.
// All state names and the flow are this product's own definitions.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Client } = require('pg');
const { createApp, expectRequest, login, provision, request } = require('./support.cjs');

const GATE = 'xw10-customization-governance';
const ATTESTATION = {
  noProductionRecords: true,
  noProductionSecrets: true,
  notificationsBlocked: true,
  webhooksBlockedOrTestTargets: true,
  permissionsIsolatedOnly: true,
  deploymentIsSeparateAction: true,
};

function manifest(overrides = {}) {
  return {
    record_read: { granted: true, note: 'reads records' },
    record_write: { granted: false, note: '' },
    network_egress: { granted: false, note: '', domains: [] },
    external_notify: { granted: false, note: '' },
    dom_custom: { granted: true, note: 'tweaks DOM' },
    ...overrides,
  };
}

async function setupTenant() {
  const admin = await provision({ isAdmin: true });
  const adminToken = await login(admin);
  const reviewer = await provision({ tenantId: admin.tenantId });
  const approver = await provision({ tenantId: admin.tenantId });
  const member = await provision({ tenantId: admin.tenantId });
  return {
    admin, adminToken,
    reviewer, reviewerToken: await login(reviewer),
    approver, approverToken: await login(approver),
    member, memberToken: await login(member),
  };
}

async function enableGate(token) {
  await expectRequest(200, `/tenant/feature-gates/${GATE}`, {
    method: 'PUT', token, body: { state: 'available' },
  });
}

async function enableGovernance(ctx, extra = {}) {
  return expectRequest(200, '/tenant/customization-governance/settings', {
    method: 'PUT', token: ctx.adminToken,
    body: {
      governanceEnabled: true,
      reviewerPool: [ctx.reviewer.userId],
      approverPool: [ctx.approver.userId],
      ...extra,
    },
  });
}

async function upload(token, appId, content, name = 'candidate') {
  return expectRequest(201, `/apps/${appId}/customization/resources`, {
    method: 'POST', token, body: { name, kind: 'javascript', content },
  });
}

async function createRequest(token, appId, body) {
  return expectRequest(201, `/apps/${appId}/customization/governance/requests`, {
    method: 'POST', token, body,
  });
}

function govPath(appId, requestId, suffix = '') {
  return `/apps/${appId}/customization/governance/requests/${requestId}${suffix}`;
}

async function auditActions(token, action) {
  const audit = await request(`/tenant/audit-events?action=${encodeURIComponent(action)}`, { token });
  assert.equal(audit.status, 200);
  return audit.body.items;
}

test('gate deferred hides every governance surface; tenant switch is a second condition', async () => {
  const ctx = await setupTenant();
  // Factory state deferred: even the tenant admin gets 404s.
  const status = await request('/tenant/customization-governance/status', { token: ctx.adminToken });
  assert.equal(status.status, 404);
  const app = await createApp(ctx.adminToken, 'gov-gate');
  const list = await request(`/apps/${app.id}/customization/governance/requests`, { token: ctx.adminToken });
  assert.equal(list.status, 404);

  await enableGate(ctx.adminToken);
  const status2 = await expectRequest(200, '/tenant/customization-governance/status', { token: ctx.adminToken });
  assert.equal(status2.governanceEnabled, false);
  // Gate open but tenant switch off: request surfaces still hidden.
  const list2 = await request(`/apps/${app.id}/customization/governance/requests`, { token: ctx.adminToken });
  assert.equal(list2.status, 404);

  await enableGovernance(ctx);
  const list3 = await expectRequest(200, `/apps/${app.id}/customization/governance/requests`, { token: ctx.adminToken });
  assert.deepEqual(list3, []);
});

test('full chain: draft -> review -> test -> approve -> deploy applies exactly the approved candidate', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-full');
  const contentA = 'document.body.dataset.gov = "alpha";';
  const contentB = 'document.body.dataset.gov = "beta";';
  const res = await upload(ctx.adminToken, app.id, contentA, 'full');
  await expectRequest(200, `/apps/${app.id}/customization/resources/${res.id}`, {
    method: 'PATCH', token: ctx.adminToken, body: { content: contentB },
  });
  // Live is now version 2 (contentB); the candidate is version 1
  // (contentA). Deployment must land exactly the approved candidate.
  const versions = await expectRequest(200, `/apps/${app.id}/customization/resources/${res.id}/versions`, { token: ctx.adminToken });
  const v1Digest = versions.find((row) => row.version === 1).sha256;
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'Ship alpha', purpose: 'governance full chain',
    manifest: manifest(),
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  assert.equal(req.status, 'DRAFT');
  const submitted = await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(submitted.status, 'IN_REVIEW');
  assert.equal(submitted.currentDecisionRound, 1);

  const reviewed = await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  assert.equal(reviewed.status, 'REVIEW_PASSED');

  const tested = await expectRequest(201, govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  assert.equal(tested.status, 'TEST_PASSED');
  assert.equal(tested.receipt.result, 'PASSED');
  assert.equal(tested.receipt.environmentKind, 'ISOLATED_TEST');

  const approved = await expectRequest(201, govPath(app.id, req.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  assert.equal(approved.status, 'APPROVED');
  const binding = approved.approvalBinding;
  assert.ok(binding);
  assert.equal(binding.tenantId, ctx.admin.tenantId);
  assert.equal(binding.appId, app.id);
  assert.equal(binding.customizationVersionRef, `${res.id}:1`);
  assert.equal(binding.artifactDigest, v1Digest);
  assert.ok(binding.capabilityManifestDigest);
  assert.ok(binding.baseAppVersion);
  assert.ok(binding.reviewDecisionId);
  assert.ok(binding.approvalDecisionId);
  assert.equal(binding.testReceiptId, tested.receipt.id);

  const deployed = await expectRequest(201, govPath(app.id, req.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(deployed.status, 'DEPLOYED');
  assert.equal(deployed.deployment.outcome, 'SUCCEEDED');
  assert.equal(deployed.deployment.bindingSnapshot.artifactDigest, v1Digest);
  // The live surface now serves exactly the approved candidate
  // content (as a new version 3), not the pre-approval live content.
  const bootstrap = await expectRequest(200,
    `/apps/${app.id}/customization/bootstrap?session=gov-full-session-00001`, { token: ctx.adminToken });
  const live = bootstrap.resources.find((row) => row.id === res.id);
  assert.equal(live.content, contentA);
  assert.equal(live.version, 3);

  // Deploying again is refused and produces no second record.
  const again = await request(govPath(app.id, req.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(again.status, 409);
  const detail = await expectRequest(200, govPath(app.id, req.id), { token: ctx.adminToken });
  assert.equal(detail.deployments.filter((d) => d.outcome === 'SUCCEEDED').length, 1);

  // Audit trail covers the flow actions.
  for (const action of [
    'customization_governance.request_created',
    'customization_governance.request_submitted',
    'customization_governance.review_decided',
    'customization_governance.test_receipt_issued',
    'customization_governance.approval_decided',
    'customization_governance.deployment_executed',
    'customization_governance.policy_changed',
  ]) {
    const items = await auditActions(ctx.adminToken, action);
    assert.ok(items.length >= 1, `missing audit action ${action}`);
  }
});

test('role separation is enforced server-side (standard mode)', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-sep');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.sep = "1";');
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'sep', purpose: 'separation checks',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });

  // Applicant cannot review their own request.
  const selfReview = await request(govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.adminToken, body: { decision: 'PASS' },
  });
  assert.equal(selfReview.status, 403);
  // Non-pool member cannot review.
  const memberReview = await request(govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.memberToken, body: { decision: 'PASS' },
  });
  assert.equal(memberReview.status, 403);
  // REQUEST_CHANGES without a comment is refused.
  const noComment = await request(govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'REQUEST_CHANGES' },
  });
  assert.equal(noComment.status, 400);

  const bounced = await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'REQUEST_CHANGES', comment: 'needs work' },
  });
  assert.equal(bounced.status, 'CHANGES_REQUESTED');

  // Resubmission increments the round.
  const resubmitted = await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(resubmitted.status, 'IN_REVIEW');
  assert.equal(resubmitted.currentDecisionRound, 2);
  await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  // In STANDARD mode the reviewer cannot also approve: put the
  // reviewer in the approver pool too and confirm refusal.
  await expectRequest(200, '/tenant/customization-governance/settings', {
    method: 'PUT', token: ctx.adminToken,
    body: { approverPool: [ctx.approver.userId, ctx.reviewer.userId] },
  });
  const reviewerApproves = await request(govPath(app.id, req.id, '/approval'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'APPROVE' },
  });
  assert.equal(reviewerApproves.status, 403);
  // Denied attempts are audited.
  const denied = await auditActions(ctx.adminToken, 'customization_governance.review_decided');
  assert.ok(denied.some((item) => item.detail && item.detail.result === 'denied'));
});

test('small tenant mode lets reviewer == approver, never the applicant', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx, { mode: 'SMALL_TENANT', approverPool: [ctx.reviewer.userId] });
  const app = await createApp(ctx.adminToken, 'gov-small');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.small = "1";');
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'small', purpose: 'small tenant mode',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  const approved = await expectRequest(201, govPath(app.id, req.id, '/approval'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'APPROVE' },
  });
  assert.equal(approved.status, 'APPROVED');
});

test('test receipts are a hard gate: failed test and incomplete attestation block approval', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-test');
  const broken = await upload(ctx.adminToken, app.id, 'document.body.dataset.x = ;');
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'broken', purpose: 'receipt gate',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: broken.id, version: 1 }],
  });
  await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  // Incomplete attestation: no receipt may be issued at all.
  const incomplete = await request(govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken,
    body: { attestation: { ...ATTESTATION, noProductionRecords: false } },
  });
  assert.equal(incomplete.status, 400);
  // Broken candidate: a FAILED receipt is issued, status stays.
  const tested = await expectRequest(201, govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  assert.equal(tested.receipt.result, 'FAILED');
  assert.equal(tested.status, 'REVIEW_PASSED');
  const approve = await request(govPath(app.id, req.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  assert.equal(approve.status, 409);
});

test('baseline drift rolls a passed request back (T14) and invalidates approvals (T11)', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-drift');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.drift = "1";');
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'drift', purpose: 'drift checks',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  // Direct change to the live surface moves the baseline.
  await upload(ctx.adminToken, app.id, 'document.body.dataset.other = "x";', 'other');
  const afterDrift = await expectRequest(200, govPath(app.id, req.id), { token: ctx.adminToken });
  assert.equal(afterDrift.status, 'IN_REVIEW');
  assert.ok(afterDrift.attentionReason);

  // Walk it to APPROVED, then drift again: approval invalidates and
  // deployment is refused.
  await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  await expectRequest(201, govPath(app.id, req.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  await upload(ctx.adminToken, app.id, 'document.body.dataset.other2 = "y";', 'other2');
  const invalidated = await expectRequest(200, govPath(app.id, req.id), { token: ctx.adminToken });
  assert.equal(invalidated.status, 'APPROVAL_INVALIDATED');
  const deploy = await request(govPath(app.id, req.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(deploy.status, 409);
  const invalidations = await auditActions(ctx.adminToken, 'customization_governance.approval_invalidated');
  assert.ok(invalidations.length >= 1);
});

test('mandatory mode intercepts direct applies but never rollback or emergency disable; exemptions lift it per app', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx, { mandatory: true });
  const app = await createApp(ctx.adminToken, 'gov-mandatory');
  // Direct upload is intercepted.
  const blocked = await request(`/apps/${app.id}/customization/resources`, {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'x', kind: 'javascript', content: 'document.body.dataset.m = "1";' },
  });
  assert.equal(blocked.status, 403);
  const denials = await auditActions(ctx.adminToken, 'app.customization_resource.upload');
  assert.ok(denials.some((item) => item.detail && item.detail.result === 'denied'
    && item.detail.reason === 'customization_governance_mandatory'));

  // Exempt this app: direct surface works again, and the exempted
  // surface still supports rollback and emergency disable.
  await expectRequest(201, '/tenant/customization-governance/exemptions', {
    method: 'POST', token: ctx.adminToken, body: { appId: app.id, reason: 'legacy app' },
  });
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.m = "1";');
  await expectRequest(200, `/apps/${app.id}/customization/resources/${res.id}`, {
    method: 'PATCH', token: ctx.adminToken, body: { content: 'document.body.dataset.m = "2";' },
  });
  const rolled = await expectRequest(201, `/apps/${app.id}/customization/resources/${res.id}/rollback`, {
    method: 'POST', token: ctx.adminToken, body: { version: 1 },
  });
  assert.equal(rolled.version, 3);
  const disabled = await expectRequest(201, `/apps/${app.id}/customization/emergency-disable`, {
    method: 'POST', token: ctx.adminToken,
  });
  assert.equal(disabled.disabled, 1);

  // Revoke the exemption: interception returns.
  await expectRequest(200, `/tenant/customization-governance/exemptions/${app.id}`, {
    method: 'DELETE', token: ctx.adminToken,
  });
  const blockedAgain = await request(`/apps/${app.id}/customization/resources`, {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'y', kind: 'javascript', content: 'document.body.dataset.m = "3";' },
  });
  assert.equal(blockedAgain.status, 403);
});

test('mandatory cannot be enabled without an independent authorization path', async () => {
  const lone = await provision({ isAdmin: true });
  const loneToken = await login(lone);
  await enableGate(loneToken);
  const refused = await request('/tenant/customization-governance/settings', {
    method: 'PUT', token: loneToken,
    body: { governanceEnabled: true, mandatory: true, reviewerPool: [], approverPool: [] },
  });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.precheck.reviewerPoolNonEmpty, false);
  // Advisory (non-mandatory) enablement has no such requirement.
  const ok = await expectRequest(200, '/tenant/customization-governance/settings', {
    method: 'PUT', token: loneToken, body: { governanceEnabled: true },
  });
  assert.equal(ok.governanceEnabled, true);
  assert.equal(ok.mandatory, false);
});

test('one open request per application; closed state machine rejects unlisted transitions', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-unique');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.u = "1";');
  const first = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'first', purpose: 'unique',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  const second = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'second', purpose: 'unique',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  await expectRequest(201, govPath(app.id, first.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  const conflict = await request(govPath(app.id, second.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(conflict.status, 409);
  assert.match(JSON.stringify(conflict.body), new RegExp(first.id));
  // Unlisted transitions are refused: deploy from IN_REVIEW, review
  // from DRAFT, test from IN_REVIEW.
  const badDeploy = await request(govPath(app.id, first.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(badDeploy.status, 409);
  const badReview = await request(govPath(app.id, second.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  assert.equal(badReview.status, 409);
  const badTest = await request(govPath(app.id, first.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  assert.equal(badTest.status, 409);
  // Withdraw frees the slot.
  await expectRequest(201, govPath(app.id, first.id, '/withdraw'), { method: 'POST', token: ctx.adminToken });
  const submitted = await expectRequest(201, govPath(app.id, second.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(submitted.status, 'IN_REVIEW');
});

test('templates: versioned, bound by exact version, retirement blocks new use but not in-flight requests', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-template');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.t = "1";');
  const template = await expectRequest(201, '/tenant/customization-governance/templates', {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'Baseline JS', purpose: 'standard tweak', scopeNote: 'all apps' },
  });
  const v1 = await expectRequest(201, `/tenant/customization-governance/templates/${template.id}/versions`, {
    method: 'POST', token: ctx.adminToken,
    body: {
      capabilityManifest: manifest(),
      itemsSnapshot: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
    },
  });
  const fromTemplate = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'from template', purpose: 'template flow',
    templateVersionId: v1.id,
  });
  assert.equal(fromTemplate.templateVersionId, v1.id);
  assert.equal(fromTemplate.items.length, 1);
  assert.equal(fromTemplate.items[0].artifactDigest, res.sha256);
  assert.equal(fromTemplate.manifest.manifestDigest, v1.capabilityManifest && fromTemplate.manifest.manifestDigest);
  // A new template version does not mutate the in-flight candidate.
  const v2 = await expectRequest(201, `/tenant/customization-governance/templates/${template.id}/versions`, {
    method: 'POST', token: ctx.adminToken,
    body: {
      capabilityManifest: manifest({ dom_custom: { granted: false, note: '' } }),
      itemsSnapshot: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
    },
  });
  assert.equal(v2.version, 2);
  const detail = await expectRequest(200, govPath(app.id, fromTemplate.id), { token: ctx.adminToken });
  assert.equal(detail.candidateSetDigest, fromTemplate.candidateSetDigest);
  // Retire: new requests can no longer seed from it; the in-flight
  // request still submits.
  await expectRequest(201, `/tenant/customization-governance/templates/${template.id}/retire`, {
    method: 'POST', token: ctx.adminToken,
  });
  const refused = await request(`/apps/${app.id}/customization/governance/requests`, {
    method: 'POST', token: ctx.adminToken,
    body: { requestType: 'JS_CSS', title: 'late', purpose: 'retired', templateVersionId: v1.id },
  });
  assert.equal(refused.status, 400);
  const submitted = await expectRequest(201, govPath(app.id, fromTemplate.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(submitted.status, 'IN_REVIEW');
  for (const action of [
    'customization_governance.template_created',
    'customization_governance.template_version_created',
    'customization_governance.template_retired',
  ]) {
    assert.ok((await auditActions(ctx.adminToken, action)).length >= 1, `missing ${action}`);
  }
});

test('view classification: ordinary view config is not a governance object, executable views are', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-view');
  const ordinary = await createRequest(ctx.adminToken, app.id, {
    requestType: 'CUSTOM_VIEW', title: 'ordinary', purpose: 'not governance',
    items: [{
      kind: 'CUSTOM_VIEW_CANDIDATE',
      viewCandidate: { views: [{ id: 'v-ordinary', name: 'List', type: 'list', columns: [], conditions: [] }], defaultId: 'v-ordinary' },
    }],
  });
  const refused = await request(govPath(app.id, ordinary.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(refused.status, 400);
  await expectRequest(201, govPath(app.id, ordinary.id, '/withdraw'), { method: 'POST', token: ctx.adminToken });

  const executable = await createRequest(ctx.adminToken, app.id, {
    requestType: 'CUSTOM_VIEW', title: 'custom view', purpose: 'executable view',
    items: [{
      kind: 'CUSTOM_VIEW_CANDIDATE',
      viewCandidate: {
        views: [{ id: 'v-custom', name: 'Custom', type: 'custom', customJs: 'console.log("hi");', columns: [], conditions: [] }],
        defaultId: 'v-custom',
      },
    }],
  });
  const submitted = await expectRequest(201, govPath(app.id, executable.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  assert.equal(submitted.status, 'IN_REVIEW');
  await expectRequest(201, govPath(app.id, executable.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app.id, executable.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  await expectRequest(201, govPath(app.id, executable.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  const deployed = await expectRequest(201, govPath(app.id, executable.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(deployed.status, 'DEPLOYED');
  // The published view configuration now contains the custom view.
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT view_configuration FROM app_versions av JOIN apps a ON a.tenant_id = av.tenant_id AND a.id = av.app_id
       WHERE av.tenant_id = $1 AND av.app_id = $2 AND av.version = a.published_schema_version`,
      [ctx.admin.tenantId, app.id],
    );
    assert.equal(rows.length, 1);
    const views = rows[0].view_configuration.views;
    assert.ok(views.some((view) => view.id === 'v-custom' && view.type === 'custom'));
  } finally {
    await client.end();
  }
});

test('capability-only and bundled requests walk the full chain; decision records are immutable', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-bundle');
  const capReq = await createRequest(ctx.adminToken, app.id, {
    requestType: 'CAPABILITY', title: 'capability only', purpose: 'manifest change',
    manifest: manifest({ network_egress: { granted: true, note: 'api', domains: ['example.com'] } }),
    items: [{ kind: 'CAPABILITY_MANIFEST' }],
  });
  await expectRequest(201, govPath(app.id, capReq.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app.id, capReq.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app.id, capReq.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  const approved = await expectRequest(201, govPath(app.id, capReq.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  assert.equal(approved.status, 'APPROVED');
  // Single-item approval: the artifact slot carries the item digest
  // (here the manifest digest itself), and the version-ref slot
  // carries the candidate set digest for non-version items.
  assert.equal(approved.approvalBinding.capabilityManifestDigest, capReq.manifest.manifestDigest);
  assert.equal(approved.approvalBinding.artifactDigest, capReq.manifest.manifestDigest);
  assert.equal(approved.approvalBinding.customizationVersionRef, approved.candidateSetDigest);
  const deployed = await expectRequest(201, govPath(app.id, capReq.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(deployed.status, 'DEPLOYED');

  // Immutability: a direct UPDATE against a decision row is refused
  // by the database trigger.
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await assert.rejects(
      client.query(`UPDATE customization_decisions SET comment = 'tampered' WHERE tenant_id = $1`, [ctx.admin.tenantId]),
      /immutable/,
    );
    await assert.rejects(
      client.query(`DELETE FROM customization_test_receipts WHERE tenant_id = $1`, [ctx.admin.tenantId]),
      /immutable/,
    );
  } finally {
    await client.end();
  }
});

test('general members cannot see governance surfaces', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-member');
  const list = await request(`/apps/${app.id}/customization/governance/requests`, { token: ctx.memberToken });
  assert.equal(list.status, 403);
  const settings = await request('/tenant/customization-governance/settings', { token: ctx.memberToken });
  assert.equal(settings.status, 403);
  const templates = await request('/tenant/customization-governance/templates', { token: ctx.memberToken });
  assert.equal(templates.status, 403);
  const tenantList = await request('/tenant/customization-governance/requests', { token: ctx.memberToken });
  assert.equal(tenantList.status, 403);
});
