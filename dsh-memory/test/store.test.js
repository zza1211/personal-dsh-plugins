import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../store.js';
import { StorageClient } from '../storage.js';
import { contentHash, redact, safeContent, tokens } from '../common.js';

function fixture(t) {
  let now = 1000000;
  const db = new MemoryStore(':memory:', { now: () => now });
  t.after(() => db.close());
  const a = db.ensureProject({ identity: 'directory:a', root: '/a', name: 'A' });
  const b = db.ensureProject({ identity: 'directory:b', root: '/b', name: 'B' });
  const make = (content, projectId = a.id) => db.createMemory({ scope: projectId ? 'project' : 'global', projectId, content });
  const source = (name = 'one', projectId = a.id) => ({ id: name, kind: 'session', projectId, sessionId: 's', seq: 1, excerpt: 'Always use pnpm for this project.', role: 'user' });
  const operation = (extra = {}) => ({ operation: 'ADD', scope: 'project', projectId: a.id, content: 'Always use pnpm for this project.', sourceIds: ['one'], direct: true, confidence: 1, ...extra });
  return { db, a, b, make, source, operation, tick: (ms = 1000) => { now += ms; }, now: () => now };
}

test('manual memories are locked; content versions preserve creation time; evidence/use do not edit timestamps', t => {
  const { db, a, make, tick, source, operation } = fixture(t);
  const initial = make('Use pnpm.'); assert.equal(initial.locked, true);
  tick();
  const edit = db.updateMemory({ id: initial.id, expectedRevision: 1, content: 'Use pnpm 10.' });
  assert.equal(edit.createdAt, initial.createdAt); assert.ok(edit.updatedAt > initial.updatedAt); assert.equal(edit.versions.length, 2);
  assert.throws(() => db.updateMemory({ id: edit.id, expectedRevision: 1, content: 'stale' }), { code: 'REVISION_CONFLICT' });
  tick(); const unlocked = db.updateMemory({ id: edit.id, expectedRevision: edit.revision, locked: false });
  assert.equal(unlocked.updatedAt, edit.updatedAt);
  const proposal = db.stageProposal({ sources: [source()], proposal: operation({ operation: 'NOOP', targetId: edit.id, content: edit.content, expectedRevision: unlocked.revision }) });
  db.resolve({ id: proposal.id, decision: 'accept' });
  const confirmed = db.get({ id: edit.id }); assert.equal(confirmed.updatedAt, edit.updatedAt); assert.ok(confirmed.lastConfirmedAt > edit.updatedAt);
  const corrected = db.updateMemory({ id: edit.id, expectedRevision: confirmed.revision, content: 'Use pnpm 11.' }); assert.equal(corrected.locked, true);
  assert.equal(a.id, corrected.projectId);
});

test('clearAll removes durable memory data transactionally but preserves schema metadata', t => {
  const { db, a, make, source, operation } = fixture(t);
  make('Clear me.'); db.stageProposal({ sources: [source()], proposal: operation() });
  const job = db.queueJob({ kind: 'reindex', payload: {} });
  assert.ok(db.info().stats.active > 0); assert.ok(db.jobs().items.length > 0);
  const result = db.clearAll();
  assert.equal(result.cleared, true); assert.ok(result.counts.memories >= 1); assert.ok(result.counts.proposals >= 1); assert.ok(result.counts.jobs >= 1);
  assert.equal(db.info().stats.active, 0); assert.equal(db.info().stats.pending, 0); assert.equal(db.projects().items.length, 0); assert.equal(db.jobs().items.length, 0);
  assert.equal(db.info().schemaVersion, 2); assert.equal(job.kind, 'reindex'); assert.equal(a.id.length > 0, true);
});

