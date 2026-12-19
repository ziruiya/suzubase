import { useEffect, useRef, useState } from 'react';
import { api, json, type AppSummary } from './api';
import { LanguageSwitcher, useLanguage } from './i18n';
import './designer-entry.css';

type Labels = Record<'ja' | 'zh', string>;
type Template = { id: string; name: Labels; description: Labels; icon: string };

export function DesignerEntry({ token, onCreate, onCancel }: {
  token: string;
  onCreate: (appId: string) => void;
  onCancel: () => void;
}) {
  const { language, t } = useLanguage();
  const [templates, setTemplates] = useState<Template[]>();
  const [selected, setSelected] = useState<string>();
  const [samples, setSamples] = useState(false);
  // CORE-B1: the product default is colleagues; 'self' is the explicit
  // restriction, chosen on purpose.
  const [audience, setAudience] = useState<'self' | 'colleagues'>('colleagues');
  const [loadFailed, setLoadFailed] = useState(false);
  const [createFailed, setCreateFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);

  async function load(signal?: AbortSignal) {
    setLoadFailed(false);
    try {
      setTemplates(await api<Template[]>('/apps/designer', token, { signal }));
    } catch {
      if (!signal?.aborted) setLoadFailed(true);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [token]);

  async function create(templateId?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setCreateFailed(false);
    try {
      const app = await api<AppSummary>('/apps/designer', token, json('POST', {
        language, templateId, sampleData: Boolean(templateId && samples), audience,
      }));
      onCreate(app.id);
    } catch {
      setCreateFailed(true);
      pending.current = false;
      setBusy(false);
    }
  }

  return <section className="designer-entry stack" aria-label={t('entryHeading')} aria-busy={busy}>
    <header className="inline spread">
      <div><h2>{t('entryHeading')}</h2><p>{t('entryIntro')}</p></div>
      <div className="inline"><LanguageSwitcher /><button disabled={busy} onClick={onCancel}>{t('entryCancel')}</button></div>
    </header>
    <button type="button" className="designer-entry-card designer-entry-blank" disabled={busy} onClick={() => void create()}>
      <span aria-hidden="true">＋</span><strong>{t('entryBlank')}</strong>
    </button>
    {loadFailed ? <p role="alert">{t('entryLoadError')} <button onClick={() => void load()}>{t('entryRetry')}</button></p>
      : !templates ? <p role="status">{t('entryLoading')}</p>
        : <div className="designer-entry-grid">{templates.map((template) =>
          <button key={template.id} type="button" className="designer-entry-card" aria-pressed={selected === template.id}
            disabled={busy} onClick={() => setSelected(template.id)}>
            <span aria-hidden="true">{template.icon}</span>
            <strong>{template.name[language]}</strong>
            <small>{template.description[language]}</small>
          </button>)}</div>}
    {selected && <footer className="inline spread designer-entry-actions">
      <label className="option"><input type="checkbox" checked={samples} disabled={busy}
        onChange={(event) => setSamples(event.target.checked)} /> {t('entrySamples')}</label>
      <fieldset className="inline"><legend>{t('tcAudienceQuestion')}</legend>
        <label className="option"><input type="radio" name="tc-audience" checked={audience === 'self'} disabled={busy}
          onChange={() => setAudience('self')} /> {t('tcAudienceSelf')}</label>
        <label className="option"><input type="radio" name="tc-audience" checked={audience === 'colleagues'} disabled={busy}
          onChange={() => setAudience('colleagues')} /> {t('tcAudienceColleagues')}</label>
      </fieldset>
      <button type="button" className="primary" disabled={busy} onClick={() => void create(selected)}>{t('entrySubmit')}</button>
    </footer>}
    {busy && <p role="status">{t('entryCreating')}</p>}
    {createFailed && <p className="error" role="alert">{t('entryCreateError')}</p>}
  </section>;
}
