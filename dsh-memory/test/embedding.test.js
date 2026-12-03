import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EmbeddingClient, EMBEDDING_FINGERPRINT, EMBEDDING_MODEL_INFO, EMBEDDING_SPEC,
} from '../embedding.js';
import { meanPoolNormalize, prepareInputs, verifyArtifact } from '../embedding-worker.js';

const workspaceCache = fileURLToPath(new URL('../.cache/models', import.meta.url));
const unitVector = () => [1, ...Array(383).fill(0)];
const code = (expected) => (error) => error?.code === expected;

// No fake embeddings exist in production. Only this explicit worker test seam
// emits deterministic unit vectors; all production vectors require ONNX inference.
class FakeWorker extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.messages = [];
    this.terminations = 0;
    this.refCount = 0;
    this.unrefCount = 0;
    this.termination = Promise.resolve(0);
  }
  postMessage(message) { this.messages.push(message); this.emit('request', message); }
  ref() { this.refCount++; }
  unref() { this.unrefCount++; }
  terminate() { this.terminations++; return this.termination; }
  ready(extra = {}) {
    this.emit('message', { type: 'ready', dimensions: 384, fingerprint: EMBEDDING_FINGERPRINT, ...extra });
  }
  result(message = this.messages.at(-1), extra = {}) {
    this.emit('message', { type: 'result', id: message.id, vector: unitVector(), fingerprint: EMBEDDING_FINGERPRINT, ...extra });
  }
}

function harness(t, options = {}) {
  const workers = [];
  const events = new EventEmitter();
  const client = new EmbeddingClient({
    cacheDir: workspaceCache,
    timeoutMs: 2_000,
    warmupTimeoutMs: 2_000,
    ...options,
    workerFactory(url, workerOptions) {
      const worker = new FakeWorker(url, workerOptions);
      workers.push(worker);
      events.emit('created', worker);
      return worker;
    },
  });
  t.after(() => client.close());
  return { client, workers, events };
}

async function readyClient(t, options) {
  const result = harness(t, options);
  const warmup = result.client.warmup();
  await Promise.resolve();
  assert.equal(result.workers.length, 1);
  result.workers[0].ready();
  await warmup;
  return { ...result, worker: result.workers[0] };
}

test('constructor is lazy, disabled stays offline, and status follows the contract', async (t) => {
  const { client, workers } = harness(t);
  assert.deepEqual(client.status(), {
    state: 'fallback', model: 'Xenova/multilingual-e5-small', dimensions: 384,
    error: 'Local embedding model has not been loaded; keyword retrieval remains available.',
  });
  assert.equal(workers.length, 0);
  const disabled = new EmbeddingClient({ enabled: false });
  t.after(() => disabled.close());
  assert.equal((await disabled.warmup()).state, 'disabled');
  await assert.rejects(disabled.encode('hello'), code('EMBEDDING_DISABLED'));
  assert.equal(disabled.status().state, 'disabled');
  assert.throws(() => new EmbeddingClient(), /absolute cacheDir/);
  assert.throws(() => new EmbeddingClient({ cacheDir: 'relative' }), /absolute cacheDir/);
  assert.throws(() => new EmbeddingClient({ cacheDir: workspaceCache, maxQueue: -1 }), /maxQueue/);
  assert.throws(() => new EmbeddingClient({ cacheDir: workspaceCache, enabled: 'yes' }), /booleans/);
});

