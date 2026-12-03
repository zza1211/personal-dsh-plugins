import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { PaperService } from '../service.js';
import { DEFAULT_SETTINGS, clone, now } from '../schemas.js';
import { createReaderTool } from '../tool.js';
import { memoryDomain, createDomainState, mockLlm, tempDirectory, deferred, settle, makePdf } from './helpers.js';

const translationModel = { provider: 'mock', model: 'translation' };
const analysisModel = { provider: 'mock', model: 'analysis' };
const fakeParse = async () => ({ title: '', pageCount: 2, hasText: true, warnings: [], pages: [{ page: 1, text: 'First page evidence.' }, { page: 2, text: 'Second page evidence.' }] });
async function fixture(t, options = {}) {
  const directory = await tempDirectory(t);
  const state = options.state || createDomainState();
  let settings = { ...clone(DEFAULT_SETTINGS), translationModel, analysisModel, autoSummary: false, ...options.settings };
  const service = new PaperService({
    domain: memoryDomain(state), llm: mockLlm, dataDir: join(directory, 'snapshots'), getSettings: () => clone(settings),
    saveSettings: async value => { settings = clone(value); }, parsePdf: fakeParse,
    taskRunner: async ({ kind, settings: current }) => ({ text: `${kind}: complete`, model: kind.startsWith('translate') ? current.translationModel : current.analysisModel }),
    logger: { warn() {}, error() {} }, ...options,
  });
  await service.init(); t.after(() => service.close());
  const imported = await service.dispatch('import', { fileName: 'example.pdf', base64: makePdf().toString('base64') });
  return { service, paper: imported.paper, directory, state, getSettings: () => settings };
}

test('imports independent snapshots, deduplicates by content, preserves notes on re-import', async t => {
  const { service, paper } = await fixture(t);
  const saved = await service.dispatch('notes', { paperId: paper.id, notes: 'My careful observation', expectedRevision: 0 });
  const duplicate = await service.dispatch('import', { fileName: 'renamed.pdf', base64: makePdf().toString('base64') });
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.paper.id, paper.id);
  assert.equal(duplicate.paper.notes, saved.paper.notes); assert.equal(duplicate.paper.noteRevision, 1);
  assert.deepEqual(await service.pdfBytes(paper.id), makePdf());
  assert.equal(service.listPapers().length, 1);
});

