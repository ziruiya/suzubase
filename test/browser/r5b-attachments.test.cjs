const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');
const {
  expectRequest, login, provision, publish,
} = require('../../packages/db/test/support.cjs');

const origin = process.env.TEST_WEB_URL ?? 'http://127.0.0.1:5173';
const apiOrigin = process.env.TEST_API_URL ?? 'http://api:3000';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function makePdf(text) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, i) => { offsets.push(pdf.length); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

async function signIn(page, identity) {
  await page.goto(origin);
  await page.getByLabel('Email or login name').fill(identity.email);
  await page.getByLabel('Password').fill(identity.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Sign out' }).waitFor();
}

async function upload(token, appId, name, type, body) {
  const response = await fetch(new URL('/apps/' + appId + '/files?' + new URLSearchParams({ name, type }), apiOrigin), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
    body,
  });
  assert.equal(response.status, 201);
  return response.json();
}

test('R5B browser: attachment bodies (PDF and docx) hit in the global search UI with file-name sources', async () => {
  const admin = await provision({ isAdmin: true });
  const token = await login(admin);
  const app = await expectRequest(201, '/apps', {
    method: 'POST', token, body: { code: 'r5b-browser', name: 'Attachment Browser App' },
  });
  await expectRequest(200, '/apps/' + app.id + '/settings', {
    method: 'PATCH', token,
    body: { attachmentTypes: ['application/pdf', DOCX], attachmentMaxCount: 25 },
  });
  const docs = await expectRequest(201, '/apps/' + app.id + '/fields', {
    method: 'POST', token, body: { name: 'docs', code: 'docs', type: 'attachment' },
  });
  await publish(token, app.id);
  const pdf = await upload(token, app.id, 'browser.pdf', 'application/pdf', makePdf('BROWSERPDFTOKEN7'));
  const docx = await upload(token, app.id, 'browser.docx', DOCX,
    await readFile(join(__dirname, '../../packages/db/test/fixtures/r5b-sample.docx')));
  await expectRequest(201, '/apps/' + app.id + '/records', {
    method: 'POST', token, body: { data: { [docs.fieldId]: JSON.stringify([pdf.id, docx.id]) } },
  });
  await expectRequest(200, '/search/admin/sync', { method: 'POST', token, body: {} });

  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10000);
    await signIn(page, admin);

    await page.getByRole('searchbox', { name: 'Global search' }).fill('BROWSERPDFTOKEN7');
    await page.locator('.global-search-form button[type="submit"]').click();
    await page.getByRole('heading', { name: 'Global search' }).waitFor();
    await page.getByText('1 record found').waitFor();
    await page.locator('.search-source', { hasText: 'browser.pdf' }).first().waitFor();
    const mark = page.locator('.search-snippet mark').first();
    await mark.waitFor();
    assert.equal((await mark.textContent()).toLowerCase(), 'browserpdftoken7');

    await page.locator('.search-form input[type="search"]').first().fill('添付文書トークン');
    await page.locator('form .primary[type="submit"]').click();
    await page.getByText('1 record found').waitFor();
    await page.locator('.search-source', { hasText: 'browser.docx' }).first().waitFor();
  } finally {
    await browser.close();
  }
});