test('fingerprint is reproducible and binds all assets and embedding semantics', () => {
  const computed = `dsh-memory:e5:sha256:${createHash('sha256').update(JSON.stringify(EMBEDDING_SPEC)).digest('hex')}`;
  assert.equal(EMBEDDING_FINGERPRINT, computed);
  assert.equal(EMBEDDING_SPEC.dimensions, 384);
  assert.equal(EMBEDDING_SPEC.maxTokens, 512);
  assert.match(EMBEDDING_SPEC.revision, /^[0-9a-f]{40}$/);
  assert.equal(EMBEDDING_SPEC.runtime, 'onnxruntime-web@1.24.3');
  assert.equal(EMBEDDING_SPEC.tokenizer, '@huggingface/tokenizers@0.2.0');
  assert.equal(EMBEDDING_SPEC.artifacts.reduce((sum, asset) => sum + asset.bytes, 0), 135_391_358);
  assert.ok(EMBEDDING_SPEC.artifacts.every((asset) => /^[0-9a-f]{64}$/.test(asset.sha256)));
  assert.ok(Object.isFrozen(EMBEDDING_SPEC.artifacts[0]));
  assert.ok(EMBEDDING_MODEL_INFO.endpoint.includes(EMBEDDING_SPEC.revision));
  for (const key of ['dimensions', 'maxTokens', 'runtime', 'tokenizer', 'preprocessing', 'pooling']) {
    const changed = { ...EMBEDDING_SPEC, [key]: 'changed' };
    assert.notEqual(createHash('sha256').update(JSON.stringify(changed)).digest('hex'), computed.split(':').at(-1));
  }
});

test('warmup waits for verified worker readiness and passes bounded worker settings', async (t) => {
  const { client, workers } = harness(t, { allowDownload: false });
  const loading = client.warmup();
  assert.equal(client.status().state, 'loading');
  await Promise.resolve();
  const worker = workers[0];
  assert.match(worker.url.pathname, /embedding-worker\.js$/);
  assert.equal(worker.options.workerData.allowDownload, false);
  assert.equal(worker.options.workerData.cacheDir, resolve(workspaceCache));
  assert.deepEqual(worker.options.execArgv, []);
  assert.ok(worker.options.resourceLimits.maxOldGenerationSizeMb <= 512);
  worker.ready();
  assert.equal((await loading).state, 'ready');
  assert.equal(client.status().error, undefined);
  assert.equal(client.fingerprint, EMBEDDING_FINGERPRINT);
  assert.equal((await client.warmup()).state, 'ready');
  assert.equal(workers.length, 1);
  assert.ok(worker.unrefCount > 0);
});

test('inference is serialized with a hard queue bound', async (t) => {
  const { client, worker } = await readyClient(t, { maxQueue: 1 });
  const first = client.encode('one', 'query');
  const second = client.encode('two');
  await assert.rejects(client.encode('three'), code('EMBEDDING_QUEUE_FULL'));
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.messages[0].kind, 'query');
  assert.equal(worker.messages[0].text, 'one');
  worker.result();
  assert.deepEqual(await first, unitVector());
  assert.equal(worker.messages.length, 2);
  assert.equal(worker.messages[1].text, 'two');
  assert.equal(worker.messages[1].kind, 'passage');
  worker.result();
  assert.deepEqual(await second, unitVector());
  assert.equal(client.status().state, 'ready');
});

test('queued aborts remove their payloads/listeners and never accumulate or execute', async (t) => {
  const { client, worker } = await readyClient(t, { maxQueue: 1 });
  const active = client.encode('keep running');
  for (let index = 0; index < 80; index++) {
    const controller = new AbortController();
    const request = client.encode(`cancelled ${index}`, 'query', { signal: controller.signal });
    const rejected = assert.rejects(request, code('ABORT_ERR'));
    controller.abort();
    await rejected;
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.terminations, 0);
  worker.result();
  await active;
  const after = client.encode('still usable');
  worker.result();
  await after;
  assert.equal(worker.messages.length, 2);
});

