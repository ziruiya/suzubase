import { type FormEvent } from 'react';
import { download, message } from './api';

export function CsvExport({ path, token, filters, csvLabel = 'Export CSV', zipLabel = 'Export with attachments', onError }: {
  path: string;
  token: string;
  filters?: Record<string, string>;
  csvLabel?: string;
  zipLabel?: string;
  onError: (error: string) => void;
}) {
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
    <label>Encoding <select name="encoding">
      <option value="utf-8">UTF-8</option>
      <option value="shift_jis">Shift JIS</option>
    </select></label>
    <label>Delimiter <select name="delimiter">
      <option value="comma">Comma</option>
      <option value="tab">Tab</option>
      <option value="semicolon">Semicolon</option>
    </select></label>
    <label>Date format <select name="dateFormat">
      <option value="iso">ISO</option>
      <option value="local">Local (YYYY/MM/DD)</option>
    </select></label>
    <button type="submit">{csvLabel}</button>
    <button type="submit" name="attachments" value="true">{zipLabel}</button>
  </form>;
}