test('optimistic notes writes allow exactly one concurrent revision and preserve winning data', async t => {
  const { service, paper } = await fixture(t);
  const results = await Promise.allSettled(['first', 'second'].map(notes => service.dispatch('notes', { paperId: paper.id, notes, expectedRevision: 0 })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'CONFLICT');
  const current = await service.dispatch('get', { paperId: paper.id });
  assert.equal(current.notes, 'first'); assert.equal(current.noteRevision, 1);
  const unchanged = await service.dispatch('notes', { paperId: paper.id, notes: 'first', expectedRevision: 1 });
  assert.equal(unchanged.paper.noteRevision, 1);
});

test('summary commits one complete result at the matching notes revision', async t => {
  const { service, paper } = await fixture(t);
  await service.dispatch('notes', { paperId: paper.id, notes: 'Verify ablation [p.2]', expectedRevision: 0 });
  const task = await service.dispatch('start', { paperId: paper.id, kind: 'summarize' });
  await settle(service);
  const current = service.getPaper(paper.id);
  assert.equal(current.summary.text, 'summarize: complete'); assert.equal(current.summary.noteRevision, 1);
  assert.equal(current.summaryRevision, current.noteRevision);
  assert.equal(service.getTask(task.id).status, 'completed');
});

test('a stale summary never overwrites the last complete summary', async t => {
  const gate = deferred(), entered = deferred(); let count = 0;
  const { service, paper } = await fixture(t, { taskRunner: async ({ settings }) => {
    count++; if (count === 2) { entered.resolve(); await gate.promise; }
    return { text: `summary-${count}`, model: settings.analysisModel };
  } });
  await service.dispatch('start', { paperId: paper.id, kind: 'summarize' }); await settle(service);
  const task = await service.dispatch('start', { paperId: paper.id, kind: 'summarize' }); await entered.promise;
  await service.dispatch('notes', { paperId: paper.id, notes: 'A newer thought', expectedRevision: 0 });
  gate.resolve(); await settle(service);
  const current = service.getPaper(paper.id);
  assert.equal(current.summary.text, 'summary-1'); assert.equal(current.summaryRevision, 0); assert.equal(current.noteRevision, 1);
  assert.equal(service.getTask(task.id).status, 'cancelled'); assert.equal(service.getTask(task.id).phase, 'stale');
});

test('task failure preserves summary and saves error status', async t => {
  let fail = false;
  const { service, paper } = await fixture(t, { taskRunner: async ({ settings }) => {
    if (fail) throw Object.assign(new Error('Provider rate limit'), { code: 'PROVIDER_FAILURE' });
    return { text: 'good summary', model: settings.analysisModel };
  } });
  await service.dispatch('start', { paperId: paper.id, kind: 'summarize' }); await settle(service); fail = true;
  const task = await service.dispatch('start', { paperId: paper.id, kind: 'summarize' }); await settle(service);
  assert.equal(service.getTask(task.id).status, 'failed'); assert.match(service.getTask(task.id).error, /rate limit/);
  assert.equal(service.getPaper(paper.id).summary.text, 'good summary');
});

test('duplicate group is refused and cancellation does not publish partial output', async t => {
  const entered = deferred();
  const { service, paper } = await fixture(t, { taskRunner: async ({ signal, onUpdate }) => {
    await onUpdate({ text: 'partial', progress: 1, total: 5, phase: 'translating' }); entered.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const task = await service.dispatch('start', { paperId: paper.id, kind: 'translate-full' }); await entered.promise;
  await assert.rejects(service.dispatch('start', { paperId: paper.id, kind: 'translate-selection', selection: 'First' }), { code: 'BUSY' });
  await service.dispatch('cancel', { taskId: task.id }); await settle(service);
  assert.equal(service.getTask(task.id).status, 'cancelled'); assert.equal(service.getPaper(paper.id).translations.length, 0);
});

test('translation and question results are independently persisted with routes and source', async t => {
  const { service, paper } = await fixture(t);
  await service.dispatch('start', { paperId: paper.id, kind: 'translate-selection', selection: 'First page', page: 1 });
  await service.dispatch('start', { paperId: paper.id, kind: 'ask-selection', selection: 'Second page', page: 2, question: 'What is the evidence?' });
  await settle(service);
  const current = service.getPaper(paper.id);
  assert.equal(current.translations[0].model.model, 'translation'); assert.equal(current.translations[0].source, 'First page');
  assert.equal(current.conversation.length, 2); assert.equal(current.conversation[0].selection, 'Second page');
  assert.equal(current.conversation[1].model.model, 'analysis'); assert.equal(current.conversation[1].page, 2);
  const exported = service.exportPaper(paper.id);
  assert.match(exported.markdown, /translate-selection: complete/); assert.match(exported.markdown, /What is the evidence/);
});

test('empty scans and unconfigured/unavailable models fail without starting work', async t => {
  const { service, paper, getSettings } = await fixture(t);
  const noText = service.getPaper(paper.id); noText.hasText = false; noText.pages.forEach(page => { page.text = ''; });
  await service.papers.put(noText.id, noText);
  await assert.rejects(service.dispatch('start', { paperId: noText.id, kind: 'summarize' }), { code: 'NO_TEXT' });
  await service.dispatch('settings', { settings: { ...getSettings(), analysisModel: null } });
  await assert.rejects(service.dispatch('start', { paperId: paper.id, kind: 'summarize' }), { code: 'MODEL_REQUIRED' });
  await assert.rejects(service.dispatch('settings', { settings: { ...getSettings(), translationModel: { provider: 'other', model: 'unknown' } } }), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(service.listTasks().length, 0);
});

test('source PDF is untouched by library deletion and path traversal IDs fail', async t => {
  const { service, directory } = await fixture(t);
  const source = join(directory, 'source.pdf'); const original = makePdf(['Only this original.']); await writeFile(source, original);
  const imported = await service.dispatch('import', { path: source });
  await assert.rejects(service.dispatch('get', { paperId: '../outside' }), { code: 'INVALID_ID' });
  await assert.rejects(service.pdfBytes('../source'), { code: 'INVALID_ID' });
  const snapshot = service.snapshotPath(imported.paper.id);
  assert.equal((await service.dispatch('delete', { paperId: imported.paper.id })).deleted, true);
  assert.deepEqual(await readFile(source), original); await assert.rejects(access(snapshot), { code: 'ENOENT' });
  await assert.rejects(service.dispatch('get', { paperId: imported.paper.id }), { code: 'NOT_FOUND' });
});

test('reload preserves paper state and marks orphaned tasks interrupted without replay', async t => {
  const { service, paper, directory, state, getSettings } = await fixture(t);
  await service.dispatch('notes', { paperId: paper.id, notes: 'Persisted human note', expectedRevision: 0 });
  const orphan = { id: 'orphan', paperId: paper.id, kind: 'summarize', status: 'running', progress: 1, total: 3, phase: 'old', text: 'partial', createdAt: now(), updatedAt: now(), model: analysisModel, noteRevision: 1 };
  await service.taskStore.put(orphan.id, orphan); await service.close();
  let calls = 0;
  const reopened = new PaperService({ domain: memoryDomain(state), llm: mockLlm, dataDir: join(directory, 'snapshots'), getSettings, saveSettings: async () => {}, taskRunner: async () => { calls++; } });
  await reopened.init(); t.after(() => reopened.close());
  assert.equal(reopened.getPaper(paper.id).notes, 'Persisted human note'); assert.equal(reopened.getTask('orphan').status, 'cancelled');
  assert.match(reopened.getTask('orphan').error, /重新启动/); assert.equal(calls, 0);
  assert.deepEqual(await reopened.pdfBytes(paper.id), makePdf());
});

test('agent tool shares business actions and source import goes through agent fs', async t => {
  const { service, paper } = await fixture(t); const tool = createReaderTool(service);
  const controller = new AbortController(); const calls = [];
  const exec = { signal: controller.signal, agent: { ctx: { get: name => name === 'fs' ? {
    resolve: async (path, options) => { calls.push(['resolve', path, options.signal]); return { targetKey: 'guarded' }; },
    readBytes: async (target, signal, cap) => { calls.push(['readBytes', target.targetKey, signal, cap]); return makePdf(['Agent-imported source']); },
  } : undefined } } };
  const result = await tool.execute({ action: 'notes', paperId: paper.id, notes: 'Saved through tool', expectedRevision: 0 }, exec);
  assert.equal(JSON.parse(result.text).paper.noteRevision, 1); assert.equal(service.getPaper(paper.id).notes, 'Saved through tool');
  const imported = await tool.execute({ action: 'import', path: 'C:\\papers\\source.pdf' }, exec);
  assert.ok(JSON.parse(imported.text).paper.id); assert.equal(calls[0][0], 'resolve'); assert.equal(calls[1][0], 'readBytes');
  assert.equal(calls[1][3], 30 * 1024 * 1024);
  await assert.rejects(tool.execute({ action: 'import', path: 'C:\\unrestricted.pdf' }, { signal: controller.signal }), { code: 'FS_UNAVAILABLE' });
  await assert.rejects(tool.execute({ action: 'notes', paperId: paper.id, notes: 'stale', expectedRevision: 0 }, exec), { code: 'CONFLICT' });
});

test('tool reads have explicit bounded pagination and a notes-only retrieval', async t => {
  const { service, paper } = await fixture(t); const tool = createReaderTool(service), exec = { signal: new AbortController().signal };
  await service.dispatch('notes', { paperId: paper.id, notes: 'n'.repeat(1000), expectedRevision: 0 });
  const first = await tool.execute({ action: 'get', paperId: paper.id, section: 'notes', limit: 100 }, exec);
  assert.equal(first.text.length, 100); assert.equal(first.nextOffset, 100);
  const all = await tool.execute({ action: 'get', paperId: paper.id, section: 'notes' }, exec);
  assert.equal(JSON.parse(all.text).notes.length, 1000); assert.equal(JSON.parse(all.text).noteRevision, 1);
  assert.equal('pages' in JSON.parse(all.text), false);
});
