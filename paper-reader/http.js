import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { MAX_PDF_BYTES, ReaderError, assert } from './schemas.js';

export const PREFIX = '/api/paper-reader';
const MAX_BODY = Math.ceil(MAX_PDF_BYTES / 3) * 4 + 64 * 1024;

function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(bytes);
}

async function readJson(req) {
  assert(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''), 'CONTENT_TYPE', '请使用 JSON 请求。', 415);
  const length = Number(req.headers['content-length']);
  assert(!Number.isFinite(length) || length <= MAX_BODY, 'REQUEST_TOO_LARGE', '上传请求超过 30 MiB PDF 的限制。', 413);
  const bytes = await new Promise((resolveBody, reject) => {
    let size = 0; const chunks = [];
    const cleanup = () => {
      clearTimeout(timer); req.off('data', data); req.off('end', end); req.off('error', failed); req.off('aborted', aborted);
    };
    const failed = error => { cleanup(); req.resume(); reject(error); };
    const aborted = () => failed(new ReaderError('CANCELLED', '上传已中断。', 400));
    const data = chunk => {
      size += chunk.length;
      if (size > MAX_BODY) failed(new ReaderError('REQUEST_TOO_LARGE', '上传请求超过限制。', 413));
      else chunks.push(chunk);
    };
    const end = () => { cleanup(); resolveBody(Buffer.concat(chunks)); };
    const timer = setTimeout(() => failed(new ReaderError('REQUEST_TIMEOUT', '上传超时，请重试。', 408)), 60_000);
    timer.unref?.();
    req.on('data', data); req.once('end', end); req.once('error', failed); req.once('aborted', aborted);
  });
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new ReaderError('INVALID_JSON', '请求的 JSON 无效。'); }
}

export function resolveAsset(assetRoot, relativePath) {
  if (relativePath === 'pdf.worker.min.mjs') return { path: resolve(assetRoot, 'build/pdf.worker.min.mjs'), mime: 'text/javascript; charset=utf-8' };
  const match = /^(cmaps|standard_fonts|wasm)\/([A-Za-z0-9_.-]+)$/.exec(relativePath);
  if (!match) return null;
  const [, kind, name] = match;
  const valid = kind === 'cmaps' ? /\.bcmap$/i.test(name) : kind === 'wasm' ? /\.wasm$/i.test(name) : /\.(?:ttf|pfb|otf)$/i.test(name);
  if (!valid) return null;
  const root = resolve(assetRoot, kind), path = resolve(root, name);
  if (dirname(path) !== root) return null;
  return { path, mime: kind === 'wasm' ? 'application/wasm' : 'application/octet-stream' };
}

/** Admission is explicit: WebServer custom handler routes are not authenticated for us. */
export function createHttpHandler({ service, connection, assetRoot }) {
  return async (req, res) => {
    const request = new AbortController();
    const abort = () => request.abort(new ReaderError('CANCELLED', '请求已中断。'));
    const onClose = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort); res.once('close', onClose);
    try {
      const admission = connection.admit({ headers: req.headers });
      if (admission.rejection) {
        json(res, admission.rejection, { ok: false, error: { code: 'UNAUTHORIZED', message: '请从已登录的 DSH 页面访问论文插件。' } }); return;
      }
      assert(admission.peer?.principal.kind === 'owner', 'FORBIDDEN', '只有当前 DSH 所有者可以访问论文库。', 403);
      const signal = AbortSignal.any([request.signal, admission.peer.signal]);
      const pathname = new URL(req.url, 'http://paper-reader.local').pathname;
      if (pathname === `${PREFIX}/rpc`) {
        assert(req.method === 'POST', 'METHOD_NOT_ALLOWED', '此接口仅支持 POST。', 405);
        assert(req.headers['x-dsh-paper-reader'] === '1', 'FORBIDDEN', '缺少论文插件请求标识。', 403);
        const body = await readJson(req);
        assert(body && typeof body === 'object' && !Array.isArray(body) && typeof body.action === 'string', 'INVALID_INPUT', '操作参数无效。');
        const { action, ...args } = body;
        const value = await service.dispatch(action, args, { signal, principal: admission.peer.principal });
        json(res, 200, { ok: true, value }); return;
      }
      assert(req.method === 'GET' || req.method === 'HEAD', 'METHOD_NOT_ALLOWED', '此资源仅支持 GET 或 HEAD。', 405);
      const pdfMatch = new RegExp(`^${PREFIX}/pdf/([a-f0-9]{64})$`).exec(pathname);
      if (pdfMatch) {
        const bytes = await service.pdfBytes(pdfMatch[1]);
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
          'Content-Disposition': 'inline; filename="paper.pdf"', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "sandbox; default-src 'none'" });
        res.end(req.method === 'HEAD' ? undefined : bytes); return;
      }
      if (pathname.startsWith(`${PREFIX}/assets/`)) {
        const asset = resolveAsset(assetRoot, pathname.slice(`${PREFIX}/assets/`.length));
        assert(asset, 'NOT_FOUND', '资源不存在。', 404);
        const bytes = await readFile(asset.path);
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': asset.mime, 'Content-Length': bytes.length,
          'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : bytes); return;
      }
      throw new ReaderError('NOT_FOUND', '资源不存在。', 404);
    } catch (error) {
      let code = error.code || 'INTERNAL_ERROR', message = error.message || '论文插件操作失败。', status = error.status || 500;
      if (error.name === 'ZodError') { code = 'INVALID_INPUT'; message = '数据格式无效，请检查模型设置、字段内容和长度。'; status = 400; }
      else if (error.code === 'ENOENT') { code = 'NOT_FOUND'; message = '文件不存在。请检查路径，或重新导入原 PDF 恢复副本。'; status = 404; }
      else if (error.name === 'AbortError') { code = 'CANCELLED'; message = '操作已取消。'; status = 400; }
      if (status === 405) res.setHeader('Allow', req.url?.startsWith(`${PREFIX}/rpc`) ? 'POST' : 'GET, HEAD');
      json(res, status, { ok: false, error: { code, message: String(message).slice(0, 2000) } });
    } finally { req.off('aborted', abort); res.off('close', onClose); }
  };
}
