/* SuzuBase icon set — Contract C §8.1: one linear SVG system, 24-unit grid,
   1.8px stroke, round caps/joins. No emoji icons anywhere (R3 §3.5).
   Every icon button pairs its icon with aria-label (and a tooltip where the
   shell provides one); the glyph alone is never the only explanation. */
import type { ReactNode, SVGProps } from 'react';

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 24, children, ...props }: IconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}
    >{children}</svg>
  );
}

export const IconHome = (p: IconProps) => base({ ...p, children: <><path d="M3 10.5 12 3l9 7.5" /><path d="M5 8.7V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V8.7" /></> });
export const IconBell = (p: IconProps) => base({ ...p, children: <><path d="M6 16.8v-5.3a6 6 0 0 1 12 0v5.3l1.1 2.5a.7.7 0 0 1-.64 1H5.54a.7.7 0 0 1-.64-1z" /><path d="M10.2 20.4a2 2 0 0 0 3.6 0" /></> });
export const IconSearch = (p: IconProps) => base({ ...p, children: <><circle cx="11" cy="11" r="7" /><path d="m21 21-4.5-4.5" /></> });
export const IconUsers = (p: IconProps) => base({ ...p, children: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></> });
export const IconUser = (p: IconProps) => base({ ...p, children: <><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></> });
export const IconBuilding = (p: IconProps) => base({ ...p, children: <><path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z" /><path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" /><path d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2" /><path d="M10 6h4M10 10h4M10 14h4M10 18h4" /></> });
export const IconMessages = (p: IconProps) => base({ ...p, children: <><path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z" /><path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" /></> });
export const IconFileText = (p: IconProps) => base({ ...p, children: <><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" /><path d="M14 2v4a2 2 0 0 0 2 2h4" /><path d="M16 13H8M16 17H8M10 9H8" /></> });
export const IconFile = (p: IconProps) => base({ ...p, children: <><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z" /><path d="M14 2v4a2 2 0 0 0 2 2h4" /></> });
export const IconChart = (p: IconProps) => base({ ...p, children: <><path d="M6 20v-5M12 20V6M18 20v-8" /></> });
export const IconPanels = (p: IconProps) => base({ ...p, children: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 21V9" /></> });
export const IconGrid = (p: IconProps) => base({ ...p, children: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /></> });
export const IconList = (p: IconProps) => base({ ...p, children: <><path d="M8.5 6H21M8.5 12H21M8.5 18H21" /><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" /></> });
export const IconSettings = (p: IconProps) => base({ ...p, children: <><circle cx="12" cy="12" r="3.2" /><path d="M12 3.6v2.9M12 17.5v2.9M3.6 12h2.9M17.5 12h2.9M6.1 6.1l2 2M15.9 15.9l2 2M17.9 6.1l-2 2M8.1 15.9l-2 2" /></> });
export const IconMenu = (p: IconProps) => base({ ...p, children: <><path d="M4 6h16M4 12h16M4 18h16" /></> });
export const IconClose = (p: IconProps) => base({ ...p, children: <><path d="M18 6 6 18M6 6l12 12" /></> });
export const IconPlus = (p: IconProps) => base({ ...p, children: <><path d="M12 5v14M5 12h14" /></> });
export const IconChevronDown = (p: IconProps) => base({ ...p, children: <><path d="m6 9 6 6 6-6" /></> });
export const IconChevronRight = (p: IconProps) => base({ ...p, children: <><path d="m9 6 6 6-6 6" /></> });
export const IconChevronLeft = (p: IconProps) => base({ ...p, children: <><path d="m15 6-6 6 6 6" /></> });
export const IconEllipsisVertical = (p: IconProps) => (
  <svg viewBox="0 0 24 24" width={p.size ?? 24} height={p.size ?? 24} fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="12" cy="19" r="1.6" />
  </svg>
);
export const IconCheck = (p: IconProps) => base({ ...p, children: <><path d="M20 6 9 17l-5-5" /></> });
export const IconInfo = (p: IconProps) => base({ ...p, children: <><circle cx="12" cy="12" r="10" /><path d="M12 16v-4M12 8h.01" /></> });
export const IconAlert = (p: IconProps) => base({ ...p, children: <><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" /></> });
export const IconLock = (p: IconProps) => base({ ...p, children: <><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></> });
export const IconArrowLeft = (p: IconProps) => base({ ...p, children: <><path d="M19 12H5" /><path d="m12 19-7-7 7-7" /></> });
export const IconUpload = (p: IconProps) => base({ ...p, children: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5" /><path d="M12 3v12" /></> });
export const IconDownload = (p: IconProps) => base({ ...p, children: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></> });
export const IconPrinter = (p: IconProps) => base({ ...p, children: <><path d="M6 9V2h12v7" /><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><rect x="6" y="14" width="12" height="8" /></> });
export const IconPencil = (p: IconProps) => base({ ...p, children: <><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" /><path d="m15 5 4 4" /></> });
export const IconTrash = (p: IconProps) => base({ ...p, children: <><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M10 11v6M14 11v6" /></> });
export const IconCalendar = (p: IconProps) => base({ ...p, children: <><rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" /></> });
export const IconFilter = (p: IconProps) => base({ ...p, children: <><path d="M22 3H2l8 9.5V19l4 2v-8.5z" /></> });
export const IconGlobe = (p: IconProps) => base({ ...p, children: <><circle cx="12" cy="12" r="10" /><path d="M2 12h20" /><path d="M12 2c2.8 2.9 4 6.3 4 10s-1.2 7.1-4 10c-2.8-2.9-4-6.3-4-10s1.2-7.1 4-10z" /></> });
export const IconHelp = (p: IconProps) => base({ ...p, children: <><circle cx="12" cy="12" r="10" /><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3" /><path d="M12 17h.01" /></> });
export const IconLogout = (p: IconProps) => base({ ...p, children: <><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5" /><path d="M21 12H9" /></> });
export const IconMail = (p: IconProps) => base({ ...p, children: <><rect x="2" y="4" width="20" height="16" rx="2" /><path d="m22 7-10 6L2 7" /></> });
export const IconClock = (p: IconProps) => base({ ...p, children: <><circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" /></> });
export const IconEye = (p: IconProps) => base({ ...p, children: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z" /><circle cx="12" cy="12" r="3" /></> });
export const IconRefresh = (p: IconProps) => base({ ...p, children: <><path d="M3 12a9 9 0 0 1 15.5-6.4L21 8" /><path d="M21 3v5h-5" /><path d="M21 12a9 9 0 0 1-15.5 6.4L3 16" /><path d="M3 21v-5h5" /></> });
export const IconHistory = (p: IconProps) => base({ ...p, children: <><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" /></> });

export const ICON_CATALOG: { name: string; Icon: (p: IconProps) => ReactNode }[] = [
  { name: 'home', Icon: IconHome }, { name: 'bell', Icon: IconBell }, { name: 'search', Icon: IconSearch },
  { name: 'users', Icon: IconUsers }, { name: 'user', Icon: IconUser }, { name: 'building-2', Icon: IconBuilding },
  { name: 'messages-square', Icon: IconMessages }, { name: 'file-text', Icon: IconFileText }, { name: 'file', Icon: IconFile },
  { name: 'chart-no-axes-column', Icon: IconChart }, { name: 'panels-top-left', Icon: IconPanels },
  { name: 'layout-grid', Icon: IconGrid }, { name: 'list', Icon: IconList }, { name: 'settings', Icon: IconSettings },
  { name: 'menu', Icon: IconMenu }, { name: 'x', Icon: IconClose }, { name: 'plus', Icon: IconPlus },
  { name: 'chevron-down', Icon: IconChevronDown }, { name: 'chevron-right', Icon: IconChevronRight },
  { name: 'chevron-left', Icon: IconChevronLeft }, { name: 'ellipsis-vertical', Icon: IconEllipsisVertical },
  { name: 'check', Icon: IconCheck }, { name: 'info', Icon: IconInfo }, { name: 'alert-triangle', Icon: IconAlert },
  { name: 'lock', Icon: IconLock }, { name: 'arrow-left', Icon: IconArrowLeft }, { name: 'upload', Icon: IconUpload },
  { name: 'download', Icon: IconDownload }, { name: 'printer', Icon: IconPrinter }, { name: 'pencil', Icon: IconPencil },
  { name: 'trash-2', Icon: IconTrash }, { name: 'calendar', Icon: IconCalendar }, { name: 'filter', Icon: IconFilter },
  { name: 'globe', Icon: IconGlobe }, { name: 'help-circle', Icon: IconHelp }, { name: 'log-out', Icon: IconLogout },
  { name: 'mail', Icon: IconMail }, { name: 'clock', Icon: IconClock }, { name: 'eye', Icon: IconEye },
  { name: 'refresh-ccw', Icon: IconRefresh }, { name: 'history', Icon: IconHistory },
];

/* Suzu Block brand mark — Contract C §5.1 geometry (48u body, 16u modules,
   notched lower-right module, bell dot Ø8u at 45.5u/2.5u). The bell dot is a
   brand element only: it never carries a count or user state. */
export function SuzuBlock({ variant = 'standard', size = 32 }: { variant?: 'standard' | 'reversed' | 'mono' | 'favicon'; size?: number }) {
  if (variant === 'favicon') {
    return (
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true">
        <rect x="0" y="0" width="48" height="48" rx="5" fill="#222522" />
        <rect x="7" y="7" width="15" height="15" fill="#FFFDF9" />
        <rect x="26" y="7" width="15" height="15" fill="#EFCA42" />
        <rect x="7" y="26" width="15" height="15" fill="#FFFDF9" />
        <path d="M26 26 H41 V41 H34 V34 H26 Z" fill="#FFFDF9" />
      </svg>
    );
  }
  const body = variant === 'reversed' ? '#FFFDF9' : '#222522';
  const paper = variant === 'reversed' ? '#222522' : variant === 'mono' ? '#FFFFFF' : '#FFFDF9';
  const yellow = variant === 'mono' ? '#FFFFFF' : '#EFCA42';
  const dotStroke = variant === 'reversed' ? '#FFFDF9' : '#222522';
  return (
    <svg viewBox="-3 -3 55 54" width={size} height={size} aria-hidden="true">
      <rect x="0" y="0" width="48" height="48" rx="4" fill={body} />
      <rect x="6" y="6" width="16" height="16" fill={paper} />
      <rect x="26" y="6" width="16" height="16" fill={yellow} />
      <rect x="6" y="26" width="16" height="16" fill={paper} />
      <path d="M26 26 H42 V42 H34 V34 H26 Z" fill={paper} />
      <circle cx="45.5" cy="2.5" r="4" fill={yellow} stroke={dotStroke} strokeWidth="1" />
    </svg>
  );
}

export function SuzuWordmark({ size = 32, reversed = false }: { size?: number; reversed?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size >= 32 ? 12 : 8, flex: 'none' }}>
      <SuzuBlock variant={reversed ? 'reversed' : 'standard'} size={size} />
      <span style={{
        fontWeight: 750, letterSpacing: '-0.03em', lineHeight: 1, whiteSpace: 'nowrap', flexShrink: 0,
        fontSize: Math.round(size * 0.72), color: reversed ? '#FFFDF9' : 'var(--sb-text-primary)',
      }}>SuzuBase</span>
    </span>
  );
}
