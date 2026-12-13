import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, json, message, type Session } from './api';
import { useLanguage } from './i18n';

// X-S7: tenant-defined custom profile fields. The administrator panel
// manages the field definitions (types are fixed at creation and the
// UI offers no way to change them, matching the API rule); the member
// section renders the fields on a People profile and lets the owner
// edit the values of fields whose user-editable switch is on.

export type ProfileFieldType = 'SINGLE_LINE_TEXT' | 'NUMBER' | 'DATE' | 'USER_SELECT';
export type ProfileFieldDef = {
  id: string; code: string; name: string; type: ProfileFieldType;
  visibility: 'PUBLIC' | 'PRIVATE'; userEditable: boolean;
  workflowAssignee: boolean; displayOrder: number; archived: boolean;
};
export type ProfileFieldValue = {
  fieldId: string; code: string; name: string; type: ProfileFieldType;
  visibility: 'PUBLIC' | 'PRIVATE'; userEditable: boolean;
  value: string | { userId: string; code: string | null; name: string | null } | null;
};

const typeLabel = {
  SINGLE_LINE_TEXT: 'xs7TypeText', NUMBER: 'xs7TypeNumber',
  DATE: 'xs7TypeDate', USER_SELECT: 'xs7TypeUser',
} as const;

export function ProfileFieldsPanel({ session }: { session: Session }) {
  const { t } = useLanguage();
  const token = session.token;
  const [fields, setFields] = useState<ProfileFieldDef[]>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try { setFields((await api<{ fields: ProfileFieldDef[] }>('/tenant/profile-fields', token)).fields); }
    catch (error) { setError(message(error)); }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setError(''); setNotice('');
    try {
      await api('/tenant/profile-fields', token, json('POST', {
        code: data.get('code'), name: data.get('name'), type: data.get('type'),
        visibility: data.get('visibility'),
        userEditable: data.has('userEditable'), workflowAssignee: data.has('workflowAssignee'),
      }));
      form.reset();
      setNotice(t('xs7Saved'));
      await load();
    } catch (error) { setError(message(error)); }
  }

  async function patch(field: ProfileFieldDef, body: Record<string, unknown>) {
    setError(''); setNotice('');
    try {
      await api('/tenant/profile-fields/' + field.id, token, json('PATCH', body));
      setNotice(t('xs7Saved'));
      await load();
    } catch (error) { setError(message(error)); }
  }

  async function move(field: ProfileFieldDef, delta: number) {
    if (!fields) return;
    const active = fields.filter((entry) => !entry.archived);
    const index = active.findIndex((entry) => entry.id === field.id);
    const other = active[index + delta];
    if (!other) return;
    const ids = active.map((entry) => entry.id);
    ids[index] = other.id; ids[index + delta] = field.id;
    setError('');
    try {
      await api('/tenant/profile-fields/reorder', token, json('POST', { fieldIds: ids }));
      await load();
    } catch (error) { setError(message(error)); }
  }

  async function archive(field: ProfileFieldDef) {
    setError('');
    try {
      const refs = await api<{ references: { valueCount: number; holderUserIds: string[]; workflowAssignee: boolean } }>(
        '/tenant/profile-fields/' + field.id + '/references', token);
      if (refs.references.valueCount > 0
        && !window.confirm(t('xs7ArchiveConfirm', { count: refs.references.valueCount }))) return;
      await api('/tenant/profile-fields/' + field.id + '/archive', token,
        json('POST', { confirm: refs.references.valueCount > 0 }));
      setNotice(t('xs7Saved'));
      await load();
    } catch (error) { setError(message(error)); }
  }

  return <div className="stack">
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    <form className="stack" onSubmit={(event) => void create(event)}>
      <label>{t('xs7Code')} <input name="code" required pattern="[a-z][a-z0-9_]{0,63}" /></label>
      <label>{t('xs7Name')} <input name="name" required maxLength={120} /></label>
      <label>{t('xs7Type')} <select name="type">
        <option value="SINGLE_LINE_TEXT">{t('xs7TypeText')}</option>
        <option value="NUMBER">{t('xs7TypeNumber')}</option>
        <option value="DATE">{t('xs7TypeDate')}</option>
        <option value="USER_SELECT">{t('xs7TypeUser')}</option>
      </select></label>
      <label>{t('xs7Visibility')} <select name="visibility" defaultValue="PUBLIC">
        <option value="PUBLIC">{t('xs7Public')}</option>
        <option value="PRIVATE">{t('xs7Private')}</option>
      </select></label>
      <label className="option"><input name="userEditable" type="checkbox" defaultChecked /> {t('xs7UserEditable')}</label>
      <label className="option"><input name="workflowAssignee" type="checkbox" /> {t('xs7WorkflowAssignee')}</label>
      <button>{t('xs7Create')}</button>
    </form>
    {fields?.map((field) => <details className="panel" key={field.id}>
      <summary>{field.name} ({field.code}) — {t(typeLabel[field.type])}
        {field.visibility === 'PRIVATE' ? ' · ' + t('xs7Private') : ''}
        {field.archived ? ' · ' + t('xs7Archived') : ''}</summary>
      {!field.archived && <>
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          void patch(field, {
            name: data.get('name'), visibility: data.get('visibility'),
            userEditable: data.has('userEditable'),
            workflowAssignee: field.type === 'USER_SELECT' ? data.has('workflowAssignee') : undefined,
          });
        }}>
          <label>{t('xs7Name')} <input name="name" required defaultValue={field.name} /></label>
          <label>{t('xs7Visibility')} <select name="visibility" defaultValue={field.visibility}>
            <option value="PUBLIC">{t('xs7Public')}</option>
            <option value="PRIVATE">{t('xs7Private')}</option>
          </select></label>
          <label className="option"><input name="userEditable" type="checkbox" defaultChecked={field.userEditable} /> {t('xs7UserEditable')}</label>
          {field.type === 'USER_SELECT' && <label className="option">
            <input name="workflowAssignee" type="checkbox" defaultChecked={field.workflowAssignee} /> {t('xs7WorkflowAssignee')}</label>}
          <button>{t('xs7Save')}</button>
        </form>
        <div className="inline">
          <button type="button" onClick={() => void move(field, -1)}>{t('xs7MoveUp')}</button>
          <button type="button" onClick={() => void move(field, 1)}>{t('xs7MoveDown')}</button>
          <button type="button" onClick={() => void archive(field)}>{t('xs7Archive')}</button>
        </div>
      </>}
    </details>)}
  </div>;
}

