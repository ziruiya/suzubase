/**
 * CORE-B9 item 2 (audit U-06 / B3 section 7 item 2): the selectable
 * application icon value domain. apps.icon has existed as a free-text
 * column with no selection UI and no defined domain, so the creation
 * wizard could not offer icon selection without inventing values. This
 * list is the domain: the create/settings write paths accept exactly
 * these keys (or null for "no icon"), and the web renders the matching
 * design-system glyph. Values stored by older package imports that are
 * not in this list stay readable and render as the name initial.
 */
export const appIconKeys = [
  'grid', 'list', 'panels', 'file-text', 'file', 'chart',
  'calendar', 'clock', 'users', 'user', 'building', 'home',
  'messages', 'mail', 'bell', 'search', 'settings', 'lock',
  'globe', 'printer', 'check', 'info', 'eye', 'filter',
] as const;
export type AppIconKey = (typeof appIconKeys)[number];

export function isAppIconKey(value: string | null | undefined): value is AppIconKey {
  return typeof value === 'string' && (appIconKeys as readonly string[]).includes(value);
}
