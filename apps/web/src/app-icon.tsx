import type { ComponentType, ReactNode } from 'react';
import { appIconKeys, isAppIconKey, type AppIconKey } from '@suzubase/shared-types';
import { AppIcon, type ModuleTone } from './design-system/components';
import {
  IconBell, IconBuilding, IconCalendar, IconChart, IconCheck, IconClock,
  IconEye, IconFile, IconFileText, IconFilter, IconGlobe, IconGrid, IconHome,
  IconInfo, IconList, IconLock, IconMail, IconMessages, IconPanels, IconPrinter,
  IconSearch, IconSettings, IconUser, IconUsers, type IconProps,
} from './design-system/icons';
import { useLanguage, type MessageKey } from './i18n';

const appIconLabelKeys: Record<AppIconKey, MessageKey> = {
  grid: 'b9Icon_grid', list: 'b9Icon_list', panels: 'b9Icon_panels',
  'file-text': 'b9Icon_file_text', file: 'b9Icon_file', chart: 'b9Icon_chart',
  calendar: 'b9Icon_calendar', clock: 'b9Icon_clock', users: 'b9Icon_users',
  user: 'b9Icon_user', building: 'b9Icon_building', home: 'b9Icon_home',
  messages: 'b9Icon_messages', mail: 'b9Icon_mail', bell: 'b9Icon_bell',
  search: 'b9Icon_search', settings: 'b9Icon_settings', lock: 'b9Icon_lock',
  globe: 'b9Icon_globe', printer: 'b9Icon_printer', check: 'b9Icon_check',
  info: 'b9Icon_info', eye: 'b9Icon_eye', filter: 'b9Icon_filter',
};

/** CORE-B9 item 2: glyph per app-icon domain key (shared-types appIconKeys). */
export const appIconGlyphs: Record<AppIconKey, ComponentType<IconProps>> = {
  grid: IconGrid, list: IconList, panels: IconPanels, 'file-text': IconFileText,
  file: IconFile, chart: IconChart, calendar: IconCalendar, clock: IconClock,
  users: IconUsers, user: IconUser, building: IconBuilding, home: IconHome,
  messages: IconMessages, mail: IconMail, bell: IconBell, search: IconSearch,
  settings: IconSettings, lock: IconLock, globe: IconGlobe, printer: IconPrinter,
  check: IconCheck, info: IconInfo, eye: IconEye, filter: IconFilter,
};

/** The bare glyph element for a domain key, or null for legacy/null
 * values -- for surfaces that keep their own tile chrome (the legacy
 * app-grid card) and only swap the mark inside. */
export function appIconGlyph(icon: string | null | undefined, size = 20): ReactNode {
  if (!isAppIconKey(icon)) return null;
  const Glyph = appIconGlyphs[icon];
  return <Glyph size={size} />;
}

/**
 * Renders an application's icon: the domain glyph when icon is a known
 * key, otherwise the name initial (the pre-B9 rendering, which is also
 * how legacy values stored outside the domain stay visible).
 */
export function AppGlyph({ icon, name, size = 36, tone = 'neutral' }: {
  icon?: string | null; name: string; size?: number; tone?: ModuleTone;
}): ReactNode {
  if (isAppIconKey(icon)) {
    const Glyph = appIconGlyphs[icon];
    return <AppIcon tone={tone} size={size}><Glyph size={Math.round(size * 0.58)} /></AppIcon>;
  }
  return <AppIcon tone={tone} size={size}>{name.slice(0, 1)}</AppIcon>;
}

/** Selection grid for the icon domain, used by the creation wizard and
 * the application settings general tab. Value null = no icon (initial). */
export function AppIconPicker({ value, onChange }: {
  value: string | null; onChange: (next: string | null) => void;
}) {
  const { t } = useLanguage();
  return <div className="sb-iconpicker" role="group" aria-label={t('b9AppIcon')}>
    <button type="button" className="sb-iconpick" aria-pressed={value === null}
      data-selected={value === null || undefined} onClick={() => onChange(null)}>
      <span className="sb-iconpick-none">{t('b9AppIconNone')}</span>
    </button>
    {appIconKeys.map((key) => {
      const Glyph = appIconGlyphs[key];
      return <button type="button" key={key} className="sb-iconpick" aria-pressed={value === key}
        data-selected={value === key || undefined} aria-label={t(appIconLabelKeys[key])}
        title={t(appIconLabelKeys[key])} onClick={() => onChange(key)}>
        <Glyph size={20} />
      </button>;
    })}
  </div>;
}
