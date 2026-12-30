import type { AppRecordAction, AutoNumberConfiguration, CategoryConfiguration, FieldAttributes, FieldOption, FieldType, FormLayout, FormVariantLayout, Formula, LayoutElement, LookupConfiguration, RelatedConfiguration, TableConfiguration, TextSearchMode, ViewConfiguration } from '@suzubase/shared-types';
import { translate } from './i18n';

export interface Profile {
  tenantId: string;
  userId: string;
  displayName: string | null;
  email: string;
  isAdmin: boolean;
  canManageRecycleBin: boolean;
  canReadArchivedFields: boolean;
  canCreateApps: boolean;
  allowAppCreation: boolean;
  localDrafts: boolean;
  timeZone: string;
  // B2-C X-M1-L: effective member locale + tenant system values.
  language?: 'ja' | 'zh';
  systemLanguage?: 'ja' | 'zh';
  displayTimeZone?: string | null;
  systemTimeZone?: string;
  // N4 N1-16: effective time format (member override, else '24h')
  // and the raw override itself.
  timeFormat?: '12h' | '24h';
  memberTimeFormat?: '12h' | '24h' | null;
  draftExpiryHours: number;
  guest?: boolean;
  sampleGuest?: boolean;
  authMethod?: 'password' | 'saml';
}

export interface AppSummary {
  id: string;
  name: string;
  description: string;
  icon: string | null;
  /** CORE-B9 item 6: newest record update visible to the caller;
   * present on app-list payloads only, null when no visible record
   * has ever been written (or the app cannot be opened for viewing). */
  recordUpdatedAt?: string | null;
  /** Perfection A4: explicit first-publish marker from the API;
   * null = never published (the UI shows 未公開). Absent on payloads
   * that do not carry it. */
  firstPublishedAt?: string | null;
  code: string;
  archivedAt: string | null;
}

export interface Field {
  fieldId: string;
  name: string;
  code: string;
  type: FieldType;
  required: boolean;
  uniqueValue: boolean;
  formula: Formula | null;
  layoutElement: LayoutElement | null;
  options: FieldOption[];
  autoNumber: AutoNumberConfiguration | null;
  searchMode: TextSearchMode | null;
  attributes?: FieldAttributes | null;
  editable: boolean;
  lookup?: LookupConfiguration | null;
  related?: RelatedConfiguration | null;
  table?: TableConfiguration | null;
}

/** J1: a form variant resolved for the caller (create form payload). */
export interface ResolvedFormVariant {
  id: string;
  name: string;
  color: string | null;
  fields: Field[];
  formLayout: FormVariantLayout;
}

export interface App extends AppSummary, ViewConfiguration {
  schemaVersion: number;
  commentsEnabled: boolean;
  adminMemo?: string;
  bulkDeleteEnabled?: boolean;
  /** C6: per-app attachment size cap, used for the client pre-check. */
  attachmentMaxBytes?: number;
  inlineEditEnabled?: boolean;
  thumbnailsEnabled?: boolean;
  historyDisabled?: boolean;
  maintenanceMode?: boolean;
  searchExcluded?: boolean;
  fiscalYearStartMonth?: number;
  actions?: AppRecordAction[];
  workflowStates: { code: string; name: string }[];
  localDrafts: boolean;
  fields: Field[];
  formLayout: FormLayout;
  /** J1: present only when a form variant resolves for the caller. */
  formVariant?: ResolvedFormVariant;
  categories: CategoryConfiguration;
  can: { create: boolean; edit: boolean; delete: boolean; manage: boolean; export: boolean };
}

/** N4 N1-16: the Intl hourCycle for a member's effective time format. */
export const memberHourCycle = (timeFormat?: '12h' | '24h'): 'h12' | 'h23' => (timeFormat === '12h' ? 'h12' : 'h23');

/** N4-P3-2: the one member-locale timestamp rendering for display
 * surfaces -- the member's profile time zone plus the hour cycle of
 * their effective 12h/24h preference. Surfaces that formatted with a
 * bare toLocaleString() (browser zone, browser hour cycle) or with
 * the time zone alone were swept onto this helper in the 2026-12-14
 * hygiene batch; new display code must use it rather than formatting
 * ad hoc. Machine-facing formatting (API-internal h23 renderings,
 * date-only values) is out of scope by design. */
export function formatMemberTimestamp(value: string | number | Date, profile: Profile): string {
  return new Date(value).toLocaleString(undefined, {
    timeZone: profile.timeZone, hourCycle: memberHourCycle(profile.timeFormat),
  });
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    // B2/B4: 404 (invisible or nonexistent -- deliberately the same
    // wording) and 403 (visible but not writable) present DIFFERENTLY;
    // only other statuses fall back to the server message / generic
    // input wording. Machine原文 (Zod etc.) never reaches the user:
    // array-shaped validation bodies use the generic input message.
    super(status === 404 ? translate('f1ApiNoAccess')
      : status === 403 ? translate('f1ApiForbidden')
      : typeof body.message === 'string' ? body.message : translate('f1ApiInvalidInput'));
  }
}

export async function response(path: string, token?: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (typeof options.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const result = await fetch('/api' + path, { ...options, headers });
  if (!result.ok) {
    const body = await result.json().catch(() => ({}));
    throw new ApiError(result.status, body);
  }
  return result;
}

export async function api<T>(path: string, token?: string, options?: RequestInit): Promise<T> {
  return (await response(path, token, options)).json();
}

export function json(method: string, value?: unknown): RequestInit {
  return { method, ...(value !== undefined && { body: JSON.stringify(value) }) };
}

export const appPath = (id: string) => '/apps/' + id;

export type Session = {
  token: string;
  profile: Profile;
  draftAllowed: { current: boolean };
};

export async function download(path: string, token: string, filename: string) {
  const result = await response(path, token);
  const url = URL.createObjectURL(await result.blob());
  const link = document.createElement('a');
  link.href = url;
  const disposition = result.headers.get('Content-Disposition');
  link.download = /^attachment; filename="([^"\/]+)"$/.exec(disposition ?? '')?.[1] ?? filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const message = (error: unknown) => error instanceof Error ? error.message : translate('f1ApiRequestFailed');