test('lifecycle fields validate and recall respects validity windows with diagnostics', t => {
  const { db, a, now } = fixture(t);
  const future = db.createMemory({ scope: 'project', projectId: a.id, content: 'Deploy after the migration.', validFrom: 2000000, validTo: 3000000, confidence: 0.9, directness: 1, sourceQuality: 0.8 });
  const detail = db.get({ id: future.id });
  assert.equal(detail.validFrom, 2000000); assert.equal(detail.validTo, 3000000); assert.equal(detail.confidence, 0.9); assert.equal(detail.directness, 1);
  assert.equal(db.recall({ projectId: a.id, query: 'migration', asOf: now() }).items.length, 0);
  const found = db.recall({ projectId: a.id, query: 'migration', asOf: 2500000 });
  assert.equal(found.items[0].id, future.id); assert.equal(found.items[0].matchType, 'keyword'); assert.equal(found.items[0].rationale, 'keyword match'); assert.ok(found.items[0].recallScore > 0);
  assert.equal(db.recall({ projectId: a.id, query: 'migration', asOf: 3000000 }).items.length, 0);
  assert.throws(() => db.updateMemory({ id: future.id, expectedRevision: future.revision, validFrom: 4000000, validTo: 3000000 }), { code: 'INVALID_INPUT' });
});

test('scope filter precedes keyword and semantic ranking; inactive vectors never leak', t => {
  const { db, a, b, make } = fixture(t);
  const own = make('Use pnpm package manager.'); const other = make('Use pnpm package manager.', b.id); const global = make('Use pnpm where requested.', null);
  const forgotten = make('pnpm forgotten'); db.forget({ id: forgotten.id, expectedRevision: 1 });
  const disabled = make('pnpm disabled'); db.updateMemory({ id: disabled.id, expectedRevision: 1, status: 'disabled' });
  const vector = Array(384).fill(0); vector[0] = 1;
  for (const m of [own, other, global]) db.putEmbedding({ id: m.id, contentHash: contentHash(m.content), fingerprint: 'model-a', vector });
  const result = db.recall({ projectId: a.id, query: 'pnpm', vector, fingerprint: 'model-a' });
  assert.equal(result.mode, 'hybrid'); assert.deepEqual(new Set(result.items.map(x => x.id)), new Set([own.id, global.id]));
  assert.deepEqual(db.recall({ projectId: b.id, query: 'pnpm' }).items.map(x => x.id).sort(), [other.id, global.id].sort());
  assert.deepEqual(db.recall({ projectId: null, query: 'pnpm' }).items.map(x => x.id), [global.id]);
  assert.equal(db.recall({ projectId: a.id, query: 'unrelatedgalaxy', vector, fingerprint: 'other-model' }).items.length, 0);
});

test('consumption is planned then confirmed, deduplicated per memory/session/turn', t => {
  const { db, make } = fixture(t), m = make('Use pnpm.');
  db.planDelivery({ deliveryId: 'd1', sessionId: 's1', turn: 4, messageId: 'm1', refs: [{ id: m.id, revision: 1 }] });
  assert.equal(db.get({ id: m.id }).usageCount, 0);
  assert.equal(db.recordDelivery({ deliveryId: 'd1', sessionId: 'other', turn: 4, messageId: 'm1' }).inserted, 0);
  assert.equal(db.recordDelivery({ deliveryId: 'd1', sessionId: 's1', turn: 4, messageId: 'm1' }).inserted, 1);
  assert.equal(db.recordDelivery({ deliveryId: 'd1', sessionId: 's1', turn: 4, messageId: 'm1' }).inserted, 0);
  db.planDelivery({ deliveryId: 'd2', sessionId: 's1', turn: 4, messageId: 'm2', refs: [{ id: m.id, revision: 1 }] });
  assert.equal(db.recordDelivery({ deliveryId: 'd2', sessionId: 's1', turn: 4, messageId: 'm2' }).inserted, 0);
  db.planDelivery({ deliveryId: 'd3', sessionId: 's1', turn: 5, messageId: 'm3', refs: [{ id: m.id, revision: 1 }] });
  assert.equal(db.recordDelivery({ deliveryId: 'd3', sessionId: 's1', turn: 5, messageId: 'm3' }).inserted, 1);
  assert.equal(db.get({ id: m.id }).usageCount, 2); assert.equal(db.get({ id: m.id }).updatedAt, m.updatedAt);
});

