import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { MAX_PAGES, MAX_TEXT_CHARS } from './schemas.js';

const require = createRequire(import.meta.url);
try {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const root = dirname(require.resolve('pdfjs-dist/package.json'));
  const loading = pdfjs.getDocument({
    data: workerData.bytes,
    cMapUrl: join(root, 'cmaps') + sep, cMapPacked: true,
    standardFontDataUrl: join(root, 'standard_fonts') + sep,
    isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await loading.promise;
    if (doc.numPages > MAX_PAGES) throw Object.assign(new Error(`PDF 超过 ${MAX_PAGES} 页，请拆分后导入。`), { code: 'PDF_TOO_MANY_PAGES' });
    const pages = [];
    let characters = 0;
    for (let page = 1; page <= doc.numPages; page++) {
      const pdfPage = await doc.getPage(page);
      const content = await pdfPage.getTextContent();
      const parts = [];
      let lastY = null, lastEOL = false;
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        const y = item.transform?.[5];
        if (parts.length && !lastEOL && lastY !== null && Number.isFinite(y) && Math.abs(y - lastY) > 3) parts.push('\n');
        parts.push(item.str.replaceAll('\u0000', ''));
        parts.push(item.hasEOL ? '\n' : ' ');
        lastY = y; lastEOL = Boolean(item.hasEOL);
      }
      const text = parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
      characters += text.length;
      if (characters > MAX_TEXT_CHARS) throw Object.assign(new Error('PDF 文本超过 200 万字符，请拆分后导入。'), { code: 'PDF_TOO_MUCH_TEXT' });
      pages.push({ page, text });
      pdfPage.cleanup();
    }
    let title = '';
    try {
      const metadata = await doc.getMetadata();
      if (typeof metadata.info?.Title === 'string') title = metadata.info.Title.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 300);
    } catch { /* Metadata is optional; text extraction is not. */ }
    const emptyPages = pages.filter(page => !page.text.trim()).length;
    const warnings = [];
    if (emptyPages) warnings.push(`${emptyPages} / ${pages.length} 页没有可提取文本。扫描页需先做 OCR；AI 只能处理已提取的文字。`);
    warnings.push('文字提取不包含图像理解；双栏顺序、公式与表格请对照原始 PDF 核对。');
    parentPort.postMessage({ ok: true, value: { pages, pageCount: pages.length, title, warnings, hasText: characters > 0 } });
  } finally {
    if (doc) await doc.destroy(); else await loading.destroy();
  }
} catch (error) {
  const password = error?.name === 'PasswordException';
  parentPort.postMessage({ ok: false, error: {
    code: password ? 'PDF_PASSWORD' : (error.code || 'PDF_PARSE_FAILED'),
    message: password ? '暂不支持加密 PDF，请先另存为无密码 PDF 再导入。' : `PDF 解析失败：${error.message || String(error)}`,
  } });
}
