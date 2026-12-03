import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperService } from '../service.js';
import { DEFAULT_SETTINGS, clone } from '../schemas.js';
import { memoryDomain, mockLlm, tempDirectory, deferred, settle, makePdf } from './helpers.js';

async function fixture(t, options = {}) {
  const directory = await tempDirectory(t);
  let settings = { ...clone(DEFAULT_SETTINGS), translationModel: { provider: 'mock', model: 'translation' }, analysisModel: { provider: 'mock', model: 'analysis' }, autoSummary: false, ...options.settings };
  const service = new PaperService({ domain: memoryDomain(), dataDir: directory, llm: mockLlm,
    getSettings: () => clone(settings), saveSettings: async next => { settings = clone(next); },
    parsePdf: async () => ({ pageCount: 1, pages: [{ page: 1, text: 'Evidence on page one.' }], hasText: true, warnings: [] }),
    taskRunner: async ({ settings: current }) => ({ text: 'Complete', model: current.analysisModel }),
    logger: { warn() {}, error() {} }, ...options,
  });
  await service.init(); t.after(() => service.close());
  const { paper } = await service.dispatch('import', { fileName: 'sample.pdf', base64: makePdf(['Evidence.']).toString('base64') });
  return { service, paper, settings: () => clone(settings) };
}

test('unrelated metadata failure leaves library and verified routes usable', async t => {
  const resolved = [];
  const llm = { ...mockLlm,
    listModels: provider => [...mockLlm.listModels(provider), { provider, id: 'broken', name: 'Unavailable metadata' }],
    async resolveModelInfo(provider, id) { resolved.push(id); if (id === 'broken') throw new Error('Metadata offline'); return mockLlm.resolveModelInfo(provider, id); },
  };
  const { service, paper, settings } = await fixture(t, { llm });
  const bootstrap = await service.dispatch('bootstrap');
  assert.equal(bootstrap.papers[0].id, paper.id); assert.match(bootstrap.modelError, /Metadata offline/);
  assert.deepEqual(bootstrap.models.map(model => model.id), ['translation', 'analysis', 'broken']);
  assert.ok(bootstrap.models.every(model => !('reasoningEfforts' in model)));
  resolved.length = 0;
  await service.dispatch('settings', { settings: settings() });
  await service.dispatch('start', { paperId: paper.id, kind: 'summarize' }); await settle(service);
  assert.deepEqual(resolved, ['translation', 'analysis', 'analysis']);
  assert.equal(service.getPaper(paper.id).summary.text, 'Complete');
});

test('catalog failure does not prevent reading existing papers', async t => {
  const { service, paper } = await fixture(t, { llm: { ...mockLlm, listProviders: () => { throw new Error('Provider catalog unavailable'); } } });
  const bootstrap = await service.dispatch('bootstrap');
  assert.equal(bootstrap.papers[0].id, paper.id); assert.deepEqual(bootstrap.models, []);
  assert.match(bootstrap.modelError, /Provider catalog unavailable/); assert.equal(service.getPaper(paper.id).pages.length, 1);
});

