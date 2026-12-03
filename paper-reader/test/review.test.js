import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { PaperService } from '../service.js';
import { DEFAULT_SETTINGS, clone } from '../schemas.js';
import { createDomainState, memoryDomain, mockLlm, tempDirectory, deferred, settle, makePdf } from './helpers.js';

const translationModel = { provider: 'mock', model: 'translation' };
const analysisModel = { provider: 'mock', model: 'analysis' };

// Real DSH DomainImpl serializes ALL table writes on one domain-wide chain.
// Keep that ordering while allowing a test to pause a particular durable write.
function serialDomain(state, hooks) {
  const inner = memoryDomain(state);
  let chain = Promise.resolve();
  const enqueue = fn => {
    const result = chain.then(fn);
    chain = result.catch(() => {});
    return result;
  };
  return {
    global: inner.global,
    table(name) {
      const table = inner.table(name);
      return {
        ...table,
        put(key, value) {
          const snapshot = clone(value);
          return enqueue(async () => {
            await hooks.beforePut?.(name, key, snapshot);
            await table.put(key, snapshot);
          });
        },
        delete(key) {
          return enqueue(async () => {
            await hooks.beforeDelete?.(name, key);
            return table.delete(key);
          });
        },
      };
    },
    async close() { await chain; await inner.close(); },
  };
}

async function fixture(t, { hooks = {}, taskRunner } = {}) {
  const directory = await tempDirectory(t);
  const state = createDomainState();
  const settings = { ...clone(DEFAULT_SETTINGS), translationModel, analysisModel, autoSummary: false, summaryDebounceMs: 2000 };
  const service = new PaperService({
    domain: serialDomain(state, hooks), llm: mockLlm, dataDir: join(directory, 'snapshots'),
    getSettings: () => clone(settings), saveSettings: async next => Object.assign(settings, clone(next)),
    parsePdf: async () => ({ title: '', pageCount: 1, hasText: true, warnings: [], pages: [{ page: 1, text: 'Source evidence.' }] }),
    taskRunner: taskRunner || (async ({ kind }) => ({ text: 'Complete result', model: kind.startsWith('translate') ? translationModel : analysisModel })),
    logger: { warn() {}, error() {} },
  });
  await service.init();
  const bytes = makePdf(['Review regression paper.']);
  const input = { fileName: 'review.pdf', base64: bytes.toString('base64') };
  const { paper } = await service.dispatch('import', input);
  return { service, paper, settings, state, bytes, input };
}

function untilReleasedOrAborted(released, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => { signal.removeEventListener('abort', finish); resolve(); };
    signal.addEventListener('abort', finish, { once: true });
    released.then(finish);
  });
}

test('review: deleting a paper includes task admission already awaiting its first durable put', { timeout: 5000 }, async t => {
  const putEntered = deferred(), releasePut = deferred(), releaseRunner = deferred();
  let intercepted = false, runnerSignal;
  const { service, paper } = await fixture(t, {
    hooks: { async beforePut(table, _id, value) {
      if (table === 'tasks' && value.status === 'queued' && !intercepted) {
        intercepted = true; putEntered.resolve(); await releasePut.promise;
      }
    } },
    taskRunner: async ({ signal }) => {
      runnerSignal = signal;
      await untilReleasedOrAborted(releaseRunner.promise, signal);
      return { text: 'Should never survive deletion', model: translationModel };
    },
  });
  try {
    const starting = service.dispatch('start', { paperId: paper.id, kind: 'translate-full' });
    await putEntered.promise;
    const deleting = service.dispatch('delete', { paperId: paper.id });
    releasePut.resolve();
    const [startResult, deleteResult] = await Promise.allSettled([starting, deleting]);
    assert.equal(deleteResult.status, 'fulfilled');
    assert.equal(service.listPapers().length, 0);
    assert.equal(runnerSignal?.aborted ?? true, true, 'an admitted model runner must be cancelled before delete resolves');
    assert.deepEqual(service.listTasks(paper.id), [], 'delete must remove a task whose initial put was already in flight');
    if (startResult.status === 'rejected') assert.ok(['BUSY', 'NOT_FOUND', 'CANCELLED'].includes(startResult.reason.code));
  } finally {
    releasePut.resolve(); releaseRunner.resolve();
    await settle(service); await service.close();
  }
});

test('review: queued summary that reads the latest notes does not schedule a redundant paid summary', { timeout: 5000 }, async t => {
  const releaseWorkers = deferred();
  const summaryRevisions = [];
  const { service, paper, settings } = await fixture(t, {
    taskRunner: async ({ kind, paper: current, signal }) => {
      if (kind === 'summarize') summaryRevisions.push(current.noteRevision);
      else await untilReleasedOrAborted(releaseWorkers.promise, signal);
      return { text: 'Complete result', model: kind.startsWith('translate') ? translationModel : analysisModel };
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    settings.autoSummary = true;
    await service.dispatch('start', { paperId: paper.id, kind: 'translate-full' });
    await service.dispatch('start', { paperId: paper.id, kind: 'ask-full', question: 'What is the evidence?' });
    const summary = await service.dispatch('start', { paperId: paper.id, kind: 'summarize' });
    assert.equal(service.getTask(summary.id).status, 'queued');
    await service.dispatch('notes', { paperId: paper.id, notes: 'New human hypothesis', expectedRevision: 0 });
    t.mock.timers.tick(settings.summaryDebounceMs);
    releaseWorkers.resolve();
    await settle(service);
    const current = service.getPaper(paper.id);
    assert.equal(current.summaryRevision, 1);
    assert.equal(current.noteRevision, 1);
    t.mock.timers.tick(settings.summaryDebounceMs);
    await settle(service);
    assert.deepEqual(summaryRevisions, [1], 'both queued-note notifications were satisfied by the first summary of revision 1');
  } finally {
    releaseWorkers.resolve(); await service.close(); t.mock.timers.reset();
  }
});

test('review: reimport during deletion cannot resurrect a record whose new PDF snapshot is then removed', { timeout: 5000 }, async t => {
  const hooks = {};
  const { service, paper, input, bytes } = await fixture(t, { hooks });
  const deletingTask = deferred(), releaseDelete = deferred();
  let deleteReleased = false;
  try {
    await service.dispatch('start', { paperId: paper.id, kind: 'translate-full' });
    await settle(service);
    hooks.beforeDelete = async table => {
      if (table === 'tasks') { deletingTask.resolve(); await releaseDelete.promise; }
    };
    const originalStore = service.storeSnapshot.bind(service);
    service.storeSnapshot = async (...args) => {
      // Before unlink, the existing snapshot is byte-identical to this reimport.
      // Avoid I/O timing so the interleave below is a deterministic microtask drain.
      if (!deleteReleased) return;
      return originalStore(...args);
    };
    const deleting = service.dispatch('delete', { paperId: paper.id });
    await deletingTask.promise;
    const importing = service.dispatch('import', input);
    const results = Promise.allSettled([deleting, importing]);
    await new Promise(resolve => setImmediate(resolve));
    deleteReleased = true; releaseDelete.resolve();
    const [deleteResult, importResult] = await results;
    assert.equal(deleteResult.status, 'fulfilled');
    if (importResult.status === 'rejected') {
      assert.ok(['BUSY', 'NOT_FOUND', 'CANCELLED'].includes(importResult.reason.code));
    } else {
      assert.deepEqual(await service.pdfBytes(importResult.value.paper.id), bytes, 'a successful reimport must leave its own durable PDF snapshot');
    }
  } finally {
    deleteReleased = true; releaseDelete.resolve(); await service.close();
  }
});
