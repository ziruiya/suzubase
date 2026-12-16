/* SuzuBase design system components — the single implementation of the
   R3 §3.4 component list, visually per Contract C V1.1 ch.6.
   Behavior contracts (focus, aria, permission-driven rendering) follow
   R3 §3.4/§3.6 and the §3.8 preservation matrix. */
import {
  useEffect, useId, useRef, useState,
  type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode,
  type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react';
import { IconCheck, IconChevronLeft, IconChevronRight, IconClose, IconInfo, IconAlert, IconRefresh } from './icons';

/* ---------- Button: three tiers + danger (R3 §3.4) ---------- */
export type ButtonVariant = 'primary' | 'secondary' | 'text' | 'danger';
export function Button({ variant = 'primary', size = 'md', className = '', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: 'md' | 'lg' }) {
  return <button className={`sb-btn sb-btn-${variant}${size === 'lg' ? ' sb-btn-lg' : ''} ${className}`} {...props} />;
}

/* ---------- IconButton: glyph + aria-label always (R3 §3.4) ---------- */
export function IconButton({ label, variant = 'bordered', className = '', ...props }:
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; variant?: 'bordered' | 'plain' }) {
  return (
    <button aria-label={label} title={label}
      className={`sb-ibtn${variant === 'plain' ? ' sb-ibtn-plain' : ''} ${className}`} {...props} />
  );
}

/* ---------- Form field frame: label / required / help / error ---------- */
export function Field({ label, required, help, error, children, htmlFor }: {
  label: string; required?: boolean; help?: string; error?: string; children: ReactNode; htmlFor?: string;
}) {
  return (
    <div className="sb-field">
      <label className="sb-field-label" htmlFor={htmlFor}>
        {label}{required && <span className="sb-required">必須</span>}
      </label>
      {children}
      {help && !error && <span className="sb-field-help">{help}</span>}
      {error && <span className="sb-field-error" role="alert">{error}</span>}
    </div>
  );
}

export function TextInput({ error, ...props }: InputHTMLAttributes<HTMLInputElement> & { error?: boolean }) {
  return <input className={`sb-input${error ? ' sb-error' : ''}`} {...props} />;
}
export function Select({ error, children, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { error?: boolean }) {
  return <select className={`sb-select${error ? ' sb-error' : ''}`} {...props}>{children}</select>;
}
export function Textarea({ error, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement> & { error?: boolean }) {
  return <textarea className={`sb-textarea${error ? ' sb-error' : ''}`} {...props} />;
}

/* ---------- Checkbox: 16px, micro-radius exception (Contract C §4.2) ---------- */
export function Checkbox({ checked, onChange, disabled, label }: {
  checked: boolean; onChange?: (next: boolean) => void; disabled?: boolean; label: string;
}) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} aria-label={label} disabled={disabled}
      className="sb-checkbox" onClick={() => onChange?.(!checked)}>
      {checked && <IconCheck size={12} strokeWidth={3} />}
    </button>
  );
}

/* ---------- FileUpload: localized button, file list, drop zone.
   The native file control is never exposed (R3 M-65). ---------- */
