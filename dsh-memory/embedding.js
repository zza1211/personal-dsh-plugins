import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

/**
 * Local-only E5 adapter. No model work or downloads happen in the constructor.
 * Call warmup() in the background; callers of encode() must catch errors and use
 * keyword retrieval. Never store/search a vector without this fingerprint.
 *
 * Dependencies are deliberately NOT @huggingface/transformers/onnxruntime-node:
 * onnxruntime-web ships WASM; @huggingface/tokenizers is pure JavaScript.
 * Install the exact versions below with lifecycle scripts disabled.
 */
export const EMBEDDING_SPEC = Object.freeze({
  model: 'Xenova/multilingual-e5-small',
  revision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  dimensions: 384,
  maxTokens: 512,
  maxInputChars: 65_536,
  runtime: 'onnxruntime-web@1.24.3',
  tokenizer: '@huggingface/tokenizers@0.2.0',
  execution: 'wasm-cpu-simd-single-thread',
  preprocessing: 'e5-query-or-passage-prefix;right-truncate-preserve-bos-eos:v1',
  pooling: 'last_hidden_state;attention-mask-mean;float64-accumulation;l2:v1',
  artifacts: Object.freeze([
    Object.freeze({
      path: 'tokenizer_config.json', bytes: 443,
      sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
    }),
    Object.freeze({
      path: 'tokenizer.json', bytes: 17_082_730,
      sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
    }),
    Object.freeze({
      path: 'onnx/model_quantized.onnx', bytes: 118_308_185,
      sha256: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
    }),
  ]),
});

export const EMBEDDING_FINGERPRINT = `dsh-memory:e5:sha256:${createHash('sha256')
  .update(JSON.stringify(EMBEDDING_SPEC)).digest('hex')}`;

export const EMBEDDING_MODEL_INFO = Object.freeze({
  endpoint: `https://huggingface.co/${EMBEDDING_SPEC.model}/resolve/${EMBEDDING_SPEC.revision}/`,
  modelCard: 'https://huggingface.co/Xenova/multilingual-e5-small',
  upstreamModelCard: 'https://huggingface.co/intfloat/multilingual-e5-small',
  license: 'MIT (upstream intfloat model; Xenova identifies that base model)',
  runtimeLicense: 'MIT',
  tokenizerLicense: 'Apache-2.0',
});

export class EmbeddingError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = code === 'ABORT_ERR' ? 'AbortError' : 'EmbeddingError';
    this.code = code;
  }
}

