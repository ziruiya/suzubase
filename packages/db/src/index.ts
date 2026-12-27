import { sql } from 'drizzle-orm';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { createHash } from 'node:crypto';
import type { ApiTokenAction } from '@suzubase/shared-types';

export { and, asc, desc, eq, inArray, or, isNull, lt, lte, gt, sql } from 'drizzle-orm';
export {
  apiTokens, apps, appCounters, autoNumberCounters, issuedAutoNumbers, appVersions, csvImportMappings, csvJobs, deploymentInstance, exportJobs, importJobs, migrationAuditLog, migrationTokens, permissionAudit, fields, fileReferences, tableFileReferences, files, outbox, recordCategories, recordCreateKeys, recordEvents, recordSearchValues, recordUniqueValues, records, recordReferences, recordTableRows, runtimeIndexes, type SourceIdMapRow,
  automationRules, automationRuleVersions, automationGrants, automationRuns, automationRunActions, automationSchedules,
  automationCadencePlans, automationCadenceSlots, automationDateBackfills,
  automationWebhookDeliveries, automationWebhookEndpoints, automationWebhookAttempts, automationAuditEvents, automationProblemChains, type AutomationRuleConfig, type AutomationConditionOperator,
  notifications, recordComments, commentMentions, tenantAnnouncements, chartSnapshots,
  spaces, spaceMembers, spaceCovers, spaceTopics, spaceTopicPosts, spaceTopicReactions, spaceAuditEvents,
  spaceFiles, spacePostAttachments, spaceFileCleanupTasks,
  portals, portalVersions, portalAuditEvents, type PortalPage, type PortalWidgetInstance, type TopicEmbed,
  searchDocuments, searchIndexOutbox, searchIndexState, searchReprojectionTasks, spaceTemplates, oauthClients, oauthGrants, oauthAuthorizationCodes, oauthTokens, oauthConsentTransactions, fileExtractions,
  workflowDefinitions, workflowStates, workflowActions, recordWorkflowState, workflowAssignments, workflowEvents, workflowComments,
  workflowCountersignInstances, workflowCountersignDecisions, appGroups, appFavorites, testrunSessions, testrunRecords, testrunActions, bulkDeleteTasks, appPurgeTasks, appPurgeTaskFiles, type AppPurgeTaskStatus, type AppPurgeTaskStep, loginEvents, tenantAuditEvents, appCustomizationResources, appCustomizationResourceVersions, appWebhookConfigs, workerHealth,
  groupMembers, guestFileBindings, guestInvitations, guestMemberships, loginCredentials, memberGroups, organizations, sampleSite, tenantIpPolicies, tenantIpRules, tenantMembers, tenants, users, memberTransferExceptions, type MemberStatus,
  publicFormTenantSettings, publicForms, publicFormSubmissions, publicFormFileBindings,
  appFormVariants,
  userProfileFields, userProfileValues, type ProfileFieldType, type ProfileFieldVisibility,
  mailApplications, mailAccounts, mailFolders, mailThreads, mailMessages, mailMessageFiles,
  mailItemDefs, mailSortRules, mailSignatures, mailSettings, mailApplicationGrants, mailPullLogs,
  mailTransferConfigs, mailTransferLogs,
  type MailAddress, type MailItemValue, type MailSortClause, type MailSortConditions,
  type MailSortActions, type MailTransferFieldMapping, type MailTransferTarget,
  tenantSamlConfigs, tenantSamlIdpCertificates, samlAuthnRequests, samlLoginHandoffs, samlIdentityLinks,
  tenantSecureAccessConfigs, tenantClientCaAnchors, userDeviceCertificates, tenantBasicGates,
  directoryTokens, directoryCsvJobs, directoryScopes, type DirectoryScope, type DirectoryCsvTarget,
  scimConnectors, scimTokens, scimUsers, memberLocalLoginInvitations, passwordResetTokens,
  organizationReservations, tenantBrandingAssets, mailSendFailures, tenantMailConfigs, type OrganizationReservationStatus, type OrganizationReservationOperation, type OrganizationReservationBaseline,
  appRequestCountersMinute, appRequestCountersHourly, appRequestCountersDaily, statisticsMeteringState, NO_APP_ID, type RequestAttribution,
  portalDisplayTargets, type PortalDisplayItemKind, type PortalDisplayPrincipalKind,
  appRequestDurationMinute, appRequestDurationHourly, appRequestDurationState,
  governanceRules, governanceRuleExemptions, governanceCodeApprovals, governanceRuns, governanceAppSnapshots, governanceWeeklySnapshots, governanceViolations, governanceViolationEvents, type GovernanceSeverity, type GovernanceRunStatus, type GovernanceViolationStatus,
  siemDestinations, siemDestinationState, siemDeliveries, siemPullTokens, type SiemDestinationKind, type SiemDeliveryPolicy, type SiemDeliveryStatus, type SiemDestinationFilter, type SiemRedactionPolicy,
  searchTokens, pushSubscriptions, pushDeliveries, type PushDeliveryStatus,
  tenantAiSettings, aiProviderKeys, aiFeatureSettings, aiUsageEvents, aiUsageDaily, aiProposals, aiReviewRuns, aiAnalysisRuns, aiThreadSummaries, AI_FEATURE_IDS, type AiFeatureId, type AiProposalItem, type AiReviewItem, type AiReviewStats, type AiAnalysisAction,
  tenantFeatureStates, FEATURE_GATE_STATES, type FeatureGateState,
  tenantCustomizationGovernanceSettings, customizationGovernanceAppExemptions, customizationChangeRequests,
  customizationRequestItems, customizationDecisions, customizationTestReceipts, customizationDeployments,
  customizationTemplates, customizationTemplateVersions, customizationCapabilityManifests,
  CUSTOMIZATION_REQUEST_STATUSES, CUSTOMIZATION_REQUEST_TYPES,
  type CapabilityManifest, type IsolationAttestation, type CustomizationRequestStatus, type CustomizationRequestType,
  peoplePosts, peoplePostMentions, peopleComments, peopleCommentMentions, peopleLikes, peopleFollows, peopleFiles, peopleConversations, peopleMessages, peopleMessageAttachments, peopleMessageHides,
  connectorConnections, CONNECTOR_SERVICES, CONNECTOR_CONNECTION_STATUSES, type ConnectorService, type ConnectorConnectionStatus, connectorFileWatches, connectorFileEvents, CONNECTOR_FILE_WATCH_STATUSES, CONNECTOR_FILE_CHANGE_KINDS, type ConnectorFileWatchStatus, type ConnectorFileChangeKind, connectorExcelWatches, connectorExcelRowEvents, CONNECTOR_EXCEL_WATCH_STATUSES, CONNECTOR_EXCEL_ROW_EVENT_KINDS, type ConnectorExcelWatchStatus, type ConnectorExcelRowEventKind, externalConnections, externalApps, externalAppFields, EXTERNAL_CONNECTION_KINDS, EXTERNAL_FIELD_TYPES, type ExternalConnectionKind, type ExternalFieldType, type ExternalRestConfig, type ExternalDbConfig, type ExternalEntityConfig, type ExternalEntityRest, type ExternalEntityDb, type ExternalConflictDetection,
} from './schema';