test('completed requests clean AbortSignal listeners and ignore later cancellation', async (t) => {
  const { client, worker } = await readyClient(t);
  const controller = new AbortController();
  const promise = client.encode('finish', 'passage', { signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  worker.result();
  await promise;
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort();
  assert.equal(worker.terminations, 0);
  assert.equal(client.status().state, 'ready');
});

test('already-aborted and invalid requests do not start a worker', async (t) => {
  const { client, workers } = harness(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.encode('hello', 'query', { signal: controller.signal }), code('ABORT_ERR'));
  await assert.rejects(client.warmup({ signal: controller.signal }), code('ABORT_ERR'));
  await assert.rejects(client.encode('  '), code('EMBEDDING_INPUT'));
  await assert.rejects(client.encode('x', 'unknown'), code('EMBEDDING_INPUT'));
  await assert.rejects(client.encode('x'.repeat(65_537)), code('EMBEDDING_INPUT'));
  await assert.rejects(client.encode('x', 'query', { timeoutMs: Infinity }), /timeoutMs/);
  await assert.rejects(client.encode('x', 'query', { signal: {} }), /AbortSignal/);
  assert.equal(workers.length, 0);
});

test('a queued recall timeout does not kill background model loading', async (t) => {
  const { client, workers } = harness(t);
  const warmup = client.warmup();
  await Promise.resolve();
  const worker = workers[0];
  await assert.rejects(client.encode('short recall', 'query', { timeoutMs: 15 }), code('EMBEDDING_TIMEOUT'));
  assert.equal(worker.terminations, 0);
  assert.equal(worker.messages.length, 0);
  assert.equal(client.status().state, 'loading');
  worker.ready();
  await warmup;
  assert.equal(worker.messages.length, 0);
  assert.equal(client.status().state, 'ready');
});

test('queued inference timeout frees capacity without interrupting active inference', async (t) => {
  const { client, worker } = await readyClient(t, { maxQueue: 1 });
  const active = client.encode('active');
  await assert.rejects(client.encode('expire in queue', 'query', { timeoutMs: 15 }), code('EMBEDDING_TIMEOUT'));
  const next = client.encode('next');
  assert.equal(worker.terminations, 0);
  worker.result();
  await active;
  assert.equal(worker.messages.at(-1).text, 'next');
  worker.result();
  await next;
  assert.equal(worker.messages.length, 2);
});

test('active timeout terminates the worker, rejects the queue, and prevents a respawn flood', async (t) => {
  const { client, worker, workers } = await readyClient(t, { retryDelayMs: 60_000 });
  const first = assert.rejects(client.encode('slow', 'query', { timeoutMs: 15 }), code('EMBEDDING_TIMEOUT'));
  const second = assert.rejects(client.encode('queued'), code('EMBEDDING_INTERRUPTED'));
  await Promise.all([first, second]);
  assert.equal(worker.terminations, 1);
  assert.equal(client.status().state, 'fallback');
  for (let index = 0; index < 50; index++) {
    await assert.rejects(client.encode('fallback'), code('EMBEDDING_UNAVAILABLE'));
  }
  assert.equal(workers.length, 1);
  assert.equal(worker.messages.length, 1);
  // A response arriving after termination must not turn fallback into ready.
  worker.result();
  assert.equal(client.status().state, 'fallback');
});

test('active cancellation waits for worker termination before explicit warmup retry', async (t) => {
  const { client, worker, workers, events } = await readyClient(t);
  let finishTermination;
  worker.termination = new Promise((resolveTermination) => { finishTermination = resolveTermination; });
  const controller = new AbortController();
  const active = assert.rejects(client.encode('cancel active', 'query', { signal: controller.signal }), code('ABORT_ERR'));
  controller.abort();
  await active;
  const created = once(events, 'created');
  const retry = client.warmup();
  await Promise.resolve();
  assert.equal(workers.length, 1);
  finishTermination(0);
  const [replacement] = await created;
  assert.equal(workers.length, 2);
  replacement.ready();
  await retry;
  assert.equal(client.status().state, 'ready');
  assert.equal(worker.listenerCount('message'), 0);
  assert.equal(worker.listenerCount('error'), 0);
});

test('the last warmup cancellation stops downloads rather than leaving background work', async (t) => {
  const { client, workers } = harness(t);
  const controller = new AbortController();
  const loading = assert.rejects(client.warmup({ signal: controller.signal }), code('ABORT_ERR'));
  await Promise.resolve();
  controller.abort();
  await loading;
  assert.equal(workers[0].terminations, 1);
  assert.equal(client.status().state, 'fallback');
});

test('one warmup waiter can abort without cancelling another waiter', async (t) => {
  const { client, workers } = harness(t);
  const controller = new AbortController();
  const cancelled = assert.rejects(client.warmup({ signal: controller.signal }), code('ABORT_ERR'));
  const other = client.warmup();
  await Promise.resolve();
  controller.abort();
  await cancelled;
  assert.equal(workers[0].terminations, 0);
  workers[0].ready();
  assert.equal((await other).state, 'ready');
});

test('close is idempotent and rejects active/queued work while releasing listeners', async (t) => {
  const { client, worker } = await readyClient(t);
  const active = assert.rejects(client.encode('active'), code('EMBEDDING_CLOSED'));
  const queued = assert.rejects(client.encode('queued'), code('EMBEDDING_CLOSED'));
  await client.close();
  await Promise.all([active, queued]);
  await client.close();
  assert.equal(worker.terminations, 1);
  assert.equal(worker.listenerCount('message'), 0);
  assert.equal(worker.listenerCount('error'), 0);
  assert.equal(worker.listenerCount('exit'), 0);
  assert.equal(client.status().state, 'disabled');
  await assert.rejects(client.encode('after close'), code('EMBEDDING_CLOSED'));
  await assert.rejects(client.warmup(), code('EMBEDDING_CLOSED'));
});

test('closing before worker creation prevents a late start', async (t) => {
  const { client, workers } = harness(t);
  const warmup = assert.rejects(client.warmup(), code('EMBEDDING_CLOSED'));
  await client.close();
  await warmup;
  assert.equal(workers.length, 0);
});

test('model download/dependency failure is explicit fallback, not a fake ready vector', async (t) => {
  const { client, workers } = harness(t);
  const warmup = assert.rejects(client.warmup(), code('EMBEDDING_DOWNLOAD'));
  await Promise.resolve();
  workers[0].emit('message', { type: 'failure', code: 'EMBEDDING_DOWNLOAD', error: 'Network unavailable.' });
  await warmup;
  assert.equal(client.status().state, 'fallback');
  assert.equal(client.status().error, 'Network unavailable.');
  await assert.rejects(client.encode('no hash substitute'), code('EMBEDDING_UNAVAILABLE'));
});

test('unexpected worker exit (even zero) rejects requests', async (t) => {
  const { client, workers } = harness(t);
  const warmup = assert.rejects(client.warmup(), code('EMBEDDING_RUNTIME'));
  await Promise.resolve();
  workers[0].emit('exit', 0);
  await warmup;
  assert.equal(client.status().state, 'fallback');
  assert.equal(workers[0].terminations, 1);
});

test('readiness cannot claim another fingerprint or another dimension', async (t) => {
  for (const extra of [{ fingerprint: 'another-model' }, { dimensions: 768 }]) {
    const { client, workers } = harness(t);
    const warmup = assert.rejects(client.warmup(), code('EMBEDDING_PROTOCOL'));
    await Promise.resolve();
    workers[0].ready(extra);
    await warmup;
    assert.equal(client.status().state, 'error');
  }
});

test('invalid, non-finite, unnormalized, and mismatched result vectors are refused', async (t) => {
  for (const extra of [
    { vector: [1, 2, 3] },
    { vector: [NaN, ...Array(383).fill(0)] },
    { vector: Array(384).fill(0) },
    { vector: [2, ...Array(383).fill(0)] },
    { fingerprint: 'other-quantization' },
  ]) {
    const { client, worker } = await readyClient(t);
    const request = assert.rejects(client.encode('test'), code('EMBEDDING_PROTOCOL'));
    worker.result(undefined, extra);
    await request;
    assert.equal(client.status().state, 'error');
  }
});

test('E5 prefixes and 512-token right truncation preserve BOS/EOS and masks', () => {
  let captured;
  const tokenizer = {
    encode(text, options) {
      captured = { text, options };
      return {
        ids: [0, ...Array.from({ length: 700 }, (_, index) => index + 10), 2],
        attention_mask: Array(702).fill(1), token_type_ids: Array(702).fill(0),
      };
    },
  };
  const inputs = prepareInputs(tokenizer, '中文 English', 'query');
  assert.equal(captured.text, 'query: 中文 English');
  assert.deepEqual(captured.options, { add_special_tokens: true, return_token_type_ids: true });
  assert.equal(inputs.input_ids.length, 512);
  assert.equal(inputs.input_ids[0], 0);
  assert.equal(inputs.input_ids[510], 519);
  assert.equal(inputs.input_ids[511], 2);
  assert.equal(inputs.attention_mask.length, 512);
  assert.ok(inputs.attention_mask.every((value) => value === 1));
  assert.ok(inputs.token_type_ids.every((value) => value === 0));
  prepareInputs(tokenizer, '记忆');
  assert.equal(captured.text, 'passage: 记忆');
});

test('short token sequences are unchanged; malformed tokenizer outputs are refused', () => {
  const short = { ids: [0, 77, 2], attention_mask: [1, 1, 1], token_type_ids: [0, 0, 0] };
  assert.deepEqual(prepareInputs({ encode: () => short }, 'x'), {
    input_ids: short.ids, attention_mask: short.attention_mask, token_type_ids: short.token_type_ids,
  });
  for (const invalid of [
    { ...short, ids: [4, 77, 2] },
    { ...short, ids: [0, 77, 4] },
    { ...short, attention_mask: [1] },
    { ...short, attention_mask: [1, -1, 1] },
    { ...short, token_type_ids: [0, 1, 0] },
  ]) assert.throws(() => prepareInputs({ encode: () => invalid }, 'x'), code('EMBEDDING_TOKENIZER'));
});

test('mean pooling uses attention masks and L2 normalization, not CLS or hash vectors', () => {
  const hidden = { dims: [1, 3, 3], data: Float32Array.from([3, 0, 0, 0, 4, 0, 999, 999, 999]) };
  const vector = meanPoolNormalize(hidden, [1, 1, 0], 3);
  assert.deepEqual(vector, [0.6, 0.8, 0]);
  assert.equal(vector.reduce((sum, value) => sum + value * value, 0), 1);
  assert.throws(() => meanPoolNormalize(hidden, [0, 0, 0], 3), code('EMBEDDING_OUTPUT'));
  assert.throws(() => meanPoolNormalize(hidden, [1, 1], 3), code('EMBEDDING_OUTPUT'));
  assert.throws(() => meanPoolNormalize(hidden, [1, 2, 0], 3), code('EMBEDDING_OUTPUT'));
  assert.throws(() => meanPoolNormalize({ dims: [1, 1, 3], data: [0, 0, 0] }, [1], 3), code('EMBEDDING_OUTPUT'));
  assert.throws(() => meanPoolNormalize({ dims: [1, 1, 3], data: [NaN, 0, 1] }, [1], 3), code('EMBEDDING_OUTPUT'));
});

test('artifact verification rejects size changes and same-size SHA-256 tampering', () => {
  const bytes = Buffer.from('trusted');
  const descriptor = { path: 'test-only', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.equal(verifyArtifact(bytes, descriptor), bytes);
  assert.throws(() => verifyArtifact(Buffer.from('trustee'), descriptor), code('EMBEDDING_INTEGRITY'));
  assert.throws(() => verifyArtifact(Buffer.from('trusted!'), descriptor), code('EMBEDDING_INTEGRITY'));
});

// Opt-in only: no network or model setup during the ordinary test suite.
// DSH_MEMORY_EMBEDDING_REAL=1 enables it; CACHE can override .cache/models;
// DSH_MEMORY_EMBEDDING_DOWNLOAD=0 verifies an already populated cache offline.
test('real pinned E5 WASM: Chinese/English relevance, timing, token limit, and offline reload', {
  skip: process.env.DSH_MEMORY_EMBEDDING_REAL !== '1',
  timeout: 300_000,
}, async (t) => {
  const cacheDir = process.env.DSH_MEMORY_EMBEDDING_CACHE || workspaceCache;
  const client = new EmbeddingClient({
    cacheDir,
    allowDownload: process.env.DSH_MEMORY_EMBEDDING_DOWNLOAD !== '0',
    warmupTimeoutMs: 240_000,
    timeoutMs: 30_000,
  });
  t.after(() => client.close());
  const start = performance.now();
  await client.warmup();
  const warmupMs = performance.now() - start;
  assert.equal(client.status().state, 'ready');
  const vectors = [];
  const timings = [];
  for (const [text, kind] of [
    ['项目记忆保存在哪里？', 'query'],
    ['Where does this project store its memories?', 'query'],
    ['本项目把记忆保存在本机 SQLite 数据库中，不上传到外部服务器。', 'passage'],
    ['This project stores memories in a local SQLite database. The data stays on this computer.', 'passage'],
    ['Bake the chocolate cake in an oven for thirty minutes and serve it with fresh strawberries.', 'passage'],
  ]) {
    const before = performance.now();
    const vector = await client.encode(text, kind);
    timings.push(performance.now() - before);
    assert.equal(vector.length, 384);
    assert.ok(vector.every(Number.isFinite));
    assert.ok(Math.abs(vector.reduce((sum, value) => sum + value * value, 0) - 1) < 1e-6);
    vectors.push(vector);
  }
  const dot = (left, right) => left.reduce((sum, value, index) => sum + value * right[index], 0);
  const scores = {
    zhRelevant: dot(vectors[0], vectors[2]), zhIrrelevant: dot(vectors[0], vectors[4]),
    enRelevant: dot(vectors[1], vectors[3]), enIrrelevant: dot(vectors[1], vectors[4]),
    crossLingual: dot(vectors[0], vectors[3]),
  };
  assert.ok(scores.zhRelevant > scores.zhIrrelevant + 0.03, JSON.stringify(scores));
  assert.ok(scores.enRelevant > scores.enIrrelevant + 0.03, JSON.stringify(scores));
  assert.ok(scores.crossLingual > scores.zhIrrelevant + 0.03, JSON.stringify(scores));
  let ticks = 0;
  let maxHostGapMs = 0;
  let lastTick = performance.now();
  const heartbeat = setInterval(() => {
    const now = performance.now();
    maxHostGapMs = Math.max(maxHostGapMs, now - lastTick);
    lastTick = now;
    ticks++;
  }, 10);
  const longStart = performance.now();
  try {
    const longVector = await client.encode('本地记忆 database storage '.repeat(600));
    assert.equal(longVector.length, 384);
    assert.ok(ticks > 0, 'Host event loop should continue while WASM executes in its worker.');
  } finally { clearInterval(heartbeat); }
  const longInputMs = performance.now() - longStart;
  await client.close();
  const offline = new EmbeddingClient({ cacheDir, allowDownload: false, timeoutMs: 30_000 });
  t.after(() => offline.close());
  const reloadStart = performance.now();
  await offline.warmup();
  const offlineReloadMs = performance.now() - reloadStart;
  const again = await offline.encode('项目记忆保存在哪里？', 'query');
  assert.ok(again.every((value, index) => Math.abs(value - vectors[0][index]) < 1e-6));
  t.diagnostic(JSON.stringify({
    model: EMBEDDING_SPEC.model, fingerprint: EMBEDDING_FINGERPRINT, cacheDir,
    warmupMs, encodeMs: timings, scores, longInputMs, heartbeatTicks: ticks, maxHostGapMs, offlineReloadMs,
  }));
});
