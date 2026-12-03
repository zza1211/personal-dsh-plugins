import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  EMBEDDING_FINGERPRINT, EMBEDDING_MODEL_INFO, EMBEDDING_SPEC, EmbeddingError,
} from './embedding.js';

const require = createRequire(import.meta.url);

/** Exported pure helpers allow deterministic tests without downloading a model. */
export function prepareInputs(tokenizer, text, kind = 'passage') {
  if (typeof text !== 'string' || !text.trim() || text.length > EMBEDDING_SPEC.maxInputChars) {
    throw new EmbeddingError('EMBEDDING_INPUT', 'Embedding text is empty or exceeds the input safety limit.');
  }
  if (kind !== 'query' && kind !== 'passage') {
    throw new EmbeddingError('EMBEDDING_INPUT', 'Embedding kind must be query or passage.');
  }
  const encoded = tokenizer.encode(`${kind}: ${text}`, {
    add_special_tokens: true,
    return_token_type_ids: true,
  });
  const ids = encoded.ids;
  const mask = encoded.attention_mask;
  const types = encoded.token_type_ids ?? ids?.map(() => 0);
  if (!Array.isArray(ids) || ids.length < 2 || ids[0] !== 0 || ids.at(-1) !== 2 ||
      !Array.isArray(mask) || !Array.isArray(types) || mask.length !== ids.length || types.length !== ids.length ||
      !ids.every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !mask.every((value) => value === 0 || value === 1) ||
      !types.every((value) => value === 0)) {
    throw new EmbeddingError('EMBEDDING_TOKENIZER', 'Unexpected pinned XLM-R tokenizer output.');
  }
  // Tokenizers.js intentionally has no truncation option. For this pinned,
  // single-sequence XLM-R template (<s> content </s>), retain the final </s>.
  // This is right truncation BEFORE adding special tokens, including prefixes
  // and the two special tokens in the 512-token limit. No padding is needed.
  const truncate = (values) => values.length <= EMBEDDING_SPEC.maxTokens
    ? values.slice()
    : [...values.slice(0, EMBEDDING_SPEC.maxTokens - 1), values.at(-1)];
  return {
    input_ids: truncate(ids),
    attention_mask: truncate(mask),
    token_type_ids: truncate(types),
  };
}

export function meanPoolNormalize(hidden, attentionMask, dimensions = EMBEDDING_SPEC.dimensions) {
  const { dims, data } = hidden ?? {};
  if (!Array.isArray(dims) || dims.length !== 3 || dims[0] !== 1 || dims[1] !== attentionMask?.length ||
      dims[2] !== dimensions || !data || data.length !== dims[1] * dimensions ||
      !Number.isSafeInteger(dimensions) || dimensions <= 0) {
    throw new EmbeddingError('EMBEDDING_OUTPUT', 'Unexpected embedding output tensor shape.');
  }
  const sum = new Float64Array(dimensions);
  let count = 0;
  for (let token = 0; token < attentionMask.length; token++) {
    const mask = attentionMask[token];
    if (mask !== 0 && mask !== 1) throw new EmbeddingError('EMBEDDING_OUTPUT', 'Invalid attention mask.');
    if (!mask) continue;
    count++;
    for (let column = 0; column < dimensions; column++) {
      const value = data[token * dimensions + column];
      if (!Number.isFinite(value)) throw new EmbeddingError('EMBEDDING_OUTPUT', 'Non-finite embedding output.');
      sum[column] += value;
    }
  }
  if (!count) throw new EmbeddingError('EMBEDDING_OUTPUT', 'Embedding attention mask is empty.');
  let norm2 = 0;
  for (let column = 0; column < dimensions; column++) {
    sum[column] /= count;
    norm2 += sum[column] * sum[column];
  }
  if (!Number.isFinite(norm2) || norm2 < 1e-24) {
    throw new EmbeddingError('EMBEDDING_OUTPUT', 'Embedding vector has an invalid norm.');
  }
  const norm = Math.sqrt(norm2);
  return Array.from(sum, (value) => value / norm);
}

export function verifyArtifact(bytes, artifact) {
  if (bytes.byteLength !== artifact.bytes || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) {
    throw new EmbeddingError('EMBEDDING_INTEGRITY', `Pinned embedding asset failed size/SHA-256 verification: ${artifact.path}.`);
  }
  return bytes;
}