test('locks and forget tombstones survive replay; source ignores stay memory-specific', t => {
  const { db, make, source, operation } = fixture(t), m = make('Use pnpm.');
  const p = db.stageProposal({ sources: [source()], proposal: operation({ operation: 'UPDATE', targetId: m.id, expectedRevision: 1, content: 'Use npm.' }) });
  assert.throws(() => db.resolve({ id: p.id, decision: 'accept' }), { code: 'LOCKED' });
  const noop = db.stageProposal({ sources: [source('original')], proposal: operation({ operation: 'NOOP', targetId: m.id, expectedRevision: 1, content: m.content, sourceIds: ['original'] }) });
  db.resolve({ id: noop.id, decision: 'accept' });
  const forgotten = db.forget({ id: m.id, expectedRevision: 1 }); assert.equal(forgotten.status, 'forgotten');
  assert.throws(() => make('Use pnpm.'), { code: 'FORGOTTEN' });
  const replay = db.stageProposal({ sources: [source('original')], proposal: operation({ content: 'Rephrased old advice.', sourceIds: ['original'] }) });
  assert.equal(replay.status, 'pending');
  assert.equal(db.resolve({ id: replay.id, decision: 'accept' }).status, 'accepted');
  assert.equal(db.resolve({ id: p.id, decision: 'accept' }).status, 'stale');
  const restored = db.restore({ id: m.id, expectedRevision: forgotten.revision }); assert.equal(restored.status, 'active'); assert.equal(restored.locked, true);
});

test('conflict proposals cannot be accepted and leave the target unchanged', t => {
  const { db, source, operation, make } = fixture(t), target = make('Original rule.');
  const unlocked = db.updateMemory({ id: target.id, expectedRevision: target.revision, locked: false });
  const conflict = db.stageProposal({ sources: [source()], proposal: operation({
    operation: 'CONFLICT', targetId: target.id, expectedRevision: unlocked.revision, content: 'Replacement rule.'
  }) });
  assert.equal(conflict.operation, 'CONFLICT');
  assert.throws(() => db.resolve({ id: conflict.id, decision: 'accept' }), { code: 'CONFLICT_PROPOSAL' });
  assert.equal(db.get({ id: target.id }).content, target.content);
  assert.equal(db.proposals({ status: 'all' }).items.find(item => item.id === conflict.id).status, 'pending');
});

test('project listing can be narrowed for agent-scoped reads', t => {
  const { db, a, b } = fixture(t);
  assert.deepEqual(db.projects({ projectId: a.id }).items.map(project => project.id), [a.id]);
  assert.deepEqual(db.projects({ projectId: b.id }).items.map(project => project.id), [b.id]);
});

test('proposal and memory evidence expose role and project provenance', t => {
  const { db, a, source, operation } = fixture(t);
  const staged = db.stageProposal({ sources: [source()], proposal: operation() });
  assert.equal(staged.evidence[0].sourceId, 'one');
  assert.equal(staged.evidence[0].projectId, a.id);
  assert.equal(staged.evidence[0].role, 'user');
  assert.equal(staged.evidence[0].quote, 'Always use pnpm for this project.');
  db.resolve({ id: staged.id, decision: 'accept' });
  const detail = db.get({ id: db.list({ projectId: a.id }).items[0].id });
  assert.equal(detail.sources[0].projectId, a.id);
  assert.equal(detail.sources[0].role, 'user');
});

test('conversation commit rejects assistant evidence before staging', t => {
  const { db, a, source, operation, now } = fixture(t);
  db.trackSession({ id: 'summary-session', projectId: a.id, baseline: -1, activitySeq: 2, lastActivityAt: now(), running: false });
  const job = db.queueJob({ kind: 'summarize', projectId: a.id, sessionId: 'summary-session', payload: { from: -1, to: 2 } }); db.startJob(job);
  const assistant = { ...source('assistant'), role: 'assistant' };
  assert.throws(() => db.commitBatch({ jobId: job.id, groups: [{ projectId: a.id, sources: [assistant], operations: [operation({ sourceIds: ['assistant'] })] }],
    cursor: { sessionId: 'summary-session', from: -1, to: 2 } }), { code: 'UNSUPPORTED_CLAIM' });
  assert.equal(db.job(job).status, 'running');
  assert.equal(db.proposals({ status: 'all' }).items.length, 0);
});

