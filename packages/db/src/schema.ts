import { fieldTypes, workflowInstructionsMaxLength, type AclConfiguration, type ApiTokenAction, type AutoNumberConfiguration, type CategoryConfiguration, type FieldChange, type FieldOption, type RecordData, type RecordResponse, type ViewConfiguration, type AppRecordAction, type TextSearchMode, type Formula, type LayoutElement, type FieldDefinition, type FormLayout, type IndexPurpose, type FieldType, type LookupConfiguration, type RelatedConfiguration, type TableConfiguration, type FieldAttributes, type AclSubject, type FormVariantLayout, type NotificationRule, type NotificationDelivery, type WorkflowCondition, type AssigneeSource, type ViewCondition, type ChartConfiguration } from '@suzubase/shared-types';
import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, customType, date, foreignKey, index, integer, jsonb, numeric, pgEnum, pgSchema, pgTable, primaryKey, uniqueIndex,
  text, timestamp, unique, uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const tenantId = () => uuid('tenant_id').notNull().references(() => tenants.id);
const time = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });

export const tenants = pgTable('tenants', {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  allowAppCreation: boolean('allow_app_creation').notNull().default(false),
  localDrafts: boolean('local_drafts').notNull().default(true),
  timeZone: text('time_zone').notNull().default('Asia/Tokyo'),
  // Batch2-A X-S3: member password policy (the two original columns) and
  // the separate administrator policy set (migration 0092).
  passwordMinimum: integer('password_minimum').notNull().default(15),
  passwordComplexity: boolean('password_complexity').notNull().default(false),
  passwordForbidLoginName: boolean('password_forbid_login_name').notNull().default(true),
  passwordMaxAgeDays: integer('password_max_age_days'),
  passwordHistory: integer('password_history').notNull().default(5),
  adminPasswordMinimum: integer('admin_password_minimum').notNull().default(15),
  adminPasswordComplexity: boolean('admin_password_complexity').notNull().default(false),
  adminPasswordForbidLoginName: boolean('admin_password_forbid_login_name').notNull().default(true),
  adminPasswordMaxAgeDays: integer('admin_password_max_age_days'),
  adminPasswordHistory: integer('admin_password_history').notNull().default(5),
  passwordExpiryGraceUntil: time('password_expiry_grace_until'),
  notificationEmailDisabled: boolean('notification_email_disabled').notNull().default(false),
  // B2-C X-S4 (migration 0100): optional link target for the tenant logo.
  brandLogoLinkUrl: text('brand_logo_link_url'),
  // B2-C X-M1-L (migration 0101): the tenant system language -- the
  // initial language copied onto NEW member rows. Existing members keep
  // their own snapshot; this value never rewrites them.
  systemLanguage: text('system_language').$type<'ja' | 'zh'>().notNull().default('ja'),
});

export const organizations = pgTable('organizations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  parentId: uuid('parent_id'),
  // B2-B seg2 (X-S5, migration 0097): tenant-unique external code; a
  // locator only -- internal references stay on the immutable id.
  code: text().notNull().default(sql`(gen_random_uuid())::text`),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.parentId], foreignColumns: [t.tenantId, t.id] }),
  unique('organizations_tenant_code_unique').on(t.tenantId, t.code),
]);

export const users = pgTable('users', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  email: text().notNull(),
  loginName: text('login_name'),
  displayName: text('display_name'),
  principalType: text('principal_type').$type<'human' | 'system'>().notNull().default('human'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.email),
  unique().on(t.tenantId, t.loginName),
  check('users_principal_type_check', sql`${t.principalType} IN ('human','system')`),
]);

export type MemberStatus = 'active' | 'deactivation_pending_transfer' | 'inactive';

export const tenantMembers = pgTable('tenant_members', {
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  memberKind: text('member_kind').$type<'member' | 'guest'>().notNull().default('member'),
  canReadArchivedFields: boolean('can_read_archived_fields').notNull().default(false),
  canManageRecycleBin: boolean('can_manage_recycle_bin').notNull().default(false),
  isAdmin: boolean('is_admin').notNull().default(false),
  disabledAt: time('disabled_at'),
  sessionVersion: integer('session_version').notNull().default(0),
  organizationId: uuid('organization_id'),
  canCreateApps: boolean('can_create_apps').notNull().default(false),
  notificationEmailEnabled: boolean('notification_email_enabled').notNull().default(true),
  notificationDesktopEnabled: boolean('notification_desktop_enabled').notNull().default(false),
  notificationEmailScope: text('notification_email_scope').$type<'all' | 'direct'>().notNull().default('all'),
  notificationEmailFormat: text('notification_email_format').$type<'text' | 'html'>().notNull().default('text'),
  // Batch2-A W3 (migration 0093): break-glass emergency administrator.
  breakGlass: boolean('break_glass').notNull().default(false),
  // B2-B seg1 (U-01, migration 0096): three-state deactivation. disabledAt
  // stays the access-revocation marker; status = 'active' iff disabledAt IS NULL.
  status: text().$type<MemberStatus>().notNull().default('active'),
  transfereeUserId: uuid('transferee_user_id'),
  // B2-B seg3 (X-S6 closure ③, migration 0098): explicit identity-provisioning
  // connector permission; never implied by isAdmin.
  canManageProvisioning: boolean('can_manage_provisioning').notNull().default(false),
  // B2-C X-M1-L (migration 0101): per-member locale snapshot, copied
  // from the tenant system language / system time zone at member
  // creation and independent of later tenant changes. NULL on rows
  // created before the snapshot existed means "inherit the tenant
  // system values".
  language: text().$type<'ja' | 'zh'>(),
  displayTimeZone: text('display_time_zone'),
  // N4 N1-16 (migration 0112): per-member time-format override
  // ('12h' | '24h'). NULL means no override: the effective format is
  // the platform default '24h' (there is no tenant-level time-format
  // setting in the X-M1-L locale trio).
  timeFormat: text('time_format').$type<'12h' | '24h'>(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
  foreignKey({ columns: [t.tenantId, t.organizationId], foreignColumns: [organizations.tenantId, organizations.id] }),
  check('tenant_members_member_kind_check', sql`${t.memberKind} IN ('member','guest')`),
  // R7 sub-gate B: a guest row can never carry tenant privilege bits; the
  // group-membership side is enforced by triggers (migration 0074).
  check('tenant_members_guest_row_check', sql`${t.memberKind} <> 'guest' OR (${t.isAdmin} = false AND ${t.canCreateApps} = false AND ${t.organizationId} IS NULL)`),
  check('tenant_members_time_format_check', sql`${t.timeFormat} IN ('12h','24h')`),
]);

// X-S7 (migration 0118): tenant-defined custom profile fields for
// members. field_type domain: SINGLE_LINE_TEXT / USER_SELECT are the
// official kintone set; NUMBER / DATE are SuzuBase extensions
// (docs/profile-fields.md). visibility PUBLIC/PRIVATE: a PRIVATE value
// is readable only by the member themself and tenant administrators.
// A field type never changes after creation (house rule, service
// enforced). Deletion is archive-only; values are preserved.
export type ProfileFieldType = 'SINGLE_LINE_TEXT' | 'NUMBER' | 'DATE' | 'USER_SELECT';
export type ProfileFieldVisibility = 'PUBLIC' | 'PRIVATE';

export const userProfileFields = pgTable('user_profile_fields', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  code: text().notNull(),
  name: text().notNull(),
  fieldType: text('field_type').$type<ProfileFieldType>().notNull(),
  visibility: text().$type<ProfileFieldVisibility>().notNull().default('PUBLIC'),
  userEditable: boolean('user_editable').notNull().default(true),
  workflowAssignee: boolean('workflow_assignee').notNull().default(false),
  displayOrder: integer('display_order').notNull(),
  archivedAt: time('archived_at'),
  archivedBy: uuid('archived_by'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedBy: uuid('updated_by').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique('user_profile_fields_tenant_code_unique').on(t.tenantId, t.code),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.updatedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.archivedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('user_profile_fields_type_check', sql`${t.fieldType} IN ('SINGLE_LINE_TEXT','NUMBER','DATE','USER_SELECT')`),
  check('user_profile_fields_visibility_check', sql`${t.visibility} IN ('PUBLIC','PRIVATE')`),
  check('user_profile_fields_assignee_check', sql`NOT ${t.workflowAssignee} OR ${t.fieldType} = 'USER_SELECT'`),
]);

export const userProfileValues = pgTable('user_profile_values', {
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  valueText: text('value_text'),
  valueNumber: numeric('value_number', { mode: 'string' }),
  valueDate: date('value_date', { mode: 'string' }),
  valueUserId: uuid('value_user_id'),
  updatedBy: uuid('updated_by').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.userId, t.fieldId] }),
  foreignKey({ columns: [t.tenantId, t.fieldId], foreignColumns: [userProfileFields.tenantId, userProfileFields.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
  foreignKey({ columns: [t.tenantId, t.valueUserId], foreignColumns: [users.tenantId, users.id] }),
  foreignKey({ columns: [t.tenantId, t.updatedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('user_profile_values_field_idx').on(t.tenantId, t.fieldId),
  // Verbatim the migration 0118 constraint: at most one of the four
  // typed value columns may be non-null (single-value storage).
  check('user_profile_values_single_value_check', sql`num_nonnulls("value_text","value_number","value_date","value_user_id") <= 1`),
]);

export const authentication = pgSchema('authentication');

export const loginCredentials = authentication.table('login_credentials', {
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  email: text().notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecret: text('totp_secret'),
  totpPendingUntil: time('totp_pending_until'),
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  totpRecoveryHashes: text('totp_recovery_hashes').array().notNull().default(sql`'{}'`),
  totpFailures: integer('totp_failures').notNull().default(0),
  totpRetryAfter: time('totp_retry_after'),
  // Batch2-A X-S3 (migration 0092).
  passwordChangedAt: time('password_changed_at').notNull().defaultNow(),
  mustChangePassword: boolean('must_change_password').notNull().default(false),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.userId] }),
  unique().on(t.tenantId, t.email),
  index().on(t.email),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

// Public sample site designation (migration 0052). Read pre-auth only via the
// authentication.sample_site() SECURITY DEFINER function; the guest member
// never holds login credentials. Only the public Turnstile site key is stored.
export const sampleSite = authentication.table('sample_site', {
  tenantId: tenantId(),
  guestUserId: uuid('guest_user_id').notNull(),
  siteKey: text('site_key').notNull(),
  enabled: boolean('enabled').notNull().default(true),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
  foreignKey({ columns: [t.tenantId, t.guestUserId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const draftStatus = pgEnum('draft_status', ['editing', 'validation-failed', 'publishable']);

export const spaces = pgTable('spaces', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  // BATCH3-C X-W1 (migration 0111): portal display category for the
  // space list (the official portal extension classifies spaces by
  // category); null = uncategorized.
  category: text(),
  // CORE-B9 item 1 (migration 0137): free-text space description shown
  // in the space settings basic tab and on portal space cards. '' means
  // no description written; category is NOT a substitute for this.
  description: text().notNull().default(''),
  // N4 N1-20 (migration 0112): exclude this space's applications
  // from the global-search index (index-layer designation, consumed
  // by the search indexer; orthogonal to authorization).
  searchExcluded: boolean('search_excluded').notNull().default(false),
  visibility: text().$type<'public' | 'members-only'>().notNull().default('public'),
  coverRef: text('cover_ref'),
  portalMultiTopic: boolean('portal_multi_topic').notNull().default(false),
  lockMembership: boolean('lock_membership').notNull().default(false),
  onlyAdminsCreateApps: boolean('only_admins_create_apps').notNull().default(false),
  status: text().$type<'active' | 'deleted'>().notNull().default('active'),
  guestAccess: boolean('guest_access').notNull().default(false),
  deletedAt: time('deleted_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('spaces_list_idx').on(t.tenantId, t.status, t.createdAt, t.id),
  check('spaces_visibility_check', sql`${t.visibility} IN ('public','members-only')`),
  check('spaces_status_check', sql`${t.status} IN ('active','deleted')`),
  check('spaces_deleted_consistency', sql`(${t.status} = 'deleted') = (${t.deletedAt} IS NOT NULL)`),
]);

export const spaceCovers = pgTable('space_covers', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  contentType: text('content_type').notNull(),
  data: bytea('data').notNull(),
  sha256: text().notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.spaceId] }),
  foreignKey({ columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
]);

export const spaceMembers = pgTable('space_members', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  subjectKind: text('subject_kind').$type<'user' | 'organization' | 'group'>().notNull(),
  subjectId: uuid('subject_id').notNull(),
  role: text().$type<'admin' | 'member'>().notNull().default('member'),
  includeDescendants: boolean('include_descendants').notNull().default(false),
  viaElevation: boolean('via_elevation').notNull().default(false),
  elevationExpiresAt: time('elevation_expires_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.spaceId, t.subjectKind, t.subjectId] }),
  foreignKey({ columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
  index('space_members_subject_idx').on(t.tenantId, t.subjectKind, t.subjectId),
  check('space_members_subject_kind_check', sql`${t.subjectKind} IN ('user','organization','group')`),
  check('space_members_role_check', sql`${t.role} IN ('admin','member')`),
]);

// R7 sub-gate B: guest access to a space lives here, never in space_members.
// A guest's effective access = active membership AND spaces.guest_access AND
// the ordinary App/Record/Field ACL (Contract II boundary, guest branch).
export const guestMemberships = pgTable('guest_memberships', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  userId: uuid('user_id').notNull(),
  status: text().$type<'active' | 'revoked' | 'left'>().notNull().default('active'),
  invitedBy: uuid('invited_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.spaceId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.invitedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('guest_memberships_user_idx').on(t.tenantId, t.userId, t.status),
  check('guest_memberships_status_check', sql`${t.status} IN ('active','revoked','left')`),
]);

export const guestInvitations = pgTable('guest_invitations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  spaceId: uuid('space_id').notNull(),
  email: text().notNull(),
  tokenHash: text('token_hash').notNull(),
  status: text().$type<'pending' | 'accepted' | 'expired' | 'revoked'>().notNull().default('pending'),
  invitedBy: uuid('invited_by').notNull(),
  expiresAt: time('expires_at').notNull(),
  acceptedByUserId: uuid('accepted_by_user_id'),
  acceptedAt: time('accepted_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
  foreignKey({ columns: [t.tenantId, t.invitedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.acceptedByUserId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('guest_invitations_token_idx').on(t.tokenHash),
  check('guest_invitations_status_check', sql`${t.status} IN ('pending','accepted','expired','revoked')`),
]);

export const apps = pgTable('apps', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  code: text().notNull(),
  name: text().notNull(),
  description: text().notNull().default(''),
  icon: text(),
  themeColor: text('theme_color'),
  titleFieldId: uuid('title_field_id'),
  duplicateHint: boolean('duplicate_hint').notNull().default(false),
  // N4 N1-20 (migration 0112): exclude this application from the
  // global-search index (index-layer designation, consumed by the
  // search indexer; orthogonal to authorization).
  searchExcluded: boolean('search_excluded').notNull().default(false),
  numericPrecision: integer('numeric_precision').notNull().default(2),
  // B10: product default raised 1 MiB -> 8 MiB (8388608) so ordinary phone
  // photos fit out of the box (U-07 real-device evidence); the per-app
  // adjustable ceiling (app-schema zod max) is unchanged.
  attachmentMaxBytes: integer('attachment_max_bytes').notNull().default(8388608),
  attachmentMaxCount: integer('attachment_max_count').notNull().default(5),
  attachmentTypes: jsonb('attachment_types').$type<string[]>().notNull().default(sql`'["image/png","image/jpeg","application/pdf"]'::jsonb`),
  localDrafts: boolean('local_drafts').notNull().default(true),
  commentsEnabled: boolean('comments_enabled').notNull().default(true),
  inlineEditEnabled: boolean('inline_edit_enabled').notNull().default(false),
  thumbnailsEnabled: boolean('thumbnails_enabled').notNull().default(true),
  historyDisabled: boolean('history_disabled').notNull().default(false),
  maintenanceMode: boolean('maintenance_mode').notNull().default(false),
  fiscalYearStartMonth: integer('fiscal_year_start_month').notNull().default(1),
  workflowEnabled: boolean('workflow_enabled').notNull().default(false),
  spaceId: uuid('space_id'),
  // CORE-B9 item 3 (migration 0138): manual order of this app inside
  // its space, set from space settings app management. NULL = never
  // ordered; space app lists sort NULLS LAST, then name, then id.
  sortOrder: integer('sort_order'),
  adminMemo: text('admin_memo').notNull().default(''),
  archivedAt: time('archived_at'),
  deletedAt: time('deleted_at'),
  activationState: text('activation_state').notNull().default('active'),
  createdBy: uuid('created_by').notNull(),
  publishedSchemaVersion: integer('published_schema_version').notNull().default(1),
  // Perfection 20261230 A1/A4 (migration 0154): explicit first-publish
  // marker. NULL = never published (the birth version row is an empty
  // 'initial' schema, NOT a publication). The version number alone can
  // never express this, so every "unpublished" decision (record-write
  // gate, status label) reads this column, never publishedSchemaVersion.
  firstPublishedAt: time('first_published_at'),
  draftSchemaVersion: integer('draft_schema_version'),
  draftStatus: draftStatus('draft_status'),
  draftRevision: integer('draft_revision').notNull().default(0),
  draftLayoutRevision: integer('draft_layout_revision').notNull().default(0),
  groupId: uuid('group_id'),
  bulkDeleteEnabled: boolean('bulk_delete_enabled').notNull().default(false),
  // B2-D X-W8 (migration 0105): creation / last-modification instants
  // for the statistics surface. Nullable on purpose: rows created
  // before 0105 have no trustworthy instant and stay NULL (unknown);
  // the database default stamps new rows and a trigger maintains
  // updated_at on every UPDATE.
  createdAt: time('created_at'),
  updatedAt: time('updated_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.code),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ name: 'apps_space_fk', columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
  index('apps_space_idx').on(t.tenantId, t.spaceId),
  check('apps_draft_pair', sql`(${t.draftSchemaVersion} is null) = (${t.draftStatus} is null)`),
]);

export const appVersions = pgTable('app_versions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  version: integer().notNull(),
  aclConfiguration: jsonb('acl_configuration').$type<AclConfiguration>().notNull().default(sql`'{"app":[],"record":[],"field":[]}'::jsonb`),
  fieldEdits: jsonb('field_edits').$type<Record<string, FieldDefinition | null>>().notNull().default(sql`'{}'::jsonb`),
  formLayout: jsonb('form_layout').$type<FormLayout>().notNull().default(sql`'[]'::jsonb`),
  notificationRules: jsonb('notification_rules').$type<NotificationRule[]>().notNull().default(sql`'[]'::jsonb`),
  actions: jsonb('actions').$type<AppRecordAction[]>().notNull().default(sql`'[]'::jsonb`),
  migrationReport: jsonb('migration_report').$type<unknown>(),
  viewConfiguration: jsonb('view_configuration').$type<ViewConfiguration>().notNull().default(sql`'{"views":[],"defaultId":null}'::jsonb`),
  chartConfiguration: jsonb('chart_configuration').$type<ChartConfiguration>().notNull().default(sql`'{"charts":[]}'::jsonb`),
  categoryConfiguration: jsonb('category_configuration').$type<CategoryConfiguration>().notNull().default(sql`'{"enabled":false,"nodes":[]}'::jsonb`),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.version] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
]);

export const fieldType = pgEnum('field_type', fieldTypes);

export const fields = pgTable('fields', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  fieldId: uuid('field_id').notNull().defaultRandom(),
  introducedIn: integer('introduced_in').notNull(),
  code: text().notNull(),
  name: text().notNull(),
  type: fieldType().notNull(),
  required: boolean().notNull().default(false),
  uniqueValue: boolean('unique_value').notNull().default(false),
  searchMode: text('search_mode').$type<TextSearchMode>(),
  formula: jsonb().$type<Formula>(),
  lookup: jsonb().$type<LookupConfiguration>(),
  table: jsonb().$type<TableConfiguration>(),
  related: jsonb().$type<RelatedConfiguration>(),
  layoutElement: jsonb('layout_element').$type<LayoutElement>(),
  attributes: jsonb().$type<FieldAttributes>(),
  autoNumber: jsonb('auto_number').$type<AutoNumberConfiguration>(),
  options: jsonb().$type<FieldOption[]>().notNull().default(sql`'[]'::jsonb`),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.fieldId] }),
  unique().on(t.tenantId, t.appId, t.code),
  foreignKey({
    columns: [t.tenantId, t.appId, t.introducedIn],
    foreignColumns: [appVersions.tenantId, appVersions.appId, appVersions.version],
  }),
]);

export const appCounters = pgTable('app_counters', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  lastValue: bigint('last_value', { mode: 'bigint' }).notNull().default(sql`0`),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
]);

export const records = pgTable('records', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  recordNo: bigint('record_no', { mode: 'bigint' }).notNull(),
  data: jsonb().$type<RecordData>().notNull(),
  archivedData: jsonb('archived_data').$type<RecordData>().notNull().default(sql`'{}'::jsonb`),
  schemaVersion: integer('schema_version').notNull(),
  revision: integer().notNull().default(1),
  status: text().notNull().default('active'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedBy: uuid('updated_by').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  deletedBy: uuid('deleted_by'),
  deletedAt: time('deleted_at'),
  importJobId: uuid('import_job_id'),
  sourceActorId: text('source_actor_id'),
  sourceActorName: text('source_actor_name'),
  sourceTimestamp: time('source_timestamp'),
  sourceRecordNo: text('source_record_no'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.appId, t.recordNo),
  foreignKey({ columns: [t.tenantId, t.importJobId], foreignColumns: [importJobs.tenantId, importJobs.id] }),
  check('records_data_object', sql`jsonb_typeof(${t.data}) = 'object'`),
  foreignKey({
    columns: [t.tenantId, t.appId, t.schemaVersion],
    foreignColumns: [appVersions.tenantId, appVersions.appId, appVersions.version],
  }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.updatedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.deletedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const workflowDefinitions = pgTable('workflow_definitions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  version: integer().notNull(),
  status: text().$type<'draft' | 'published'>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.appId, t.version),
  unique().on(t.tenantId, t.appId, t.id, t.version),
  uniqueIndex('workflow_one_draft').on(t.tenantId, t.appId).where(sql`${t.status} = 'draft'`),
  check('workflow_definition_status', sql`${t.status} IN ('draft', 'published')`),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
]);

export const workflowStates = pgTable('workflow_states', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  id: uuid().notNull(),
  code: text().notNull(),
  name: text().notNull(),
  instructions: text(),
  terminal: boolean().notNull(),
  initial: boolean().notNull(),
  assignees: jsonb().$type<AssigneeSource[]>().notNull(),
}, (t) => [
  check('workflow_states_instructions_length', sql`char_length(${t.instructions}) <= ${sql.raw(String(workflowInstructionsMaxLength))}`),
  primaryKey({ columns: [t.tenantId, t.appId, t.workflowId, t.id] }),
  unique().on(t.tenantId, t.appId, t.workflowId, t.code),
  foreignKey({
    name: 'workflow_states_definition_fk',
    columns: [t.tenantId, t.appId, t.workflowId],
    foreignColumns: [workflowDefinitions.tenantId, workflowDefinitions.appId, workflowDefinitions.id],
  }),
]);

export const workflowActions = pgTable('workflow_actions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  id: uuid().notNull(),
  name: text().notNull(),
  instructions: text(),
  eventType: text('event_type').$type<'transitioned' | 'rejected'>().notNull().default('transitioned'),
  fromStateId: uuid('from_state_id').notNull(),
  toStateId: uuid('to_state_id').notNull(),
  automationAllowed: boolean('automation_allowed').notNull().default(false),
  executorMode: text('executor_mode').$type<'any' | 'all'>().notNull().default('any'),
  // B2-F X-W9 (migration 0108): approval-comment mode and record-screen
  // button visibility for this (action name x pre-execution state) pair.
  commentMode: text('comment_mode').$type<'optional' | 'required' | 'disabled'>().notNull().default('optional'),
  buttonHidden: boolean('button_hidden').notNull().default(false),
  conditions: jsonb('condition_expr').$type<WorkflowCondition[]>().notNull(),
  assignees: jsonb('assignee_rule').$type<AssigneeSource[]>().notNull(),
}, (t) => [
  check('workflow_actions_instructions_length', sql`char_length(${t.instructions}) <= ${sql.raw(String(workflowInstructionsMaxLength))}`),
  check('workflow_actions_comment_mode', sql`${t.commentMode} IN ('optional', 'required', 'disabled')`),
  primaryKey({ columns: [t.tenantId, t.appId, t.workflowId, t.id] }),
  foreignKey({
    name: 'workflow_actions_from_state_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.fromStateId],
    foreignColumns: [workflowStates.tenantId, workflowStates.appId, workflowStates.workflowId, workflowStates.id],
  }),
  foreignKey({
    name: 'workflow_actions_to_state_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.toStateId],
    foreignColumns: [workflowStates.tenantId, workflowStates.appId, workflowStates.workflowId, workflowStates.id],
  }),
]);

export const recordWorkflowState = pgTable('record_workflow_state', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  workflowVersion: integer('workflow_version').notNull(),
  stateId: uuid('state_id').notNull(),
  revision: integer().notNull(),
  attentionReason: text('attention_reason'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId] }),
  foreignKey({
    name: 'record_workflow_state_record_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    name: 'record_workflow_state_version_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.workflowVersion],
    foreignColumns: [workflowDefinitions.tenantId, workflowDefinitions.appId, workflowDefinitions.id, workflowDefinitions.version],
  }),
  foreignKey({
    name: 'record_workflow_state_state_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.stateId],
    foreignColumns: [workflowStates.tenantId, workflowStates.appId, workflowStates.workflowId, workflowStates.id],
  }),
  index('record_workflow_state_state_idx').on(t.tenantId, t.appId, t.stateId),
]);