test('unsupported effort and non-text routes are rejected before settings persistence or generation', async t => {
  let generations = 0;
  const { service, paper, settings } = await fixture(t, { taskRunner: async () => { generations++; }, llm: { ...mockLlm,
    async resolveModelInfo(provider, id) { return { ...await mockLlm.resolveModelInfo(provider, id), reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }; },
  } });
  await assert.rejects(service.dispatch('settings', { settings: { ...settings(), analysisModel: { provider: 'mock', model: 'analysis', reasoningEffort: 'invented' } } }), { code: 'UNSUPPORTED_REASONING_EFFORT' });
  assert.equal(settings().analysisModel.reasoningEffort, undefined);
  service.llm = { ...mockLlm, resolveModelInfo: async (provider, id) => ({ provider, id, inputModalities: ['image'] }) };
  await assert.rejects(service.dispatch('start', { paperId: paper.id, kind: 'summarize' }), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(generations, 0); assert.equal(service.tasks.size, 0);
});

test('cancelled admission interrupts uncooperative model lookup without creating a task', async t => {
  const entered = deferred(), controller = new AbortController(); let generations = 0;
  const { service, paper } = await fixture(t, { taskRunner: async () => { generations++; }, llm: { ...mockLlm,
    resolveModelInfo: async () => { entered.resolve(); return new Promise(() => {}); },
  } });
  const request = service.dispatch('start', { paperId: paper.id, kind: 'summarize' }, { signal: controller.signal });
  await entered.promise; controller.abort(); await assert.rejects(request, { name: 'AbortError' });
  assert.equal(service.tasks.size, 0); assert.equal(generations, 0);
});

test('cancellation during initial persistence never starts paid background work', async t => {
  const entered = deferred(), release = deferred(), controller = new AbortController(); let generations = 0;
  const { service, paper } = await fixture(t, { taskRunner: async () => { generations++; } });
  const originalPut = service.taskStore.put;
  service.taskStore.put = async (id, task) => { if (task.status === 'queued') { entered.resolve(); await release.promise; } return originalPut(id, task); };
  const request = service.dispatch('start', { paperId: paper.id, kind: 'summarize' }, { signal: controller.signal });
  await entered.promise; controller.abort(); release.resolve(); await assert.rejects(request, { name: 'AbortError' }); await settle(service);
  assert.equal(generations, 0); assert.equal(service.pending.size, 0); assert.equal(service.listTasks()[0].status, 'cancelled');
});

test('settings updates serialize; configuring models does not bulk-regenerate existing papers', async t => {
  const entered = deferred(), release = deferred(), values = []; let inFlight = 0, max = 0;
  const { service, settings } = await fixture(t, { saveSettings: async value => {
    inFlight++; max = Math.max(max, inFlight); values.push(value.targetLanguage);
    if (values.length === 1) { entered.resolve(); await release.promise; }
    inFlight--;
  } });
  const first = service.dispatch('settings', { settings: { ...settings(), targetLanguage: 'English', autoSummary: true } });
  await entered.promise;
  const second = service.dispatch('settings', { settings: { ...settings(), targetLanguage: '简体中文', autoSummary: true } });
  release.resolve(); await Promise.all([first, second]);
  assert.equal(max, 1); assert.deepEqual(values, ['English', '简体中文']); assert.equal(service.summaryTimers.size, 0); assert.equal(service.tasks.size, 0);
});

test('failed automatic admission is visible once and never retries in a billing loop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, paper } = await fixture(t, { settings: { autoSummary: true, summaryDebounceMs: 2000 }, llm: { ...mockLlm,
    resolveModelInfo: async () => { throw new Error('Selected model unavailable'); },
  } });
  t.mock.timers.tick(2001); await Promise.allSettled([...service.operations]);
  const tasks = service.listTasks(paper.id); assert.equal(tasks.length, 1); assert.equal(tasks[0].status, 'failed');
  assert.match(tasks[0].error, /Selected model unavailable/);
  t.mock.timers.tick(60_000); await Promise.allSettled([...service.operations]); assert.equal(service.tasks.size, 1);
});

test('polled task text is explicitly previewed while full results remain intact', async t => {
  const text = 'a' + '🧠'.repeat(7000) + '!';
  const { service, paper } = await fixture(t, { taskRunner: async ({ settings }) => ({ text, model: settings.translationModel }) });
  const task = await service.dispatch('start', { paperId: paper.id, kind: 'translate-full' }); await settle(service);
  const preview = service.listTasks(paper.id)[0]; assert.equal(preview.textTruncated, true); assert.equal(preview.textLength, text.length);
  assert.ok(preview.text.length <= 12_000); assert.ok(text.endsWith(preview.text)); assert.ok(!/^[\uDC00-\uDFFF]/u.test(preview.text));
  assert.equal(service.getTask(task.id).text, text); assert.equal(service.getPaper(paper.id).translations[0].text, text);
});
