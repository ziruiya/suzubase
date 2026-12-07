import { useLanguage } from './i18n';
import { type FormEvent } from 'react';
import { download, message } from './api';

export function CsvExport({ path, token, filters, csvLabel, zipLabel, onError }: {
  path: string;
  token: string;
  filters?: Record<string, string>;
  csvLabel?: string;
  zipLabel?: string;
  onError: (error: string) => void;
}) {
  const { t } = useLanguage();
  function exportCsv(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onError('');
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const data = new FormData(event.currentTarget, submitter);
    const query = new URLSearchParams(filters);
    data.forEach((value, key) => query.set(key, String(value)));
    const filename = query.has('attachments') ? 'records-with-attachments.zip' : 'records.csv';
    void download(path + '?' + query, token, filename).catch((error) => onError(message(error)));
  }

  return <form className="inline" onSubmit={exportCsv}>
    <label>{t('f1TextEncoding')} <select name="encoding">
      <option value="utf-8">{t('f1Utf8')}</option>
      <option value="shift_jis">{t('f1ShiftJis')}</option>
    </select></label>
    <label>{t('f1Delimiter')} <select name="delimiter">
      <option value="comma">{t('f1Comma')}</option>
      <option value="tab">{t('f1TabDelimiter')}</option>
      <option value="semicolon">{t('f1Semicolon')}</option>
    </select></label>
    <label>{t('f1DateFormat')} <select name="dateFormat">
      <option value="iso">{t('f1Iso')}</option>
      <option value="local">{t('f1LocalDateFormat')}</option>
    </select></label>
    <button type="submit">{csvLabel ?? t('r4ExportCsv')}</button>
    <button type="submit" name="attachments" value="true">{zipLabel ?? t('r4ExportWithAttachments')}</button>
  </form>;
}