export const workflowAssignments = pgTable('workflow_assignments', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  userId: uuid('user_id').notNull(),
  role: text().notNull(),
  active: boolean().notNull().default(true),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.userId] }),
  foreignKey({
    name: 'workflow_assignments_record_state_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [recordWorkflowState.tenantId, recordWorkflowState.appId, recordWorkflowState.recordId],
  }),
  foreignKey({
    name: 'workflow_assignments_user_fk',
    columns: [t.tenantId, t.userId],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
  index('workflow_assignments_active_user_idx').on(t.tenantId, t.userId).where(sql`${t.active}`),
]);

export const recordTableRows = pgTable('record_table_rows', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  rowId: uuid('row_id').notNull(),
  rowOrder: integer('row_order').notNull(),
  data: jsonb().$type<RecordData>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.fieldId, t.rowId] }),
  unique().on(t.tenantId, t.appId, t.recordId, t.fieldId, t.rowOrder),
  check('record_table_rows_data_object', sql`jsonb_typeof(${t.data}) = 'object'`),
  foreignKey({
    name: 'record_table_rows_record_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    name: 'record_table_rows_field_fk',
    columns: [t.tenantId, t.appId, t.fieldId],
    foreignColumns: [fields.tenantId, fields.appId, fields.fieldId],
  }),
]);

/**
 * P4-T1: record <-> category assignments. Category nodes live in the
 * versioned app_versions.category_configuration JSONB (identity = node id,
 * stable across schema versions), so category_id has no FK target table;
 * integrity (node exists in the published tree, delete-with-records is
 * refused) is enforced by the category service and publish preflight.
 */
export const recordCategories = pgTable('record_categories', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  categoryId: uuid('category_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.categoryId] }),
  index('record_categories_category_idx').on(t.tenantId, t.appId, t.categoryId),
  foreignKey({
    name: 'record_categories_app_fk',
    columns: [t.tenantId, t.appId],
    foreignColumns: [apps.tenantId, apps.id],
  }),
  foreignKey({
    name: 'record_categories_record_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
]);

export const recordReferences = pgTable('record_references', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  targetAppId: uuid('target_app_id').notNull(),
  targetRecordId: uuid('target_record_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.fieldId] }),
  foreignKey({
    columns: [t.tenantId, t.appId, t.fieldId],
    foreignColumns: [fields.tenantId, fields.appId, fields.fieldId],
  }),
  foreignKey({
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    name: 'record_references_target_fk',
    columns: [t.tenantId, t.targetAppId, t.targetRecordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
]);

export const recordComments = pgTable('record_comments', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  authorId: uuid('author_id').notNull(),
  body: text().notNull(),
  parentId: uuid('parent_id'),
  formattedSpans: jsonb('formatted_spans').$type<{ offset: number; length: number; html: string }[]>(),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
  importJobId: uuid('import_job_id'),
  sourceActorId: text('source_actor_id'),
  sourceActorName: text('source_actor_name'),
  sourceTimestamp: time('source_timestamp'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.id] }),
  foreignKey({
    name: 'record_comments_record_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    name: 'record_comments_author_fk',
    columns: [t.tenantId, t.authorId],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
  foreignKey({ columns: [t.tenantId, t.importJobId], foreignColumns: [importJobs.tenantId, importJobs.id] }),
  foreignKey({
    name: 'record_comments_parent_fk',
    columns: [t.tenantId, t.appId, t.recordId, t.parentId],
    foreignColumns: [t.tenantId, t.appId, t.recordId, t.id],
  }),
  index('record_comments_parent_idx').on(t.tenantId, t.appId, t.recordId, t.parentId),
  index('record_comments_page_idx').on(t.tenantId, t.appId, t.recordId, t.createdAt.desc(), t.id.desc()),
]);

export const commentMentions = pgTable('comment_mentions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  commentId: uuid('comment_id').notNull(),
  userId: uuid('user_id').notNull(),
  offset: integer().notNull(),
  length: integer().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.commentId, t.offset] }),
  foreignKey({
    name: 'comment_mentions_comment_fk',
    columns: [t.tenantId, t.appId, t.recordId, t.commentId],
    foreignColumns: [recordComments.tenantId, recordComments.appId, recordComments.recordId, recordComments.id],
  }),
  foreignKey({
    name: 'comment_mentions_user_fk',
    columns: [t.tenantId, t.userId],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
]);

export const recordEvents = pgTable('record_events', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  eventId: uuid('event_id').notNull().defaultRandom(),
  recordId: uuid('record_id').notNull(),
  recordRevision: integer('record_revision').notNull(),
  schemaVersion: integer('schema_version').notNull(),
  actorId: uuid('actor_id').notNull(),
  source: text().notNull(),
  kind: text().notNull(),
  objectType: text('object_type').notNull().default('record'),
  objectId: uuid('object_id'),
  occurredAt: time('occurred_at').notNull().defaultNow(),
  changes: jsonb().$type<FieldChange[]>().notNull(),
  snapshotData: jsonb('snapshot_data').$type<RecordData>().notNull().default(sql`'{}'::jsonb`),
  historySnapshot: jsonb('history_snapshot').$type<RecordData>(),
  restoredFromRevision: integer('restored_from_revision'),
  importJobId: uuid('import_job_id'),
  sourceActorId: text('source_actor_id'),
  sourceTimestamp: time('source_timestamp'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.eventId] }),
  unique().on(t.tenantId, t.appId, t.recordId, t.recordRevision),
  foreignKey({
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    columns: [t.tenantId, t.appId, t.schemaVersion],
    foreignColumns: [appVersions.tenantId, appVersions.appId, appVersions.version],
  }),
  foreignKey({ columns: [t.tenantId, t.actorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const workflowEvents = pgTable('workflow_events', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  eventId: uuid('event_id').notNull(),
  eventType: text('event_type').$type<'transitioned' | 'rejected'>().notNull().default('transitioned'),
  workflowId: uuid('workflow_id').notNull(),
  actionId: uuid('action_id'),
  fromStateId: uuid('from_state_id'),
  toStateId: uuid('to_state_id').notNull(),
  reason: text(),
  actorType: text('actor_type').$type<'USER' | 'AUTOMATION' | 'API_TOKEN'>().notNull().default('USER'),
  ruleId: uuid('rule_id'),
  runId: uuid('run_id'),
  tokenId: uuid('token_id'),
  assigneeIds: jsonb('assignee_ids').$type<string[]>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.eventId] }),
  foreignKey({
    name: 'workflow_events_record_event_fk',
    columns: [t.tenantId, t.appId, t.eventId],
    foreignColumns: [recordEvents.tenantId, recordEvents.appId, recordEvents.eventId],
  }),
  foreignKey({
    name: 'workflow_events_action_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.actionId],
    foreignColumns: [workflowActions.tenantId, workflowActions.appId, workflowActions.workflowId, workflowActions.id],
  }),
  foreignKey({
    name: 'workflow_events_from_state_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.fromStateId],
    foreignColumns: [workflowStates.tenantId, workflowStates.appId, workflowStates.workflowId, workflowStates.id],
  }),
  foreignKey({
    name: 'workflow_events_to_state_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.toStateId],
    foreignColumns: [workflowStates.tenantId, workflowStates.appId, workflowStates.workflowId, workflowStates.id],
  }),
]);

// B2-F X-W9 (migration 0108): approval comments. A row is written inside
// the same transaction as the workflow action it accompanies (persist()
// for transitions, the vote insert for a non-completing countersign vote).
// Approval comments are business evidence: there is no in-place edit and
// no ordinary delete. A correction is an appended row pointing at the
// original (correctionOf + correctionReason); a privacy redaction is a
// separate compliance path that wipes body but preserves the row, its
// author and its timestamp. Runtime grants mirror this: SELECT, INSERT,
// and UPDATE only of (body, redactedAt, redactedBy, redactionReason).
export const workflowComments = pgTable('workflow_comments', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  workflowId: uuid('workflow_id').notNull(),
  actionId: uuid('action_id'),
  eventId: uuid('event_id'),
  countersignInstanceId: uuid('countersign_instance_id'),
  authorId: uuid('author_id').notNull(),
  body: text().notNull(),
  correctionOf: uuid('correction_of'),
  correctionReason: text('correction_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
  redactedAt: time('redacted_at'),
  redactedBy: uuid('redacted_by'),
  redactionReason: text('redaction_reason'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.id] }),
  check('workflow_comments_body_length', sql`char_length(${t.body}) <= 2000`),
  check('workflow_comments_correction_reason_length', sql`${t.correctionReason} IS NULL OR char_length(${t.correctionReason}) <= 2000`),
  check('workflow_comments_redaction_reason_length', sql`${t.redactionReason} IS NULL OR char_length(${t.redactionReason}) <= 2000`),
  index('workflow_comments_page_idx').on(t.tenantId, t.appId, t.recordId, t.createdAt, t.id),
  foreignKey({
    name: 'workflow_comments_record_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    name: 'workflow_comments_author_fk',
    columns: [t.tenantId, t.authorId],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
  foreignKey({
    name: 'workflow_comments_event_fk',
    columns: [t.tenantId, t.appId, t.eventId],
    foreignColumns: [recordEvents.tenantId, recordEvents.appId, recordEvents.eventId],
  }),
  foreignKey({
    name: 'workflow_comments_action_fk',
    columns: [t.tenantId, t.appId, t.workflowId, t.actionId],
    foreignColumns: [workflowActions.tenantId, workflowActions.appId, workflowActions.workflowId, workflowActions.id],
  }),
  foreignKey({
    name: 'workflow_comments_correction_fk',
    columns: [t.tenantId, t.appId, t.recordId, t.correctionOf],
    foreignColumns: [t.tenantId, t.appId, t.recordId, t.id],
  }),
  foreignKey({
    name: 'workflow_comments_countersign_fk',
    columns: [t.tenantId, t.appId, t.countersignInstanceId],
    foreignColumns: [workflowCountersignInstances.tenantId, workflowCountersignInstances.appId, workflowCountersignInstances.id],
  }),
]);

export const outbox = pgTable('outbox', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  eventId: uuid('event_id').notNull(),
  topic: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  notifications: jsonb().$type<NotificationDelivery[]>().notNull().default(sql`'[]'::jsonb`),
  processedAt: time('processed_at'),
  automationProcessedAt: time('automation_processed_at'),
  rootCausationId: uuid('root_causation_id'),
  parentRunId: uuid('parent_run_id'),
  causationDepth: integer('causation_depth').notNull().default(0),
  originRuleId: uuid('origin_rule_id'),
  originActionId: uuid('origin_action_id'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.eventId] }),
  foreignKey({
    columns: [t.tenantId, t.appId, t.eventId],
    foreignColumns: [recordEvents.tenantId, recordEvents.appId, recordEvents.eventId],
  }),
]);

export type AutomationConditionOperator = 'eq' | 'ne' | 'gt' | 'lt' | 'gte' | 'lte' | 'contains' |
  'not_contains' | 'empty' | 'nonempty' | 'in' | 'contains_any' | 'contains_all' | 'changed_to';
export type AutomationRuleConfig = {
  schemaVersion: number;
  /** J5 / U-J-17 stand-in: free-text scenario group label. */
  group?: string;
  trigger: {
    eventType: 'record.created' | 'record.updated' | 'record.deleted' | 'workflow.transitioned' | 'workflow.rejected' | 'schedule.fixed' | 'schedule.dateRelative' | 'connector.fileChanged' | 'connector.excelRowAdded';
    fieldId?: string;
    oldValue?: unknown;
    newValue?: unknown;
    fromStateId?: string;
    toStateId?: string;
    allowManual?: boolean;
    schedule?: {
      cadence: 'daily' | 'weekly' | 'monthly';
      localTime: string;
      timezone: string;
      weekdays?: number[];
      monthDay?: number;
      missedRunPolicy?: 'skip' | 'catch_up_latest';
    };
    dateRelative?: {
      source: 'field' | 'createdAt';
      fieldId?: string;
      offsetDays: number;
      localTime: string;
      timezone: string;
    };
    /** J5-3: polling differential detection over a OneDrive connection.
     * When an external file is added/changed, the engine materializes
     * one record in the rule's own app from fileMappings and runs the
     * rule's actions on it. `source` mappings read RESERVED keys of the
     * changed item (filename / fileid / fileurl / filesize /
     * filemodified / changekind / file), never app fields. */
    connectorFileWatch?: {
      connectionId: string;
      folderItemId?: string;
      /** J5-4: the SharePoint site drive this watch polls; omitted for
       * OneDrive watches (the account's own drive). */
      driveId?: string;
      kinds?: ('added' | 'changed')[];
      fileMappings: {
        targetFieldId: string;
        mode: 'constant' | 'source';
        value?: unknown;
        sourceFieldId?: string;
      }[];
    };
    /** J5-5: polling new-row detection over an Excel workbook table.
     * When a row whose key-column value was not present at the
     * previous poll appears, the engine materializes one record in
     * the rule's own app from rowMappings and runs the rule's actions
     * on it. `source` mappings read a table COLUMN by header name (or
     * the reserved keys rowkey / rownumber), never app fields. The
     * workbook is addressed by exactly one of itemId / itemPath. */
    connectorExcelWatch?: {
      connectionId: string;
      itemId?: string;
      itemPath?: string;
      tableName: string;
      keyColumn: string;
      rowMappings: {
        targetFieldId: string;
        mode: 'constant' | 'source';
        value?: unknown;
        sourceFieldId?: string;
      }[];
    };
  };
  conditions: {
    eventSnapshot: { operator: 'and' | 'or'; groups: { conditions: {
      fieldId: string; operator: AutomationConditionOperator; value?: unknown;
    }[] }[] };
    currentState: { operator: 'and' | 'or'; groups: { conditions: {
      fieldId: string; operator: AutomationConditionOperator; value?: unknown;
    }[] }[] };
  };
  actions: {
    actionId: string; type: string; targetAppId?: string; targetFieldIds?: string[];
    notify?: {
      recipientUserIds?: string[]; recipientGroupIds?: string[]; recipientFieldId?: string;
      recipientAssignee?: boolean; title?: string; body?: string;
    };
    updates?: { fieldId: string; mode: 'set' | 'increment' | 'decrement' | 'clear' | 'copy'; value?: unknown; sourceFieldId?: string }[];
    mappings?: { targetFieldId: string; mode: 'constant' | 'source'; value?: unknown; sourceFieldId?: string }[];
    workflowActionId?: string;
    webhook?: { endpointId: string };
    /** J5 wave 1: connector action payload (CONNECTOR_* types). */
    connector?: {
      connectionId: string;
      teamId?: string; channelId?: string; calendarId?: string;
      message?: string; subject?: string; body?: string;
      start?: string; end?: string; durationMinutes?: number;
      timeZone?: string; toRecipients?: string[]; errorNotifyEmail?: boolean;
      /** J5-3 OneDrive: upload source attachment field; download target
       * attachment field; download item addressed by id or by path. */
      sourceFieldId?: string; folderPath?: string;
      itemId?: string; itemPath?: string; targetFieldId?: string;
      /** J5-4 SharePoint: named site drive (file actions), site/list
       * (append item), parent item + folder name (create folder), and
       * the list field values of the append (column names are Graph
       * list column internal names, never app fields). */
      driveId?: string;
      siteId?: string; listId?: string;
      parentItemId?: string; folderName?: string;
      itemFields?: {
        name: string;
        mode: 'constant' | 'source';
        value?: unknown;
        sourceFieldId?: string;
      }[];
      /** J5-5 Excel: workbook table actions address the workbook by
       * itemId / itemPath (shared with OneDrive above) plus a table
       * name and the key column that gives rows their identity;
       * excelColumns carries the per-column values (record field or
       * constant). The cell action names a worksheet, an A1 address
       * and a templated value. */
      tableName?: string; keyColumn?: string;
      worksheet?: string; cellAddress?: string; cellValue?: string;
      excelColumns?: {
        column: string;
        mode: 'constant' | 'source';
        value?: unknown;
        sourceFieldId?: string;
      }[];
    };
  }[];
};

export const automationRules = pgTable('automation_rules', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  currentVersion: integer('current_version'),
  enabled: boolean().notNull().default(false),
  authPausedAt: time('auth_paused_at'),
  authPauseReason: text('auth_pause_reason'),
  archivedAt: time('archived_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('automation_rules_app_idx').on(t.tenantId, t.appId, t.enabled),
]);

export const automationRuleVersions = pgTable('automation_rule_versions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  version: integer().notNull(),
  schemaVersion: integer('schema_version').notNull(),
  sourceSchemaVersion: integer('source_schema_version').notNull().default(1),
  trigger: jsonb('trigger_json').$type<AutomationRuleConfig['trigger']>().notNull(),
  conditions: jsonb('condition_json').$type<AutomationRuleConfig['conditions']>().notNull(),
  actions: jsonb('actions_json').$type<AutomationRuleConfig['actions']>().notNull(),
  groupName: text('group_name'),
  status: text().$type<'draft' | 'published' | 'archived'>().notNull().default('draft'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  publishedBy: uuid('published_by'),
  publishedAt: time('published_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.ruleId, t.version] }),
  unique().on(t.tenantId, t.appId, t.ruleId, t.version),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId], foreignColumns: [automationRules.tenantId, automationRules.appId, automationRules.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.sourceSchemaVersion], foreignColumns: [appVersions.tenantId, appVersions.appId, appVersions.version] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.publishedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('automation_rule_version_status', sql`${t.status} IN ('draft','published','archived')`),
]);

export const automationGrants = pgTable('automation_grants', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  id: uuid().notNull().defaultRandom(),
  sourceAppId: uuid('source_app_id').notNull(),
  readableFieldIds: jsonb('readable_field_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  targetAppIds: jsonb('target_app_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  writableFieldIds: jsonb('writable_field_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  allowedOperations: jsonb('allowed_operations').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  approvedBy: uuid('approved_by').notNull(),
  approvedAt: time('approved_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
  revokedBy: uuid('revoked_by'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.ruleId, t.ruleVersion),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId, t.ruleVersion], foreignColumns: [automationRuleVersions.tenantId, automationRuleVersions.appId, automationRuleVersions.ruleId, automationRuleVersions.version] }),
  foreignKey({ columns: [t.tenantId, t.sourceAppId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.approvedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.revokedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const automationRuns = pgTable('automation_runs', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  eventId: uuid('event_id'),
  triggerIdentity: text('trigger_identity').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  recordId: uuid('record_id').notNull(),
  batchId: uuid('batch_id'),
  rootCausationId: uuid('root_causation_id').notNull(),
  parentRunId: uuid('parent_run_id'),
  causationDepth: integer('causation_depth').notNull(),
  originRuleId: uuid('origin_rule_id'),
  originActionId: uuid('origin_action_id'),
  status: text().notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  lastError: text('last_error'),
  startedAt: time('started_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.idempotencyKey),
  unique().on(t.tenantId, t.id),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId, t.ruleVersion], foreignColumns: [automationRuleVersions.tenantId, automationRuleVersions.appId, automationRuleVersions.ruleId, automationRuleVersions.version] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.eventId], foreignColumns: [outbox.tenantId, outbox.appId, outbox.eventId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
  check('automation_run_status', sql`${t.status} IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','SKIPPED_CONDITION','SKIPPED_STALE','SKIPPED_UNAUTHORIZED','BLOCKED_CYCLE','CHAIN_DEPTH_EXCEEDED','CHAIN_PAUSED')`),
  index('automation_runs_history_idx').on(t.tenantId, t.appId, t.ruleId, t.startedAt.desc()),
]);

export const automationRunActions = pgTable('automation_run_actions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  runId: uuid('run_id').notNull(),
  actionId: uuid('action_id').notNull(),
  position: integer().notNull(),
  status: text().notNull(),
  attemptCount: integer('attempt_count').notNull().default(0),
  idempotencyKey: text('idempotency_key').notNull(),
  resultRef: text('result_ref'),
  errorCode: text('error_code'),
  startedAt: time('started_at'),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.runId, t.actionId] }),
  unique().on(t.tenantId, t.idempotencyKey),
  foreignKey({ columns: [t.tenantId, t.appId, t.runId], foreignColumns: [automationRuns.tenantId, automationRuns.appId, automationRuns.id] }),
  check('automation_action_status', sql`${t.status} IN ('PENDING','SUCCEEDED','FAILED','NOT_EXECUTED')`),
]);