test('cross-project evidence and targets fail closed', t => {
  const { db, b, source, operation, make } = fixture(t), other = make('Other project rule.', b.id);
  assert.throws(() => db.stageProposal({ sources: [source('one', b.id)], proposal: operation() }), { code: 'SCOPE_VIOLATION' });
  assert.throws(() => db.stageProposal({ sources: [source()], proposal: operation({ operation: 'UPDATE', targetId: other.id }) }), { code: 'SCOPE_VIOLATION' });
  assert.throws(() => db.ensureProject({ identity: 'new-identity', root: '/a', name: 'No reassignment' }), { code: 'PROJECT_BINDING_CONFLICT' });
});

test('initialize always stages pending; atomic successful summary advances exactly one cursor', t => {
  const { db, a, source, operation, now } = fixture(t);
  db.trackSession({ id: 's', projectId: a.id, baseline: -1, activitySeq: 10, lastActivityAt: now(), running: false });
  const init = db.queueJob({ kind: 'initialize', projectId: a.id }); db.startJob(init);
  db.commitBatch({ jobId: init.id, groups: [{ projectId: a.id, sources: [source()], operations: [operation()] }], automatic: false });
  assert.equal(db.info().stats.active, 0); assert.equal(db.proposals().items.length, 1); assert.equal(db.project({ id: a.id }).initializedAt, now());
  const j = db.queueJob({ kind: 'summarize', sessionId: 's', projectId: a.id, payload: { from: -1, to: 10 } }); db.startJob(j);
  assert.throws(() => db.commitBatch({ jobId: j.id, groups: [{ projectId: a.id, sources: [source('two')], operations: [operation({ sourceIds: ['unknown'] })] }], cursor: { sessionId: 's', from: -1, to: 10 } }), { code: 'INVALID_SOURCE' });
  assert.equal(db.session({ id: 's' }).cursor, -1); assert.equal(db.job(j).status, 'running');
  db.commitBatch({ jobId: j.id, groups: [{ projectId: a.id, sources: [source('two')], operations: [operation({ sourceIds: ['two'] })] }], cursor: { sessionId: 's', from: -1, to: 10 }, automatic: true });
  assert.equal(db.session({ id: 's' }).cursor, 10); assert.equal(db.info().stats.active, 1);
  assert.throws(() => db.commitBatch({ jobId: j.id, cursor: { sessionId: 's', from: -1, to: 10 } }), { code: 'CANCELLED' });
});

test('empty summaries preserve source range and block idle retries', t => {
  const { db, a, source, now } = fixture(t);
  db.trackSession({ id: 'empty', projectId: a.id, baseline: -1, activitySeq: 5, lastActivityAt: now(), running: false });
  const job = db.queueJob({ kind: 'summarize', projectId: a.id, sessionId: 'empty', payload: { from: -1, to: 5 } });
  db.startJob(job);
  db.commitBatch({ jobId: job.id, cursor: { sessionId: 'empty', from: -1, to: 5 }, groups: [{ projectId: a.id, sources: [source('empty-source')], operations: [] }] });
  assert.equal(db.session({ id: 'empty' }).cursor, -1);
  assert.equal(db.session({ id: 'empty' }).blockedSeq, 5);
  assert.match(db.job(job).phase, /no durable memories/);
});

