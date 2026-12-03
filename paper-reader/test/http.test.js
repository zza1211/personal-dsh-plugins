import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHttpHandler, resolveAsset } from '../http.js';
import { ReaderError } from '../schemas.js';
import { tempDirectory, makePdf, deferred } from './helpers.js';

const id = 'a'.repeat(64);
async function fixture(t, override = {}) {
  const directory = await tempDirectory(t);
  await mkdir(join(directory, 'build')); await mkdir(join(directory, 'cmaps'));
  await writeFile(join(directory, 'build/pdf.worker.min.mjs'), 'export const localWorker = true;');
  await writeFile(join(directory, 'cmaps/test.bcmap'), 'test map');
  const calls = [], peer = { principal: { kind: 'owner' }, signal: new AbortController().signal };
  const connection = { admit({ headers }) {
    if (headers['x-test-auth'] !== 'owner') return headers['x-test-auth'] === 'guest' ? { peer: { ...peer, principal: { kind: 'guest' } } } : { rejection: 401 };
    if (headers.origin && headers.origin !== 'http://trusted.test') return { rejection: 403 };
    return { peer };
  } };
  const service = {
    async dispatch(action, args, context) {
      calls.push({ action, args, context });
      if (action === 'fail') throw new ReaderError('CONFLICT', 'Note conflict', 409);
      return { action, args };
    },
    async pdfBytes(value) { calls.push({ pdf: value }); if (value !== id) throw new ReaderError('NOT_FOUND', 'Not found', 404); return makePdf(); },
    ...override,
  };
  const server = createServer(createHttpHandler({ service, connection, assetRoot: directory }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}/api/paper-reader`, calls, directory };
}
const headers = { 'x-test-auth': 'owner', 'x-dsh-paper-reader': '1', 'content-type': 'application/json' };

test('every endpoint requires admitted owner; foreign origins and missing mutation header fail', async t => {
  const { url, calls } = await fixture(t);
  for (const path of ['/rpc', `/pdf/${id}`, '/assets/pdf.worker.min.mjs']) {
    assert.equal((await fetch(url + path)).status, 401);
    assert.equal((await fetch(url + path, { headers: { 'x-test-auth': 'guest' } })).status, 403);
  }
  assert.equal((await fetch(url + '/rpc', { method: 'POST', headers: { ...headers, origin: 'https://foreign.test' }, body: '{"action":"list"}' })).status, 403);
  assert.equal((await fetch(url + '/rpc', { method: 'POST', headers: { 'x-test-auth': 'owner', 'content-type': 'application/json' }, body: '{"action":"list"}' })).status, 403);
  assert.equal(calls.length, 0);
});

test('RPC dispatch uses one service and returns meaningful errors without stack traces', async t => {
  const { url, calls } = await fixture(t);
  const response = await fetch(url + '/rpc', { method: 'POST', headers, body: JSON.stringify({ action: 'get', paperId: id }) });
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { ok: true, value: { action: 'get', args: { paperId: id } } });
  assert.equal(calls[0].context.principal.kind, 'owner'); assert.ok(calls[0].context.signal instanceof AbortSignal);
  const failure = await fetch(url + '/rpc', { method: 'POST', headers, body: '{"action":"fail"}' });
  assert.equal(failure.status, 409); assert.deepEqual(await failure.json(), { ok: false, error: { code: 'CONFLICT', message: 'Note conflict' } });
});

test('malformed JSON, wrong content types, arrays, methods and paths are refused', async t => {
  const { url } = await fixture(t);
  assert.equal((await fetch(url + '/rpc', { headers })).status, 405);
  assert.equal((await fetch(url + '/rpc', { method: 'POST', headers, body: 'bad-json' })).status, 400);
  assert.equal((await fetch(url + '/rpc', { method: 'POST', headers, body: '[]' })).status, 400);
  assert.equal((await fetch(url + '/rpc', { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(url + '/anything', { headers })).status, 404);
  assert.equal((await fetch(url + `/pdf/${id}`, { method: 'POST', headers })).status, 405);
});

test('PDF snapshot endpoint and local fixed assets work for GET/HEAD only', async t => {
  const { url, calls } = await fixture(t);
  const pdf = await fetch(url + `/pdf/${id}`, { headers });
  assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await pdf.arrayBuffer()), makePdf()); assert.equal(calls[0].pdf, id);
  const head = await fetch(url + `/pdf/${id}`, { method: 'HEAD', headers });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  const worker = await fetch(url + '/assets/pdf.worker.min.mjs', { headers });
  assert.equal(worker.status, 200); assert.match(worker.headers.get('content-type'), /javascript/); assert.match(await worker.text(), /localWorker/);
  assert.equal((await fetch(url + '/assets/cmaps/test.bcmap', { headers })).status, 200);
  for (const path of ['/assets/../../outside', '/assets/cmaps/%2Fsecret.bcmap', '/assets/cmaps/../secret.bcmap', '/assets/package.json', '/pdf/C:%5Csecret.pdf', `/pdf/${'b'.repeat(64)}`]) {
    assert.equal((await fetch(url + path, { headers })).status, 404, path);
  }
});

test('asset resolver rejects traversal, separators, unknown categories and non-resource extensions', () => {
  for (const input of ['../package.json', 'cmaps/../x.bcmap', 'cmaps/..\\x.bcmap', 'cmaps/x.js', 'standard_fonts/..', 'other/file.wasm', 'pdf.worker.min.mjs/extra']) assert.equal(resolveAsset('C:\\assets', input), null, input);
  assert.ok(resolveAsset('C:\\assets', 'cmaps/Adobe-Japan1-UCS2.bcmap'));
  assert.ok(resolveAsset('C:\\assets', 'standard_fonts/FoxitSerif.pfb'));
});

test('disconnect cancels an in-flight import and does not leave owned work running', async t => {
  const entered = deferred(), stopped = deferred();
  const { url } = await fixture(t, { async dispatch(_action, _args, { signal }) {
    entered.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => { stopped.resolve(); reject(signal.reason); }, { once: true }));
  } });
  const abort = new AbortController();
  const fetchPromise = fetch(url + '/rpc', { method: 'POST', headers, body: '{"action":"import"}', signal: abort.signal });
  await entered.promise; abort.abort(); await assert.rejects(fetchPromise, { name: 'AbortError' }); await stopped.promise;
});