export const automationSchedules = pgTable('automation_schedules', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  recordId: uuid('record_id').notNull(),
  scheduleKey: text('schedule_key').notNull(),
  dueAt: time('due_at').notNull(),
  status: text().notNull().default('PENDING'),
  invalidatedAt: time('invalidated_at'),
  invalidationReason: text('invalidation_reason'),
  sourceDate: text('source_date'),
  claimToken: uuid('claim_token'),
  claimedAt: time('claimed_at'),
  executedAt: time('executed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.ruleId, t.ruleVersion, t.recordId, t.scheduleKey),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId, t.ruleVersion], foreignColumns: [automationRuleVersions.tenantId, automationRuleVersions.appId, automationRuleVersions.ruleId, automationRuleVersions.version] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
  check('automation_schedules_status', sql`${t.status} IN ('PENDING','SUCCEEDED','FAILED','INVALIDATED','MISSED','LATE','CANCELLED')`),
]);

export const automationCadencePlans = pgTable('automation_cadence_plans', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  timezone: text().notNull(),
  cadence: text().notNull(),
  localTime: text('local_time').notNull(),
  weekdays: jsonb().$type<number[]>(),
  monthDay: integer('month_day'),
  missedRunPolicy: text('missed_run_policy').notNull().default('skip'),
  status: text().notNull().default('ACTIVE'),
  invalidationReason: text('invalidation_reason'),
  nextDueAt: time('next_due_at').notNull(),
  nextSlotKey: text('next_slot_key').notNull(),
  lastCompletedSlot: text('last_completed_slot'),
  claimToken: uuid('claim_token'),
  claimedAt: time('claimed_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.ruleId, t.ruleVersion),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId, t.ruleVersion], foreignColumns: [automationRuleVersions.tenantId, automationRuleVersions.appId, automationRuleVersions.ruleId, automationRuleVersions.version] }),
  check('automation_cadence_plans_cadence', sql`${t.cadence} IN ('daily','weekly','monthly')`),
  check('automation_cadence_plans_policy', sql`${t.missedRunPolicy} IN ('skip','catch_up_latest')`),
  check('automation_cadence_plans_status', sql`${t.status} IN ('ACTIVE','INVALIDATED')`),
]);

export const automationCadenceSlots = pgTable('automation_cadence_slots', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  planId: uuid('plan_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  slotKey: text('slot_key').notNull(),
  localDate: text('local_date').notNull(),
  scheduledFor: time('scheduled_for').notNull(),
  isCatchup: boolean('is_catchup').notNull().default(false),
  status: text().notNull().default('CLAIMED'),
  batchId: uuid('batch_id'),
  claimToken: uuid('claim_token'),
  cursorRecordId: uuid('cursor_record_id'),
  processedCount: integer('processed_count').notNull().default(0),
  lastError: text('last_error'),
  createdAt: time('created_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.ruleId, t.ruleVersion, t.slotKey),
  foreignKey({ columns: [t.tenantId, t.appId, t.planId], foreignColumns: [automationCadencePlans.tenantId, automationCadencePlans.appId, automationCadencePlans.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId, t.ruleVersion], foreignColumns: [automationRuleVersions.tenantId, automationRuleVersions.appId, automationRuleVersions.ruleId, automationRuleVersions.version] }),
  check('automation_cadence_slots_status', sql`${t.status} IN ('CLAIMED','COMPLETED','SKIPPED_NONEXISTENT_TIME','SKIPPED_MISSED','FAILED')`),
]);

export const automationDateBackfills = pgTable('automation_date_backfills', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  status: text().notNull().default('RUNNING'),
  cursorRecordId: uuid('cursor_record_id'),
  processedCount: integer('processed_count').notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.ruleId, t.ruleVersion),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId, t.ruleVersion], foreignColumns: [automationRuleVersions.tenantId, automationRuleVersions.appId, automationRuleVersions.ruleId, automationRuleVersions.version] }),
  check('automation_date_backfills_status', sql`${t.status} IN ('RUNNING','COMPLETED')`),
  check('automation_date_backfills_processed_count', sql`${t.processedCount} >= 0`),
]);

export const automationProblemChains = pgTable('automation_problem_chains', {
  tenantId: tenantId(),
  rootCausationId: uuid('root_causation_id').notNull(),
  reason: text().notNull(),
  lastRunId: uuid('last_run_id'),
  pausedAt: time('paused_at').notNull().defaultNow(),
  resumedAt: time('resumed_at'),
  resumedBy: uuid('resumed_by'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.rootCausationId] }),
  foreignKey({ columns: [t.tenantId, t.lastRunId], foreignColumns: [automationRuns.tenantId, automationRuns.id] }),
  foreignKey({ columns: [t.tenantId, t.resumedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const automationWebhookDeliveries = pgTable('automation_webhook_deliveries', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  runId: uuid('run_id').notNull(),
  actionId: uuid('action_id').notNull(),
  deliveryId: uuid('delivery_id').notNull().defaultRandom(),
  endpointId: uuid('endpoint_id'),
  endpointUrl: text('endpoint_url'),
  policy: text(),
  keyVersion: integer('key_version'),
  payload: jsonb().$type<Record<string, unknown>>(),
  payloadHash: text('payload_hash'),
  claimToken: uuid('claim_token'),
  claimedAt: time('claimed_at'),
  updatedAt: time('updated_at').notNull().defaultNow(),
  requestSummary: jsonb('request_summary').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  signatureVersion: text('signature_version'),
  attempts: integer().notNull().default(0),
  nextAttemptAt: time('next_attempt_at'),
  responseStatus: integer('response_status'),
  status: text().notNull().default('PENDING'),
  errorType: text('error_type'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.deliveryId),
  unique().on(t.tenantId, t.runId, t.actionId),
  foreignKey({ columns: [t.tenantId, t.appId, t.runId, t.actionId], foreignColumns: [automationRunActions.tenantId, automationRunActions.appId, automationRunActions.runId, automationRunActions.actionId] }),
  check('automation_webhook_status', sql`${t.status} IN ('PENDING','SUCCEEDED','RETRY_SCHEDULED','DELIVERY_UNCERTAIN','PERMANENT_FAILED','MANUAL_REVIEW_REQUIRED')`),
]);

export const automationWebhookEndpoints = pgTable('automation_webhook_endpoints', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  url: text().notNull(),
  policy: text().notNull(),
  secretEnc: text('secret_enc').notNull(),
  credentialPending: boolean('credential_pending').notNull().default(false),
  keyVersion: integer('key_version').notNull().default(1),
  previousSecretEnc: text('previous_secret_enc'),
  previousKeyVersion: integer('previous_key_version'),
  rotatedAt: time('rotated_at'),
  validatedUrlHash: text('validated_url_hash'),
  validatedAt: time('validated_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('automation_webhook_endpoints_policy', sql`${t.policy} IN ('AUTO_RETRY_AT_LEAST_ONCE','MANUAL_ON_UNCERTAIN')`),
]);

export const automationWebhookAttempts = pgTable('automation_webhook_attempts', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  deliveryRowId: uuid('delivery_row_id').notNull(),
  deliveryId: uuid('delivery_id').notNull(),
  attemptNumber: integer('attempt_number').notNull(),
  keyVersion: integer('key_version'),
  outcome: text().notNull(),
  httpStatus: integer('http_status'),
  errorType: text('error_type'),
  responseSummary: text('response_summary'),
  responseBytes: integer('response_bytes'),
  responseHash: text('response_hash'),
  pinnedIp: text('pinned_ip'),
  startedAt: time('started_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.deliveryRowId, t.attemptNumber),
]);

export const automationAuditEvents = pgTable('automation_audit_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version'),
  actorId: uuid('actor_id'),
  actorType: text('actor_type').notNull().default('USER'),
  action: text().notNull(),
  details: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  occurredAt: time('occurred_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.ruleId], foreignColumns: [automationRules.tenantId, automationRules.appId, automationRules.id] }),
  foreignKey({ columns: [t.tenantId, t.actorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('automation_audit_events_actor_type_check', sql`${t.actorType} IN ('USER','SYSTEM')`),
  check('automation_audit_events_actor_consistency_check', sql`(${t.actorType} = 'USER' AND ${t.actorId} IS NOT NULL) OR (${t.actorType} = 'SYSTEM' AND ${t.actorId} IS NULL)`),
  index('automation_audit_rule_idx').on(t.tenantId, t.ruleId, t.occurredAt.desc()),
]);

export const tenantAnnouncements = pgTable('tenant_announcements', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  // BATCH3-C X-W1 (migration 0111): the Todo class of the official
  // portal extension is a type under the announcement class.
  kind: text().$type<'announcement' | 'todo'>().notNull().default('announcement'),
  title: text().notNull(),
  body: text().notNull(),
  pinned: boolean().notNull().default(false),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  index('tenant_announcements_list_idx').on(t.tenantId, t.pinned, t.createdAt.desc(), t.id.desc()),
  check('tenant_announcements_kind_check', sql`${t.kind} IN ('announcement','todo')`),
  foreignKey({
    name: 'tenant_announcements_author_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
]);

export const spaceTopics = pgTable('space_topics', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  title: text().notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  archivedAt: time('archived_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.spaceId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  uniqueIndex('space_topics_one_default_idx').on(t.tenantId, t.spaceId).where(sql`${t.isDefault} AND ${t.archivedAt} IS NULL`),
]);

export interface TopicEmbed {
  kind: 'record-list' | 'chart';
  appId: string;
  viewId?: string;
  chartId?: string;
}

export const spaceTopicPosts = pgTable('space_topic_posts', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  topicId: uuid('topic_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  authorId: uuid('author_id').notNull(),
  body: text().notNull(),
  embeds: jsonb().$type<TopicEmbed[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.spaceId, t.topicId, t.id] }),
  foreignKey({
    columns: [t.tenantId, t.spaceId, t.topicId],
    foreignColumns: [spaceTopics.tenantId, spaceTopics.spaceId, spaceTopics.id],
  }),
  foreignKey({ columns: [t.tenantId, t.authorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('space_topic_posts_list_idx').on(t.tenantId, t.spaceId, t.topicId, t.createdAt.desc(), t.id.desc()),
]);

export const spaceTopicReactions = pgTable('space_topic_reactions', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  topicId: uuid('topic_id').notNull(),
  postId: uuid('post_id').notNull(),
  userId: uuid('user_id').notNull(),
  emoji: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.postId, t.userId, t.emoji] }),
  foreignKey({
    columns: [t.tenantId, t.spaceId, t.topicId, t.postId],
    foreignColumns: [spaceTopicPosts.tenantId, spaceTopicPosts.spaceId, spaceTopicPosts.topicId, spaceTopicPosts.id],
  }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const spaceAuditEvents = pgTable('space_audit_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  spaceId: uuid('space_id'),
  appId: uuid('app_id'),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  details: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  occurredAt: time('occurred_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  index('space_audit_events_space_idx').on(t.tenantId, t.spaceId, t.occurredAt.desc()),
]);

/**
 * R4 (contract III): portal composition. The layout document lives in
 * portal_versions.pages; it is never an authorization source — every widget
 * read re-evaluates EffectiveAccess against its target. Published versions
 * are immutable; rollback copies a SUPERSEDED version into a new PUBLISHED
 * row (v3 M-03) instead of moving the pointer back.
 */
export interface PortalWidgetInstance {
  instanceId: string;
  typeId: string;
  config: Record<string, unknown>;
  layout: { x: number; y: number; w: number; h: number };
}

export interface PortalPage {
  id: string;
  title: string;
  widgets: PortalWidgetInstance[];
}

export const portals = pgTable('portals', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  kind: text().$type<'home' | 'custom'>().notNull().default('custom'),
  currentPublishedVersion: integer('current_published_version'),
  currentDraftVersion: integer('current_draft_version'),
  archivedAt: time('archived_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('portals_kind_check', sql`${t.kind} IN ('home', 'custom')`),
  uniqueIndex('portals_one_home_idx').on(t.tenantId).where(sql`${t.kind} = 'home' AND ${t.archivedAt} IS NULL`),
  index('portals_list_idx').on(t.tenantId, t.archivedAt, t.createdAt, t.id),
  foreignKey({
    name: 'portals_author_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
]);

export const portalVersions = pgTable('portal_versions', {
  tenantId: tenantId(),
  portalId: uuid('portal_id').notNull(),
  version: integer().notNull(),
  status: text().$type<'DRAFT' | 'PUBLISHED' | 'SUPERSEDED'>().notNull(),
  layoutSchemaVersion: integer('layout_schema_version').notNull().default(1),
  pages: jsonb().$type<PortalPage[]>().notNull(),
  sourceVersion: integer('source_version'),
  basePublishedVersion: integer('base_published_version'),
  revision: integer().notNull().default(1),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  publishedAt: time('published_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.portalId, t.version] }),
  check('portal_versions_status_check', sql`${t.status} IN ('DRAFT', 'PUBLISHED', 'SUPERSEDED')`),
  index('portal_versions_status_idx').on(t.tenantId, t.portalId, t.status, t.version.desc()),
  foreignKey({
    name: 'portal_versions_portal_fk',
    columns: [t.tenantId, t.portalId],
    foreignColumns: [portals.tenantId, portals.id],
  }),
  foreignKey({
    name: 'portal_versions_author_fk',
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
]);

export const portalAuditEvents = pgTable('portal_audit_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  portalId: uuid('portal_id'),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  details: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  occurredAt: time('occurred_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  index('portal_audit_events_portal_idx').on(t.tenantId, t.portalId, t.occurredAt.desc()),
]);

export const notifications = pgTable('notifications', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  sourceType: text('source_type').$type<'RECORD' | 'SYSTEM' | 'SPACE' | 'PEOPLE' | 'MAIL'>().notNull().default('RECORD'),
  appId: uuid('app_id'),
  recordId: uuid('record_id'),
  eventId: uuid('event_id'),
  userId: uuid('user_id').notNull(),
  ruleKey: text('rule_key').notNull(),
  title: text().notNull(),
  body: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  readAt: time('read_at'),
  readLaterAt: time('read_later_at'),
  occurredAt: time('occurred_at').notNull().defaultNow(),
  sourceEventId: uuid('source_event_id'),
  dedupKey: text('dedup_key'),
  eventType: text('event_type'),
  targetRole: text('target_role'),
  payload: jsonb('payload').$type<Record<string, unknown>>(),
  emailState: text('email_state').$type<'pending' | 'sent' | 'skipped' | 'failed'>().notNull(),
  mergeKey: text('merge_key'),
  sources: jsonb('sources').$type<{ ruleKey: string; kind: string; at: string }[]>().notNull().default(sql`'[]'::jsonb`),
  purpose: text('purpose'),
  priority: integer('priority').notNull().default(2),
  emailAttempts: integer('email_attempts').notNull().default(0),
  emailNextAt: time('email_next_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.appId, t.eventId, t.userId, t.ruleKey),
  foreignKey({
    name: 'notification_outbox_fk',
    columns: [t.tenantId, t.appId, t.eventId],
    foreignColumns: [outbox.tenantId, outbox.appId, outbox.eventId],
  }),
  foreignKey({
    name: 'notification_record_fk',
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  foreignKey({
    name: 'notification_user_fk',
    columns: [t.tenantId, t.userId],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
  index('notifications_center_idx').on(t.tenantId, t.userId, t.createdAt.desc(), t.id.desc()),
  index('notifications_email_idx').on(t.tenantId, t.emailNextAt).where(sql`${t.emailState} = 'pending'`),
]);

export const recordCreateKeys = pgTable('record_create_keys', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  userId: uuid('user_id').notNull(),
  key: text().notNull(),
  recordId: uuid('record_id').notNull(),
  response: jsonb().$type<RecordResponse>().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.userId, t.key] }),
  foreignKey({
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const memberGroups = pgTable('member_groups', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  // B2-B seg2 (X-S5, migration 0097): tenant-unique external code.
  code: text().notNull().default(sql`(gen_random_uuid())::text`),
}, (t) => [primaryKey({ columns: [t.tenantId, t.id] }), unique('member_groups_tenant_code_unique').on(t.tenantId, t.code)]);

export const groupMembers = pgTable('group_members', {
  tenantId: tenantId(),
  groupId: uuid('group_id').notNull(),
  userId: uuid('user_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.groupId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.groupId], foreignColumns: [memberGroups.tenantId, memberGroups.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const recordUniqueValues = pgTable('record_unique_values', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  normalizedValue: text('normalized_value').notNull(),
  recordId: uuid('record_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.fieldId, t.normalizedValue] }),
  index().on(t.tenantId, t.appId, t.recordId),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
]);

export const fileState = pgEnum('file_state', ['TEMPORARY', 'READY', 'ATTACHED', 'DELETED']);

export const files = pgTable('files', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  // J2-P3-1: migration 0117 re-pointed this FK at users(tenant_id, id)
  // (anonymous public-form uploads are owned by the tenant's anonymous
  // user row, not by a tenant member); the schema declaration now
  // matches the migrated database again.
  uploadedBy: uuid('uploaded_by').notNull(),
  name: text().notNull(),
  contentType: text('content_type').notNull(),
  bytes: integer().notNull(),
  sha256: text(),
  state: fileState().notNull().default('TEMPORARY'),
  referenceCount: integer('reference_count').notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
  purgedAt: time('purged_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.uploadedBy], foreignColumns: [users.tenantId, users.id] }),
  check('file_reference_count_nonnegative', sql`${t.referenceCount} >= 0`),
]);

/**
 * R7 wave 2 (SPA): space-domain files. Dual ownership with the app domain:
 * `files` stays keyed by (tenant, app, id) for record attachments, while
 * space topic post attachments live here keyed by (tenant, space, id) with
 * a separate storage-key namespace (spaceAttachmentKey, version segment
 * 2). One row is one stored object, so tenant usage sums retained rows
 * and never double-counts.
 */
export const spaceFiles = pgTable('space_files', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  uploadedBy: uuid('uploaded_by').notNull(),
  name: text().notNull(),
  contentType: text('content_type').notNull(),
  bytes: integer().notNull(),
  sha256: text(),
  state: fileState().notNull().default('TEMPORARY'),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
  purgedAt: time('purged_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.spaceId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.spaceId], foreignColumns: [spaces.tenantId, spaces.id] }),
  foreignKey({ columns: [t.tenantId, t.uploadedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('space_files_space_idx').on(t.tenantId, t.spaceId, t.createdAt),
]);

/**
 * One reference per space file (duplicate upload = new file, never
 * shared): staged at upload (postId NULL), activated onto exactly one
 * post inside the post write transaction, released on post edit/delete
 * or staging expiry. Visibility is evaluated per request; physical
 * cleanup is modelled by space_files retention and the cleanup tasks
 * below, never by reference state alone.
 */
export const spacePostAttachments = pgTable('space_post_attachments', {
  tenantId: tenantId(),
  spaceId: uuid('space_id').notNull(),
  topicId: uuid('topic_id').notNull(),
  postId: uuid('post_id'),
  fileId: uuid('file_id').notNull(),
  uploadedBy: uuid('uploaded_by').notNull(),
  state: text().$type<'staged' | 'active' | 'released'>().notNull().default('staged'),
  createdAt: time('created_at').notNull().defaultNow(),
  activatedAt: time('activated_at'),
  releasedAt: time('released_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.fileId] }),
  foreignKey({
    columns: [t.tenantId, t.spaceId, t.fileId],
    foreignColumns: [spaceFiles.tenantId, spaceFiles.spaceId, spaceFiles.id],
  }),
  foreignKey({
    columns: [t.tenantId, t.spaceId, t.topicId, t.postId],
    foreignColumns: [spaceTopicPosts.tenantId, spaceTopicPosts.spaceId, spaceTopicPosts.topicId, spaceTopicPosts.id],
  }),
  foreignKey({ columns: [t.tenantId, t.uploadedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('space_post_attachments_state_check', sql`${t.state} IN ('staged','active','released')`),
  index('space_post_attachments_post_idx').on(t.tenantId, t.spaceId, t.postId, t.state),
  index('space_post_attachments_staged_idx').on(t.tenantId, t.spaceId, t.state, t.createdAt),
]);

/**
 * Persistent storage-object cleanup queue for space purge: rows snapshot
 * the storage key before the space row (and, by cascade, its files and
 * references) is deleted, then are worked off with retry until each
 * object is verifiably gone. No FK to spaces — a task outlives its space.
 */
export const spaceFileCleanupTasks = pgTable('space_file_cleanup_tasks', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  spaceId: uuid('space_id').notNull(),
  fileId: uuid('file_id').notNull(),
  storageKey: text('storage_key').notNull(),
  state: text().$type<'PENDING' | 'DONE' | 'FAILED'>().notNull().default('PENDING'),
  attempts: integer().notNull().default(0),
  error: text(),
  createdAt: time('created_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('space_file_cleanup_tasks_state_check', sql`${t.state} IN ('PENDING','DONE','FAILED')`),
  index('space_file_cleanup_tasks_state_idx').on(t.tenantId, t.state, t.createdAt),
]);


// R7 sub-gate B (upload plan B): a guest-uploaded file is bound at upload
// time to (user, app, attachment field, optional existing record). The
// binding is consumed when the file is attached through that exact field;
// an unattached file is never downloadable by anyone.
export const guestFileBindings = pgTable('guest_file_bindings', {
  tenantId: tenantId(),
  fileId: uuid('file_id').notNull(),
  userId: uuid('user_id').notNull(),
  appId: uuid('app_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  recordId: uuid('record_id'),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.fileId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fileId], foreignColumns: [files.tenantId, files.appId, files.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
]);

export const fileReferences = pgTable('file_references', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  fileId: uuid('file_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.fieldId, t.fileId] }),
  index().on(t.tenantId, t.appId, t.fileId),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fileId], foreignColumns: [files.tenantId, files.appId, files.id] }),
]);

/**
 * P4-T2: references from subtable (table) row attachment cells to files.
 * Kept apart from file_references because the child field id is not a row
 * in `fields`; the pair (field_id = table field, sub_field_id = child)
 * plus row_id locates the cell. Reference counting, retention and the
 * download authorization treat both tables as one reference system.
 * There is deliberately no FK to record_table_rows: row replacement
 * deletes and reinserts rows before the reference reconciliation runs in
 * the same transaction, and the service rewrites these references from
 * the same replacement set, so consistency is transactional.
 */
export const tableFileReferences = pgTable('table_file_references', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  rowId: uuid('row_id').notNull(),
  subFieldId: uuid('sub_field_id').notNull(),
  fileId: uuid('file_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.fieldId, t.rowId, t.subFieldId, t.fileId] }),
  index().on(t.tenantId, t.appId, t.fileId),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fileId], foreignColumns: [files.tenantId, files.appId, files.id] }),
]);

export const permissionAudit = pgTable('permission_audit', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  actorId: uuid('actor_id').notNull(),
  targetUserId: uuid('target_user_id').notNull(),
  recordId: uuid('record_id'),
  recordConditions: jsonb('record_conditions').$type<ViewCondition[]>(),
  occurredAt: time('occurred_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.actorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.targetUserId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const autoNumberCounters = pgTable('auto_number_counters', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  scope: text().notNull(),
  nextValue: bigint('next_value', { mode: 'bigint' }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.fieldId, t.scope] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
]);

export const issuedAutoNumbers = pgTable('issued_auto_numbers', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  scope: text().notNull(),
  number: bigint({ mode: 'bigint' }).notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.fieldId, t.scope, t.number] }),
  foreignKey({
    columns: [t.tenantId, t.appId, t.fieldId, t.scope],
    foreignColumns: [autoNumberCounters.tenantId, autoNumberCounters.appId, autoNumberCounters.fieldId, autoNumberCounters.scope],
  }),
]);

export const recordSearchValues = pgTable('record_search_values', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  kind: text().notNull(),
  value: text().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.recordId, t.fieldId, t.kind] }),
  index('record_search_values_prefix_idx').on(t.tenantId, t.appId, t.fieldId, t.kind, t.value.op('text_pattern_ops')),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
]);

export const csvImportMappings = pgTable('csv_import_mappings', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  mapping: jsonb().$type<Record<string, string | null>>().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.appId, t.name),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [users.tenantId, users.id] }),
]);

export const csvJobs = pgTable('csv_jobs', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  schemaVersion: integer('schema_version').notNull(),
  rows: jsonb().$type<{ line: number; data: RecordData; recordNo?: string; lines?: number[] }[]>().notNull(),
  headers: jsonb().$type<string[]>().notNull(),
  mapping: jsonb().$type<Record<string, string | null>>(),
  errors: jsonb().$type<{ line: number; cells: string[]; issues: unknown[] }[]>().notNull(),
  lookupColumns: jsonb('lookup_columns').$type<string[]>().notNull(),
  imported: integer().notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.schemaVersion], foreignColumns: [appVersions.tenantId, appVersions.appId, appVersions.version] }),
]);

