import { Worker } from 'node:worker_threads';
import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { MAX_PDF_BYTES, ReaderError, assert, checkAbort } from './schemas.js';

export async function readImport(input, { signal, readPath } = {}) {
  checkAbort(signal);
  assert(input && typeof input === 'object', 'INVALID_INPUT', '请提供 PDF 路径或文件。');
  const hasPath = typeof input.path === 'string' && input.path.trim().length > 0;
  const hasBytes = typeof input.base64 === 'string' && input.base64.length > 0;
  assert(hasPath !== hasBytes, 'INVALID_INPUT', '请只提供 PDF 路径或一个上传文件。');
  let bytes, fileName, sourcePath;
  if (hasPath) {
    let path = input.path.trim();
    if (/^(["']).*\1$/s.test(path)) path = path.slice(1, -1);
    assert(isAbsolute(path), 'ABSOLUTE_PATH_REQUIRED', '请输入完整的 PDF 绝对路径。');
    assert(/\.pdf$/i.test(path), 'PDF_REQUIRED', '仅支持 .pdf 文件。');
    if (readPath) {
      const result = await readPath(path, signal, MAX_PDF_BYTES);
      bytes = Buffer.from(result.bytes); sourcePath = result.path || path;
    } else {
      sourcePath = await realpath(path);
      const handle = await open(sourcePath, 'r');
      try {
        const stat = await handle.stat();
        assert(stat.isFile(), 'PDF_REQUIRED', '所选路径不是普通文件。');
        assert(stat.size <= MAX_PDF_BYTES, 'PDF_TOO_LARGE', 'PDF 超过 30 MiB，请压缩后再导入。', 413);
        // Read through one handle; a growing file must not defeat the byte limit.
        const buffer = Buffer.allocUnsafe(Math.min(stat.size + 1, MAX_PDF_BYTES + 1));
        let length = 0;
        while (length < buffer.length) {
          checkAbort(signal);
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        assert(length <= stat.size && length <= MAX_PDF_BYTES, 'PDF_CHANGED', '读取时 PDF 发生变化，请重试。');
        bytes = buffer.subarray(0, length);
      } finally { await handle.close(); }
    }
    fileName = basename(sourcePath);
  } else {
    assert(input.base64.length <= Math.ceil(MAX_PDF_BYTES / 3) * 4, 'PDF_TOO_LARGE', 'PDF 超过 30 MiB。', 413);
    assert(input.base64.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(input.base64), 'INVALID_PDF', '上传的文件编码无效。');
    bytes = Buffer.from(input.base64, 'base64');
    assert(bytes.toString('base64') === input.base64, 'INVALID_PDF', '上传的文件编码无效。');
    fileName = basename(String(input.fileName || 'paper.pdf')).replace(/[\x00-\x1f<>:"|?*]/g, '_').slice(0, 300);
    assert(/\.pdf$/i.test(fileName), 'PDF_REQUIRED', '仅支持 .pdf 文件。');
  }
  checkAbort(signal);
  assert(bytes.length > 0 && bytes.length <= MAX_PDF_BYTES, 'PDF_TOO_LARGE', 'PDF 文件为空或超过 30 MiB。', 413);
  assert(bytes.subarray(0, 1024).includes(Buffer.from('%PDF-')), 'INVALID_PDF', '文件没有有效的 PDF 标识。');
  return { bytes, fileName, sourcePath, id: createHash('sha256').update(bytes).digest('hex') };
}

/** Parse untrusted PDFs off the Host event loop with finite memory/time and real cancellation. */
export async function extractPdf(bytes, { signal, timeoutMs = 120_000 } = {}) {
  checkAbort(signal);
  const data = Uint8Array.from(bytes);
  const worker = new Worker(new URL('./pdf-worker.js', import.meta.url), {
    workerData: { bytes: data }, transferList: [data.buffer], execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 8 },
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = async (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      try { await worker.terminate(); } catch { /* already stopped */ }
      if (error) reject(error); else resolve(value);
    };
    const abort = () => void finish(new ReaderError('CANCELLED', 'PDF 导入已取消。'));
    const timer = setTimeout(() => void finish(new ReaderError('PDF_TIMEOUT', 'PDF 解析超时，请检查文件是否损坏，或拆分后导入。')), timeoutMs);
    timer.unref?.();
    worker.on('message', message => {
      if (message.ok) void finish(null, message.value);
      else void finish(new ReaderError(message.error.code || 'PDF_PARSE_FAILED', message.error.message));
    });
    worker.on('error', error => void finish(new ReaderError('PDF_PARSE_FAILED', `PDF 解析失败：${error.message}`)));
    worker.on('exit', code => { if (!settled) void finish(new ReaderError('PDF_PARSE_FAILED', `PDF 解析进程意外结束 (${code})。`)); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