export interface TenantContext {
  readonly tenantId: string;
  readonly userId: string;
  // Set only for API-token requests (T6): the concrete token executing.
  readonly tokenId?: string;
  // R7 sub-gate B: identity kind resolved from the DB membership row on
  // every request (SessionGuard); JWT claims never set this. Absent means
  // an ordinary member (all pre-gate code paths).
  readonly principalKind?: 'member' | 'guest' | 'sample-guest';
}

export type TenantTransaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 3000,
  allowExitOnIdle: true,

});
const db = drizzle(pool);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function checkDatabase(): Promise<void> {
  await pool.query('SELECT 1');
}

// This credential verifier returns an identity only after the password matches.
// T5: attribute a failed login attempt to its account's tenant (if the
// account exists) so the login history can show failures next to successes.
export async function findLoginAccount(email: string): Promise<TenantContext | undefined> {
  const result = await pool.query<{ tenantId: string; userId: string }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId" FROM authentication.find_login_account($1)',
    [email],
  );
  const account = result.rows[0];
  if (!account) return undefined;
  if (await isSystemPrincipal(account.tenantId, account.userId)) return undefined;
  return account;
}

export async function verifyLogin(email: string, password: string): Promise<(TenantContext & { sessionVersion: number }) | undefined> {
  const result = await pool.query<{ tenantId: string; userId: string; sessionVersion: number }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", session_version AS "sessionVersion" FROM authentication.verify_login($1, $2)',
    [email, password],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  // SGA-CODE-04: explicit system-principal rejection (defense in depth
  // with migration 0073, which filters principal_type='system' inside
  // the authentication functions themselves).
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

export async function isSystemPrincipal(tenantId: string, userId: string): Promise<boolean> {
  // Via the SECURITY DEFINER helper from migration 0073: a direct SELECT
  // on public.users from the runtime role would be filtered by RLS (no
  // tenant setting is active on this pooled connection).
  const result = await pool.query<{ system: boolean }>(
    'SELECT authentication.is_system_principal($1, $2) AS system',
    [tenantId, userId],
  );
  return result.rows[0]?.system === true;
}

export interface SampleSiteConfiguration {
  tenantId: string;
  guestUserId: string;
  siteKey: string;
}

// The single enabled public-sample designation, if any (migration 0052).
export async function getSampleSite(): Promise<SampleSiteConfiguration | undefined> {
  const result = await pool.query<SampleSiteConfiguration>(
    'SELECT tenant_id AS "tenantId", guest_user_id AS "guestUserId", site_key AS "siteKey" FROM authentication.sample_site()',
  );
  return result.rows[0];
}

export interface PublicFormResolution {
  tenantId: string;
  formId: string;
}

// J2 (migration 0117): locate the tenant + form behind a public form
// token. Runs on the global pool through the SECURITY DEFINER resolver
// because the public path has no tenant context yet; it exposes only
// the two ids -- every subsequent read happens inside a tenant
// transaction under RLS.
export async function resolvePublicForm(token: string): Promise<PublicFormResolution | undefined> {
  const result = await pool.query<PublicFormResolution>(
    'SELECT tenant_id AS "tenantId", form_id AS "formId" FROM authentication.resolve_public_form($1)',
    [token],
  );
  return result.rows[0];
}

export interface TenantBrandingConfiguration {
  tenantName: string;
  logoLinkUrl: string | null;
  assets: {
    kind: 'logo' | 'background'; storageKey: string; contentType: string;
    byteSize: number; width: number; height: number; sha256: string;
  }[];
}

// B2-C X-S4: public (pre-login) branding lookup for one tenant. Runs on
// the global pool because the login page has no tenant context yet; it
// exposes only the tenant's display name, the logo link target and the
// asset metadata/keys -- never any member data.
export async function getTenantBranding(tenantId: string): Promise<TenantBrandingConfiguration | undefined> {
  // The read crosses the tenants RLS boundary (no tenant context exists
  // before login), so it goes through the SECURITY DEFINER function
  // authentication.tenant_branding (migration 0100).
  const result = await pool.query<{
    tenant_name: string; logo_link_url: string | null;
    kind: 'logo' | 'background' | null; storage_key: string | null; content_type: string | null;
    byte_size: number | null; width: number | null; height: number | null; sha256: string | null;
  }>('SELECT * FROM authentication.tenant_branding($1)', [tenantId]);
  const first = result.rows[0];
  if (!first) return undefined;
  return {
    tenantName: first.tenant_name,
    logoLinkUrl: first.logo_link_url,
    assets: result.rows.filter((row) => row.kind !== null).map((row) => ({
      kind: row.kind!, storageKey: row.storage_key!, contentType: row.content_type!,
      byteSize: row.byte_size!, width: row.width!, height: row.height!, sha256: row.sha256!,
    })),
  };
}

// R7 sub-gate B: DB-authoritative identity kind for pre-context paths.
export async function getMemberKind(tenantId: string, userId: string): Promise<'member' | 'guest' | undefined> {
  const result = await pool.query<{ member_kind: string }>(
    'SELECT authentication.member_kind($1, $2) AS member_kind',
    [tenantId, userId],
  );
  const kind = result.rows[0]?.member_kind;
  return kind === 'guest' || kind === 'member' ? kind : undefined;
}

export interface GuestInvitationLookup {
  tenantId: string; id: string; spaceId: string; email: string;
  status: string; expiresAt: string; invitedBy: string;
}

// R7 sub-gate B: resolve an invitation token hash to its tenant before any
// session exists (SECURITY DEFINER helper, migration 0074).
export async function findGuestInvitation(tokenHash: string): Promise<GuestInvitationLookup | undefined> {
  const result = await pool.query<GuestInvitationLookup>(
    'SELECT tenant_id AS "tenantId", id, space_id AS "spaceId", email, status, expires_at AS "expiresAt", invited_by AS "invitedBy" FROM authentication.guest_invitation_by_hash($1)',
    [tokenHash],
  );
  return result.rows[0];
}

export function apiTokenHash(token: string) {
  return createHash('sha256').update(token, 'ascii').digest('hex');
}

export async function verifyMigrationToken(token: string) {
  const result = await pool.query<TenantContext & { importJobId: string; targetAppId: string | null; expiresAt: string }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", import_job_id AS "importJobId", target_app_id AS "targetAppId", expires_at AS "expiresAt" FROM authentication.verify_migration_token($1)',
    [apiTokenHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

// R7-J T7: OAuth credential hashes are domain-separated from every other
// credential family before hashing.
export function oauthHash(value: string) {
  return createHash('sha256').update('suzubase-oauth-v1:' + value, 'ascii').digest('hex');
}

export interface OAuthTokenLookup {
  tenantId: string; userId: string; tokenId: string; grantId: string; clientRowId: string;
  kind: string; expiresAt: string; consumedAt: string | null; revokedAt: string | null;
}

export async function verifyOAuthToken(token: string): Promise<OAuthTokenLookup | undefined> {
  const result = await pool.query<OAuthTokenLookup>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", token_id AS "tokenId", grant_id AS "grantId", client_row_id AS "clientRowId", kind, expires_at AS "expiresAt", consumed_at AS "consumedAt", revoked_at AS "revokedAt" FROM authentication.verify_oauth_token($1)',
    [oauthHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

export interface OAuthClientLookup {
  tenantId: string; clientRowId: string; clientType: string; enabled: boolean;
}

export async function verifyOAuthClient(clientId: string, secret: string | undefined): Promise<OAuthClientLookup | undefined> {
  const result = await pool.query<OAuthClientLookup>(
    'SELECT tenant_id AS "tenantId", client_row_id AS "clientRowId", client_type AS "clientType", enabled FROM authentication.verify_oauth_client($1, $2)',
    [clientId, secret === undefined ? null : oauthHash(secret)],
  );
  return result.rows[0];
}

export async function findOAuthClient(clientId: string): Promise<OAuthClientLookup | undefined> {
  const result = await pool.query<OAuthClientLookup>(
    'SELECT tenant_id AS "tenantId", client_row_id AS "clientRowId", client_type AS "clientType", enabled FROM authentication.find_oauth_client($1)',
    [clientId],
  );
  return result.rows[0];
}

export interface OAuthCodeLookup {
  tenantId: string; codeId: string; grantId: string; clientRowId: string; userId: string;
  redirectUri: string; pkceChallenge: string; expiresAt: string; consumedAt: string | null;
}

export async function oauthCodeContext(code: string): Promise<OAuthCodeLookup | undefined> {
  const result = await pool.query<OAuthCodeLookup>(
    'SELECT tenant_id AS "tenantId", code_id AS "codeId", grant_id AS "grantId", client_row_id AS "clientRowId", user_id AS "userId", redirect_uri AS "redirectUri", pkce_challenge AS "pkceChallenge", expires_at AS "expiresAt", consumed_at AS "consumedAt" FROM authentication.oauth_code_context($1)',
    [oauthHash(code)],
  );
  return result.rows[0];
}

// B2-B seg2 (X-S5): directory management token (sbd1_) verification. The
// definer function only returns live tokens of active human tenant
// administrators and stamps last_used_at.
export async function verifyDirectoryToken(token: string) {
  const result = await pool.query<TenantContext & { tokenId: string; scopes: string[] }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", id AS "tokenId", scopes FROM authentication.verify_directory_token($1)',
    [apiTokenHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

// B2-B seg3 (X-S6): SCIM token (sbs1_) verification. Current DB state on
// every request via the definer function (migration 0098); the acting user
// is the issuing administrator, the connector is the provisioning identity.
export async function verifyScimToken(token: string) {
  const result = await pool.query<TenantContext & { tokenId: string; connectorId: string; connectorName: string }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", id AS "tokenId", connector_id AS "connectorId", connector_name AS "connectorName" FROM authentication.verify_scim_token($1)',
    [apiTokenHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}


// B2-E X-W7: SIEM Pull token (sba1_) verification. The definer function
// only returns live tokens issued by an active human tenant
// administrator and stamps last_used_at (migration 0107).
export async function verifySiemToken(token: string) {
  const result = await pool.query<TenantContext & { tokenId: string }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", id AS "tokenId" FROM authentication.verify_siem_token($1)',
    [apiTokenHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

// B2-G N2-F1 (plan C): global-search token (sbg1_) verification. The
// definer function only returns live tokens whose issuing member is an
// active human tenant member and stamps last_used_at (migration 0114).
// The token confers no standing privilege: GlobalSearchService
// re-derives visibility from the issuer's current ACL per request.
export async function verifySearchToken(token: string) {
  const result = await pool.query<TenantContext & { tokenId: string }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", id AS "tokenId" FROM authentication.verify_search_token($1)',
    [apiTokenHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

export interface LocalLoginInvitationLookup {
  tenantId: string; id: string; userId: string; status: string; expiresAt: string; invitedBy: string;
}
export async function findLocalLoginInvitation(tokenHash: string): Promise<LocalLoginInvitationLookup | undefined> {
  const result = await pool.query<LocalLoginInvitationLookup>(
    'SELECT tenant_id AS "tenantId", id, user_id AS "userId", status, expires_at AS "expiresAt", invited_by AS "invitedBy" FROM authentication.local_login_invitation_by_hash($1)',
    [tokenHash],
  );
  return result.rows[0];
}

export interface PasswordResetLookup {
  tenantId: string; id: string; userId: string; status: string; expiresAt: string;
}
// CORE-B8 (U-02 / P-04): cross-tenant lookup of a password reset token
// by its sha256 hash (migration 0135 definer function). The confirm
// endpoint holds no session yet, so this is the only read path; the
// service re-checks status and expiry under a row lock inside the
// tenant transaction before consuming the token.
export async function findPasswordReset(tokenHash: string): Promise<PasswordResetLookup | undefined> {
  const result = await pool.query<PasswordResetLookup>(
    'SELECT tenant_id AS "tenantId", id, user_id AS "userId", status, expires_at AS "expiresAt" FROM authentication.password_reset_by_hash($1)',
    [tokenHash],
  );
  return result.rows[0];
}

export async function verifyApiToken(token: string) {
  const result = await pool.query<TenantContext & { appId: string; actions: ApiTokenAction[]; tokenId: string }>(
    'SELECT tenant_id AS "tenantId", user_id AS "userId", app_id AS "appId", actions, id AS "tokenId" FROM authentication.verify_api_token($1)',
    [apiTokenHash(token)],
  );
  const identity = result.rows[0];
  if (!identity) return undefined;
  if (await isSystemPrincipal(identity.tenantId, identity.userId)) return undefined;
  return identity;
}

export async function withTenantTransaction<T>(
  tenantContext: TenantContext,
  callback: (transaction: TenantTransaction) => Promise<T>,
  options?: { isolationLevel?: 'repeatable read' },
): Promise<T> {
  const { tenantId } = tenantContext;
  if (tenantId.length !== 36 || !uuid.test(tenantId)) throw new Error('Invalid tenant context');
  return db.transaction(async (transaction) => {
    // SET LOCAL does not accept bind parameters. Only a validated UUID becomes a SQL literal.
    await transaction.execute(sql.raw(`SET LOCAL suzubase.tenant_id = '${tenantId}'`));
    return callback(transaction);
  }, options);
}

// Maintenance processes discover tenant identifiers, then use ordinary RLS transactions for all task data.
export async function maintenanceTenants() {
  const { rows } = await pool.query<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM authentication.maintenance_tenants()');
  return rows.map(({ tenantId }) => Object.freeze({
    tenantId, userId: '00000000-0000-0000-0000-000000000000',
  }));
}

export { indexNumericPattern, runtimeIndexName, withIndexDdl, type IndexDdl } from './runtime-index-ddl';
