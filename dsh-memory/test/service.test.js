import test from 'node:test';
import assert from 'node:assert/strict';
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
    return null;
  }
  async close() {}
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
