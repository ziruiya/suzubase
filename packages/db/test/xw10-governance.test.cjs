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

// Closing standard 11 (rework): every one of the 13 registered
// governance audit actions is triggered for real and read back from
// the tenant audit trail with actor, target and timestamp asserted.
async function assertAudit(token, action, { actorId, targetId }) {
  const items = await auditActions(token, action);
  const hit = items.find((item) => item.targetId === targetId);
  assert.ok(hit, `missing audit entry ${action} for target ${targetId}`);
  assert.equal(hit.action, action);
  assert.equal(hit.actorId, actorId, `audit ${action} actor`);
  assert.ok(hit.createdAt && !Number.isNaN(Date.parse(hit.createdAt)),
    `audit ${action} carries a timestamp`);
  return hit;
}

test('audit coverage: all 13 registered governance actions fire and read back', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const tenantId = ctx.admin.tenantId;
  const adminId = ctx.admin.userId;

  // policy_changed: an explicit settings write by the tenant admin.
  await expectRequest(200, '/tenant/customization-governance/settings', {
    method: 'PUT', token: ctx.adminToken,
    body: { reviewerPool: [ctx.reviewer.userId], approverPool: [ctx.approver.userId] },
  });
  await assertAudit(ctx.adminToken, 'customization_governance.policy_changed',
    { actorId: adminId, targetId: tenantId });

  // template_created / template_version_created.
  const app = await createApp(ctx.adminToken, 'gov-audit');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.audit = "1";');
  const template = await expectRequest(201, '/tenant/customization-governance/templates', {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'Audit template', purpose: 'audit coverage', scopeNote: 'all apps' },
  });
  await assertAudit(ctx.adminToken, 'customization_governance.template_created',
    { actorId: adminId, targetId: template.id });
  const version = await expectRequest(201, `/tenant/customization-governance/templates/${template.id}/versions`, {
    method: 'POST', token: ctx.adminToken,
    body: {
      capabilityManifest: manifest(),
      itemsSnapshot: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
    },
  });
  await assertAudit(ctx.adminToken, 'customization_governance.template_version_created',
    { actorId: adminId, targetId: template.id });

  // request_created (seeded from the template version).
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'audit chain', purpose: 'audit coverage',
    templateVersionId: version.id,
  });
  await assertAudit(ctx.adminToken, 'customization_governance.request_created',
    { actorId: adminId, targetId: req.id });

  // request_withdrawn: a second draft, withdrawn from DRAFT.
  const req2 = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'audit withdraw', purpose: 'audit coverage',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  await expectRequest(201, govPath(app.id, req2.id, '/withdraw'), { method: 'POST', token: ctx.adminToken });
  await assertAudit(ctx.adminToken, 'customization_governance.request_withdrawn',
    { actorId: adminId, targetId: req2.id });

  // request_submitted / review_decided / test_receipt_issued /
  // approval_decided / deployment_executed.
  await expectRequest(201, govPath(app.id, req.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await assertAudit(ctx.adminToken, 'customization_governance.request_submitted',
    { actorId: adminId, targetId: req.id });
  await expectRequest(201, govPath(app.id, req.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await assertAudit(ctx.adminToken, 'customization_governance.review_decided',
    { actorId: ctx.reviewer.userId, targetId: req.id });
  await expectRequest(201, govPath(app.id, req.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  await assertAudit(ctx.adminToken, 'customization_governance.test_receipt_issued',
    { actorId: adminId, targetId: req.id });
  await expectRequest(201, govPath(app.id, req.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  await assertAudit(ctx.adminToken, 'customization_governance.approval_decided',
    { actorId: ctx.approver.userId, targetId: req.id });
  await expectRequest(201, govPath(app.id, req.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  await assertAudit(ctx.adminToken, 'customization_governance.deployment_executed',
    { actorId: adminId, targetId: req.id });

  // template_retired (the in-flight request above already deployed;
  // retirement only blocks new seeding).
  await expectRequest(201, `/tenant/customization-governance/templates/${template.id}/retire`, {
    method: 'POST', token: ctx.adminToken,
  });
  await assertAudit(ctx.adminToken, 'customization_governance.template_retired',
    { actorId: adminId, targetId: template.id });

  // approval_invalidated: walk a second request to APPROVED on a
  // second app, then move the baseline with a direct upload; the
  // detail read evaluates drift (T11) and audits the invalidation.
  const app2 = await createApp(ctx.adminToken, 'gov-audit-invalidate');
  const res2 = await upload(ctx.adminToken, app2.id, 'document.body.dataset.audit2 = "1";');
  const req3 = await createRequest(ctx.adminToken, app2.id, {
    requestType: 'JS_CSS', title: 'audit invalidate', purpose: 'audit coverage',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res2.id, version: 1 }],
  });
  await expectRequest(201, govPath(app2.id, req3.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app2.id, req3.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app2.id, req3.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  await expectRequest(201, govPath(app2.id, req3.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  await upload(ctx.adminToken, app2.id, 'document.body.dataset.drift = "x";', 'drift');
  const invalidated = await expectRequest(200, govPath(app2.id, req3.id), { token: ctx.adminToken });
  assert.equal(invalidated.status, 'APPROVAL_INVALIDATED');
  await assertAudit(ctx.adminToken, 'customization_governance.approval_invalidated',
    { actorId: adminId, targetId: req3.id });

  // deployment_failed: a third request reaches APPROVED; the
  // published configuration then changes in a layer the config
  // digest covers but the baseline does not (notification rules of
  // the published app version, written directly at the storage
  // layer to simulate a post-test configuration change). Deployment
  // revalidation must fail on configMatches, audit deployment_failed
  // and invalidate the approval (brief 7-5).
  const app3 = await createApp(ctx.adminToken, 'gov-audit-deployfail');
  const res3 = await upload(ctx.adminToken, app3.id, 'document.body.dataset.audit3 = "1";');
  const req4 = await createRequest(ctx.adminToken, app3.id, {
    requestType: 'JS_CSS', title: 'audit deploy fail', purpose: 'audit coverage',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res3.id, version: 1 }],
  });
  await expectRequest(201, govPath(app3.id, req4.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app3.id, req4.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  await expectRequest(201, govPath(app3.id, req4.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  await expectRequest(201, govPath(app3.id, req4.id, '/approval'), {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  const client = new Client({ connectionString: process.env.ADMIN_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE app_versions SET notification_rules = '[{"id":"gov-tamper","kind":"tampered"}]'::jsonb
       WHERE tenant_id = $1 AND app_id = $2
         AND version = (SELECT published_schema_version FROM apps WHERE tenant_id = $1 AND id = $2)`,
      [tenantId, app3.id],
    );
  } finally {
    await client.end();
  }
  const failed = await expectRequest(201, govPath(app3.id, req4.id, '/deploy'), { method: 'POST', token: ctx.adminToken });
  assert.equal(failed.status, 'APPROVAL_INVALIDATED');
  assert.equal(failed.revalidation.configMatches, false);
  const failure = await assertAudit(ctx.adminToken, 'customization_governance.deployment_failed',
    { actorId: adminId, targetId: req4.id });
  assert.equal(failure.detail.stage, 'revalidation');
});

// Closing standard 13 (rework): the brief section 6 permission matrix
// exercised cell by cell at the API layer (the server is the
// enforcing surface). Positive cells assert the entitled role can
// act; every x cell asserts refusal with the request state intact.
test('permission matrix: role x action cells are enforced at the API layer', async () => {
  const ctx = await setupTenant();
  const admin2 = await provision({ tenantId: ctx.admin.tenantId, isAdmin: true });
  const admin2Token = await login(admin2);
  const outsider = await provision({ isAdmin: true });
  const outsiderToken = await login(outsider);
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-matrix');
  const res = await upload(ctx.adminToken, app.id, 'document.body.dataset.matrix = "1";');
  const req = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'matrix', purpose: 'permission matrix',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }],
  });
  const detail = govPath(app.id, req.id);

  // General member: every governance verb is refused.
  for (const [method, path, body] of [
    ['GET', `/apps/${app.id}/customization/governance/requests`, undefined],
    ['GET', detail, undefined],
    ['POST', `/apps/${app.id}/customization/governance/requests`, { requestType: 'JS_CSS', title: 'x', purpose: 'x' }],
    ['PUT', `${detail}/items`, { items: [] }],
    ['POST', `${detail}/submit`, undefined],
    ['POST', `${detail}/test-runs`, { attestation: ATTESTATION }],
    ['POST', `${detail}/deploy`, undefined],
    ['GET', '/tenant/customization-governance/requests', undefined],
    ['POST', '/tenant/customization-governance/templates', { name: 'x', purpose: 'x', scopeNote: 'x' }],
    ['PUT', '/tenant/customization-governance/settings', { governanceEnabled: true }],
    ['POST', '/tenant/customization-governance/exemptions', { appId: app.id, reason: 'x' }],
  ]) {
    const answer = await request(path, { method, token: ctx.memberToken, body });
    assert.equal(answer.status, 403, `member ${method} ${path} must be 403, got ${answer.status}`);
  }
  // Cross-tenant: the request does not exist for an outsider (404,
  // existence is not disclosed).
  const foreign = await request(detail, { token: outsiderToken });
  assert.equal(foreign.status, 404);

  // Applicant-only actions refuse every other role, including other
  // administrators of the same application.
  const notApplicant = [
    ['PUT', `${detail}/items`, ctx.reviewerToken, { items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: res.id, version: 1 }] }],
    ['POST', `${detail}/submit`, ctx.approverToken, undefined],
    ['POST', `${detail}/withdraw`, admin2Token, undefined],
    ['PUT', `${detail}/manifest`, ctx.reviewerToken, manifest()],
  ];
  for (const [method, path, token, body] of notApplicant) {
    const answer = await request(path, { method, token, body });
    assert.equal(answer.status, 403, `non-applicant ${method} ${path} must be 403, got ${answer.status}`);
  }
  // Governance administration (templates, settings) refuses
  // non-administrator pool members.
  const reviewerSettings = await request('/tenant/customization-governance/settings', {
    method: 'PUT', token: ctx.reviewerToken, body: { governanceEnabled: true },
  });
  assert.equal(reviewerSettings.status, 403);
  const reviewerTemplate = await request('/tenant/customization-governance/templates', {
    method: 'POST', token: ctx.reviewerToken, body: { name: 'x', purpose: 'x', scopeNote: 'x' },
  });
  assert.equal(reviewerTemplate.status, 403);
  // Positive read cells: reviewer, approver and a second application
  // administrator can read the detail and the tenant console list.
  await expectRequest(200, detail, { token: ctx.reviewerToken });
  await expectRequest(200, detail, { token: ctx.approverToken });
  await expectRequest(200, detail, { token: admin2Token });
  await expectRequest(200, '/tenant/customization-governance/requests', { token: admin2Token });

  // Separation cells along the chain.
  await expectRequest(201, `${detail}/submit`, { method: 'POST', token: ctx.adminToken });
  const memberReview = await request(`${detail}/review`, {
    method: 'POST', token: ctx.memberToken, body: { decision: 'PASS' },
  });
  assert.equal(memberReview.status, 403, 'member cannot review');
  const approverReview = await request(`${detail}/review`, {
    method: 'POST', token: ctx.approverToken, body: { decision: 'PASS' },
  });
  assert.equal(approverReview.status, 403, 'approver is not in the reviewer pool');
  const selfReview = await request(`${detail}/review`, {
    method: 'POST', token: ctx.adminToken, body: { decision: 'PASS' },
  });
  assert.equal(selfReview.status, 403, 'applicant cannot review');
  await expectRequest(201, `${detail}/review`, {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  const reviewerTest = await request(`${detail}/test-runs`, {
    method: 'POST', token: ctx.reviewerToken, body: { attestation: ATTESTATION },
  });
  assert.equal(reviewerTest.status, 403, 'only the applicant runs the test');
  await expectRequest(201, `${detail}/test-runs`, {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  const memberApprove = await request(`${detail}/approval`, {
    method: 'POST', token: ctx.memberToken, body: { decision: 'APPROVE' },
  });
  assert.equal(memberApprove.status, 403, 'member cannot approve');
  const selfApprove = await request(`${detail}/approval`, {
    method: 'POST', token: ctx.adminToken, body: { decision: 'APPROVE' },
  });
  assert.equal(selfApprove.status, 403, 'applicant cannot approve');
  const reviewerApprove = await request(`${detail}/approval`, {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'APPROVE' },
  });
  assert.equal(reviewerApprove.status, 403, 'reviewer is not in the approver pool');
  await expectRequest(201, `${detail}/approval`, {
    method: 'POST', token: ctx.approverToken, body: { decision: 'APPROVE' },
  });
  const otherDeploy = await request(`${detail}/deploy`, { method: 'POST', token: admin2Token });
  assert.equal(otherDeploy.status, 403, 'only the applicant deploys');
  const deployed = await expectRequest(201, `${detail}/deploy`, { method: 'POST', token: ctx.adminToken });
  assert.equal(deployed.status, 'DEPLOYED');
});

// Closing standard 6 (rework): the feasible equivalence evidence for
// the isolated test path. The governance test run re-validates the
// candidate with the direct surface's prohibition set plus syntax
// validation; the receipt's content-match item is set by the server,
// never taken from the applicant. The environment half of the
// attestation (no production writes / secrets / egress) is a
// property of the isolated stack itself and is bounded in
// docs/customization-governance.md section 8.
test('isolation equivalence: the test path applies the direct surface content bar', async () => {
  const ctx = await setupTenant();
  await enableGate(ctx.adminToken);
  await enableGovernance(ctx);
  const app = await createApp(ctx.adminToken, 'gov-isolation');

  // The direct surface refuses prohibited content outright, so it
  // can never become a governance candidate.
  const evalUpload = await request(`/apps/${app.id}/customization/resources`, {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'evil', kind: 'javascript', content: 'eval("alert(1)");' },
  });
  assert.equal(evalUpload.status, 400);
  const importUpload = await request(`/apps/${app.id}/customization/resources`, {
    method: 'POST', token: ctx.adminToken,
    body: { name: 'imp', kind: 'css', content: '@import url("https://example.com/x.css");' },
  });
  assert.equal(importUpload.status, 400);

  // Syntactically broken JavaScript passes the upload bar (the
  // direct surface does not parse) but the isolated governance test
  // executes validation and issues a FAILED receipt; the request
  // stays REVIEW_PASSED.
  const broken = await upload(ctx.adminToken, app.id, 'document.body.dataset.iso = ;');
  const brokenReq = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'broken candidate', purpose: 'isolation equivalence',
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: broken.id, version: broken.version }],
  });
  await expectRequest(201, govPath(app.id, brokenReq.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app.id, brokenReq.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  const failedRun = await expectRequest(201, govPath(app.id, brokenReq.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  assert.equal(failedRun.receipt.result, 'FAILED');
  assert.match(failedRun.receipt.detail, /syntax error/i);
  assert.equal(failedRun.status, 'REVIEW_PASSED');
  await expectRequest(201, govPath(app.id, brokenReq.id, '/withdraw'), { method: 'POST', token: ctx.adminToken });

  // A sound candidate passes, and the issued receipt carries the
  // full seven-item attestation with the content-match item set by
  // the server and the attester bound to the applicant.
  const sound = await upload(ctx.adminToken, app.id, 'document.body.dataset.iso = "ok";', 'sound');
  const soundReq = await createRequest(ctx.adminToken, app.id, {
    requestType: 'JS_CSS', title: 'sound candidate', purpose: 'isolation equivalence',
    // Resource versions are an app-wide sequence (the broken upload
    // above took version 1), so bind the version the upload returned.
    items: [{ kind: 'CUSTOMIZATION_VERSION', resourceId: sound.id, version: sound.version }],
  });
  await expectRequest(201, govPath(app.id, soundReq.id, '/submit'), { method: 'POST', token: ctx.adminToken });
  await expectRequest(201, govPath(app.id, soundReq.id, '/review'), {
    method: 'POST', token: ctx.reviewerToken, body: { decision: 'PASS' },
  });
  const passedRun = await expectRequest(201, govPath(app.id, soundReq.id, '/test-runs'), {
    method: 'POST', token: ctx.adminToken, body: { attestation: ATTESTATION },
  });
  assert.equal(passedRun.receipt.result, 'PASSED');
  const attestation = passedRun.receipt.isolationAttestation;
  for (const key of [
    'noProductionRecords', 'noProductionSecrets', 'notificationsBlocked',
    'webhooksBlockedOrTestTargets', 'permissionsIsolatedOnly',
    'contentMatchesCandidate', 'deploymentIsSeparateAction',
  ]) {
    assert.equal(attestation[key], true, `attestation item ${key}`);
  }
  assert.equal(attestation.attestedBy, ctx.admin.userId);
});
