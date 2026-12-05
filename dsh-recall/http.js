const MAX_BODY_BYTES = 128 * 1024;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

/** Owner-authenticated JSON carrier shared by the panel and Host operation layer. */
export function registerRecallHttp(connection, service) {
  if (!connection?.fetch?.register) return () => {};
  return connection.fetch.register({
    path: '/api/dsh-recall/rpc', methods: ['POST'], requestBody: 'buffered',
    fetch: async request => {
      try {
        if (request.headers.get('x-dsh-recall') !== '1') throw Object.assign(new Error('Missing recall transport header.'), { code: 'BAD_REQUEST' });
        const origin = request.headers.get('origin');
        if (origin && origin !== new URL(request.url).origin) throw Object.assign(new Error('Cross-origin recall requests are not accepted.'), { code: 'CSRF' });
        const length = Number(request.headers.get('content-length') ?? 0);
        if (Number.isFinite(length) && length > MAX_BODY_BYTES) throw Object.assign(new Error('Recall request is too large.'), { code: 'BODY_TOO_LARGE' });
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.byteLength > MAX_BODY_BYTES) throw Object.assign(new Error('Recall request is too large.'), { code: 'BODY_TOO_LARGE' });
        const body = JSON.parse(new TextDecoder().decode(bytes));
        const admission = connection.admit?.({ headers: request.headers });
        if (admission && ('rejection' in admission || admission.peer?.principal?.kind !== 'owner')) throw Object.assign(new Error('The recall endpoint is owner-only.'), { code: 'UNAUTHORIZED' });
        const value = await service.dispatch(body?.action, body?.args ?? body, { kind: 'ui', peer: admission?.peer ?? connection.browserPeer });
        return json({ ok: true, value });
      } catch (error) {
        const code = error?.code ?? 'RECALL_ERROR';
        const status = code === 'UNAUTHORIZED' || code === 'CSRF' ? 403 : code === 'BODY_TOO_LARGE' ? 413 : 400;
        return json({ ok: false, error: { code, message: String(error?.message ?? error) } }, status);
      }
    },
  });
}

export { MAX_BODY_BYTES };
