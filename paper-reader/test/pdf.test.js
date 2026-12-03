import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readImport, extractPdf } from '../pdf.js';
import { makePdf, tempDirectory } from './helpers.js';

test('real PDF.js worker extracts both pages and terminates', async () => {
  const result = await extractPdf(makePdf(['A study about lunar grains.', 'Ablation evidence on page two.']));
  assert.equal(result.pageCount, 2); assert.equal(result.hasText, true);
  assert.match(result.pages[0].text, /lunar grains/); assert.match(result.pages[1].text, /page two/);
  assert.deepEqual(result.pages.map(page => page.page), [1, 2]); assert.ok(result.warnings.length);
});

test('blank PDF remains readable but is identified as needing OCR', async () => {
  const result = await extractPdf(makePdf(['', '']));
  assert.equal(result.hasText, false); assert.equal(result.pageCount, 2);
  assert.match(result.warnings[0], /OCR/); assert.equal(result.pages.every(page => !page.text.trim()), true);
});

test('malformed, excessive-page and timed-out PDFs fail explicitly', async () => {
  await assert.rejects(extractPdf(Buffer.from('%PDF-1.4\nbroken data')), { code: 'PDF_PARSE_FAILED' });
  await assert.rejects(extractPdf(makePdf(Array.from({ length: 601 }, () => 'x'))), { code: 'PDF_TOO_MANY_PAGES' });
  await assert.rejects(extractPdf(makePdf(), { timeoutMs: 1 }), { code: 'PDF_TIMEOUT' });
});

test('PDF parsing respects cancellation before and during the worker lifetime', async () => {
  const before = new AbortController(); before.abort();
  await assert.rejects(extractPdf(makePdf(), { signal: before.signal }), { name: 'AbortError' });
  const during = new AbortController(); const promise = extractPdf(makePdf(), { signal: during.signal }); during.abort();
  await assert.rejects(promise, { code: 'CANCELLED' });
});

test('path and upload imports produce the same hash and independent bytes', async t => {
  const directory = await tempDirectory(t), file = join(directory, 'paper.pdf'), bytes = makePdf();
  await writeFile(file, bytes);
  const pathResult = await readImport({ path: `"${file}"` });
  const upload = await readImport({ fileName: 'paper.pdf', base64: bytes.toString('base64') });
  assert.equal(pathResult.id, upload.id); assert.equal(pathResult.sourcePath, file); assert.equal(upload.sourcePath, undefined);
  assert.deepEqual(upload.bytes, bytes); assert.match(upload.id, /^[a-f0-9]{64}$/);
});

test('import rejects relative paths, invalid magic, malformed encoding and ambiguity', async () => {
  await assert.rejects(readImport({ path: 'relative.pdf' }), { code: 'ABSOLUTE_PATH_REQUIRED' });
  await assert.rejects(readImport({ fileName: 'x.pdf', base64: Buffer.from('not a pdf').toString('base64') }), { code: 'INVALID_PDF' });
  await assert.rejects(readImport({ fileName: 'x.pdf', base64: '!!!!' }), { code: 'INVALID_PDF' });
  await assert.rejects(readImport({ path: 'C:\\x.pdf', base64: makePdf().toString('base64') }), { code: 'INVALID_INPUT' });
  await assert.rejects(readImport({ fileName: 'x.exe', base64: makePdf().toString('base64') }), { code: 'PDF_REQUIRED' });
});

test('large but valid base64 stays bounded and does not exhaust the regex stack', async () => {
  const bytes = Buffer.alloc(8 * 1024 * 1024, 32); bytes.write('%PDF-1.4\n');
  const result = await readImport({ fileName: 'large.pdf', base64: bytes.toString('base64') });
  assert.equal(result.bytes.length, bytes.length);
  await assert.rejects(readImport({ fileName: 'oversize.pdf', base64: 'A'.repeat(40 * 1024 * 1024 + 4) }), { code: 'PDF_TOO_LARGE' });
});