async function checkDependency(name, expectedVersion) {
  let directory;
  try { directory = dirname(require.resolve(name)); } catch {
    throw new EmbeddingError('EMBEDDING_DEPENDENCY', `Missing ${name}@${expectedVersion}; install the pinned dependencies with lifecycle scripts disabled.`);
  }
  // Package exports need not expose package.json. Walk only this resolved
  // package's few parents; do not load a different global/profile installation.
  for (let depth = 0; depth < 5; depth++) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      if (manifest.name === name) {
        if (manifest.version !== expectedVersion) {
          throw new EmbeddingError('EMBEDDING_DEPENDENCY', `Expected ${name}@${expectedVersion}, found ${manifest.version}; a dependency change requires a new embedding fingerprint.`);
        }
        return;
      }
    } catch (error) {
      if (error instanceof EmbeddingError) throw error;
      if (error.code !== 'ENOENT') throw new EmbeddingError('EMBEDDING_DEPENDENCY', `Cannot verify the installed ${name} package version.`);
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new EmbeddingError('EMBEDDING_DEPENDENCY', `Cannot verify the installed ${name} package version.`);
}

async function loadArtifact(artifact, options, signal) {
  const modelDir = join(options.cacheDir, ...EMBEDDING_SPEC.model.split('/'), EMBEDDING_SPEC.revision);
  const destination = join(modelDir, ...artifact.path.split('/'));
  let cacheError;
  try {
    const stat = await lstat(destination);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== artifact.bytes) {
      throw new EmbeddingError('EMBEDDING_INTEGRITY', `Invalid cached embedding asset: ${artifact.path}.`);
    }
    return verifyArtifact(await readFile(destination, { signal }), artifact);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EMBEDDING_INTEGRITY') throw error;
    cacheError = error;
  }
  if (!options.allowDownload) {
    if (cacheError.code === 'EMBEDDING_INTEGRITY') throw cacheError;
    throw new EmbeddingError('EMBEDDING_MODEL_MISSING', `Pinned local model asset is not cached (${artifact.path}); downloads are disabled.`);
  }
  signal.throwIfAborted();
  const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(options.downloadTimeoutMs)]);
  const url = `${EMBEDDING_MODEL_INFO.endpoint}${artifact.path}`;
  const stagingPath = join(options.stagingDir, ...artifact.path.split('/'));
  let response;
  let file;
  try {
    // Only public, commit-pinned model artifacts are requested. No user text,
    // auth tokens, profile credentials, or inference requests leave this worker.
    response = await fetch(url, { signal: downloadSignal, redirect: 'follow' });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new EmbeddingError('EMBEDDING_DOWNLOAD', `Cannot download ${artifact.path}: HTTP ${response.status}.`);
    }
    const length = response.headers.get('content-length');
    if (length !== null && Number(length) > artifact.bytes) {
      await response.body.cancel();
      throw new EmbeddingError('EMBEDDING_INTEGRITY', `Embedding download exceeds its pinned size: ${artifact.path}.`);
    }
    await mkdir(dirname(stagingPath), { recursive: true });
    file = await open(stagingPath, 'wx');
    const hash = createHash('sha256');
    let count = 0;
    for await (const chunk of response.body) {
      downloadSignal.throwIfAborted();
      count += chunk.byteLength;
      if (count > artifact.bytes) {
        throw new EmbeddingError('EMBEDDING_INTEGRITY', `Embedding download exceeds its pinned size: ${artifact.path}.`);
      }
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    if (count !== artifact.bytes || hash.digest('hex') !== artifact.sha256) {
      throw new EmbeddingError('EMBEDDING_INTEGRITY', `Downloaded embedding asset failed size/SHA-256 verification: ${artifact.path}.`);
    }
    await file.sync();
    await file.close();
    file = null;
    downloadSignal.throwIfAborted();
    await mkdir(dirname(destination), { recursive: true });
    // Both paths are fixed assets below the caller's explicit cache. Rename
    // publishes only a fully verified file; a failed download never replaces it.
    await rename(stagingPath, destination);
    return verifyArtifact(await readFile(destination, { signal }), artifact);
  } catch (error) {
    if (error instanceof EmbeddingError) throw error;
    if (signal.aborted) throw new EmbeddingError('ABORT_ERR', 'Embedding loading was cancelled.');
    if (downloadSignal.aborted) throw new EmbeddingError('EMBEDDING_DOWNLOAD_TIMEOUT', `Downloading ${artifact.path} timed out; use keyword retrieval.`);
    throw new EmbeddingError('EMBEDDING_DOWNLOAD', `Unable to download/cache ${artifact.path}: ${String(error?.message || 'network unavailable').slice(0, 300)}. Use keyword retrieval.`);
  } finally {
    if (file) await file.close().catch(() => {});
  }
}