function integer(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

function asError(error, code = 'EMBEDDING_RUNTIME') {
  if (error instanceof EmbeddingError) return error;
  return new EmbeddingError(code, String(error?.message || error || 'Embedding worker failed.').slice(0, 1_000));
}

/**
 * One worker, one active inference, and at most maxQueue additional requests.
 * Deadlines include queueing/loading. Queued cancellation removes the request;
 * active cancellation terminates the worker (WASM cannot safely be interrupted
 * by a JS message), rejects the remaining queue, and starts a retry cooldown.
 * A background warmup is NOT cancelled by a timed-out queued recall request.
 *
 * cacheDir must be an explicitly chosen absolute path, not a default profile.
 * allowDownload:false makes loading strictly offline. workerFactory is a test
 * seam; production callers should leave it unset. warmup() explicitly retries
 * after a failure, whereas encode() respects retryDelayMs to prevent respawns.
 */
export class EmbeddingClient {
  constructor({
    cacheDir,
    enabled = true,
    allowDownload = true,
    maxQueue = 8,
    timeoutMs = 5_000,
    warmupTimeoutMs = 180_000,
    downloadTimeoutMs = 120_000,
    retryDelayMs = 30_000,
    workerFactory = (url, options) => new Worker(url, options),
  } = {}) {
    if (typeof enabled !== 'boolean' || typeof allowDownload !== 'boolean') {
      throw new TypeError('enabled and allowDownload must be booleans.');
    }
    if (enabled && (typeof cacheDir !== 'string' || !isAbsolute(cacheDir))) {
      throw new TypeError('An explicit absolute cacheDir is required for local embeddings.');
    }
    if (typeof workerFactory !== 'function') throw new TypeError('workerFactory must be a function.');
    this._cacheDir = enabled ? resolve(cacheDir) : null;
    this._enabled = enabled;
    this._allowDownload = allowDownload;
    this._maxPending = 1 + integer(maxQueue, 'maxQueue', 0, 128);
    this._timeoutMs = integer(timeoutMs, 'timeoutMs', 1, 86_400_000);
    this._warmupTimeoutMs = integer(warmupTimeoutMs, 'warmupTimeoutMs', 1, 86_400_000);
    this._downloadTimeoutMs = integer(downloadTimeoutMs, 'downloadTimeoutMs', 1, 86_400_000);
    this._retryDelayMs = integer(retryDelayMs, 'retryDelayMs', 0, 86_400_000);
    this._workerFactory = workerFactory;
    this._state = enabled ? 'fallback' : 'disabled';
    this._error = enabled ? 'Local embedding model has not been loaded; keyword retrieval remains available.' : null;
    this._pending = new Map();
    this._queue = [];
    this._active = null;
    this._worker = null;
    this._starting = null;
    this._termination = Promise.resolve();
    this._shutdownError = null;
    this._nextId = 0;
    this._retryAt = 0;
    this._closed = false;
    this._closing = null;
  }

  get fingerprint() { return EMBEDDING_FINGERPRINT; }

  status() {
    return {
      state: this._state,
      model: EMBEDDING_SPEC.model,
      dimensions: EMBEDDING_SPEC.dimensions,
      ...(this._error ? { error: this._error } : {}),
    };
  }

  async warmup(options = {}) {
    if (!this._enabled && !this._closed) return this.status();
    return this._request('warmup', null, null, options);
  }

  async encode(text, kind = 'passage', options = {}) {
    if (typeof text !== 'string' || !text.trim()) {
      throw new EmbeddingError('EMBEDDING_INPUT', 'Embedding text must be a non-empty string.');
    }
    if (text.length > EMBEDDING_SPEC.maxInputChars) {
      throw new EmbeddingError('EMBEDDING_INPUT', `Embedding text exceeds ${EMBEDDING_SPEC.maxInputChars} characters.`);
    }
    if (kind !== 'query' && kind !== 'passage') {
      throw new EmbeddingError('EMBEDDING_INPUT', 'Embedding kind must be query or passage.');
    }
    return this._request('encode', text, kind, options);
  }

  _request(type, text, kind, { signal, timeoutMs } = {}) {
    if (this._closed) throw new EmbeddingError('EMBEDDING_CLOSED', 'Embedding client is closed.');
    if (!this._enabled) throw new EmbeddingError('EMBEDDING_DISABLED', 'Local embeddings are disabled.');
    if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
      throw new TypeError('signal must be an AbortSignal.');
    }
    if (signal?.aborted) throw new EmbeddingError('ABORT_ERR', 'Embedding request was cancelled.');
    const deadline = integer(timeoutMs ?? (type === 'warmup' ? this._warmupTimeoutMs : this._timeoutMs), 'timeoutMs', 1, 86_400_000);
    if (type === 'warmup' && this._worker?.ready) return Promise.resolve(this.status());
    if (type === 'encode' && !this._worker && Date.now() < this._retryAt) {
      throw new EmbeddingError('EMBEDDING_UNAVAILABLE', this._error || 'Local embeddings are cooling down; use keyword retrieval.');
    }
    if (this._pending.size >= this._maxPending) {
      throw new EmbeddingError('EMBEDDING_QUEUE_FULL', 'Local embedding queue is full; use keyword retrieval.');
    }
    if (type === 'warmup') this._retryAt = 0;
    return new Promise((resolveRequest, rejectRequest) => {
      const request = { id: ++this._nextId, type, text, kind, signal, resolve: resolveRequest, reject: rejectRequest };
      this._pending.set(request.id, request);
      if (type === 'encode') this._queue.push(request);
      request.onAbort = () => this._cancel(request, new EmbeddingError('ABORT_ERR', 'Embedding request was cancelled.'));
      request.timer = setTimeout(() => this._cancel(request,
        new EmbeddingError('EMBEDDING_TIMEOUT', `Local embedding request exceeded ${deadline} ms; use keyword retrieval.`)), deadline);
      signal?.addEventListener('abort', request.onAbort, { once: true });
      // Also closes the race with an AbortSignal implementation invoking during registration.
      if (signal?.aborted) request.onAbort();
      if (!this._pending.has(request.id)) return;
      if (this._worker) this._worker.worker.ref?.();
      this._pump();
    });
  }

  _settle(request, error, value) {
    if (!this._pending.delete(request.id)) return;
    clearTimeout(request.timer);
    request.signal?.removeEventListener('abort', request.onAbort);
    const index = this._queue.indexOf(request);
    if (index !== -1) this._queue.splice(index, 1);
    if (this._active === request) this._active = null;
    request.text = null;
    if (error) request.reject(error); else request.resolve(value);
  }

  _cancel(request, error) {
    if (!this._pending.has(request.id)) return;
    const wasActive = this._active === request;
    this._settle(request, error);
    if (wasActive) {
      this._fail(error, new EmbeddingError('EMBEDDING_INTERRUPTED', 'Embedding worker stopped after another request was cancelled or timed out; retry later.'));
    } else if (!this._pending.size && (this._starting || (this._worker && !this._worker.ready))) {
      this._fail(error);
    } else {
      this._pump();
    }
  }

  _fail(error, queuedError = error) {
    error = asError(error);
    this._state = ['EMBEDDING_INTEGRITY', 'EMBEDDING_PROTOCOL', 'EMBEDDING_CLEANUP'].includes(error.code) ? 'error' : 'fallback';
    this._error = error.message;
    this._retryAt = Date.now() + this._retryDelayMs;
    for (const request of [...this._pending.values()]) this._settle(request, queuedError);
    this._retire();
  }

  _start() {
    if (this._starting || this._worker || this._closed || !this._pending.size) return;
    this._state = 'loading';
    this._error = null;
    this._starting = (async () => {
      // Never overlap a new WASM worker with one still being terminated.
      await this._termination;
      if (this._closed || !this._pending.size) return;
      if (this._shutdownError) throw this._shutdownError;
      const stagingDir = join(this._cacheDir, `.dsh-memory-download-${randomUUID()}`);
      const worker = this._workerFactory(new URL('./embedding-worker.js', import.meta.url), {
        name: 'dsh-memory-embedding',
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
        workerData: {
          dshMemoryEmbedding: 1,
          cacheDir: this._cacheDir,
          stagingDir,
          allowDownload: this._allowDownload,
          downloadTimeoutMs: this._downloadTimeoutMs,
        },
      });
      const record = { worker, stagingDir, ready: false };
      this._worker = record;
      record.message = (message) => this._message(record, message);
      record.error = (error) => { if (this._worker === record) this._fail(asError(error)); };
      record.exit = (code) => {
        if (this._worker === record) this._fail(new EmbeddingError('EMBEDDING_RUNTIME', `Embedding worker exited unexpectedly (${code}).`));
      };
      worker.on('message', record.message);
      worker.on('error', record.error);
      worker.on('exit', record.exit);
      worker.ref?.();
    })().catch((error) => { if (!this._closed) this._fail(asError(error)); }).finally(() => {
      this._starting = null;
      if (!this._closed && this._pending.size && !this._worker) this._start();
    });
  }

  _pump() {
    if (this._closed) return;
    if (!this._worker) { this._start(); return; }
    if (!this._worker.ready || this._active) return;
    const request = this._queue.shift();
    if (!request) {
      if (!this._pending.size) this._worker.worker.unref?.();
      return;
    }
    this._active = request;
    try {
      this._worker.worker.postMessage({ type: 'encode', id: request.id, text: request.text, kind: request.kind });
    } catch (error) {
      this._fail(asError(error));
    }
  }

  _message(record, message) {
    if (this._worker !== record || this._closed) return;
    if (!message || typeof message !== 'object') {
      this._fail(new EmbeddingError('EMBEDDING_PROTOCOL', 'Invalid embedding worker response.'));
      return;
    }
    if (message.type === 'failure') {
      this._fail(new EmbeddingError(String(message.code || 'EMBEDDING_RUNTIME'), String(message.error || 'Embedding worker failed.').slice(0, 1_000)));
      return;
    }
    if (message.type === 'ready') {
      if (record.ready || message.fingerprint !== this.fingerprint || message.dimensions !== EMBEDDING_SPEC.dimensions) {
        this._fail(new EmbeddingError('EMBEDDING_PROTOCOL', 'Embedding model fingerprint or dimensions do not match.'));
        return;
      }
      record.ready = true;
      this._state = 'ready';
      this._error = null;
      for (const request of [...this._pending.values()]) {
        if (request.type === 'warmup') this._settle(request, null, this.status());
      }
      this._pump();
      return;
    }
    if (message.type === 'result' && this._active?.id === message.id) {
      const vector = message.vector;
      const valid = Array.isArray(vector) && vector.length === EMBEDDING_SPEC.dimensions && vector.every(Number.isFinite);
      const norm2 = valid ? vector.reduce((sum, value) => sum + value * value, 0) : 0;
      if (message.fingerprint !== this.fingerprint || !valid || Math.abs(norm2 - 1) > 0.001) {
        this._fail(new EmbeddingError('EMBEDDING_PROTOCOL', 'Embedding worker returned an invalid, unnormalized, or mismatched vector.'));
        return;
      }
      this._settle(this._active, null, vector.slice());
      this._pump();
    }
  }

  _retire() {
    const record = this._worker;
    if (!record) return this._termination;
    this._worker = null;
    const { worker, stagingDir } = record;
    worker.off('message', record.message);
    worker.off('exit', record.exit);
    // Keep the error listener until terminate resolves; it ignores retired workers.
    this._termination = (async () => {
      await worker.terminate();
      worker.off('error', record.error);
      // Only remove this generation's private staging directory, never model files.
      if (dirname(stagingDir) !== this._cacheDir || !basename(stagingDir).startsWith('.dsh-memory-download-')) {
        throw new Error('Refused to clean an unexpected embedding staging path.');
      }
      await rm(stagingDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    })().catch((error) => {
      this._shutdownError = asError(error, 'EMBEDDING_CLEANUP');
      if (!this._closed) {
        this._state = 'error';
        this._error = this._shutdownError.message;
      }
    });
    return this._termination;
  }

  async close() {
    if (!this._closing) {
      this._closed = true;
      for (const request of [...this._pending.values()]) {
        this._settle(request, new EmbeddingError('EMBEDDING_CLOSED', 'Embedding client is closed.'));
      }
      this._state = 'disabled';
      this._error = null;
      this._closing = (async () => {
        await this._retire();
        await this._starting;
        if (this._shutdownError) throw this._shutdownError;
      })();
    }
    return this._closing;
  }
}