export const apiTokens = authentication.table('api_tokens', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  issuedBy: uuid('issued_by').notNull(),
  label: text().notNull(),
  secretHash: text('secret_hash').notNull(),
  actions: jsonb().$type<ApiTokenAction[]>().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.secretHash),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.issuedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);


export const runtimeIndexState = pgEnum('runtime_index_state', ['building', 'available', 'failed']);
export const runtimeIndexes = pgTable('runtime_indexes', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  fieldId: uuid('field_id').notNull(),
  fieldType: fieldType('field_type').$type<FieldType>().notNull(),
  purpose: text().$type<IndexPurpose>().notNull(),
  reason: text().notNull(),
  state: runtimeIndexState().notNull().default('building'),
  requestedBy: uuid('requested_by').notNull(),
  requestedAt: time('requested_at').notNull().defaultNow(),
  availableAt: time('available_at'),
  failureReason: text('failure_reason'),
  problems: jsonb().$type<{ recordNo: string; value: string | null; reason: string }[]>().notNull().default(sql`'[]'::jsonb`),
  problemCount: integer('problem_count').notNull().default(0),
  retireRequested: time('retire_requested'),
  retireReason: text('retire_reason'),
  retiredAt: time('retired_at'),
  lastUsedAt: time('last_used_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
  foreignKey({ columns: [t.tenantId, t.requestedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('runtime_index_purpose', sql`${t.purpose} IN ('filter','sort','search')`),
]);

export const deploymentInstance = pgTable('deployment_instance', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  instanceId: uuid('instance_id').notNull().defaultRandom(),
});

export const exportJobs = pgTable('export_jobs', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  requestedBy: uuid('requested_by').notNull(),
  status: text().notNull().default('queued'),
  stage: text().notNull().default('queued'),
  progress: jsonb().$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
  snapshotCutoff: time('snapshot_cutoff'),
  manifest: jsonb().$type<unknown>(),
  packageSha256: text('package_sha256'),
  packageBytes: integer('package_bytes'),
  error: text(),
  attempts: integer().notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  sealedAt: time('sealed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.requestedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const importJobs = pgTable('import_jobs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  createdBy: uuid('created_by').notNull(),
  sourceExportId: text('source_export_id'),
  sourceInstanceId: text('source_instance_id'),
  sourceTenantId: text('source_tenant_id'),
  sourceAppId: text('source_app_id'),
  sourceAppCode: text('source_app_code'),
  packageSha256: text('package_sha256').notNull(),
  packageBytes: integer('package_bytes').notNull(),
  status: text().notNull().default('uploaded'),
  stage: text().notNull().default('uploaded'),
  targetAppId: uuid('target_app_id'),
  duplicateOf: uuid('duplicate_of'),
  duplicateConfirmed: boolean('duplicate_confirmed').notNull().default(false),
  entityMapping: jsonb('entity_mapping').$type<SourceIdMapRow[]>().notNull().default(sql`'[]'::jsonb`),
  userMapping: jsonb('user_mapping').$type<Record<string, string | null>>().notNull().default(sql`'{}'::jsonb`),
  groupMapping: jsonb('group_mapping').$type<Record<string, string | null>>().notNull().default(sql`'{}'::jsonb`),
  organizationMapping: jsonb('organization_mapping').$type<Record<string, string | null>>().notNull().default(sql`'{}'::jsonb`),
  dependencyDecisions: jsonb('dependency_decisions').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  pending: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  completion: text(),
  report: jsonb().$type<unknown>(),
  errorReport: jsonb('error_report').$type<unknown>(),
  error: text(),
  attempts: integer().notNull().default(0),
  executeRequested: boolean('execute_requested').notNull().default(false),
  executeTokenId: uuid('execute_token_id'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  activatedAt: time('activated_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.targetAppId], foreignColumns: [apps.tenantId, apps.id] }),
]);

export interface SourceIdMapRow {
  objectType: string;
  sourceId: string;
  targetId: string;
  status: 'created' | 'existing';
}

export const migrationAuditLog = pgTable('migration_audit_log', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  importJobId: uuid('import_job_id').notNull(),
  targetAppId: uuid('target_app_id'),
  operatorId: uuid('operator_id').notNull(),
  action: text().notNull(),
  objectType: text('object_type').notNull(),
  objectId: text('object_id'),
  fieldSurface: jsonb('field_surface').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.importJobId], foreignColumns: [importJobs.tenantId, importJobs.id] }),
  foreignKey({ columns: [t.tenantId, t.operatorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const migrationTokens = authentication.table('migration_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  importJobId: uuid('import_job_id').notNull(),
  targetAppId: uuid('target_app_id'),
  issuedBy: uuid('issued_by').notNull(),
  secretHash: text('secret_hash').notNull(),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.secretHash),
  foreignKey({ columns: [t.tenantId, t.importJobId], foreignColumns: [importJobs.tenantId, importJobs.id] }),
  foreignKey({ columns: [t.tenantId, t.issuedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

// R2: scheduled chart snapshots (periodic reports, H11). One row per
// (app, chart, schedule slot); payload is the planner result at run time.
export const chartSnapshots = pgTable('chart_snapshots', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  chartId: uuid('chart_id').notNull(),
  slotKey: text('slot_key').notNull(),
  status: text().notNull().default('ok'),
  payload: jsonb().$type<unknown>(),
  takenAt: time('taken_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.appId, t.chartId, t.slotKey),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  index('chart_snapshots_list_idx').on(t.tenantId, t.appId, t.chartId, t.takenAt.desc()),
]);

// R5: cross-app full-text search (contract IV). search_documents stores
// normalized text plus locator keys only -- never permission conclusions.
// The outbox carries change events in the same transaction as the write;
// search_index_state holds the per-tenant generation/watermark state.
export const searchDocuments = pgTable('search_documents', {
  tenantId: tenantId(),
  generation: integer().notNull(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  sourceKind: text('source_kind').$type<'record' | 'comment' | 'attachment'>().notNull(),
  fieldId: uuid('field_id'),
  commentId: uuid('comment_id'),
  docKey: text('doc_key').notNull(),
  textNormalized: text('text_normalized').notNull(),
  changeSeq: bigint('change_seq', { mode: 'number' }).notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.generation, t.appId, t.recordId, t.sourceKind, t.docKey] }),
  check('search_documents_source_kind_check', sql`${t.sourceKind} IN ('record','comment','attachment')`),
  foreignKey({
    columns: [t.tenantId, t.appId, t.recordId],
    foreignColumns: [records.tenantId, records.appId, records.id],
  }),
  index('search_documents_record_idx').on(t.tenantId, t.generation, t.recordId),
  index('search_documents_app_idx').on(t.tenantId, t.generation, t.appId, t.recordId),
]);

// R5 gate 2 (R5-05): attachment extraction outcomes, one row per file
// content version (sha256). No FK to files on purpose: file rows are
// physically purged by file maintenance; orphan rows are reaped by the
// extraction service. text_normalized is the only payload the search
// indexer projects (source_kind='attachment'); visibility is always
// re-derived at query time from the file, its references and the version.
export const fileExtractions = pgTable('file_extractions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  fileId: uuid('file_id').notNull(),
  sha256: text().notNull(),
  claimToken: uuid('claim_token'),
  status: text().$type<'processing' | 'done' | 'failed' | 'unsupported'>().notNull(),
  reasonCode: text('reason_code'),
  textNormalized: text('text_normalized'),
  extractedChars: integer('extracted_chars').notNull().default(0),
  textTruncated: boolean('text_truncated').notNull().default(false),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.fileId] }),
  check('file_extractions_status_check', sql`${t.status} IN ('processing','done','failed','unsupported')`),
  check('file_extractions_chars_check', sql`${t.extractedChars} >= 0`),
  index('file_extractions_tenant_status_idx').on(t.tenantId, t.status),
]);

export const searchIndexOutbox = pgTable('search_index_outbox', {
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
  tenantId: tenantId(),
  kind: text().$type<'record' | 'app'>().notNull(),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id'),
  txid: bigint('txid', { mode: 'number' }).notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  check('search_index_outbox_kind_check', sql`${t.kind} IN ('record','app')`),
  index('search_index_outbox_tenant_seq_idx').on(t.tenantId, t.seq),
]);

export const searchIndexState = pgTable('search_index_state', {
  tenantId: tenantId(),
  activeGeneration: integer('active_generation').notNull().default(0),
  consumedSeq: bigint('consumed_seq', { mode: 'number' }).notNull().default(0),
  buildGeneration: integer('build_generation'),
  buildSnapshotSeq: bigint('build_snapshot_seq', { mode: 'number' }),
  buildStatus: text('build_status').$type<'idle' | 'requested' | 'building' | 'failed'>().notNull().default('idle'),
  buildError: text('build_error'),
  buildStartedAt: time('build_started_at'),
  lastBuiltAt: time('last_built_at'),
  lastApplyLagMs: bigint('last_apply_lag_ms', { mode: 'number' }),
  lastRebuildBy: uuid('last_rebuild_by'),
  lastRebuildAt: time('last_rebuild_at'),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
  check('search_index_state_build_status_check', sql`${t.buildStatus} IN ('idle','requested','building','failed')`),
]);

// R7-W2 O4: reprojection task ledger. A task is created in the same
// transaction as the change that invalidates projected search text
// (schema publish with a search-relevant diff, or a directory display
// name change). Its targetSeq is the outbox seq of the app event that
// performs the reprojection; the indexer flips the task to DONE only
// once its consumed watermark passes targetSeq, so a task is never
// reported complete before the reprojection has actually been applied.
// One live (PENDING) task per app: a newer trigger raises targetSeq.
export const spaceTemplates = pgTable('space_templates', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  snapshot: jsonb().notNull(),
  sourceSpaceId: uuid('source_space_id'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

export const searchReprojectionTasks = pgTable('search_reprojection_tasks', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  reason: text().notNull(),
  status: text().$type<'PENDING' | 'DONE'>().notNull().default('PENDING'),
  targetSeq: bigint('target_seq', { mode: 'number' }).notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('search_reprojection_tasks_status_check', sql`${t.status} IN ('PENDING','DONE')`),
]);

// R6B: countersign instances/decisions (K6). The executor set is frozen
// at the first agreeing vote; decisions are one-per-user per instance.
export const workflowCountersignInstances = pgTable('workflow_countersign_instances', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  recordId: uuid('record_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  actionId: uuid('action_id').notNull(),
  fromStateId: uuid('from_state_id').notNull(),
  executorIds: jsonb('executor_ids').$type<string[]>().notNull(),
  status: text().$type<'open' | 'completed' | 'rejected' | 'cancelled'>().notNull().default('open'),
  version: integer().notNull().default(1),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.recordId], foreignColumns: [records.tenantId, records.appId, records.id] }),
  check('workflow_countersign_instances_status_check', sql`${t.status} IN ('open','completed','rejected','cancelled')`),
]);

export const workflowCountersignDecisions = pgTable('workflow_countersign_decisions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  instanceId: uuid('instance_id').notNull(),
  userId: uuid('user_id').notNull(),
  actorId: uuid('actor_id').notNull(),
  onBehalfOf: uuid('on_behalf_of'),
  reason: text(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.appId, t.instanceId, t.userId),
  foreignKey({ columns: [t.tenantId, t.appId, t.instanceId], foreignColumns: [workflowCountersignInstances.tenantId, workflowCountersignInstances.appId, workflowCountersignInstances.id] }),
]);

// R6B: tenant-level app groups (M6) -- organization only, never an ACL source.
export const appGroups = pgTable('app_groups', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.name),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const appFavorites = pgTable('app_favorites', {
  tenantId: uuid('tenant_id').notNull(),
  userId: uuid('user_id').notNull(),
  appId: uuid('app_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.userId, t.appId] }),
  foreignKey({ name: 'app_favorites_member_fk', columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  foreignKey({ name: 'app_favorites_app_fk', columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }).onDelete('cascade'),
  index('app_favorites_app_idx').on(t.tenantId, t.appId),
]);

// TRACK-T: preset-role test run (試してみる) shadow space. These tables are
// the ONLY persistence of a test run; nothing here ever promotes into the
// formal records/notifications/outbox tables (see apps/api/src/testrun.ts).
export const testrunSessions = pgTable('testrun_sessions', {
  id: uuid().notNull().defaultRandom(),
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  role: text().$type<'submitter' | 'approver'>().notNull().default('submitter'),
  status: text().$type<'active' | 'closed'>().notNull().default('active'),
  // R2 TRACK-B (B-M06): the session is bound to the draft generation it was
  // opened against; publish/discard or any draft change invalidates it.
  draftVersion: integer('draft_version'),
  configDigest: text('config_digest'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.id] }),
  unique('testrun_sessions_tenant_id_uq').on(t.tenantId, t.id),
  foreignKey({ name: 'testrun_sessions_member_fk', columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  foreignKey({ name: 'testrun_sessions_app_fk', columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }).onDelete('cascade'),
  check('testrun_sessions_role_check', sql`${t.role} IN ('submitter','approver')`),
  check('testrun_sessions_status_check', sql`${t.status} IN ('active','closed')`),
]);

export const testrunRecords = pgTable('testrun_records', {
  id: uuid().notNull().defaultRandom(),
  tenantId: tenantId(),
  sessionId: uuid('session_id').notNull(),
  appId: uuid('app_id').notNull(),
  data: jsonb().$type<Record<string, unknown>>().notNull(),
  status: text().$type<'draft' | 'submitted' | 'approved' | 'completed'>().notNull().default('draft'),
  createdByRole: text('created_by_role').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.id] }),
  unique('testrun_records_tenant_session_id_uq').on(t.tenantId, t.sessionId, t.id),
  foreignKey({ name: 'testrun_records_session_fk', columns: [t.tenantId, t.sessionId], foreignColumns: [testrunSessions.tenantId, testrunSessions.id] }).onDelete('cascade'),
  foreignKey({ name: 'testrun_records_app_fk', columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }).onDelete('cascade'),
  index('testrun_records_session_idx').on(t.tenantId, t.sessionId),
  check('testrun_records_status_check', sql`${t.status} IN ('draft','submitted','approved','completed')`),
]);

export const testrunActions = pgTable('testrun_actions', {
  id: uuid().notNull().defaultRandom(),
  tenantId: tenantId(),
  sessionId: uuid('session_id').notNull(),
  recordId: uuid('record_id'),
  kind: text().$type<'create_record' | 'notify' | 'webhook' | 'update_fields' | 'advance_workflow' | 'workflow' | 'other'>().notNull(),
  summary: jsonb().$type<Record<string, unknown>>().notNull(),
  executed: boolean().notNull().default(false),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.id] }),
  foreignKey({ name: 'testrun_actions_session_fk', columns: [t.tenantId, t.sessionId], foreignColumns: [testrunSessions.tenantId, testrunSessions.id] }).onDelete('cascade'),
  foreignKey({ name: 'testrun_actions_record_fk', columns: [t.tenantId, t.sessionId, t.recordId], foreignColumns: [testrunRecords.tenantId, testrunRecords.sessionId, testrunRecords.id] }).onDelete('cascade'),
  index('testrun_actions_session_idx').on(t.tenantId, t.sessionId),
  check('testrun_actions_kind_check', sql`${t.kind} IN ('create_record','notify','webhook','update_fields','advance_workflow','workflow','other')`),
  check('testrun_actions_executed_check', sql`${t.executed} = false`),
]);


// R6B: bulk delete tasks (F4) -- the record set is frozen at creation.
export const bulkDeleteTasks = pgTable('bulk_delete_tasks', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  recordIds: jsonb('record_ids').$type<string[]>().notNull(),
  total: integer().notNull(),
  done: integer().notNull().default(0),
  failed: jsonb().$type<{ recordId: string; error: string }[]>().notNull().default(sql`'[]'::jsonb`),
  status: text().$type<'pending' | 'running' | 'completed' | 'partial' | 'failed'>().notNull().default('pending'),
  conditionSummary: text('condition_summary').notNull(),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: time('lease_expires_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  check('bulk_delete_tasks_status_check', sql`${t.status} IN ('pending','running','completed','partial','failed')`),
]);

// R6B: login history (T5, 180-day retention) and the unified tenant
// management audit trail (T5, 365-day retention).
export const loginEvents = pgTable('login_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id'),
  loginName: text('login_name').notNull(),
  success: boolean().notNull(),
  ip: text(),
  userAgent: text('user_agent'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// R6-6C: worker failure classification monitoring (flushed per cycle).
export const workerHealth = pgTable('worker_health', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  component: text().notNull(),
  category: text().notNull(),
  failures: integer().notNull(),
  sample: text(),
  windowStart: time('window_start').notNull(),
  windowEnd: time('window_end').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  index('worker_health_tenant_time_idx').on(t.tenantId, t.windowEnd.desc(), t.id.desc()),
]);

// R7 sub-gate A (T4): tenant IP restriction. One policy row per tenant and
// its normalized CIDR allowlist rules. The per-tenant system principal is a
// users row (principal_type='system', id 00000000-0000-0000-0000-0000000000a1)
// with no credentials and no tenant_members row.
export const tenantIpPolicies = pgTable('tenant_ip_policies', {
  tenantId: tenantId(),
  enabled: boolean().notNull().default(false),
  version: integer().notNull().default(0),
  updatedBy: uuid('updated_by'),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

export const tenantIpRules = pgTable('tenant_ip_rules', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  cidr: text().notNull(),
  note: text(),
  createdBy: uuid('created_by'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.cidr),
]);

export const tenantAuditEvents = pgTable('tenant_audit_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  actorId: uuid('actor_id').notNull(),
  action: text().notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  detail: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// B2-B seg1 (U-01, migration 0096): management exception queue for
// responsibility items of a deactivated member that could not be handed over
// automatically. The original responsible subject is kept as-is.
export const memberTransferExceptions = pgTable('member_transfer_exceptions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  itemKind: text('item_kind').$type<'workflow_assignment'>().notNull().default('workflow_assignment'),
  appId: uuid('app_id').notNull(),
  recordId: uuid('record_id').notNull(),
  reason: text().$type<'no_preset_transferee' | 'preset_transferee_unavailable' | 'transfer_rejected'>().notNull(),
  status: text().$type<'open' | 'resolved'>().notNull().default('open'),
  resolution: text().$type<'transferred' | 'handled_elsewhere' | 'reactivated'>(),
  resolvedBy: uuid('resolved_by'),
  resolvedToUserId: uuid('resolved_to_user_id'),
  createdAt: time('created_at').notNull().defaultNow(),
  resolvedAt: time('resolved_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// R2: isolated desktop customization resources. Content is immutable per
// version and addressed by a tenant/app/resource hash binding. Runtime
// loading is mediated by short-lived server-issued capability tokens.
export const appCustomizationResources = pgTable('app_customization_resources', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  kind: text().notNull(),
  mimeType: text('mime_type').notNull(),
  content: text().notNull(),
  sha256: text().notNull(),
  version: integer().notNull().default(1),
  sortOrder: integer('sort_order').notNull().default(0),
  enabled: boolean().notNull().default(true),
  createdBy: uuid('created_by').notNull(),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.id] }),
  unique().on(t.tenantId, t.appId, t.id, t.sha256),
  check('app_customization_kind_check', sql`${t.kind} IN ('javascript','css')`),
  check('app_customization_mime_check', sql`${t.mimeType} IN ('text/javascript','text/css')`),
  check('app_customization_version_check', sql`${t.version} >= 1`),
  check('app_customization_sort_check', sql`${t.sortOrder} >= 0 AND ${t.sortOrder} <= 100000`),
  foreignKey({
    columns: [t.tenantId, t.appId],
    foreignColumns: [apps.tenantId, apps.id],
  }),
  foreignKey({
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
]);

export const appCustomizationResourceVersions = pgTable('app_customization_resource_versions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  resourceId: uuid('resource_id').notNull(),
  version: integer().notNull(),
  kind: text().notNull(),
  mimeType: text('mime_type').notNull(),
  content: text().notNull(),
  sha256: text().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.resourceId, t.version] }),
  check('app_customization_resource_versions_version_check', sql`${t.version} >= 1`),
  check('app_customization_resource_versions_kind_check', sql`${t.kind} IN ('javascript','css')`),
  check('app_customization_resource_versions_mime_check', sql`${t.mimeType} IN ('text/javascript','text/css')`),
  foreignKey({
    columns: [t.tenantId, t.appId, t.resourceId],
    foreignColumns: [appCustomizationResources.tenantId, appCustomizationResources.appId, appCustomizationResources.id],
  }),
  foreignKey({
    columns: [t.tenantId, t.createdBy],
    foreignColumns: [tenantMembers.tenantId, tenantMembers.userId],
  }),
]);


// X-W10 governance chain (migrations 0124-0126): customization change
// governance -- tenant settings (+ reviewer/approver pools), per-app
// exemptions, change requests with ordered candidate items, immutable
// decisions / test receipts / deployments, template library and
// capability manifests. State names are this product own definitions
// (docs/customization-governance.md).
export interface CapabilityManifest {
  record_read: { granted: boolean; note: string };
  record_write: { granted: boolean; note: string };
  network_egress: { granted: boolean; note: string; domains: string[] };
  external_notify: { granted: boolean; note: string };
  dom_custom: { granted: boolean; note: string };
}

export interface IsolationAttestation {
  noProductionRecords: boolean;
  noProductionSecrets: boolean;
  notificationsBlocked: boolean;
  webhooksBlockedOrTestTargets: boolean;
  permissionsIsolatedOnly: boolean;
  contentMatchesCandidate: boolean;
  deploymentIsSeparateAction: boolean;
  attestedBy: string;
}