async function createRuntime(options, signal) {
  if (!isAbsolute(options.cacheDir) || dirname(options.stagingDir) !== options.cacheDir ||
      !basename(options.stagingDir).startsWith('.dsh-memory-download-')) {
    throw new EmbeddingError('EMBEDDING_INPUT', 'Invalid embedding cache/staging directory.');
  }
  await checkDependency('onnxruntime-web', '1.24.3');
  await checkDependency('@huggingface/tokenizers', '0.2.0');
  const [ort, { Tokenizer }] = await Promise.all([
    import('onnxruntime-web'), import('@huggingface/tokenizers'),
  ]);
  // Use Node's WASM entry, never onnxruntime-node. No native build or service.
  // Explicit local paths also prevent fetching runtime code from a public CDN.
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.simd = true;
  ort.env.wasm.wasmPaths = {
    mjs: pathToFileURL(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.mjs')).href,
    wasm: pathToFileURL(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm')).href,
  };
  ort.env.logLevel = 'error';
  const configBytes = await loadArtifact(EMBEDDING_SPEC.artifacts[0], options, signal);
  const tokenizerBytes = await loadArtifact(EMBEDDING_SPEC.artifacts[1], options, signal);
  const tokenizerConfig = JSON.parse(configBytes.toString('utf8'));
  if (tokenizerConfig.model_max_length !== 512 || tokenizerConfig.tokenizer_class !== 'XLMRobertaTokenizer') {
    throw new EmbeddingError('EMBEDDING_TOKENIZER', 'Unexpected pinned tokenizer configuration.');
  }
  const tokenizer = new Tokenizer(JSON.parse(tokenizerBytes.toString('utf8')), tokenizerConfig);
  if (tokenizer.token_to_id('<s>') !== 0 || tokenizer.token_to_id('</s>') !== 2 || tokenizer.token_to_id('<pad>') !== 1) {
    throw new EmbeddingError('EMBEDDING_TOKENIZER', 'Unexpected pinned tokenizer special tokens.');
  }
  const modelBytes = await loadArtifact(EMBEDDING_SPEC.artifacts[2], options, signal);
  signal.throwIfAborted();
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3,
  });
  if (!session.inputNames.includes('input_ids') || !session.inputNames.includes('attention_mask') ||
      !session.outputNames.includes('last_hidden_state') ||
      session.inputNames.some((name) => !['input_ids', 'attention_mask', 'token_type_ids'].includes(name))) {
    await session.release();
    throw new EmbeddingError('EMBEDDING_OUTPUT', 'Unexpected pinned ONNX graph inputs/outputs.');
  }
  return {
    async encode(text, kind) {
      signal.throwIfAborted();
      const inputs = prepareInputs(tokenizer, text, kind);
      const feeds = {};
      let outputs;
      try {
        for (const name of session.inputNames) {
          feeds[name] = new ort.Tensor('int64', BigInt64Array.from(inputs[name], BigInt), [1, inputs.input_ids.length]);
        }
        outputs = await session.run(feeds, ['last_hidden_state']);
        signal.throwIfAborted();
        return meanPoolNormalize(outputs.last_hidden_state, inputs.attention_mask);
      } finally {
        for (const tensor of new Set([...Object.values(feeds), ...Object.values(outputs ?? {})])) {
          tensor.dispose?.();
        }
      }
    },
    async close() { await session.release(); },
  };
}

function startWorker() {
  const controller = new AbortController();
  let runtime;
  let ready = false;
  let busy = false;
  let closed = false;
  const failure = (error) => {
    if (!closed) parentPort.postMessage({
      type: 'failure', code: error?.code || 'EMBEDDING_RUNTIME',
      error: String(error?.message || error || 'Embedding worker failed.').slice(0, 1_000),
    });
  };
  parentPort.on('message', async (message) => {
    if (closed) return;
    if (message?.type === 'close') {
      closed = true;
      controller.abort();
      await runtime?.close().catch(() => {});
      parentPort.close();
      return;
    }
    if (message?.type !== 'encode' || !ready || busy || !Number.isSafeInteger(message.id)) {
      failure(new EmbeddingError('EMBEDDING_PROTOCOL', 'Unexpected concurrent embedding worker request.'));
      return;
    }
    busy = true;
    try {
      const vector = await runtime.encode(message.text, message.kind);
      if (!closed) parentPort.postMessage({ type: 'result', id: message.id, vector, fingerprint: EMBEDDING_FINGERPRINT });
    } catch (error) {
      failure(error);
    } finally {
      busy = false;
    }
  });
  parentPort.on('close', () => { controller.abort(); });
  (async () => {
    runtime = await createRuntime(workerData, controller.signal);
    if (closed) { await runtime.close(); return; }
    // A loaded file is not proof of readiness: execute the exact pipeline once.
    await runtime.encode('local memory embedding warmup', 'passage');
    if (closed) return;
    ready = true;
    parentPort.postMessage({ type: 'ready', dimensions: EMBEDDING_SPEC.dimensions, fingerprint: EMBEDDING_FINGERPRINT });
  })().catch(failure);
}

if (!isMainThread && workerData?.dshMemoryEmbedding === 1) startWorker();