test('inactivity is per session, reset by activity; project override and running state apply', t => {
  const { db, a, b, now, tick } = fixture(t);
  db.trackSession({ id: 'one', projectId: a.id, baseline: 0, activitySeq: 1, lastActivityAt: now(), running: false });
  db.trackSession({ id: 'two', projectId: b.id, baseline: 0, activitySeq: 1, lastActivityAt: now(), running: false });
  tick(29 * 60000); assert.equal(db.dueSessions({ idleMinutes: 30 }).length, 0);
  db.trackSession({ id: 'two', projectId: b.id, activitySeq: 2, lastActivityAt: now(), running: false });
  tick(60000); assert.deepEqual(db.dueSessions({ idleMinutes: 30 }).map(x => x.id), ['one']);
  db.setRunning({ id: 'one', running: true }); assert.equal(db.dueSessions({ idleMinutes: 30 }).length, 0);
  db.projectUpdate({ id: b.id, idleMinutes: 1 }); assert.deepEqual(db.dueSessions({ idleMinutes: 30 }).map(x => x.id), ['two']);
  db.projectUpdate({ id: b.id, autoSummarize: false }); assert.equal(db.dueSessions({ idleMinutes: 30 }).length, 0);
});

test('failed or cancelled summaries cannot advance cursor, recreate indefinitely, or race commit', t => {
  const { db, a, now, tick } = fixture(t);
  db.trackSession({ id: 's', projectId: a.id, baseline: 0, activitySeq: 10, lastActivityAt: now(), running: false }); tick(31 * 60000);
  const j = db.queueJob({ kind: 'summarize', projectId: a.id, sessionId: 's', payload: { from: 0, to: 10 } });
  assert.equal(db.queueJob({ kind: 'summarize', sessionId: 's' }).id, j.id);
  for (let i = 0; i < 3; i++) { db.startJob(j); db.finishJob({ id: j.id, error: 'Incomplete model response' }); tick(5 * 60000); }
  assert.equal(db.job(j).status, 'failed'); assert.equal(db.session({ id: 's' }).cursor, 0); assert.equal(db.dueSessions({ idleMinutes: 30 }).length, 0);
  db.retry(j); db.startJob(j); db.cancel(j);
  assert.throws(() => db.commitBatch({ jobId: j.id, cursor: { sessionId: 's', from: 0, to: 10 } }), { code: 'CANCELLED' });
  db.trackSession({ id: 's', projectId: a.id, activitySeq: 11, lastActivityAt: now(), running: false }); tick(31 * 60000);
  assert.equal(db.dueSessions({ idleMinutes: 30 }).length, 1);
});

test('invalid secrets are rejected in content and conditions; CJK/camel keyword matching works', t => {
  const { db, make, a } = fixture(t);
  assert.throws(() => safeContent('sk-' + 'x'.repeat(24)), { code: 'SENSITIVE_CONTENT' });
  assert.throws(() => db.createMemory({ scope: 'project', projectId: a.id, content: 'Valid rule', conditions: 'password=abc12345' }), { code: 'SENSITIVE_CONTENT' });
  assert.ok(redact('Bearer ' + 'y'.repeat(24)).includes('[REDACTED]'));
  assert.ok(tokens('使用pnpm开发React组件').includes('pnpm')); assert.ok(tokens('camelCase').includes('case')); assert.ok(tokens('使用pnpm开发React组件').includes('组件'));
  const m = make('项目使用 pnpm 开发中文组件。'); assert.equal(db.recall({ projectId: a.id, query: '中文组件' }).items[0].id, m.id);
});

test('worker persistence and crash recovery retain pending ranges and durable jobs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let client = new StorageClient(join(dir, 'memory.sqlite'));
  await client.ready;
  const project = await client.call('ensureProject', { identity: 'directory:worker', root: '/worker', name: 'Worker' });
  await client.call('trackSession', { id: 's', projectId: project.id, baseline: 0, activitySeq: 9, lastActivityAt: 1000, running: true });
  const j = await client.call('queueJob', { kind: 'summarize', sessionId: 's', payload: { from: 0, to: 9 } }); await client.call('startJob', j);
  await client.close();
  client = new StorageClient(join(dir, 'memory.sqlite')); await client.call('recover');
  assert.equal((await client.call('job', j)).status, 'queued'); assert.equal((await client.call('session', { id: 's' })).cursor, 0);
  assert.equal((await client.call('session', { id: 's' })).running, false);
  await assert.rejects(client.call('not-a-method'), { code: 'UNKNOWN_ACTION' }); await client.close();
});
