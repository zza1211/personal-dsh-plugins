import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryService } from '../service.js';

class FakeStorage {
  constructor() { this.ready = Promise.resolve(); this.calls = []; this.job = { id: 'job', kind: 'reindex', status: 'queued', payload: {} }; }
  async call(method, args = {}) {
    this.calls.push({ method, args });
    if (method === 'recover') return {};
    if (method === 'info') return { stats: { active: 0, pending: 0, usage: 0 } };
    if (method === 'projects') return { items: [] };
    if (method === 'recall') return { items: [], mode: 'keyword' };
    if (method === 'retry') { this.job = { ...this.job, status: 'queued', phase: 'queued' }; return this.job; }
    if (method === 'nextJob') return this.calls.filter(call => call.method === 'nextJob').length === 1 ? this.job : null;
    if (method === 'startJob') { this.job = { ...this.job, status: 'running' }; return this.job; }
    if (method === 'resetIndex' || method === 'finishJob') { this.job = { ...this.job, status: 'completed' }; return this.job; }
    if (method === 'clearAll') return { cleared: true, counts: {}, stats: { active: 0, pending: 0, usage: 0 } };
    return null;
  }
  async close() {}
}

class SessionStorage extends FakeStorage {
  constructor() { super(); this.sessions = new Map(); this.recallItems = []; }
  async call(method, args = {}) {
    this.calls.push({ method, args });
    if (method === 'recover') return {};
    if (method === 'session') return this.sessions.get(args.id) ?? null;
    if (method === 'ensureProject') return { id: `project:${args.identity}` };
    if (method === 'trackSession') {
      const old = this.sessions.get(args.id);
      const next = { ...(old ?? { cursor: args.baseline ?? args.activitySeq }), ...args, pending: args.activitySeq > (old?.cursor ?? args.baseline ?? args.activitySeq) };
      this.sessions.set(args.id, next);
      return next;
    }
    if (method === 'setRunning') {
      const old = this.sessions.get(args.id) ?? { id: args.id };
      this.sessions.set(args.id, { ...old, running: args.running });
      return this.sessions.get(args.id);
    }
    if (method === 'recall') return { items: this.recallItems, mode: 'keyword' };
    if (method === 'planDelivery') return {};
    return super.call(method, args);
  }
}

test('Host service starts with keyword fallback when embeddings are disabled', async () => {
  const storage = new FakeStorage();
  const service = new MemoryService({ storage, dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  const bootstrap = await service.bootstrap();
  assert.equal(bootstrap.status.embedding.state, 'disabled');
  assert.equal(bootstrap.settings.idleMinutes, 30);
  await assert.rejects(service.dispatch('unknown'), { code: 'UNKNOWN_ACTION' });
  await service.close();
});

test('clearAll requires exact confirmation and is UI-only', async () => {
  const storage = new FakeStorage();
  const service = new MemoryService({ storage, dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  await assert.rejects(service.dispatch('clearAll', { confirm: 'wrong' }, { kind: 'ui' }), { code: 'CONFIRMATION_REQUIRED' });
  await assert.rejects(service.dispatch('clearAll', { confirm: 'CLEAR_ALL_MEMORY_DATA' }, { kind: 'agent', agent: 'agent-1' }), { code: 'UI_ONLY' });
  const result = await service.dispatch('clearAll', { confirm: 'CLEAR_ALL_MEMORY_DATA' }, { kind: 'ui' });
  assert.equal(result.cleared, true); assert.equal(storage.calls.at(-1).method, 'clearAll');
  await service.close();
});

test('search omits undefined fields so Tool output remains lossless JSON', async () => {
  const service = new MemoryService({ storage: new FakeStorage(), dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  const result = await service.search({ query: 'memory' });
  assert.deepEqual(result, { items: [], mode: 'keyword' });
  assert.equal(JSON.stringify(result).includes('undefined'), false);
  await service.close();
});

test('retry explicitly wakes the durable job pump', async () => {
  const storage = new FakeStorage();
  const service = new MemoryService({ storage, dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  const result = await service.dispatch('retry', { id: 'job' }, { kind: 'ui' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.status, 'queued');
  assert.equal(storage.calls.some(call => call.method === 'startJob'), true);
  await service.close();
});

test('unmarked hand-built LLM requests never settle a pending usage ledger', async () => {
  const storage = new FakeStorage();
  const service = new MemoryService({ storage, dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  service.pendingRecalls.set('session-1:3', { deliveryId: 'd', sessionId: 'session-1', turn: 3, messageId: 'm' });
  const request = { sessionId: 'session-1', provider: 'p', model: 'm', messages: [] };
  const stream = service.recallStream(request, async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; });
  for await (const _chunk of stream) {}
  assert.equal(storage.calls.filter(call => call.method === 'recordDelivery').length, 0);
  await service.close();
});

test('session binding survives cwd failures and never rebinds across projects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-project-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, 'first'), second = join(root, 'second');
  await mkdir(join(first, '.git'), { recursive: true });
  await mkdir(join(second, '.git'), { recursive: true });
  const storage = new SessionStorage();
  const service = new MemoryService({ storage, dataDir: join(root, 'data'), settings: { embeddingEnabled: false } });
  await service.ready;
  const session = { id: 'session-project', header: { id: 'session-project', cwd: first } };
  const state = { session, header: session.header, inheritedEventCount: 0, projection: { cwd: first, activitySeq: 0, lastActivityAt: 1000 } };
  await service.track(state, session);
  const bound = storage.sessions.get(session.id).projectId;
  state.projection.cwd = join(root, 'missing');
  state.projection.activitySeq = 1;
  await service.track(state, session);
  assert.equal(storage.sessions.get(session.id).projectId, bound);
  state.projection.cwd = second;
  state.projection.activitySeq = 2;
  await service.track(state, session);
  assert.equal(storage.sessions.get(session.id).projectId, bound);
  assert.equal(state.projectConflict, true);
  await service.close();
});

test('tracking cannot race an agent running status back to false', async () => {
  const storage = new SessionStorage();
  storage.sessions.set('running-session', { id: 'running-session', projectId: 'project:stable', cursor: -1, running: true });
  const service = new MemoryService({ storage, dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  await service.setAgentStatus({ agent: { id: 'running-session' }, status: 'running' });
  const session = { id: 'running-session', header: { id: 'running-session', cwd: null } };
  await service.track({ session, header: session.header, inheritedEventCount: 0, projection: { cwd: null, activitySeq: 1, lastActivityAt: 1000 } }, session);
  const tracked = storage.calls.filter(call => call.method === 'trackSession').at(-1);
  assert.equal(tracked.args.running, true);
  assert.equal(storage.sessions.get(session.id).running, true);
  await service.close();
});

test('recall query ignores injected dsh-memory messages', async () => {
  const storage = new SessionStorage();
  const service = new MemoryService({ storage, dataDir: 'D:\\memory-test', settings: { embeddingEnabled: false } });
  await service.ready;
  const session = { id: 'recall-session', header: { id: 'recall-session', cwd: null } };
  service.observations.set(session.id, { session, header: session.header, projection: { cwd: null }, projectId: 'project:stable', projectConflict: false });
  await service.recallPreStep({ agent: { id: session.id }, turn: 4, messages: [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'raw user query' }] },
    { role: 'user', source: { kind: 'dsh-memory' }, content: [{ type: 'text', text: 'recursive injected context' }] },
  ] }, async () => ({ kind: 'enter', messages: [] }));
  const recall = storage.calls.find(call => call.method === 'recall');
  assert.equal(recall.args.query, 'raw user query');
  await service.close();
});
