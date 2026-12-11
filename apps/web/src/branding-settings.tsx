import { useLanguage } from './i18n';
import { useEffect, useState } from 'react';
import { api, json, message, type Session } from './api';

// B2-C X-S4: tenant branding administration (Directory tab). Uploads go
// as the file's natural image type; the API sniffs the real format and
// rejects anything that is not PNG / JPEG / WebP (SVG included).

interface AssetView {
  kind: 'logo' | 'background'; contentType: string; byteSize: number;
  width: number; height: number; sha256: string; updatedAt: string;
}
interface BrandingView {
  logoLinkUrl: string | null;
  assets: AssetView[];
  limits: Record<'logo' | 'background', { maxBytes: number; maxWidth: number; maxHeight: number }>;
}

export function BrandingPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const { token } = session;
  const [view, setView] = useState<BrandingView>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [link, setLink] = useState('');
  const tenantId = session.profile.tenantId;

  async function refresh() {
    const next = await api<BrandingView>('/tenant/branding', token);
    setView(next);
    setLink(next.logoLinkUrl ?? '');
  }
  useEffect(() => { void refresh().catch((error) => setError(message(error))); }, [token]);

  async function run(operation: () => Promise<unknown>) {
    setError(''); setNotice('');
    try {
      await operation();
      await refresh();
      setNotice(t('f1DirectorySaved'));
    } catch (error) {
      setError(message(error));
    }
  }

  async function upload(kind: 'logo' | 'background', file: File | undefined) {
    if (!file) return;
    await run(async () => {
      const response = await fetch('/api/tenant/branding/' + kind, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message ?? response.statusText);
    });
  }

  const asset = (kind: 'logo' | 'background') => view?.assets.find((entry) => entry.kind === kind);
  const slot = (kind: 'logo' | 'background', label: string) => {
    const current = asset(kind);
    const limits = view?.limits[kind];
    return <fieldset className="panel stack">
      <legend>{label}</legend>
      {current && <img className="brand-preview" src={`/api/public-branding/${tenantId}/${kind}`} alt={label} />}
      {current && <p>{current.contentType} · {current.width}×{current.height} · {current.byteSize} bytes</p>}
      {limits && <p>{t('b2cBrandLimits', { bytes: limits.maxBytes, width: limits.maxWidth, height: limits.maxHeight })}</p>}
      <label>{t('b2cBrandUpload')} <input type="file" accept="image/png,image/jpeg,image/webp"
        onChange={(event) => { void upload(kind, event.target.files?.[0]); event.target.value = ''; }} /></label>
      {current && <button type="button" onClick={() => void run(() => api('/tenant/branding/' + kind, token, { method: 'DELETE' }))}>{t('b2cBrandRemove')}</button>}
    </fieldset>;
  };

  return <div className="stack">
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {slot('logo', t('b2cBrandLogo'))}
    {slot('background', t('b2cBrandBackground'))}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void run(() => api('/tenant/branding/link', token, json('PUT', { url: link.trim() ? link.trim() : null })));
    }}>
      <label>{t('b2cBrandLink')} <input type="url" value={link} placeholder="https://example.com/"
        onChange={(event) => setLink(event.target.value)} /></label>
      <button>{t('b2cBrandSaveLink')}</button>
    </form>
  </div>;
}