export function FileUpload({ buttonLabel, files, onFiles, onSelectFiles, multiple = true, acceptTypes, disabled }: {
  buttonLabel: string; files: string[]; onFiles?: (names: string[]) => void;
  /* B3 landing: consumers that upload immediately (post attachments,
     cover image) need the File objects themselves, not only names. */
  onSelectFiles?: (files: File[]) => void;
  multiple?: boolean; acceptTypes?: string; disabled?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const accept = (list: FileList | null) => {
    if (!list) return;
    onFiles?.([...files, ...Array.from(list).map((f) => f.name)]);
    onSelectFiles?.(Array.from(list));
  };
  return (
    <div className={`sb-fileupload${drag ? ' sb-dragover' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); accept(e.dataTransfer.files); }}>
      <div>
        <Button type="button" variant="secondary" disabled={disabled} onClick={() => inputRef.current?.click()}>
          {buttonLabel}
        </Button>
      </div>
      {files.length > 0 && (
        <ul className="sb-fileupload-list">{files.map((name) => <li key={name}>{name}</li>)}</ul>
      )}
      <input ref={inputRef} type="file" multiple={multiple} accept={acceptTypes} disabled={disabled}
        onChange={(e) => { accept(e.target.files); e.target.value = ''; }} />
    </div>
  );
}

/* ---------- Card ---------- */
export function Card({ title, actions, children }: { title?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="sb-card">
      {title && <div className="sb-card-head"><span className="sb-h3">{title}</span>{actions}</div>}
      <div className="sb-card-body">{children}</div>
    </section>
  );
}

/* ---------- Status / filter chips ---------- */
export type StatusTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral';
export function StatusChip({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  return <span className={`sb-status sb-status-${tone}`}><i />{children}</span>;
}
export function FilterChip({ children, onRemove, removeLabel }: {
  children: ReactNode; onRemove?: () => void; removeLabel: string;
}) {
  return (
    <span className="sb-filterchip">{children}
      {onRemove && <button type="button" aria-label={removeLabel} onClick={onRemove}><IconClose size={14} /></button>}
    </span>
  );
}

/* ---------- Tabs: current item carries the yellow marker (Y-04) ---------- */
export function Tabs({ items, current, onSelect, label }: {
  items: { id: string; label: string }[]; current: string; onSelect: (id: string) => void; label: string;
}) {
  return (
    <div className="sb-tabs" role="tablist" aria-label={label}>
      {items.map((item) => (
        <button key={item.id} type="button" role="tab" className="sb-tab"
          aria-selected={item.id === current} onClick={() => onSelect(item.id)}>{item.label}</button>
      ))}
    </div>
  );
}

/* ---------- Breadcrumb ---------- */
export function Breadcrumb({ items }: { items: { label: string; onClick?: () => void }[] }) {
  return (
    <nav className="sb-breadcrumb" aria-label="breadcrumb">
      {items.map((item, i) => (
        <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {i > 0 && <span aria-hidden="true">＞</span>}
          {item.onClick
            ? <button type="button" onClick={item.onClick}>{item.label}</button>
            : <span aria-current="page">{item.label}</span>}
        </span>
      ))}
    </nav>
  );
}

/* ---------- Banner ---------- */
export function Banner({ tone, children }: { tone: StatusTone; children: ReactNode }) {
  const Icon = tone === 'warning' || tone === 'danger' ? IconAlert : IconInfo;
  return (
    <div className={`sb-banner sb-banner-${tone}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon size={18} style={{ flex: 'none', marginTop: 1 }} />
      <div>{children}</div>
    </div>
  );
}

/* ---------- Modal: focus is trapped in the dialog and restored on close
   (R3 §3.4 accessibility baseline). Danger confirmations are gated by the
   caller (name input / explicit check) per R3 §2.4/§3.4. ---------- */
export function Modal({ open, title, onClose, children, footer, closeLabel }: {
  open: boolean; title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; closeLabel: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const node = ref.current;
    node?.querySelector<HTMLElement>('button, input, select, textarea, [tabindex]')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && node) {
        const focusables = Array.from(node.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]'))
          .filter((el) => !el.hasAttribute('disabled'));
        if (!focusables.length) return;
        const first = focusables[0]; const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); restoreRef.current?.focus?.(); };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="sb-modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="sb-modal" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <div className="sb-modal-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <span className="sb-h3">{title}</span>
          <IconButton label={closeLabel} variant="plain" onClick={onClose}><IconClose size={20} /></IconButton>
        </div>
        <div className="sb-modal-body">{children}</div>
        {footer && <div className="sb-modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

/* ---------- Menu (presentational list; positioning belongs to the shell) ---------- */
export function MenuList({ items }: {
  items: ({ label: string; icon?: ReactNode; danger?: boolean; onClick?: () => void } | 'sep')[];
}) {
  return (
    <div className="sb-menu" role="menu">
      {items.map((item, i) => item === 'sep'
        ? <div key={i} className="sb-menu-sep" />
        : (
          <button key={i} type="button" role="menuitem" className={item.danger ? 'sb-menu-danger' : ''} onClick={item.onClick}>
            {item.icon}{item.label}
          </button>
        ))}
    </div>
  );
}

/* ---------- Toast ---------- */
export function Toast({ tone, children }: { tone: 'success' | 'danger' | 'info'; children: ReactNode }) {
  return <div className={`sb-toast${tone === 'success' ? '' : ` sb-toast-${tone}`}`} role="status">{children}</div>;
}

/* ---------- Skeleton / Spinner: no bare "loading…" text (R3 M-56) ---------- */
export function Skeleton({ rows = 3, height = 20 }: { rows?: number; height?: number }) {
  return (
    <div aria-hidden="true" style={{ display: 'grid', gap: 10 }}>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="sb-skeleton" style={{ height }} />)}
    </div>
  );
}
export function Spinner({ label }: { label: string }) {
  return <span role="status" style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><span className="sb-spinner" />{label}</span>;
}

/* ---------- Avatar: initial letter, tone stable per user id ---------- */
const AVATAR_TONES = ['', 'sb-avatar-blue', 'sb-avatar-green', 'sb-avatar-purple', 'sb-avatar-clay'];
export function Avatar({ name, userId, size = 32 }: { name: string; userId: string; size?: number }) {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  const tone = AVATAR_TONES[hash % AVATAR_TONES.length];
  return (
    <span className={`sb-avatar ${tone}`} style={{ width: size, height: size, fontSize: Math.round(size * 0.42) }}
      aria-hidden="true">{name.slice(0, 1)}</span>
  );
}

/* ---------- App module icon tile ---------- */
export type ModuleTone = 'blue' | 'green' | 'purple' | 'clay' | 'neutral';
export function AppIcon({ tone, size = 36, children }: { tone: ModuleTone; size?: number; children: ReactNode }) {
  return <span className={`sb-appicon sb-appicon-${tone}`} style={{ width: size, height: size }}>{children}</span>;
}

/* ---------- Pagination: current page carries the yellow marker (Y-06) ---------- */
export function Pagination({ page, totalPages, onChange, prevLabel, nextLabel }: {
  page: number; totalPages: number; onChange: (page: number) => void; prevLabel: string; nextLabel: string;
}) {
  const pages = Array.from({ length: totalPages }, (_, i) => i + 1);
  return (
    <nav className="sb-pagination" aria-label="pagination">
      <button type="button" className="sb-page" disabled={page <= 1} onClick={() => onChange(page - 1)} aria-label={prevLabel}>
        <IconChevronLeft size={16} />
      </button>
      {pages.map((p) => (
        <button key={p} type="button" className="sb-page" aria-current={p === page ? 'page' : undefined}
          onClick={() => onChange(p)}>{p}</button>
      ))}
      <button type="button" className="sb-page" disabled={page >= totalPages} onClick={() => onChange(page + 1)} aria-label={nextLabel}>
        <IconChevronRight size={16} />
      </button>
    </nav>
  );
}

/* ---------- EmptyState: R3 §3.6 four categories.
   Category 1 (not created): the CTA is rendered only when the caller passes
   an action — callers must gate it on the viewer's real permission (D-22);
   category 3 (no permission) never receives a create action. ---------- */
export type EmptyKind = 'not-created' | 'no-results' | 'no-permission' | 'load-failed';
export function EmptyState({ kind, title, description, action, retryLabel, onRetry }: {
  kind: EmptyKind;
  title: string;
  description?: string;
  action?: { label: string; onClick: () => void };
  retryLabel?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="sb-empty" role={kind === 'load-failed' ? 'alert' : 'status'}>
      <span className="sb-body" style={{ fontWeight: 600 }}>{title}</span>
      {description && <span className="sb-caption" style={{ fontSize: 13 }}>{description}</span>}
      {kind === 'load-failed' && onRetry && (
        <Button variant="secondary" onClick={onRetry}><IconRefresh size={16} />{retryLabel}</Button>
      )}
      {kind !== 'load-failed' && action && <Button onClick={action.onClick}>{action.label}</Button>}
    </div>
  );
}

/* Stable id helper for field wiring in consuming pages. */
export function useFieldId(prefix = 'sb-field') { return useId().replace(/[^a-zA-Z0-9-]/g, '') + '-' + prefix; }