export const tenantCustomizationGovernanceSettings = pgTable('tenant_customization_governance_settings', {
  tenantId: tenantId(),
  governanceEnabled: boolean('governance_enabled').notNull().default(false),
  mode: text().$type<'STANDARD' | 'SMALL_TENANT'>().notNull().default('STANDARD'),
  mandatory: boolean().notNull().default(false),
  reviewerPool: jsonb('reviewer_pool').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  approverPool: jsonb('approver_pool').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
  check('tenant_customization_governance_settings_mode_check', sql`${t.mode} IN ('STANDARD','SMALL_TENANT')`),
  foreignKey({ columns: [t.tenantId, t.updatedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationGovernanceAppExemptions = pgTable('customization_governance_app_exemptions', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  reason: text().notNull(),
  exemptedBy: uuid('exempted_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedBy: uuid('revoked_by'),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.exemptedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const CUSTOMIZATION_REQUEST_STATUSES = [
  'DRAFT', 'IN_REVIEW', 'CHANGES_REQUESTED', 'REJECTED', 'REVIEW_PASSED',
  'TEST_PASSED', 'APPROVED', 'DEPLOYED', 'WITHDRAWN', 'APPROVAL_INVALIDATED',
] as const;
export type CustomizationRequestStatus = typeof CUSTOMIZATION_REQUEST_STATUSES[number];
export const CUSTOMIZATION_REQUEST_TYPES = ['JS_CSS', 'CUSTOM_VIEW', 'CAPABILITY', 'BUNDLED'] as const;
export type CustomizationRequestType = typeof CUSTOMIZATION_REQUEST_TYPES[number];

export const customizationChangeRequests = pgTable('customization_change_requests', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  requestType: text('request_type').$type<CustomizationRequestType>().notNull(),
  title: text().notNull(),
  purpose: text().notNull(),
  applicantId: uuid('applicant_id').notNull(),
  status: text().$type<CustomizationRequestStatus>().notNull().default('DRAFT'),
  templateVersionId: uuid('template_version_id'),
  baseAppVersion: bigint('base_app_version', { mode: 'bigint' }).notNull(),
  currentDecisionRound: integer('current_decision_round').notNull().default(1),
  attentionReason: text('attention_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  submittedAt: time('submitted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('customization_change_requests_type_check', sql`${t.requestType} IN ('JS_CSS','CUSTOM_VIEW','CAPABILITY','BUNDLED')`),
  check('customization_change_requests_status_check', sql`${t.status} IN ('DRAFT','IN_REVIEW','CHANGES_REQUESTED','REJECTED','REVIEW_PASSED','TEST_PASSED','APPROVED','DEPLOYED','WITHDRAWN','APPROVAL_INVALIDATED')`),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.applicantId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationRequestItems = pgTable('customization_request_items', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  requestId: uuid('request_id').notNull(),
  position: integer().notNull(),
  itemKind: text('item_kind').$type<'CUSTOMIZATION_VERSION' | 'CUSTOM_VIEW_CANDIDATE' | 'CAPABILITY_MANIFEST'>().notNull(),
  customizationVersionId: uuid('customization_version_id'),
  customizationVersionNo: integer('customization_version_no'),
  viewCandidateRef: jsonb('view_candidate_ref').$type<Record<string, unknown>>(),
  capabilityManifestId: uuid('capability_manifest_id'),
  artifactDigest: text('artifact_digest').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.requestId, t.position),
  check('customization_request_items_kind_check', sql`${t.itemKind} IN ('CUSTOMIZATION_VERSION','CUSTOM_VIEW_CANDIDATE','CAPABILITY_MANIFEST')`),
  foreignKey({ columns: [t.tenantId, t.requestId], foreignColumns: [customizationChangeRequests.tenantId, customizationChangeRequests.id] }),
]);

export const customizationDecisions = pgTable('customization_decisions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  requestId: uuid('request_id').notNull(),
  round: integer().notNull(),
  kind: text().$type<'REVIEW' | 'APPROVAL'>().notNull(),
  decision: text().$type<'PASS' | 'APPROVE' | 'REQUEST_CHANGES' | 'REJECT'>().notNull(),
  deciderId: uuid('decider_id').notNull(),
  comment: text(),
  candidateSetDigest: text('candidate_set_digest').notNull(),
  baseAppVersion: bigint('base_app_version', { mode: 'bigint' }).notNull(),
  bindingCustomizationVersionRef: text('binding_customization_version_ref'),
  bindingArtifactDigest: text('binding_artifact_digest'),
  bindingCapabilityManifestDigest: text('binding_capability_manifest_digest'),
  bindingReviewDecisionId: uuid('binding_review_decision_id'),
  bindingTestReceiptId: uuid('binding_test_receipt_id'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.requestId, t.round, t.kind),
  foreignKey({ columns: [t.tenantId, t.requestId], foreignColumns: [customizationChangeRequests.tenantId, customizationChangeRequests.id] }),
  foreignKey({ columns: [t.tenantId, t.deciderId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationTestReceipts = pgTable('customization_test_receipts', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  requestId: uuid('request_id').notNull(),
  round: integer().notNull(),
  candidateSetDigest: text('candidate_set_digest').notNull(),
  configDigest: text('config_digest').notNull(),
  environmentKind: text('environment_kind').$type<'ISOLATED_TEST'>().notNull().default('ISOLATED_TEST'),
  isolationAttestation: jsonb('isolation_attestation').$type<IsolationAttestation>().notNull(),
  result: text().$type<'PASSED' | 'FAILED'>().notNull(),
  executedBy: uuid('executed_by').notNull(),
  detail: text(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.requestId], foreignColumns: [customizationChangeRequests.tenantId, customizationChangeRequests.id] }),
  foreignKey({ columns: [t.tenantId, t.executedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationDeployments = pgTable('customization_deployments', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  requestId: uuid('request_id').notNull(),
  approvalDecisionId: uuid('approval_decision_id').notNull(),
  bindingSnapshot: jsonb('binding_snapshot').$type<Record<string, unknown>>().notNull(),
  revalidationResult: jsonb('revalidation_result').$type<Record<string, unknown>>().notNull(),
  deployedBy: uuid('deployed_by').notNull(),
  outcome: text().$type<'SUCCEEDED' | 'FAILED'>().notNull(),
  failureReason: text('failure_reason'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.requestId], foreignColumns: [customizationChangeRequests.tenantId, customizationChangeRequests.id] }),
  foreignKey({ columns: [t.tenantId, t.approvalDecisionId], foreignColumns: [customizationDecisions.tenantId, customizationDecisions.id] }),
  foreignKey({ columns: [t.tenantId, t.deployedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationTemplates = pgTable('customization_templates', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  purpose: text().notNull(),
  scopeNote: text('scope_note').notNull(),
  maintainedBy: uuid('maintained_by').notNull(),
  status: text().$type<'ACTIVE' | 'RETIRED'>().notNull().default('ACTIVE'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.maintainedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationTemplateVersions = pgTable('customization_template_versions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  templateId: uuid('template_id').notNull(),
  version: integer().notNull(),
  contentDigest: text('content_digest').notNull(),
  capabilityManifest: jsonb('capability_manifest').$type<CapabilityManifest>().notNull(),
  itemsSnapshot: jsonb('items_snapshot').$type<Record<string, unknown>[]>().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.templateId, t.version),
  foreignKey({ columns: [t.tenantId, t.templateId], foreignColumns: [customizationTemplates.tenantId, customizationTemplates.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const customizationCapabilityManifests = pgTable('customization_capability_manifests', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  requestId: uuid('request_id'),
  manifest: jsonb().$type<CapabilityManifest>().notNull(),
  manifestDigest: text('manifest_digest').notNull(),
  declaredBy: uuid('declared_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({
    columns: [t.tenantId, t.requestId],
    foreignColumns: [customizationChangeRequests.tenantId, customizationChangeRequests.id],
  }),
  foreignKey({ columns: [t.tenantId, t.declaredBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

// R6B: app-level webhook configuration (T8) over the automation engine.
export const appWebhookConfigs = pgTable('app_webhook_configs', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  endpointId: uuid('endpoint_id').notNull(),
  events: jsonb().$type<string[]>().notNull(),
  enabled: boolean().notNull().default(false),
  ruleIds: jsonb('rule_ids').$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  generation: integer().notNull().default(0),
  retiredRuleIds: jsonb('retired_rule_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  switchToken: uuid('switch_token'),
  switchExpiresAt: time('switch_expires_at'),
  updatedBy: uuid('updated_by').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
]);


// R7 wave 2 (Q11): task-based permanent purge of soft-deleted applications.
// The task row deliberately has NO foreign key to apps -- it must outlive
// the application it destroys (audit trail). The partial unique index in
// migration 0076 is the exclusive lock: one active task per application.
export const appPurgeTaskStatus = ['PENDING', 'RUNNING', 'VERIFYING', 'COMPLETED', 'FAILED_RETRYABLE', 'MANUAL'] as const;
export type AppPurgeTaskStatus = (typeof appPurgeTaskStatus)[number];
export const appPurgeTaskStep = ['references', 'database', 'files', 'portals', 'verify'] as const;
export type AppPurgeTaskStep = (typeof appPurgeTaskStep)[number];

export const appPurgeTasks = pgTable('app_purge_tasks', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  id: uuid().notNull().defaultRandom(),
  appCode: text('app_code').notNull(),
  appName: text('app_name').notNull(),
  status: text().$type<AppPurgeTaskStatus>().notNull().default('PENDING'),
  step: text().$type<AppPurgeTaskStep>(),
  details: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  runtimeIndexIds: jsonb('runtime_index_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  error: text(),
  leaseToken: uuid('lease_token'),
  leaseExpiresAt: time('lease_expires_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  completedAt: time('completed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('app_purge_tasks_status_check', sql`${t.status} IN ('PENDING','RUNNING','VERIFYING','COMPLETED','FAILED_RETRYABLE','MANUAL')`),
  check('app_purge_tasks_step_check', sql`${t.step} IS NULL OR ${t.step} IN ('references','database','files','portals','verify')`),
  index('app_purge_tasks_app_idx').on(t.tenantId, t.appId, t.createdAt.desc()),
  index('app_purge_tasks_status_idx').on(t.tenantId, t.status, t.createdAt),
]);

export const appPurgeTaskFiles = pgTable('app_purge_task_files', {
  tenantId: tenantId(),
  taskId: uuid('task_id').notNull(),
  fileId: uuid('file_id').notNull(),
  storageKey: text('storage_key').notNull(),
  sha256: text(),
  status: text().$type<'PENDING' | 'DELETED'>().notNull().default('PENDING'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.taskId, t.fileId] }),
  foreignKey({ columns: [t.tenantId, t.taskId], foreignColumns: [appPurgeTasks.tenantId, appPurgeTasks.id] }),
  check('app_purge_task_files_status_check', sql`${t.status} IN ('PENDING','DELETED')`),
]);

// R7-J T7: OAuth 2.0 authorization server (authorization code + PKCE).
export const oauthClients = pgTable('oauth_clients', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  clientId: text('client_id').notNull(),
  name: text().notNull(),
  clientType: text('client_type').$type<'public' | 'confidential'>().notNull(),
  secretHash: text('secret_hash'),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  allowedScopes: jsonb('allowed_scopes').$type<string[]>().notNull(),
  enabled: boolean().notNull().default(true),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.clientId),
]);

export const oauthGrants = pgTable('oauth_grants', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  clientRowId: uuid('client_row_id').notNull(),
  scopes: jsonb().$type<string[]>().notNull(),
  appIds: jsonb('app_ids').$type<string[]>().notNull(),
  sessionVersionAtIssue: integer('session_version_at_issue').notNull(),
  status: text().$type<'active' | 'revoked'>().notNull().default('active'),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

export const oauthAuthorizationCodes = pgTable('oauth_authorization_codes', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  codeHash: text('code_hash').notNull(),
  grantId: uuid('grant_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  pkceChallenge: text('pkce_challenge').notNull(),
  expiresAt: time('expires_at').notNull(),
  consumedAt: time('consumed_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.codeHash),
]);

export const oauthTokens = pgTable('oauth_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  familyId: uuid('family_id').notNull(),
  grantId: uuid('grant_id').notNull(),
  codeId: uuid('code_id'),
  kind: text().$type<'access' | 'refresh'>().notNull(),
  tokenHash: text('token_hash').notNull(),
  scopes: jsonb().$type<string[]>().notNull(),
  appIds: jsonb('app_ids').$type<string[]>().notNull(),
  expiresAt: time('expires_at').notNull(),
  consumedAt: time('consumed_at'),
  revokedAt: time('revoked_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tokenHash),
]);

export const oauthConsentTransactions = pgTable('oauth_consent_transactions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  sessionVersion: integer('session_version').notNull(),
  clientRowId: uuid('client_row_id').notNull(),
  redirectUri: text('redirect_uri').notNull(),
  scopes: jsonb().$type<string[]>().notNull(),
  appIds: jsonb('app_ids').$type<string[]>().notNull(),
  codeChallenge: text('code_challenge').notNull(),
  state: text(),
  csrfHash: text('csrf_hash').notNull(),
  expiresAt: time('expires_at').notNull(),
  decidedAt: time('decided_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// Batch2-A W3 SAML SSO (migration 0093). Single IdP per tenant,
// SP-initiated; protocol processing is done by @node-saml/node-saml.
export const tenantSamlConfigs = pgTable('tenant_saml_configs', {
  tenantId: tenantId(),
  enabled: boolean().notNull().default(false),
  idpEntityId: text('idp_entity_id'),
  idpSsoUrl: text('idp_sso_url'),
  nameIdFormat: text('name_id_format').$type<'emailAddress' | 'persistent' | 'unspecified'>().notNull().default('emailAddress'),
  enforceSamlOnly: boolean('enforce_saml_only').notNull().default(false),
  publicBaseUrl: text('public_base_url'),
  postLogoutRedirectUrl: text('post_logout_redirect_url'),
  breakGlassAllowedCidrs: text('break_glass_allowed_cidrs').array().notNull().default(sql`'{}'`),
  securityContactUserId: uuid('security_contact_user_id'),
  version: integer().notNull().default(0),
  updatedBy: uuid('updated_by'),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

export const tenantSamlIdpCertificates = pgTable('tenant_saml_idp_certificates', {
  tenantId: tenantId(),
  slot: text().$type<'current' | 'next'>().notNull(),
  certificatePem: text('certificate_pem').notNull(),
  fingerprintSha256: text('fingerprint_sha256').notNull(),
  notBefore: time('not_before').notNull(),
  notAfter: time('not_after').notNull(),
  activatedAt: time('activated_at').notNull(),
  revokedAt: time('revoked_at'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.slot] }),
]);

export const samlAuthnRequests = pgTable('saml_authn_requests', {
  tenantId: tenantId(),
  requestId: text('request_id').notNull(),
  relayStateHash: text('relay_state_hash').notNull(),
  browserBindingHash: text('browser_binding_hash').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  expiresAt: time('expires_at').notNull(),
  consumedAt: time('consumed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.requestId] }),
]);

export const samlLoginHandoffs = pgTable('saml_login_handoffs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  codeHash: text('code_hash').notNull(),
  userId: uuid('user_id').notNull(),
  sessionVersion: integer('session_version').notNull(),
  factorFailures: integer('factor_failures').notNull().default(0),
  expiresAt: time('expires_at').notNull(),
  consumedAt: time('consumed_at'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

export const samlIdentityLinks = pgTable('saml_identity_links', {
  tenantId: tenantId(),
  idpEntityId: text('idp_entity_id').notNull(),
  nameId: text('name_id').notNull(),
  userId: uuid('user_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.idpEntityId, t.nameId] }),
]);

// Batch2-A seg3 X-S1: Secure Access (client certificates). Public material
// only -- the platform never holds a tenant CA private key.
export const tenantSecureAccessConfigs = pgTable('tenant_secure_access_configs', {
  tenantId: tenantId(),
  mode: text().$type<'off' | 'ip_or_certificate'>().notNull().default('off'),
  trustedCidrs: text('trusted_cidrs').array().notNull().default(sql`'{}'`),
  maxCertificatesPerUser: integer('max_certificates_per_user').notNull().default(5),
  version: integer().notNull().default(0),
  updatedBy: uuid('updated_by'),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

export const tenantClientCaAnchors = pgTable('tenant_client_ca_anchors', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  label: text().notNull(),
  certificatePem: text('certificate_pem').notNull(),
  fingerprintSha256: text('fingerprint_sha256').notNull(),
  subject: text().notNull(),
  notBefore: time('not_before').notNull(),
  notAfter: time('not_after').notNull(),
  status: text().$type<'active' | 'revoked'>().notNull().default('active'),
  revokedAt: time('revoked_at'),
  revokedBy: uuid('revoked_by'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

export const userDeviceCertificates = pgTable('user_device_certificates', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  anchorId: uuid('anchor_id').notNull(),
  deviceLabel: text('device_label').notNull(),
  certificatePem: text('certificate_pem').notNull(),
  serialNumber: text('serial_number').notNull(),
  fingerprintSha256: text('fingerprint_sha256').notNull(),
  subject: text().notNull(),
  notBefore: time('not_before').notNull(),
  notAfter: time('not_after').notNull(),
  issuedAt: time('issued_at').notNull().defaultNow(),
  expiresAt: time('expires_at').notNull(),
  lastUsedAt: time('last_used_at'),
  revokedAt: time('revoked_at'),
  revokedBy: uuid('revoked_by'),
  revokeReason: text('revoke_reason').$type<'admin' | 'member_disabled'>(),
  createdBy: uuid('created_by').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// Batch2-A seg4 X-S2: BASIC perimeter gate (shared secret, NOT user
// authentication). Only the salted scrypt hash of the system-generated
// secret is stored; there is no plaintext column.
// B2-C X-M1-P (migration 0102): platform-relay send failure history.
// One row per failed send attempt; the tenant view reads the last 10
// rows within one month.
export const mailSendFailures = pgTable('mail_send_failures', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  notificationId: uuid('notification_id'),
  // J4 (migration 0119): failures of mail-account sends name the account.
  accountId: uuid('account_id'),
  recipient: text().notNull(),
  attemptedAt: time('attempted_at').notNull().defaultNow(),
  server: text().notNull(),
  error: text().notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }),
  index('mail_send_failures_recent_idx').on(t.tenantId, t.attemptedAt),
]);

// X-M1-S (migration 0103): per-tenant mail sending configuration. The
// mode picks the sending path ('platform-relay' is the X-M1-P default,
// 'tenant-smtp' is the tenant's own server). The SMTP password is
// stored only as AES-256-GCM ciphertext from the platform credential
// channel; it is never exposed through any API.
export const tenantMailConfigs = pgTable('tenant_mail_configs', {
  tenantId: tenantId(),
  mode: text().notNull().default('platform-relay'),
  fromAddress: text('from_address'),
  host: text(),
  port: integer(),
  encryption: text(),
  authEnabled: boolean('auth_enabled').notNull().default(false),
  authUser: text('auth_user'),
  passwordCiphertext: text('password_ciphertext'),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
  foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }),
]);

// B2-C X-S4 (migration 0100): tenant branding asset metadata (logo /
// login background). Bytes live in file storage under a branding key;
// only raster formats are ever accepted (PNG / JPEG / WebP, never SVG).
export const tenantBrandingAssets = pgTable('tenant_branding_assets', {
  tenantId: tenantId(),
  kind: text().notNull(),
  storageKey: text('storage_key').notNull(),
  contentType: text('content_type').notNull(),
  byteSize: integer('byte_size').notNull(),
  width: integer().notNull(),
  height: integer().notNull(),
  sha256: text().notNull(),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.kind] }),
  foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }),
  foreignKey({ columns: [t.tenantId, t.updatedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('tenant_branding_assets_kind_check', sql`${t.kind} IN ('logo','background')`),
  check('tenant_branding_assets_type_check', sql`${t.contentType} IN ('image/png','image/jpeg','image/webp')`),
  check('tenant_branding_assets_size_check', sql`${t.byteSize} > 0`),
  check('tenant_branding_assets_sha_check', sql`${t.sha256} ~ '^[a-f0-9]{64}$'`),
]);

export const tenantBasicGates = pgTable('tenant_basic_gates', {
  tenantId: tenantId(),
  enabled: boolean().notNull().default(false),
  secretHash: text('secret_hash'),
  secretId: uuid('secret_id'),
  secretCreatedAt: time('secret_created_at'),
  secretCreatedBy: uuid('secret_created_by'),
  version: integer().notNull().default(0),
  updatedBy: uuid('updated_by'),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

// B2-B seg2 (X-S5 closure ④, migration 0097): directory management
// credential (sbd1_). Independent credential type with fixed scopes.
export const directoryScopes = [
  'directory.users.read', 'directory.users.write', 'directory.organizations.read', 'directory.organizations.write',
  'directory.groups.read', 'directory.groups.write', 'directory.csv.import', 'directory.csv.export',
] as const;
export type DirectoryScope = (typeof directoryScopes)[number];
export const directoryTokens = authentication.table('directory_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  issuedBy: uuid('issued_by').notNull(),
  label: text().notNull(),
  secretHash: text('secret_hash').notNull(),
  scopes: jsonb().$type<DirectoryScope[]>().notNull(),
  expiresAt: time('expires_at'),
  lastUsedAt: time('last_used_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique('directory_tokens_secret_hash_unique').on(t.secretHash),
  foreignKey({ columns: [t.tenantId, t.issuedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export type DirectoryCsvTarget = 'users' | 'organizations' | 'groups' | 'user_organizations' | 'user_groups' | 'user_services';
export const directoryCsvJobs = pgTable('directory_csv_jobs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  target: text().$type<DirectoryCsvTarget>().notNull(),
  requestKey: text('request_key'),
  contentSha256: text('content_sha256').notNull(),
  status: text().$type<'previewed' | 'completed' | 'completed_with_errors' | 'failed'>().notNull().default('previewed'),
  mode: text().$type<'atomic' | 'partial'>(),
  impactDigest: text('impact_digest').notNull(),
  preview: jsonb().$type<unknown>().notNull(),
  errors: jsonb().$type<unknown[]>().notNull(),
  result: jsonb().$type<unknown>(),
  createdBy: uuid('created_by').notNull(),
  executedBy: uuid('executed_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  expiresAt: time('expires_at').notNull(),
  executedAt: time('executed_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// B2-B seg3 (X-S6 SCIM, migration 0098): provisioning connectors, the
// independent SCIM credential (sbs1_), the SCIM identity binding and the
// local sign-in invitation of externally managed members.
export const scimConnectors = pgTable('scim_connectors', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  disabledAt: time('disabled_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const scimTokens = authentication.table('scim_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  connectorId: uuid('connector_id').notNull(),
  issuedBy: uuid('issued_by').notNull(),
  secretHash: text('secret_hash').notNull(),
  expiresAt: time('expires_at').notNull(),
  lastUsedAt: time('last_used_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
  rotatedFrom: uuid('rotated_from'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique('scim_tokens_secret_hash_unique').on(t.secretHash),
  foreignKey({ columns: [t.tenantId, t.connectorId], foreignColumns: [scimConnectors.tenantId, scimConnectors.id] }),
  foreignKey({ columns: [t.tenantId, t.issuedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const scimUsers = pgTable('scim_users', {
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  connectorId: uuid('connector_id').notNull(),
  externalId: text('external_id'),
  userName: text('user_name').notNull(),
  givenName: text('given_name'),
  familyName: text('family_name'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  deprovisionedAt: time('deprovisioned_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  foreignKey({ columns: [t.tenantId, t.connectorId], foreignColumns: [scimConnectors.tenantId, scimConnectors.id] }),
]);

export const memberLocalLoginInvitations = pgTable('member_local_login_invitations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  invitedBy: uuid('invited_by').notNull(),
  status: text().$type<'pending' | 'accepted' | 'revoked' | 'expired'>().notNull().default('pending'),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  acceptedAt: time('accepted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

// CORE-B8 (U-02 / P-04, migration 0135): self-service password reset
// tokens. Same storage contract as the local-login invitations above
// (sha256 hash only, single live token per member enforced by the
// service superseding prior pending rows); 'used' is terminal and
// usedAt stamps the consumption.
export const passwordResetTokens = pgTable('password_reset_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  status: text().$type<'pending' | 'used' | 'superseded' | 'expired'>().notNull().default('pending'),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  usedAt: time('used_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('password_reset_tokens_user_idx').on(t.tenantId, t.userId, t.status),
  check('password_reset_tokens_status_check', sql`${t.status} IN ('pending','used','superseded','expired')`),
]);


// B2-B seg4 (X-S8, migration 0099): organization advance scheduling. One
// active reservation per tenant (partial unique index in the migration).
// baseline = snapshot of the organization tree + member relations at
// creation; operations = the structured change set edited while DRAFT.
export type OrganizationReservationStatus = 'DRAFT' | 'SCHEDULED' | 'APPLYING' | 'APPLIED' | 'FAILED' | 'CANCELED';

export type OrganizationReservationOperation =
  | { op: 'createOrganization'; ref: string; name: string; parentId?: string | null; parentRef?: string; code?: string }
  | { op: 'renameOrganization'; organizationId: string; name: string }
  | { op: 'moveOrganization'; organizationId: string; parentId?: string | null; parentRef?: string }
  | { op: 'deleteOrganization'; organizationId: string }
  | { op: 'moveMember'; userId: string; organizationId?: string | null; organizationRef?: string }
  | { op: 'setMemberGroups'; userId: string; groupIds: string[] };

export interface OrganizationReservationBaseline {
  organizations: { id: string; name: string; parentId: string | null; code: string }[];
  members: { userId: string; organizationId: string | null; memberKind: 'member' | 'guest'; status: MemberStatus; groupIds: string[] }[];
  groups: { id: string; name: string; code: string }[];
}

export const organizationReservations = pgTable('organization_reservations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  status: text().$type<OrganizationReservationStatus>().notNull().default('DRAFT'),
  executeAt: time('execute_at'),
  timeZone: text('time_zone').notNull(),
  baseline: jsonb().$type<OrganizationReservationBaseline>().notNull(),
  baselineHash: text('baseline_hash').notNull(),
  operations: jsonb().$type<OrganizationReservationOperation[]>().notNull().default([]),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  claimedAt: time('claimed_at'),
  appliedAt: time('applied_at'),
  failureReason: text('failure_reason'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('organization_reservations_status_check', sql`${t.status} IN ('DRAFT','SCHEDULED','APPLYING','APPLIED','FAILED','CANCELED')`),
]);

// B2-D X-W8 (migration 0105): persistent per-application request
// metering -- the single statistics store of contract III, shared by
// the public statistics endpoints and the X-W2 governance analyzer.
// attribution: 'app' (exactly one application), 'multi' (one request
// spanning several applications, counted once here and never fanned
// out) or 'none' (authenticated tenant request without an application
// context). Non-'app' rows carry the zero UUID in appId.
export type RequestAttribution = 'app' | 'multi' | 'none';
export const NO_APP_ID = '00000000-0000-0000-0000-000000000000';

const requestCounterColumns = {
  tenantId: tenantId(),
  attribution: text().$type<RequestAttribution>().notNull(),
  appId: uuid('app_id').notNull().default(NO_APP_ID),
  bucketStart: time('bucket_start').notNull(),
  total: bigint('total', { mode: 'bigint' }).notNull().default(sql`0`),
  succeeded: bigint('succeeded', { mode: 'bigint' }).notNull().default(sql`0`),
  failed: bigint('failed', { mode: 'bigint' }).notNull().default(sql`0`),
  throttled: bigint('throttled', { mode: 'bigint' }).notNull().default(sql`0`),
};

export const appRequestCountersMinute = pgTable('app_request_counters_minute', requestCounterColumns, (t) => [
  primaryKey({ columns: [t.tenantId, t.attribution, t.appId, t.bucketStart] }),
  check('app_request_counters_minute_attribution_check', sql`${t.attribution} IN ('app','multi','none')`),
  check('app_request_counters_minute_app_check', sql`(${t.attribution} = 'app') = (${t.appId} <> '00000000-0000-0000-0000-000000000000'::uuid)`),
  check('app_request_counters_minute_split_check', sql`${t.total} = ${t.succeeded} + ${t.failed} + ${t.throttled}`),
]);

export const appRequestCountersHourly = pgTable('app_request_counters_hourly', requestCounterColumns, (t) => [
  primaryKey({ columns: [t.tenantId, t.attribution, t.appId, t.bucketStart] }),
  check('app_request_counters_hourly_attribution_check', sql`${t.attribution} IN ('app','multi','none')`),
  check('app_request_counters_hourly_app_check', sql`(${t.attribution} = 'app') = (${t.appId} <> '00000000-0000-0000-0000-000000000000'::uuid)`),
  check('app_request_counters_hourly_split_check', sql`${t.total} = ${t.succeeded} + ${t.failed} + ${t.throttled}`),
]);

export const appRequestCountersDaily = pgTable('app_request_counters_daily', {
  tenantId: tenantId(),
  attribution: text().$type<RequestAttribution>().notNull(),
  appId: uuid('app_id').notNull().default(NO_APP_ID),
  localDate: date('local_date').notNull(),
  dayStartUtc: time('day_start_utc').notNull(),
  timeZone: text('time_zone').notNull(),
  total: bigint('total', { mode: 'bigint' }).notNull().default(sql`0`),
  succeeded: bigint('succeeded', { mode: 'bigint' }).notNull().default(sql`0`),
  failed: bigint('failed', { mode: 'bigint' }).notNull().default(sql`0`),
  throttled: bigint('throttled', { mode: 'bigint' }).notNull().default(sql`0`),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.attribution, t.appId, t.localDate] }),
  check('app_request_counters_daily_attribution_check', sql`${t.attribution} IN ('app','multi','none')`),
  check('app_request_counters_daily_app_check', sql`(${t.attribution} = 'app') = (${t.appId} <> '00000000-0000-0000-0000-000000000000'::uuid)`),
  check('app_request_counters_daily_split_check', sql`${t.total} = ${t.succeeded} + ${t.failed} + ${t.throttled}`),
]);

// Per-tenant metering coverage: the first bucket ever persisted.
// Statistics readers compare it with the requested day window to
// answer ok / partial / unknown instead of fabricating zeroes for
// history that was never metered.
export const statisticsMeteringState = pgTable('statistics_metering_state', {
  tenantId: tenantId(),
  coverageStart: time('coverage_start').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

// BATCH3-C X-W1 (migration 0111): per-item portal display targets.
// A portal item (application / space / announcement) with NO rows is
// visible to everyone; with rows it is visible only to the listed
// principals (user / group / organization, organization matching
// follows the space_members semantics incl. includeDescendants).
// Deliberately no FK to the item tables: items may be purged, and
// orphan target rows are inert (lookups are keyed by existing items).
export type PortalDisplayItemKind = 'app' | 'space' | 'announcement';
export type PortalDisplayPrincipalKind = 'user' | 'group' | 'organization';

export const portalDisplayTargets = pgTable('portal_display_targets', {
  tenantId: tenantId(),
  itemKind: text('item_kind').$type<PortalDisplayItemKind>().notNull(),
  itemId: uuid('item_id').notNull(),
  principalKind: text('principal_kind').$type<PortalDisplayPrincipalKind>().notNull(),
  principalId: uuid('principal_id').notNull(),
  includeDescendants: boolean('include_descendants').notNull().default(true),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.itemKind, t.itemId, t.principalKind, t.principalId] }),
  index('portal_display_targets_item_idx').on(t.tenantId, t.itemKind, t.itemId),
  check('portal_display_targets_item_kind_check', sql`${t.itemKind} IN ('app','space','announcement')`),
  check('portal_display_targets_principal_kind_check', sql`${t.principalKind} IN ('user','group','organization')`),
]);

// BATCH3-C X-W3 (migration 0111): response-duration extension of the
// X-W8 metering pipeline (U3-08). Same attribution contract and flush
// as the request counters, plus duration aggregates: total/max
// milliseconds and a 12-bucket histogram (bounds in the API metering
// module). Retention differs from the counters by decision: minute
// rows live 7 days, hourly aggregates 90 days; the hourly build is
// watermark-based (appRequestDurationState), exactly-once, and never
// moves minute rows.
const durationColumns = {
  tenantId: tenantId(),
  attribution: text().$type<RequestAttribution>().notNull(),
  appId: uuid('app_id').notNull().default(NO_APP_ID),
  bucketStart: time('bucket_start').notNull(),
  total: bigint('total', { mode: 'bigint' }).notNull().default(sql`0`),
  succeeded: bigint('succeeded', { mode: 'bigint' }).notNull().default(sql`0`),
  failed: bigint('failed', { mode: 'bigint' }).notNull().default(sql`0`),
  throttled: bigint('throttled', { mode: 'bigint' }).notNull().default(sql`0`),
  totalMs: bigint('total_ms', { mode: 'bigint' }).notNull().default(sql`0`),
  maxMs: integer('max_ms').notNull().default(0),
  buckets: bigint('buckets', { mode: 'bigint' }).array().notNull(),
};

export const appRequestDurationMinute = pgTable('app_request_duration_minute', durationColumns, (t) => [
  primaryKey({ columns: [t.tenantId, t.attribution, t.appId, t.bucketStart] }),
  check('app_request_duration_minute_attribution_check', sql`${t.attribution} IN ('app','multi','none')`),
  check('app_request_duration_minute_app_check', sql`(${t.attribution} = 'app') = (${t.appId} <> '00000000-0000-0000-0000-000000000000'::uuid)`),
  check('app_request_duration_minute_split_check', sql`${t.total} = ${t.succeeded} + ${t.failed} + ${t.throttled}`),
  check('app_request_duration_minute_buckets_check', sql`array_length(${t.buckets}, 1) = 12`),
]);

export const appRequestDurationHourly = pgTable('app_request_duration_hourly', durationColumns, (t) => [
  primaryKey({ columns: [t.tenantId, t.attribution, t.appId, t.bucketStart] }),
  check('app_request_duration_hourly_attribution_check', sql`${t.attribution} IN ('app','multi','none')`),
  check('app_request_duration_hourly_app_check', sql`(${t.attribution} = 'app') = (${t.appId} <> '00000000-0000-0000-0000-000000000000'::uuid)`),
  check('app_request_duration_hourly_split_check', sql`${t.total} = ${t.succeeded} + ${t.failed} + ${t.throttled}`),
  check('app_request_duration_hourly_buckets_check', sql`array_length(${t.buckets}, 1) = 12`),
]);

// Watermark of the duration hourly build: every closed hour strictly
// before hour_watermark has been aggregated into the hourly table.
export const appRequestDurationState = pgTable('app_request_duration_state', {
  tenantId: tenantId(),
  hourWatermark: time('hour_watermark'),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

// B2-D X-W2 (migration 0106): application governance analysis store.
// Preset rule definitions live in code (apps/api governance.ts); a
// governance_rules row is a tenant override of a preset (same code) or
// a tenant-defined custom rule. Retention: daily snapshots 90 days,
// weekly snapshots 52 weeks, violations and their events 365 days.
export type GovernanceSeverity = 'low' | 'medium' | 'high' | 'critical';
export type GovernanceRunStatus = 'queued' | 'running' | 'succeeded' | 'partial' | 'failed';
export type GovernanceViolationStatus = 'open' | 'acknowledged' | 'exempted' | 'resolved';

export const governanceRules = pgTable('governance_rules', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  code: text().notNull(),
  name: text().notNull(),
  enabled: boolean().notNull().default(true),
  severity: text().$type<GovernanceSeverity>().notNull(),
  definition: jsonb().$type<Record<string, unknown>>().notNull(),
  scope: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  version: integer().notNull().default(1),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.code),
  check('governance_rules_severity_check', sql`${t.severity} IN ('low','medium','high','critical')`),
  check('governance_rules_version_check', sql`${t.version} >= 1`),
]);

export const governanceRuleExemptions = pgTable('governance_rule_exemptions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  ruleCode: text('rule_code').notNull(),
  appId: uuid('app_id'),
  expiresAt: time('expires_at').notNull(),
  reason: text().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

export const governanceCodeApprovals = pgTable('governance_code_approvals', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  kind: text().notNull().default('custom-code'),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.appId, t.kind),
]);

export const governanceRuns = pgTable('governance_runs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  trigger: text().$type<'scheduled' | 'manual'>().notNull(),
  status: text().$type<GovernanceRunStatus>().notNull().default('queued'),
  startedAt: time('started_at'),
  finishedAt: time('finished_at'),
  analyzerVersion: text('analyzer_version').notNull(),
  rulesVersion: text('rules_version'),
  coverage: jsonb().$type<Record<string, unknown>>(),
  createdBy: uuid('created_by'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('governance_runs_trigger_check', sql`${t.trigger} IN ('scheduled','manual')`),
  check('governance_runs_status_check', sql`${t.status} IN ('queued','running','succeeded','partial','failed')`),
  uniqueIndex('governance_runs_one_running').on(t.tenantId).where(sql`${t.status} = 'running'`),
]);

export const governanceAppSnapshots = pgTable('governance_app_snapshots', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  runId: uuid('run_id').notNull(),
  appId: uuid('app_id').notNull(),
  metrics: jsonb().$type<Record<string, unknown>>().notNull(),
  scores: jsonb().$type<Record<string, unknown>>().notNull(),
  appConfigVersion: integer('app_config_version'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.runId, t.appId),
  foreignKey({ columns: [t.tenantId, t.runId], foreignColumns: [governanceRuns.tenantId, governanceRuns.id] }),
]);

export const governanceWeeklySnapshots = pgTable('governance_weekly_snapshots', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  weekStart: date('week_start').notNull(),
  appId: uuid('app_id').notNull(),
  metrics: jsonb().$type<Record<string, unknown>>().notNull(),
  scores: jsonb().$type<Record<string, unknown>>().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.weekStart, t.appId),
]);

export const governanceViolations = pgTable('governance_violations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  ruleCode: text('rule_code').notNull(),
  appId: uuid('app_id').notNull(),
  status: text().$type<GovernanceViolationStatus>().notNull().default('open'),
  severity: text().$type<GovernanceSeverity>().notNull(),
  firstSeenRunId: uuid('first_seen_run_id'),
  lastSeenRunId: uuid('last_seen_run_id'),
  firstSeenAt: time('first_seen_at').notNull(),
  lastSeenAt: time('last_seen_at').notNull(),
  resolvedAt: time('resolved_at'),
  acknowledgedBy: uuid('acknowledged_by'),
  acknowledgedAt: time('acknowledged_at'),
  exemptionId: uuid('exemption_id'),
  detail: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.ruleCode, t.appId),
  check('governance_violations_status_check', sql`${t.status} IN ('open','acknowledged','exempted','resolved')`),
  check('governance_violations_severity_check', sql`${t.severity} IN ('low','medium','high','critical')`),
]);

export const governanceViolationEvents = pgTable('governance_violation_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  violationId: uuid('violation_id').notNull(),
  runId: uuid('run_id'),
  event: text().notNull(),
  actorId: uuid('actor_id'),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('governance_violation_events_event_check', sql`${t.event} IN ('detected','persisted','acknowledged','exempted','resolved','reopened')`),
  foreignKey({ columns: [t.tenantId, t.violationId], foreignColumns: [governanceViolations.tenantId, governanceViolations.id] }),
]);

// ---------------------------------------------------------------------------
// B2-E X-W7 (migration 0107): SIEM integration. The delivery layer for the
// T5 authoritative tenant audit trail: destinations, the per-destination
// fan-out scan cursor, and per (destination, event) delivery state. The
// audit body (tenantAuditEvents above) is consumed read-only; secrets at
// rest reuse the webhook AES-256-GCM envelope (automation-webhook.ts).
// ---------------------------------------------------------------------------

export type SiemDestinationKind = 'splunk_hec' | 'sentinel_logs' | 'https_json';
export type SiemDeliveryPolicy = 'AUTO_RETRY_AT_LEAST_ONCE' | 'MANUAL_ON_UNCERTAIN';
export type SiemDeliveryStatus = 'pending' | 'sending' | 'sent' | 'acknowledged' | 'indexed'
  | 'uncertain' | 'dead' | 'permanent_failure';

export interface SiemDestinationFilter {
  modules?: string[];
  actions?: string[];
  severities?: string[];
  results?: string[];
  sourceCategories?: string[];
  targetTypes?: string[];
}

export interface SiemRedactionPolicy {
  email?: 'keep' | 'mask' | 'drop';
  displayName?: 'keep' | 'mask' | 'drop';
  ip?: 'keep' | 'mask' | 'drop';
}

export const siemDestinations = pgTable('siem_destinations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  kind: text().$type<SiemDestinationKind>().notNull(),
  enabled: boolean().notNull().default(true),
  endpointUrl: text('endpoint_url').notNull(),
  config: jsonb().$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  secretCiphertext: text('secret_ciphertext'),
  filter: jsonb().$type<SiemDestinationFilter>().notNull().default(sql`'{}'::jsonb`),
  redaction: jsonb().$type<SiemRedactionPolicy>().notNull().default(sql`'{}'::jsonb`),
  policy: text().$type<SiemDeliveryPolicy>().notNull().default('AUTO_RETRY_AT_LEAST_ONCE'),
  rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(300),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  check('siem_destinations_kind_check', sql`${t.kind} IN ('splunk_hec','sentinel_logs','https_json')`),
  check('siem_destinations_policy_check', sql`${t.policy} IN ('AUTO_RETRY_AT_LEAST_ONCE','MANUAL_ON_UNCERTAIN')`),
]);

export const siemDestinationState = pgTable('siem_destination_state', {
  tenantId: tenantId(),
  destinationId: uuid('destination_id').notNull(),
  scanCreatedAt: time('scan_created_at').notNull(),
  scanId: uuid('scan_id').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.destinationId] }),
  foreignKey({ columns: [t.tenantId, t.destinationId], foreignColumns: [siemDestinations.tenantId, siemDestinations.id] }),
]);

export const siemDeliveries = pgTable('siem_deliveries', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  destinationId: uuid('destination_id').notNull(),
  eventId: uuid('event_id').notNull(),
  eventCreatedAt: time('event_created_at').notNull(),
  payload: jsonb().$type<Record<string, unknown>>().notNull(),
  status: text().$type<SiemDeliveryStatus>().notNull().default('pending'),
  attempts: integer().notNull().default(0),
  nextAttemptAt: time('next_attempt_at').notNull().defaultNow(),
  claimUntil: time('claim_until'),
  lastError: text('last_error'),
  lastHttpStatus: integer('last_http_status'),
  ackChannel: text('ack_channel'),
  ackId: text('ack_id'),
  sentAt: time('sent_at'),
  acknowledgedAt: time('acknowledged_at'),
  indexedAt: time('indexed_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.destinationId, t.eventId),
  foreignKey({ columns: [t.tenantId, t.destinationId], foreignColumns: [siemDestinations.tenantId, siemDestinations.id] }),
  check('siem_deliveries_status_check', sql`${t.status} IN ('pending','sending','sent','acknowledged','indexed','uncertain','dead','permanent_failure')`),
]);

// B2-E X-W7: SIEM Pull API token (sba1_). Independent credential family
// (never sb1_ / sbd1_ / sbs1_ / sbo1_): own table in the authentication
// schema, own definer verification function (migration 0107), closed route
// mapping in SessionGuard (@SiemPullEndpoint handlers only). The token's
// only power is reading the tenant's audit-event Pull stream.
export const siemPullTokens = authentication.table('siem_pull_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  issuedBy: uuid('issued_by').notNull(),
  label: text().notNull(),
  secretHash: text('secret_hash').notNull(),
  expiresAt: time('expires_at'),
  lastUsedAt: time('last_used_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique('siem_pull_tokens_secret_hash_unique').on(t.secretHash),
  foreignKey({ columns: [t.tenantId, t.issuedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

// B2-G N2-F1 (plan C, migration 0114): tenant global-search token family
// (sbg1_). Independent credential family (never sb1_ / sbd1_ / sbs1_ /
// sbo1_ / sba1_): own table in the authentication schema, own definer
// verification function (migration 0114), closed route mapping in
// SessionGuard (@SearchTokenEndpoint handlers only). The token's only
// power is the tenant-wide global search read; visibility is re-derived
// per request from the issuing member's current ACL.
export const searchTokens = authentication.table('search_tokens', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  issuedBy: uuid('issued_by').notNull(),
  label: text().notNull(),
  secretHash: text('secret_hash').notNull(),
  lastUsedAt: time('last_used_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  revokedAt: time('revoked_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique('search_tokens_secret_hash_unique').on(t.secretHash),
  foreignKey({ columns: [t.tenantId, t.issuedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

// B2-G X-W6 (migration 0115): Web Push subscriptions and deliveries.
// Subscriptions are per member (endpoint unique per tenant); delivery
// state rides its own table (the siem_deliveries precedent), never the
// notifications row.
export type PushDeliveryStatus = 'pending' | 'sending' | 'sent' | 'dead' | 'permanent_failure';

export const pushSubscriptions = pgTable('push_subscriptions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  endpoint: text().notNull(),
  p256dh: text().notNull(),
  auth: text().notNull(),
  userAgent: text('user_agent'),
  createdAt: time('created_at').notNull().defaultNow(),
  lastSeenAt: time('last_seen_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.endpoint),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('push_subscriptions_endpoint_check', sql`char_length(${t.endpoint}) BETWEEN 1 AND 2048`),
]);

export const pushDeliveries = pgTable('push_deliveries', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  subscriptionId: uuid('subscription_id').notNull(),
  notificationId: uuid('notification_id').notNull(),
  status: text().$type<PushDeliveryStatus>().notNull().default('pending'),
  attempts: integer().notNull().default(0),
  nextAttemptAt: time('next_attempt_at').notNull().defaultNow(),
  claimUntil: time('claim_until'),
  lastError: text('last_error'),
  lastHttpStatus: integer('last_http_status'),
  sentAt: time('sent_at'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique().on(t.tenantId, t.subscriptionId, t.notificationId),
  foreignKey({ columns: [t.tenantId, t.subscriptionId], foreignColumns: [pushSubscriptions.tenantId, pushSubscriptions.id] }),
  foreignKey({ columns: [t.tenantId, t.notificationId], foreignColumns: [notifications.tenantId, notifications.id] }),
  check('push_deliveries_status_check', sql`${t.status} IN ('pending','sending','sent','dead','permanent_failure')`),
]);

// ---------------------------------------------------------------------------
// BATCH3-A (migration 0109): AI foundation -- AI gateway settings, BYOK
// provider keys, per-feature management (X-AI6), usage metering (U3-06)
// and the shared incremental proposal framework (U3-02). AI features are
// OFF by default; the platform default channel is environment-level
// platform configuration and never stored here.
// ---------------------------------------------------------------------------

export const AI_FEATURE_IDS = [
  'app-creation', 'record-search', 'record-analysis', 'thread-summary',
  'process-settings', 'app-review', 'app-finder',
] as const;
export type AiFeatureId = (typeof AI_FEATURE_IDS)[number];
export type AiProviderKind = 'openai-compatible' | 'anthropic' | 'gemini';
export type AiChannel = 'byok' | 'platform';
export type AiChannelPreference = 'byok-first' | 'platform-first';

export interface AiProposalReference {
  label: string;
  appId?: string;
  recordId?: string;
  fieldCode?: string;
  source?: string;
}

export interface AiProposalItem {
  id: string;
  change: 'add' | 'modify' | 'unchanged';
  title: string;
  rationale: { text: string; refs: AiProposalReference[] };
  sourceRef?: string;
  payload?: Record<string, unknown>;
  landed?: boolean;
  landedRef?: string;
}

export const tenantAiSettings = pgTable('tenant_ai_settings', {
  tenantId: tenantId(),
  masterEnabled: boolean('master_enabled').notNull().default(false),
  channelPreference: text('channel_preference').$type<AiChannelPreference>().notNull().default('byok-first'),
  byokMonthlyCap: integer('byok_monthly_cap'),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
  foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }),
  check('tenant_ai_settings_channel_preference_check', sql`${t.channelPreference} IN ('byok-first', 'platform-first')`),
  check('tenant_ai_settings_byok_cap_check', sql`${t.byokMonthlyCap} IS NULL OR ${t.byokMonthlyCap} > 0`),
]);

export const aiProviderKeys = pgTable('ai_provider_keys', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  label: text().notNull(),
  providerKind: text('provider_kind').$type<AiProviderKind>().notNull(),
  baseUrl: text('base_url'),
  secretCiphertext: text('secret_ciphertext').notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('ai_provider_keys_kind_check', sql`${t.providerKind} IN ('openai-compatible', 'anthropic', 'gemini')`),
]);

export const aiFeatureSettings = pgTable('ai_feature_settings', {
  tenantId: tenantId(),
  featureId: text('feature_id').$type<AiFeatureId>().notNull(),
  enabled: boolean().notNull().default(false),
  restrictionMode: text('restriction_mode').$type<'all' | 'selected'>().notNull().default('all'),
  allowedUserIds: jsonb('allowed_user_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  allowedGroupIds: jsonb('allowed_group_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  appScopeMode: text('app_scope_mode').$type<'all' | 'selected'>().notNull().default('all'),
  appScopeIds: jsonb('app_scope_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  keyId: uuid('key_id'),
  modelOverride: text('model_override'),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.featureId] }),
  foreignKey({ columns: [t.tenantId, t.keyId], foreignColumns: [aiProviderKeys.tenantId, aiProviderKeys.id] }),
  check('ai_feature_settings_feature_check', sql`${t.featureId} IN ('app-creation', 'record-search', 'record-analysis', 'thread-summary', 'process-settings', 'app-review', 'app-finder')`),
  check('ai_feature_settings_restriction_check', sql`${t.restrictionMode} IN ('all', 'selected')`),
  check('ai_feature_settings_app_scope_check', sql`${t.appScopeMode} IN ('all', 'selected')`),
]);

export const aiUsageEvents = pgTable('ai_usage_events', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userId: uuid('user_id').notNull(),
  featureId: text('feature_id').$type<AiFeatureId>().notNull(),
  channel: text().$type<AiChannel>().notNull(),
  provider: text().notNull(),
  model: text().notNull(),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  status: text().$type<'succeeded' | 'failed'>().notNull(),
  failureCategory: text('failure_category'),
  targetAppIds: jsonb('target_app_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  targetRecordCount: integer('target_record_count').notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('ai_usage_events_channel_check', sql`${t.channel} IN ('byok', 'platform')`),
  check('ai_usage_events_status_check', sql`${t.status} IN ('succeeded', 'failed')`),
  index('ai_usage_events_tenant_created_idx').on(t.tenantId, t.createdAt),
]);

export const aiUsageDaily = pgTable('ai_usage_daily', {
  tenantId: tenantId(),
  day: date('day').notNull(),
  featureId: text('feature_id').$type<AiFeatureId>().notNull(),
  userId: uuid('user_id').notNull(),
  channel: text().$type<AiChannel>().notNull(),
  calls: integer().notNull().default(0),
  failures: integer().notNull().default(0),
  inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
  outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.day, t.featureId, t.userId, t.channel] }),
  check('ai_usage_daily_channel_check', sql`${t.channel} IN ('byok', 'platform')`),
]);

export const aiProposals = pgTable('ai_proposals', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  kind: text().$type<'app-structure' | 'process-config'>().notNull(),
  featureId: text('feature_id').$type<AiFeatureId>().notNull(),
  targetAppId: uuid('target_app_id').notNull(),
  title: text().notNull(),
  status: text().$type<'draft' | 'partially_landed' | 'landed' | 'discarded'>().notNull().default('draft'),
  items: jsonb().$type<AiProposalItem[]>().notNull().default(sql`'[]'::jsonb`),
  createdBy: uuid('created_by').notNull(),
  decidedBy: uuid('decided_by'),
  decidedAt: time('decided_at'),
  landingNote: text('landing_note'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.targetAppId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('ai_proposals_kind_check', sql`${t.kind} IN ('app-structure', 'process-config')`),
  check('ai_proposals_status_check', sql`${t.status} IN ('draft', 'partially_landed', 'landed', 'discarded')`),
  index('ai_proposals_tenant_created_idx').on(t.tenantId, t.createdAt),
]);

// ---------------------------------------------------------------------------
// Batch 3-B (AI features): durable feature outputs. Review runs (X-AI5) and
// analysis runs (X-AI2) are point-in-time reports; thread summaries (X-AI3)
// keep superseded versions so a refresh never silently overwrites.
// ---------------------------------------------------------------------------

export interface AiReviewItem {
  /** 'rule-engine' items are X-W2 conclusions quoted verbatim (authoritative);
   * 'ai' items are model findings that survived server-side verification. */
  source: 'rule-engine' | 'ai';
  dimension: string;
  kind: 'assertion' | 'suggestion' | 'confirm' | 'rule-violation';
  title: string;
  detail: string;
  /** Verified citation for assertion items: the fact-sheet value matched. */
  citation?: { fieldCode?: string; setting: string; value: unknown };
  /** Rule violation id referenced by 'confirm' items （要確認 against X-W2). */
  ruleRef?: string;
}

export interface AiReviewStats {
  ruleItems: number;
  aiItemsReturned: number;
  aiItemsKept: number;
  /** Assertion-bearing items the server dropped because their citation did
   * not match the fact sheet (or the dimension was not AI-owned). */
  droppedAssertions: number;
  droppedOther: number;
  /** Assertions in the persisted output: zero by construction (verified). */
  falseAssertionsInOutput: number;
  misreportRate: number;
}

export const aiReviewRuns = pgTable('ai_review_runs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  items: jsonb().$type<AiReviewItem[]>().notNull().default(sql`'[]'::jsonb`),
  stats: jsonb().$type<AiReviewStats>().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('ai_review_runs_tenant_app_idx').on(t.tenantId, t.appId, t.createdAt),
]);

export interface AiAnalysisAction {
  id: string;
  title: string;
  rationale: string;
  /** Automation rule config proposed by the model, validated against the X1
   * rule schema at propose time. Null = text-only proposal (no draft path). */
  ruleName: string | null;
  ruleConfig: Record<string, unknown> | null;
  /** Set when the action was converted into an X1 draft rule. */
  draftedRuleId: string | null;
  draftedKind: 'automation' | 'reminder' | null;
}

export const aiAnalysisRuns = pgTable('ai_analysis_runs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  createdBy: uuid('created_by').notNull(),
  filter: jsonb().$type<{ viewId?: string; conditions?: unknown[] }>().notNull().default(sql`'{}'::jsonb`),
  sampleCount: integer('sample_count').notNull(),
  aggregates: jsonb().$type<Record<string, unknown>>().notNull(),
  report: text().notNull(),
  actions: jsonb().$type<AiAnalysisAction[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  index('ai_analysis_runs_tenant_app_idx').on(t.tenantId, t.appId, t.createdAt),
]);

export const aiThreadSummaries = pgTable('ai_thread_summaries', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  spaceId: uuid('space_id').notNull(),
  topicId: uuid('topic_id').notNull(),
  status: text().$type<'current' | 'superseded'>().notNull().default('current'),
  summary: text().notNull(),
  anchors: jsonb().$type<{ postId: string }[]>().notNull().default(sql`'[]'::jsonb`),
  fingerprint: text().notNull(),
  postCount: integer('post_count').notNull(),
  provider: text().notNull(),
  model: text().notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({
    columns: [t.tenantId, t.spaceId, t.topicId],
    foreignColumns: [spaceTopics.tenantId, spaceTopics.spaceId, spaceTopics.id],
  }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('ai_thread_summaries_status_check', sql`${t.status} IN ('current', 'superseded')`),
  index('ai_thread_summaries_tenant_topic_idx').on(t.tenantId, t.spaceId, t.topicId, t.createdAt),
]);

// ---------------------------------------------------------------------------
// N4 (migration 0112): N1-17 update options, plan B -- a platform-wide
// feature-gate state table (tenant x feature). Deliberately separate
// from ai_feature_settings: the AI plane keeps its own rows and is not
// migrated (main-line ruling B). The feature registry itself lives in
// code (apps/api/src/feature-gates.ts) as the single source; this table
// stores only per-tenant state overrides, so no feature_id CHECK is
// duplicated here -- the service validates ids against the registry.
// A missing row means "follow the registry factory state". States:
// 'available' (usable), 'deferred' (delivered but not enabled for the
// tenant; also the rollback-off state -- data is never deleted),
// 'preview' (tenant administrators only).
// ---------------------------------------------------------------------------

export const FEATURE_GATE_STATES = ['available', 'deferred', 'preview'] as const;
export type FeatureGateState = (typeof FEATURE_GATE_STATES)[number];

export const tenantFeatureStates = pgTable('tenant_feature_states', {
  tenantId: tenantId(),
  featureId: text('feature_id').notNull(),
  state: text().$type<FeatureGateState>().notNull(),
  updatedBy: uuid('updated_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.featureId] }),
  foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }),
  foreignKey({ columns: [t.tenantId, t.updatedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('tenant_feature_states_state_check', sql`${t.state} IN ('available','deferred','preview')`),
]);

// ---------------------------------------------------------------------------
// X-W5 (migration 0113): external applications. ONLY definitions live in
// these tables -- external record content is never persisted in SuzuBase
// (spec BATCH3D-XW5-SPEC-20261212 section 0-4 / 1.2 N3). Credentials are
// stored exclusively as gcm1 ciphertext in credential_encrypted; service
// responses only ever expose credentialSet.
// ---------------------------------------------------------------------------

export const EXTERNAL_CONNECTION_KINDS = ['rest', 'relational_db'] as const;
export type ExternalConnectionKind = (typeof EXTERNAL_CONNECTION_KINDS)[number];
export const EXTERNAL_FIELD_TYPES = ['text', 'number', 'date', 'datetime', 'boolean', 'select'] as const;
export type ExternalFieldType = (typeof EXTERNAL_FIELD_TYPES)[number];

export interface ExternalRestConfig {
  // XW5-P3-3: per-connection timeout (spec §3.1: integer 1,000-60,000,
  // factory default 10,000, applies to reads and writes). Absent means
  // the factory default; the clients resolve it at construction.
  timeoutMs?: number;
  baseUrl: string;
  authType: 'none' | 'bearer' | 'api_key_header' | 'basic';
  authHeaderName?: string;
  authUsername?: string;
  defaultHeaders?: { name: string; value: string }[];
  tlsVerify: boolean;
}

export interface ExternalDbConfig {
  // XW5-P3-3: per-connection timeout, same contract as ExternalRestConfig.
  timeoutMs?: number;
  engine: 'postgresql' | 'mysql';
  host: string;
  port: number;
  database: string;
  tlsMode: 'require' | 'disable';
  authUser: string;
  poolMax: number;
}

export interface ExternalEntityRest {
  kind: 'rest';
  resourcePath: string;
  operations: {
    list?: string; get?: string; create?: string; update?: string; delete?: string;
    updateMethod?: 'PUT' | 'PATCH';
  };
  listShape: 'array' | 'items';
  paging: { type: 'offset_limit' | 'cursor' | 'none'; offsetParam?: string; limitParam?: string; cursorParam?: string; nextCursorPath?: string };
  listParams?: Record<string, string>;
  sortParam?: string;
  maxRows?: number;
}

export interface ExternalEntityDb {
  kind: 'relational_db';
  table: string;
  readOnly: boolean;
  maxRows?: number;
}

export type ExternalEntityConfig = ExternalEntityRest | ExternalEntityDb;

export interface ExternalConflictDetection {
  type: 'etag' | 'version_field';
  externalName?: string;
}

export const CONNECTOR_SERVICES = ['teams', 'outlook', 'onedrive', 'sharepoint', 'excel'] as const;
export type ConnectorService = (typeof CONNECTOR_SERVICES)[number];
export const CONNECTOR_CONNECTION_STATUSES = ['pending_auth', 'active', 'expired', 'revoked', 'error'] as const;
export type ConnectorConnectionStatus = (typeof CONNECTOR_CONNECTION_STATUSES)[number];

/** J5 wave 1 (migration 0119): first-class connector connections for the
 * integration framework (Microsoft Teams / Outlook via Microsoft Graph).
 * OAuth credential material lives ONLY in credentialEncrypted (gcm1
 * envelope via the automation webhook secret helpers); API views expose
 * credentialSet booleans, never the material. pendingAuthEncrypted holds
 * the short-lived OAuth state + PKCE verifier between authorize-start and
 * authorize-complete and is cleared on completion. */
export const connectorConnections = pgTable('connector_connections', {
  tenantId: uuid('tenant_id').notNull(),
  id: uuid('id').defaultRandom().notNull(),
  service: text('service').$type<ConnectorService>().notNull(),
  name: text('name').notNull(),
  externalTenantId: text('external_tenant_id'),
  status: text('status').$type<ConnectorConnectionStatus>().default('pending_auth').notNull(),
  subject: text('subject'),
  credentialEncrypted: text('credential_encrypted'),
  pendingAuthEncrypted: text('pending_auth_encrypted'),
  lastErrorCategory: text('last_error_category'),
  lastErrorMessage: text('last_error_message'),
  /** Perfection 20261230 D1 (migration 0154): last time a REAL live
   * verification of this connection succeeded. Only the live verify
   * path writes it; unverified connections stay NULL and the UI shows
   * "not verified" -- never infer it from updatedAt. */
  lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
  /** J5-3 (F-1): authorization generation. authorize-complete increments
   * it on every successful (re-)authorization; the Q9 expiry dedup key
   * binds to it, so dedup collapses only repeats of the SAME transition
   * into expired -- a later re-authorization followed by a new expiry is
   * a new generation and notifies again, even on the same UTC day. */
  authEpoch: integer('auth_epoch').default(0).notNull(),
  createdBy: uuid('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.id] }),
  index('connector_connections_tenant_idx').on(table.tenantId),
  check('connector_connections_service_check', sql`${table.service} IN ('teams', 'outlook', 'onedrive', 'sharepoint', 'excel')`),
  check('connector_connections_status_check', sql`${table.status} IN ('pending_auth', 'active', 'expired', 'revoked', 'error')`),
]);

export const CONNECTOR_FILE_WATCH_STATUSES = ['ACTIVE', 'PAUSED'] as const;
export type ConnectorFileWatchStatus = (typeof CONNECTOR_FILE_WATCH_STATUSES)[number];
export const CONNECTOR_FILE_CHANGE_KINDS = ['baseline', 'added', 'changed'] as const;
export type ConnectorFileChangeKind = (typeof CONNECTOR_FILE_CHANGE_KINDS)[number];

/** J5-3 (migration 0150): polling differential detection state for the
 * `connector.fileChanged` automation trigger. One watch row exists per
 * published rule version carrying the trigger; it owns the provider
 * delta cursor so detection survives restarts, and the per-item event
 * ledger (unique on watch + item + etag) is the dedup spine: a provider
 * change is materialized at most once, even across poll retries. */
export const connectorFileWatches = pgTable('connector_file_watches', {
  tenantId: uuid('tenant_id').notNull(),
  id: uuid('id').defaultRandom().notNull(),
  appId: uuid('app_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  connectionId: uuid('connection_id').notNull(),
  folderItemId: text('folder_item_id').default('root').notNull(),
  /** J5-4 (migration 0151): the drive a SharePoint watch polls. NULL
   * keeps the J5-3 shape — the authorized account's own drive through
   * /me/drive; a SharePoint watch always names its site drive here,
   * and the delta feed is then read through /drives/{driveId}. */
  driveId: text('drive_id'),
  configHash: text('config_hash').notNull(),
  deltaCursor: text('delta_cursor'),
  status: text('status').$type<ConnectorFileWatchStatus>().default('ACTIVE').notNull(),
  consecutiveFailures: integer('consecutive_failures').default(0).notNull(),
  nextPollAt: timestamp('next_poll_at', { withTimezone: true }).defaultNow().notNull(),
  lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.id] }),
  uniqueIndex('connector_file_watches_rule_uidx').on(table.tenantId, table.ruleId, table.ruleVersion),
  index('connector_file_watches_due_idx').on(table.tenantId, table.nextPollAt),
  check('connector_file_watches_status_check', sql`${table.status} IN ('ACTIVE', 'PAUSED')`),
]);

export const CONNECTOR_EXCEL_WATCH_STATUSES = ['ACTIVE', 'PAUSED'] as const;
export type ConnectorExcelWatchStatus = (typeof CONNECTOR_EXCEL_WATCH_STATUSES)[number];
export const CONNECTOR_EXCEL_ROW_EVENT_KINDS = ['baseline', 'added'] as const;
export type ConnectorExcelRowEventKind = (typeof CONNECTOR_EXCEL_ROW_EVENT_KINDS)[number];

/** J5-5 (migration 0151): polling new-row detection state for the
 * `connector.excelRowAdded` automation trigger. The Excel counterpart
 * of the file-watch pair: one watch row per published rule version
 * carrying the trigger; the per-key event ledger (unique on watch +
 * row key) is the dedup spine. Row identity is the value of the
 * configured key column (frozen semantics in docs/connectors.md):
 * a row whose key cell is empty has no identity, is never ledgered
 * and never fires. There is no provider cursor -- the ledger itself
 * is the detection state, and the baseline flag records that the
 * first poll has snapshotted the pre-existing rows. */
export const connectorExcelWatches = pgTable('connector_excel_watches', {
  tenantId: uuid('tenant_id').notNull(),
  id: uuid('id').defaultRandom().notNull(),
  appId: uuid('app_id').notNull(),
  ruleId: uuid('rule_id').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  connectionId: uuid('connection_id').notNull(),
  itemId: text('item_id'),
  itemPath: text('item_path'),
  tableName: text('table_name').notNull(),
  keyColumn: text('key_column').notNull(),
  configHash: text('config_hash').notNull(),
  baselineDone: boolean('baseline_done').default(false).notNull(),
  status: text('status').$type<ConnectorExcelWatchStatus>().default('ACTIVE').notNull(),
  consecutiveFailures: integer('consecutive_failures').default(0).notNull(),
  nextPollAt: timestamp('next_poll_at', { withTimezone: true }).defaultNow().notNull(),
  lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.id] }),
  uniqueIndex('connector_excel_watches_rule_uidx').on(table.tenantId, table.ruleId, table.ruleVersion),
  index('connector_excel_watches_due_idx').on(table.tenantId, table.nextPollAt),
  check('connector_excel_watches_status_check', sql`${table.status} IN ('ACTIVE','PAUSED')`),
]);

export const connectorExcelRowEvents = pgTable('connector_excel_row_events', {
  tenantId: uuid('tenant_id').notNull(),
  id: uuid('id').defaultRandom().notNull(),
  watchId: uuid('watch_id').notNull(),
  rowKey: text('row_key').notNull(),
  changeKind: text('change_kind').$type<ConnectorExcelRowEventKind>().notNull(),
  fired: boolean('fired').default(false).notNull(),
  runId: uuid('run_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.id] }),
  uniqueIndex('connector_excel_row_events_key_uidx').on(table.tenantId, table.watchId, table.rowKey),
  index('connector_excel_row_events_watch_idx').on(table.tenantId, table.watchId),
  check('connector_excel_row_events_kind_check', sql`${table.changeKind} IN ('baseline','added')`),
]);

export const connectorFileEvents = pgTable('connector_file_events', {
  tenantId: uuid('tenant_id').notNull(),
  id: uuid('id').defaultRandom().notNull(),
  watchId: uuid('watch_id').notNull(),
  itemId: text('item_id').notNull(),
  etag: text('etag').notNull(),
  changeKind: text('change_kind').$type<ConnectorFileChangeKind>().notNull(),
  fired: boolean('fired').default(false).notNull(),
  runId: uuid('run_id'),
  itemName: text('item_name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.id] }),
  uniqueIndex('connector_file_events_item_uidx').on(table.tenantId, table.watchId, table.itemId, table.etag),
  index('connector_file_events_watch_idx').on(table.tenantId, table.watchId),
  check('connector_file_events_kind_check', sql`${table.changeKind} IN ('baseline', 'added', 'changed')`),
]);

export const externalConnections = pgTable('external_connections', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  kind: text().$type<ExternalConnectionKind>().notNull(),
  config: jsonb().$type<ExternalRestConfig | ExternalDbConfig>().notNull().default(sql`'{}'::jsonb`),
  credentialEncrypted: text('credential_encrypted'),
  enabled: boolean().notNull().default(false),
  allowPrivateNetwork: boolean('allow_private_network').notNull().default(false),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId], foreignColumns: [tenants.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
  check('external_connections_kind_check', sql`${t.kind} IN ('rest','relational_db')`),
]);

export const externalApps = pgTable('external_apps', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  entity: jsonb().$type<ExternalEntityConfig>().notNull().default(sql`'{}'::jsonb`),
  primaryKeyExternal: text('primary_key_external').notNull(),
  conflictDetection: jsonb('conflict_detection').$type<ExternalConflictDetection | null>(),
  validated: boolean().notNull().default(false),
  definitionVersion: integer('definition_version').notNull().default(1),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }),
  foreignKey({ columns: [t.tenantId, t.connectionId], foreignColumns: [externalConnections.tenantId, externalConnections.id] }),
  foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }),
]);

export const externalAppFields = pgTable('external_app_fields', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  fieldId: uuid('field_id').notNull(),
  externalName: text('external_name').notNull(),
  externalType: text('external_type').$type<ExternalFieldType>().notNull(),
  writable: boolean().notNull().default(true),
  isPrimaryKey: boolean('is_primary_key').notNull().default(false),
  options: jsonb().$type<{ externalValue: string; optionValue: string }[] | null>(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.fieldId] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [externalApps.tenantId, externalApps.appId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fieldId], foreignColumns: [fields.tenantId, fields.appId, fields.fieldId] }),
  check('external_app_fields_external_type_check', sql`${t.externalType} IN ('text','number','date','datetime','boolean','select')`),
]);

// ---------------------------------------------------------------------------
// Batch 4 (migration 0116): X-C1 People + X-C2 direct messages. The
// people surface is tenant-level and person-owned: posts / comments /
// likes / follows hang off tenant members, never off apps, spaces or
// records (boundary vs space topics, portal announcements and record
// comments is written in docs/people-messages.md). Direct messages are
// strictly 1-to-1; deletion is single-sided via people_message_hides
// (the row hides the thread up to hidden_at for that member only).
// Message attachments reuse the staged-file lifecycle shape of the
// space domain but live in their own tables and storage namespace
// (peopleAttachmentKey, version segment 3).
// ---------------------------------------------------------------------------

export const peoplePosts = pgTable('people_posts', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  authorId: uuid('author_id').notNull(),
  body: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.authorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  index('people_posts_timeline_idx').on(t.tenantId, t.createdAt.desc(), t.id.desc()),
  index('people_posts_author_idx').on(t.tenantId, t.authorId, t.createdAt.desc(), t.id.desc()),
  check('people_posts_body_check', sql`char_length(${t.body}) BETWEEN 1 AND 4000`),
]);

export const peoplePostMentions = pgTable('people_post_mentions', {
  tenantId: tenantId(),
  postId: uuid('post_id').notNull(),
  userId: uuid('user_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.postId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.postId], foreignColumns: [peoplePosts.tenantId, peoplePosts.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
]);

export const peopleComments = pgTable('people_comments', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  postId: uuid('post_id').notNull(),
  authorId: uuid('author_id').notNull(),
  body: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.postId], foreignColumns: [peoplePosts.tenantId, peoplePosts.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.authorId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  index('people_comments_post_idx').on(t.tenantId, t.postId, t.createdAt, t.id),
  check('people_comments_body_check', sql`char_length(${t.body}) BETWEEN 1 AND 4000`),
]);

export const peopleCommentMentions = pgTable('people_comment_mentions', {
  tenantId: tenantId(),
  commentId: uuid('comment_id').notNull(),
  userId: uuid('user_id').notNull(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.commentId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.commentId], foreignColumns: [peopleComments.tenantId, peopleComments.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
]);

export const peopleLikes = pgTable('people_likes', {
  tenantId: tenantId(),
  postId: uuid('post_id').notNull(),
  userId: uuid('user_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.postId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.postId], foreignColumns: [peoplePosts.tenantId, peoplePosts.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
]);

export const peopleFollows = pgTable('people_follows', {
  tenantId: tenantId(),
  followerId: uuid('follower_id').notNull(),
  followeeId: uuid('followee_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.followerId, t.followeeId] }),
  foreignKey({ columns: [t.tenantId, t.followerId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.followeeId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  index('people_follows_followee_idx').on(t.tenantId, t.followeeId),
  check('people_follows_no_self_check', sql`${t.followerId} <> ${t.followeeId}`),
]);

export const peopleFiles = pgTable('people_files', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  uploadedBy: uuid('uploaded_by').notNull(),
  name: text().notNull(),
  contentType: text('content_type').notNull(),
  bytes: integer().notNull(),
  sha256: text(),
  state: fileState().notNull().default('TEMPORARY'),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
  purgedAt: time('purged_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.uploadedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
]);

export const peopleConversations = pgTable('people_conversations', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  userAId: uuid('user_a_id').notNull(),
  userBId: uuid('user_b_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  lastMessageAt: time('last_message_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  unique('people_conversations_pair_unique').on(t.tenantId, t.userAId, t.userBId),
  foreignKey({ columns: [t.tenantId, t.userAId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.userBId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  check('people_conversations_order_check', sql`${t.userAId} < ${t.userBId}`),
]);

export const peopleMessages = pgTable('people_messages', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  conversationId: uuid('conversation_id').notNull(),
  senderId: uuid('sender_id').notNull(),
  body: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.conversationId], foreignColumns: [peopleConversations.tenantId, peopleConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.senderId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  index('people_messages_thread_idx').on(t.tenantId, t.conversationId, t.createdAt.desc(), t.id.desc()),
  check('people_messages_body_check', sql`char_length(${t.body}) BETWEEN 1 AND 4000`),
]);

export const peopleMessageAttachments = pgTable('people_message_attachments', {
  tenantId: tenantId(),
  fileId: uuid('file_id').notNull(),
  conversationId: uuid('conversation_id'),
  messageId: uuid('message_id'),
  uploadedBy: uuid('uploaded_by').notNull(),
  state: text().$type<'staged' | 'active' | 'released'>().notNull().default('staged'),
  createdAt: time('created_at').notNull().defaultNow(),
  activatedAt: time('activated_at'),
  releasedAt: time('released_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.fileId] }),
  foreignKey({ columns: [t.tenantId, t.fileId], foreignColumns: [peopleFiles.tenantId, peopleFiles.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.conversationId], foreignColumns: [peopleConversations.tenantId, peopleConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.messageId], foreignColumns: [peopleMessages.tenantId, peopleMessages.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.uploadedBy], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
  check('people_message_attachments_state_check', sql`${t.state} IN ('staged','active','released')`),
]);

export const peopleMessageHides = pgTable('people_message_hides', {
  tenantId: tenantId(),
  conversationId: uuid('conversation_id').notNull(),
  userId: uuid('user_id').notNull(),
  hiddenAt: time('hidden_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.conversationId, t.userId] }),
  foreignKey({ columns: [t.tenantId, t.conversationId], foreignColumns: [peopleConversations.tenantId, peopleConversations.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [tenantMembers.tenantId, tenantMembers.userId] }).onDelete('cascade'),
]);

// J2 external public forms (migration 0117; ledger rulings U-J-05 +
// U-J2-01..07). Tenant settings carry layers 1/2 (tenant switch +
// allowed apps); public_forms is layer 3; submissions are the
// quarantine inbox (never records until a reviewer imports them);
// file bindings stage anonymous uploads exactly like guest file
// bindings, but keyed to a form and consumed by a submission.
export const publicFormTenantSettings = pgTable('public_form_tenant_settings', {
  tenantId: tenantId(),
  enabled: boolean('enabled').notNull().default(false),
  allowedAppIds: jsonb('allowed_app_ids').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  updatedBy: uuid('updated_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
]);

export const publicForms = pgTable('public_forms', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  appId: uuid('app_id').notNull(),
  name: text().notNull(),
  title: text().notNull().default(''),
  description: text().notNull().default(''),
  completionMessage: text('completion_message').notNull().default(''),
  layout: jsonb().$type<FormLayout>().notNull().default(sql`'[]'::jsonb`),
  publicToken: text('public_token').notNull(),
  enabled: boolean().notNull().default(false),
  startsAt: time('starts_at'),
  endsAt: time('ends_at'),
  maxSubmissions: integer('max_submissions'),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }).onDelete('cascade'),
  unique('public_forms_token_unique').on(t.publicToken),
  check('public_forms_max_submissions_check', sql`${t.maxSubmissions} IS NULL OR ${t.maxSubmissions} >= 0`),
  check('public_forms_window_check', sql`${t.startsAt} IS NULL OR ${t.endsAt} IS NULL OR ${t.startsAt} < ${t.endsAt}`),
]);

export const publicFormSubmissions = pgTable('public_form_submissions', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  formId: uuid('form_id').notNull(),
  appId: uuid('app_id').notNull(),
  status: text().$type<'pending' | 'imported' | 'discarded' | 'expired'>().notNull().default('pending'),
  data: jsonb().$type<RecordData>().notNull(),
  submitterIp: text('submitter_ip'),
  submitterUserAgent: text('submitter_user_agent'),
  submittedAt: time('submitted_at').notNull().defaultNow(),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: time('reviewed_at'),
  discardReason: text('discard_reason'),
  importedRecordId: uuid('imported_record_id'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.formId], foreignColumns: [publicForms.tenantId, publicForms.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.appId], foreignColumns: [apps.tenantId, apps.id] }).onDelete('cascade'),
  index('public_form_submissions_inbox_idx').on(t.tenantId, t.appId, t.status, t.submittedAt.desc(), t.id.desc()),
  index('public_form_submissions_form_idx').on(t.tenantId, t.formId, t.status),
  check('public_form_submissions_status_check', sql`${t.status} IN ('pending','imported','discarded','expired')`),
]);

export const publicFormFileBindings = pgTable('public_form_file_bindings', {
  tenantId: tenantId(),
  fileId: uuid('file_id').notNull(),
  appId: uuid('app_id').notNull(),
  formId: uuid('form_id').notNull(),
  submissionId: uuid('submission_id'),
  expiresAt: time('expires_at').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.fileId] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.fileId], foreignColumns: [files.tenantId, files.appId, files.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.formId], foreignColumns: [publicForms.tenantId, publicForms.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.submissionId], foreignColumns: [publicFormSubmissions.tenantId, publicFormSubmissions.id] }).onDelete('cascade'),
]);

// J1 form variants (migration 0118): per-version alternate input forms.
// Kept in lockstep with the migration SQL (J2-P3-1 lesson: schema.ts
// must declare every migrated table with the same columns).
export const appFormVariants = pgTable('app_form_variants', {
  tenantId: tenantId(),
  appId: uuid('app_id').notNull(),
  appVersion: integer('app_version').notNull(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  color: text(),
  layout: jsonb().$type<FormVariantLayout>().notNull().default(sql`'[]'::jsonb`),
  subjects: jsonb().$type<AclSubject[]>().notNull().default(sql`'[]'::jsonb`),
  priority: integer().notNull().default(100),
  enabled: boolean().notNull().default(true),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.appId, t.appVersion, t.id] }),
  foreignKey({ columns: [t.tenantId, t.appId, t.appVersion], foreignColumns: [appVersions.tenantId, appVersions.appId, appVersions.version] }).onDelete('cascade'),
  index('app_form_variants_version_idx').on(t.tenantId, t.appId, t.appVersion, t.enabled, t.priority, t.createdAt, t.id),
  check('app_form_variants_name_check', sql`${t.name} <> ''`),
  check('app_form_variants_priority_check', sql`${t.priority} >= 0`),
]);

// ---------------------------------------------------------------------------
// J4 (X-O1 mail sharing, brief J4-CONSTRUCTION-BRIEF-20261213, migrations
// 0118-0120): the shared-inbox surface over mailboxes the tenant already
// owns elsewhere. Mail is pulled read-only over IMAP into mail_messages
// (grouped into mail_threads), processed cooperatively (status /
// assignee / confirmer / memo / urgency / warning / item values /
// folders / sort rules), answered through each account's own SMTP
// settings, and transferred into records (source 'mail'). Mailbox
// hosting itself is NOT here: mailboxes, Webmail and mailbox rental are
// SuzuMail's domain -- zero sync, zero interface (docs/mail-sharing.md).
//
// Attachment bytes ride the shared attachment storage (mailAttachmentKey,
// version segment 4) and the raw MIME rides segment 5; mail_message_files
// is the mail domain's own file record (the space_files precedent: the
// app-domain files table is keyed by (tenant, app, id) and cannot hold
// mail-domain objects, whose owner is a mail application).
// ---------------------------------------------------------------------------

export type MailAddress = { address: string; name?: string };
export type MailItemValue = string | string[] | null;
export type MailSortClause = { field: 'from' | 'to' | 'subject' | 'body'; op: 'contains' | 'equals'; value: string };
export type MailSortConditions = { match: 'all' | 'any'; clauses: MailSortClause[] };
export type MailSortActions = {
  folderId?: string; status?: string; assigneeUserId?: string;
  itemValues?: Record<string, MailItemValue>;
};
export type MailTransferFieldMapping = {
  source: 'receivedAt' | 'subject' | 'from' | 'to' | 'cc' | 'body' | 'attachments' | 'mailUrl';
  targetFieldId: string;
}[];
export type MailTransferTarget = { appId: string; fieldMapping: MailTransferFieldMapping };

export const mailApplications = pgTable('mail_applications', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  name: text().notNull(),
  description: text().notNull().default(''),
  sort: integer().notNull().default(0),
  customStatuses: jsonb('custom_statuses').$type<string[]>().notNull().default([]),
  htmlAllowed: boolean('html_allowed').notNull().default(true),
  attachmentsAllowed: boolean('attachments_allowed').notNull().default(true),
  keepAttachments: boolean('keep_attachments').notNull().default(true),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
]);

export const mailAccounts = pgTable('mail_accounts', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  address: text().notNull(),
  displayName: text('display_name').notNull().default(''),
  imapHost: text('imap_host').notNull(),
  imapPort: integer('imap_port').notNull(),
  imapEncryption: text('imap_encryption').$type<'ssl' | 'starttls' | 'plain'>().notNull().default('ssl'),
  imapAuthUser: text('imap_auth_user').notNull(),
  smtpHost: text('smtp_host').notNull(),
  smtpPort: integer('smtp_port').notNull(),
  smtpEncryption: text('smtp_encryption').$type<'ssl' | 'starttls' | 'plain'>().notNull().default('starttls'),
  smtpAuthUser: text('smtp_auth_user').notNull(),
  // gcm1 ciphertext only (the platform credential channel shared with
  // webhook secrets and tenant_mail_configs). The SMTP password falls
  // back to the IMAP password while smtpCredentialCipher is null (the
  // "same password" single-field shape of the brief).
  imapCredentialCipher: text('imap_credential_cipher').notNull(),
  smtpCredentialCipher: text('smtp_credential_cipher'),
  lastUid: bigint('last_uid', { mode: 'bigint' }).notNull().default(0n),
  uidValidity: text('uid_validity'),
  lastPullAt: time('last_pull_at'),
  lastPullStatus: text('last_pull_status').$type<'ok' | 'auth' | 'connection' | 'tls' | 'other'>(),
  failStreak: integer('fail_streak').notNull().default(0),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  index('mail_accounts_application_idx').on(t.tenantId, t.applicationId),
]);

export const mailFolders = pgTable('mail_folders', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  kind: text().$type<'system' | 'custom'>().notNull(),
  systemKey: text('system_key').$type<'inbox' | 'sent' | 'drafts' | 'trash'>(),
  name: text().notNull(),
  sort: integer().notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  unique('mail_folders_system_unique').on(t.tenantId, t.applicationId, t.systemKey),
  index('mail_folders_application_idx').on(t.tenantId, t.applicationId, t.sort),
]);

export const mailThreads = pgTable('mail_threads', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  accountId: uuid('account_id').notNull(),
  folderId: uuid('folder_id').notNull(),
  subject: text().notNull().default(''),
  subjectNormalized: text('subject_normalized').notNull().default(''),
  status: text().notNull().default('unprocessed'),
  assigneeUserId: uuid('assignee_user_id'),
  confirmerUserId: uuid('confirmer_user_id'),
  urgency: integer().notNull().default(2),
  warningAt: time('warning_at'),
  memo: text().notNull().default(''),
  itemValues: jsonb('item_values').$type<Record<string, MailItemValue>>().notNull().default({}),
  firstAt: time('first_at').notNull().defaultNow(),
  lastAt: time('last_at').notNull().defaultNow(),
  messageCount: integer('message_count').notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.accountId], foreignColumns: [mailAccounts.tenantId, mailAccounts.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.folderId], foreignColumns: [mailFolders.tenantId, mailFolders.id] }),
  check('mail_threads_urgency_check', sql`${t.urgency} IN (1, 2, 3)`),
  index('mail_threads_list_idx').on(t.tenantId, t.applicationId, t.folderId, t.lastAt.desc(), t.id.desc()),
  index('mail_threads_status_idx').on(t.tenantId, t.applicationId, t.status),
]);

export const mailMessages = pgTable('mail_messages', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  threadId: uuid('thread_id').notNull(),
  accountId: uuid('account_id').notNull(),
  direction: text().$type<'in' | 'out' | 'draft'>().notNull(),
  uid: bigint('uid', { mode: 'bigint' }),
  messageId: text('message_id'),
  inReplyTo: text('in_reply_to'),
  references: text('references'),
  fromAddr: jsonb('from_addr').$type<MailAddress>().notNull(),
  toAddrs: jsonb('to_addrs').$type<MailAddress[]>().notNull().default([]),
  ccAddrs: jsonb('cc_addrs').$type<MailAddress[]>().notNull().default([]),
  subject: text().notNull().default(''),
  bodyText: text('body_text').notNull().default(''),
  bodyHtml: text('body_html'),
  rawRef: text('raw_ref'),
  sentAt: time('sent_at'),
  receivedAt: time('received_at'),
  createdBy: uuid('created_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.threadId], foreignColumns: [mailThreads.tenantId, mailThreads.id] }).onDelete('cascade'),
  foreignKey({ columns: [t.tenantId, t.accountId], foreignColumns: [mailAccounts.tenantId, mailAccounts.id] }).onDelete('cascade'),
  uniqueIndex('mail_messages_account_uid_unique').on(t.tenantId, t.accountId, t.uid)
    .where(sql`${t.uid} IS NOT NULL`),
  index('mail_messages_thread_idx').on(t.tenantId, t.threadId, t.createdAt),
  index('mail_messages_message_id_idx').on(t.tenantId, t.messageId),
]);

export const mailMessageFiles = pgTable('mail_message_files', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  messageId: uuid('message_id').notNull(),
  name: text().notNull(),
  contentType: text('content_type').notNull(),
  bytes: integer().notNull(),
  sha256: text(),
  state: text().$type<'READY' | 'DELETED'>().notNull().default('READY'),
  createdAt: time('created_at').notNull().defaultNow(),
  deletedAt: time('deleted_at'),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.messageId], foreignColumns: [mailMessages.tenantId, mailMessages.id] }).onDelete('cascade'),
  index('mail_message_files_message_idx').on(t.tenantId, t.messageId),
]);

export const mailItemDefs = pgTable('mail_item_defs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  name: text().notNull(),
  type: text().$type<'text' | 'choice' | 'member'>().notNull(),
  options: jsonb().$type<string[]>().notNull().default([]),
  sort: integer().notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  index('mail_item_defs_application_idx').on(t.tenantId, t.applicationId, t.sort),
]);

export const mailSortRules = pgTable('mail_sort_rules', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  conditions: jsonb().$type<MailSortConditions>().notNull(),
  actions: jsonb().$type<MailSortActions>().notNull(),
  enabled: boolean().notNull().default(true),
  sort: integer().notNull().default(0),
  createdBy: uuid('created_by').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  index('mail_sort_rules_application_idx').on(t.tenantId, t.applicationId, t.sort),
]);

export const mailSignatures = pgTable('mail_signatures', {
  tenantId: tenantId(),
  userId: uuid('user_id').notNull(),
  accountId: uuid('account_id').notNull(),
  body: text().notNull().default(''),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.userId, t.accountId] }),
  foreignKey({ columns: [t.tenantId, t.accountId], foreignColumns: [mailAccounts.tenantId, mailAccounts.id] }).onDelete('cascade'),
]);

export const mailSettings = pgTable('mail_settings', {
  tenantId: tenantId(),
  mailNotificationEnabled: boolean('mail_notification_enabled').notNull().default(true),
  trashRetentionDays: integer('trash_retention_days').notNull().default(30),
  storageCap: integer('storage_cap').notNull().default(100000),
  addressBookAppId: uuid('address_book_app_id'),
  addressBookNameFieldId: text('address_book_name_field_id'),
  addressBookEmailFieldId: text('address_book_email_field_id'),
  updatedBy: uuid('updated_by'),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId] }),
  check('mail_settings_trash_retention_check', sql`${t.trashRetentionDays} >= 0`),
  check('mail_settings_storage_cap_check', sql`${t.storageCap} > 0`),
]);

export const mailApplicationGrants = pgTable('mail_application_grants', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  subjectType: text('subject_type').$type<'user' | 'group'>().notNull(),
  subjectId: uuid('subject_id').notNull(),
  level: integer().notNull().default(0),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  unique('mail_application_grants_subject_unique').on(t.tenantId, t.applicationId, t.subjectType, t.subjectId),
  check('mail_application_grants_level_check', sql`${t.level} >= 0 AND ${t.level} <= 15`),
]);

export const mailPullLogs = pgTable('mail_pull_logs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  kind: text().$type<'oversize' | 'error' | 'info'>().notNull(),
  uid: bigint('uid', { mode: 'bigint' }),
  size: bigint('size', { mode: 'bigint' }),
  reason: text().notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.accountId], foreignColumns: [mailAccounts.tenantId, mailAccounts.id] }).onDelete('cascade'),
  index('mail_pull_logs_account_idx').on(t.tenantId, t.accountId, t.createdAt.desc()),
]);

