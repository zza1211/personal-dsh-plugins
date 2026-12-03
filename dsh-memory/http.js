import { errorText, MemoryError } from './common.js';

const MAX_BODY_BYTES = 256 * 1024;

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

/** Owner-authenticated same-origin JSON carrier; Connection performs browser auth. */
export function registerHttp(ctx, service) {
  const connection = ctx?.connection;
  if (!connection?.fetch?.register) return () => {};
  const route = {
    path: '/api/dsh-memory/rpc', methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        if (request.headers.get('x-dsh-memory') !== '1') throw new MemoryError('BAD_REQUEST', 'Missing memory transport header.');
        const origin = request.headers.get('origin');
        if (origin && origin !== new URL(request.url).origin) throw new MemoryError('CSRF', 'Cross-origin memory requests are not accepted.');
        const length = Number(request.headers.get('content-length') ?? 0);
        if (Number.isFinite(length) && length > MAX_BODY_BYTES) throw new MemoryError('BODY_TOO_LARGE', 'Memory request body exceeds the 256 KiB limit.');
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.byteLength > MAX_BODY_BYTES) throw new MemoryError('BODY_TOO_LARGE', 'Memory request body exceeds the 256 KiB limit.');
        let body;
        try { body = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new MemoryError('BAD_REQUEST', 'Memory request body must be JSON.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.action !== 'string') throw new MemoryError('BAD_REQUEST', 'Memory request needs an action.');
        const admission = connection.admit?.({ headers: request.headers });
        if (admission && ('rejection' in admission || admission.peer?.principal?.kind !== 'owner')) throw new MemoryError('UNAUTHORIZED', 'The memory endpoint is owner-only.');
        const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'action'));
        const value = await service.dispatch(body.action, args, { kind: 'ui', peer: admission?.peer ?? connection.browserPeer });
        return response({ ok: true, value });
      } catch (error) {
        const status = error?.code === 'UNAUTHORIZED' || error?.code === 'CSRF' ? 403 : error?.code === 'BODY_TOO_LARGE' ? 413 : 400;
        return response({ ok: false, error: { code: error?.code ?? 'MEMORY_ERROR', message: errorText(error) } }, status);
      }
    },
  };
  return connection.fetch.register(route);
}

export { MAX_BODY_BYTES };