export function ProfileCustomFields({ session, userId, isSelf }: {
  session: Session; userId: string; isSelf: boolean;
}) {
  const { t } = useLanguage();
  const token = session.token;
  const [entries, setEntries] = useState<ProfileFieldValue[]>();
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setEntries((await api<{ fields: ProfileFieldValue[] }>(
        '/users/' + userId + '/custom-fields', token)).fields);
    } catch { setEntries([]); }
  }, [token, userId]);
  useEffect(() => { void load(); }, [load]);

  if (!entries || !entries.length) return null;

  async function save(entry: ProfileFieldValue, raw: string) {
    setError('');
    let value: unknown = raw === '' ? null : raw;
    if (entry.type === 'NUMBER' && raw !== '') value = Number(raw);
    try {
      await api('/users/' + userId + '/custom-fields/' + entry.fieldId, token, json('PUT', { value }));
      await load();
    } catch (error) { setError(message(error)); }
  }

  return <div className="panel stack">
    <strong>{t('xs7ProfileFields')}</strong>
    {error && <p className="error" role="alert">{error}</p>}
    {entries.map((entry) => {
      const rendered = entry.value === null ? ''
        : typeof entry.value === 'string' ? entry.value
          : (entry.value.name ?? entry.value.code ?? entry.value.userId);
      const editable = isSelf && entry.userEditable;
      return <div key={entry.fieldId} className="inline spread">
        <span>{entry.name}{entry.visibility === 'PRIVATE' ? ' (' + t('xs7Private') + ')' : ''}</span>
        {editable
          ? <form className="inline" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void save(entry, String(data.get('value') ?? ''));
          }}>
            <input name="value" defaultValue={rendered}
              type={entry.type === 'DATE' ? 'date' : entry.type === 'NUMBER' ? 'number' : 'text'}
              step={entry.type === 'NUMBER' ? 'any' : undefined} />
            <button type="submit">{t('xs7Save')}</button>
          </form>
          : <span>{rendered || '—'}</span>}
      </div>;
    })}
  </div>;
}