export const mailTransferConfigs = pgTable('mail_transfer_configs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  applicationId: uuid('application_id').notNull(),
  targets: jsonb().$type<MailTransferTarget[]>().notNull(),
  conditions: jsonb().$type<{ groups: MailSortConditions[] } | null>(),
  ownerUserId: uuid('owner_user_id').notNull(),
  enabled: boolean().notNull().default(true),
  createdAt: time('created_at').notNull().defaultNow(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.applicationId], foreignColumns: [mailApplications.tenantId, mailApplications.id] }).onDelete('cascade'),
  index('mail_transfer_configs_application_idx').on(t.tenantId, t.applicationId),
]);

export const mailTransferLogs = pgTable('mail_transfer_logs', {
  tenantId: tenantId(),
  id: uuid().notNull().defaultRandom(),
  configId: uuid('config_id'),
  messageId: uuid('message_id').notNull(),
  targetAppId: uuid('target_app_id').notNull(),
  recordId: uuid('record_id'),
  status: text().$type<'succeeded' | 'failed'>().notNull(),
  error: text(),
  kind: text().$type<'manual' | 'auto'>().notNull().default('manual'),
  request: jsonb().$type<{ fieldMapping: MailTransferFieldMapping } | null>(),
  actorUserId: uuid('actor_user_id').notNull(),
  createdAt: time('created_at').notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.tenantId, t.id] }),
  foreignKey({ columns: [t.tenantId, t.configId], foreignColumns: [mailTransferConfigs.tenantId, mailTransferConfigs.id] }).onDelete('set null'),
  foreignKey({ columns: [t.tenantId, t.messageId], foreignColumns: [mailMessages.tenantId, mailMessages.id] }).onDelete('cascade'),
  index('mail_transfer_logs_message_idx').on(t.tenantId, t.messageId, t.createdAt.desc()),
  index('mail_transfer_logs_config_idx').on(t.tenantId, t.configId, t.createdAt.desc()),
]);
