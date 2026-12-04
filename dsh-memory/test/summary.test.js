import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSummaryGroups, runSummary, runSummaryBatches, selectSummaryCandidates, splitSummarySources, validateSummary } from '../summary.js';
import { MemoryProjection } from '../projection.js';
const source = { id: 's1', role: 'user', excerpt: 'Always use pnpm for this project.', projectId: 'p' };
const operation = { operation: 'ADD', scope: 'project', targetId: null, expectedRevision: null, content: source.excerpt, conditions: '', kind: 'convention', reason: 'Explicit project convention.', confidence: 1, evidence: [{ sourceId: 's1', quote: source.excerpt }] };
const json = ops => JSON.stringify({ operations: ops });
const base = { sources: [source], candidates: [], projectId: 'p' };
test('summary prompt candidates are bounded but validation keeps the full set', () => {
  const candidates = Array.from({ length: 10 }, (_, index) => ({ id: `m-${index}`, scope: 'project', projectId: 'p', kind: 'fact', content: `Fact${index} ${'x'.repeat(1000)}`, conditions: '', revision: 1, status: 'active', locked: true }));
  const selected = selectSummaryCandidates(candidates, [{ excerpt: 'Fact4' }], { candidateChars: 2500, candidateCount: 10, sourceChars: 24000, sourceCount: 4 });
  assert.ok(selected.length < candidates.length);
  assert.equal(selected[0].id, 'm-4');
  const oversized = selectSummaryCandidates([{ ...candidates[4], content: 'Fact4 ' + 'y'.repeat(4000) }], [{ excerpt: 'Fact4' }], { candidateChars: 100, candidateCount: 10, sourceChars: 24000, sourceCount: 4 });
  assert.deepEqual(oversized, []);
});

test('summary deduplication keeps distinct scopes and kinds separate', () => {
  const make = (scope, kind, projectId, sourceId) => ({ operation: 'ADD', scope, projectId, kind, targetId: null, content: 'Same durable fact.', conditions: '', sourceIds: [sourceId] });
  const groups = mergeSummaryGroups([
    { projectId: 'p', sources: [{ id: 'p-source', excerpt: 'Same durable fact.' }], operations: [make('project', 'fact', 'p', 'p-source')] },
    { projectId: null, sources: [{ id: 'g-source', excerpt: 'Same durable fact.' }], operations: [make('global', 'preference', null, 'g-source')] },
  ]);
  assert.equal(groups.flatMap(group => group.operations).length, 2);
  assert.deepEqual(groups.flatMap(group => group.operations.map(operation => operation.sourceIds)).flat(), ['p-source', 'g-source']);
});

test('summary sources are split into bounded batches without losing exact provenance', () => {
  const sources = Array.from({ length: 5 }, (_, index) => ({ id: `source-${index}`, role: 'file', projectId: 'p', excerpt: 'x'.repeat(5000) }));
  const batches = splitSummarySources(sources);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches.map(batch => batch.reduce((sum, item) => sum + item.excerpt.length, 0)), [15000, 10000]);
  assert.deepEqual(batches.flat().map(item => item.id), sources.map(item => item.id));
});

test('summary retries max-token batches by bisecting before commit', async () => {
  const sources = Array.from({ length: 4 }, (_, index) => ({ id: `source-${index}`, role: 'file', projectId: 'p', excerpt: `Fact ${index} is required.` }));
  const calls = [];
  const llm = { async *stream(request) {
    const payload = JSON.parse(request.messages[0].content[0].text); calls.push(payload.sources.length);
    if (payload.sources.length > 1) { yield { type: 'finish', reason: { kind: 'max-tokens' } }; return; }
    const item = payload.sources[0];
    yield { type: 'block-end', index: 0, block: { type: 'text', text: json([{ ...operation, content: item.text, evidence: [{ sourceId: item.id, quote: item.text }] }]) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } };
  const groups = await runSummaryBatches({ ...base, sources, initialization: true, llm, withoutInitiator: async fn => fn(), selection: { provider: 'p', model: 'm' } });
  assert.deepEqual(groups.flatMap(group => group.sources.map(item => item.id)), sources.map(item => item.id));
  assert.equal(groups.flatMap(group => group.operations).length, 4);
  assert.ok(calls.some(count => count > 1));
});

test('summary retries provider context errors by code', async () => {
  const sources = [{ id: 'a', role: 'file', projectId: 'p', excerpt: 'A bounded project fact.' }, { id: 'b', role: 'file', projectId: 'p', excerpt: 'B bounded project fact.' }];
  let calls = 0;
  const llm = { async *stream(request) {
    calls++;
    const payload = JSON.parse(request.messages[0].content[0].text);
    if (payload.sources.length > 1) { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_LENGTH_EXCEEDED', message: 'provider limit' } } }; return; }
    const item = payload.sources[0];
    yield { type: 'block-end', index: 0, block: { type: 'text', text: json([{ ...operation, content: item.text, evidence: [{ sourceId: item.id, quote: item.text }] }]) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } };
  const groups = await runSummaryBatches({ ...base, sources, initialization: true, llm, withoutInitiator: async fn => fn(), selection: { provider: 'p', model: 'm' } });
  assert.equal(groups.flatMap(group => group.operations).length, 2);
  assert.ok(calls >= 3);
});

test('summary validates exact source quotes and derives authority, never trusting model flags', () => {
  assert.equal(validateSummary(json([{ ...operation, direct: false }]), base)[0].direct, true);
  assert.throws(() => validateSummary(json([{ ...operation, evidence: [{ sourceId: 's1', quote: 'Invented evidence not present.' }] }]), base), { code: 'INVALID_QUOTE' });
  assert.throws(() => validateSummary(json([operation]), { ...base, sources: [{ ...source, role: 'assistant' }] }), { code: 'UNSUPPORTED_CLAIM' });
  assert.throws(() => validateSummary(json([{ ...operation, scope: 'global' }]), { ...base, initialization: true, sources: [{ ...source, role: 'file' }] }), { code: 'SCOPE_VIOLATION' });
  assert.throws(() => validateSummary(json([operation]), { ...base, initialization: true }), { code: 'INVALID_SOURCE' });
  const fileOperation = { ...operation, evidence: [{ sourceId: 's1', quote: source.excerpt }] };
  assert.equal(validateSummary(json([fileOperation]), { ...base, initialization: true, sources: [{ ...source, role: 'file' }] })[0].scope, 'project');
  const existing = { id: 'm', projectId: 'p', scope: 'project', kind: 'convention', content: 'Use npm instead.', conditions: '', revision: 1, status: 'active', locked: true };
  assert.equal(validateSummary(json([operation]), { ...base, candidates: [existing] })[0].direct, false);
});
test('conversation operations reject mixed assistant evidence', () => {
  const assistant = { id: 'a1', role: 'assistant', excerpt: 'Always use pnpm for this project.', projectId: 'p' };
  assert.throws(() => validateSummary(json([{ ...operation, evidence: [operation.evidence[0], { sourceId: assistant.id, quote: assistant.excerpt }] }]),
    { ...base, sources: [source, assistant] }), { code: 'UNSUPPORTED_CLAIM' });
});
test('global conversation memory requires explicit cross-project human wording', () => {
  assert.throws(() => validateSummary(json([{ ...operation, scope: 'global' }]), base), { code: 'SCOPE_VIOLATION' });
  const explicit = { ...source, excerpt: 'Across all projects, always use pnpm.' };
  const candidate = { ...operation, scope: 'global', content: explicit.excerpt, evidence: [{ sourceId: explicit.id, quote: explicit.excerpt }] };
  assert.equal(validateSummary(json([candidate]), { ...base, sources: [explicit] })[0].scope, 'global');
});

test('only terminal stop succeeds; auxiliary call is identity-free and wholly withoutInitiator', async () => {
  let inside = false, observed;
  const withoutInitiator = async fn => { inside = true; try { return await fn(); } finally { inside = false; } };
  const llm = { async *stream(request) { assert.equal(inside, true); observed = request; yield { type: 'text-delta', index: 0, text: 'must not be duplicated' }; yield { type: 'block-end', index: 0, block: { type: 'text', text: json([operation]) } }; yield { type: 'finish', reason: { kind: 'stop' } }; assert.equal(inside, true); } };
  const result = await runSummary({ ...base, llm, withoutInitiator, selection: { provider: 'p', model: 'm' } });
  assert.equal(result.length, 1); assert.equal(observed.purpose, 'dsh-memory-summary'); assert.equal(observed.sessionId, undefined); assert.equal(observed.tools, undefined); assert.equal(inside, false);
  for (const reason of [null, { kind: 'max-tokens' }, { kind: 'error', failure: { message: 'down' } }, { kind: 'aborted' }]) {
    const bad = { async *stream() { yield { type: 'block-end', index: 0, block: { type: 'text', text: json([operation]) } }; if (reason) yield { type: 'finish', reason }; } };
    await assert.rejects(runSummary({ ...base, llm: bad, withoutInitiator, selection: { provider: 'p', model: 'm' } }));
  }
});
test('activity projection ignores synthetic input, tool noise, inherited history and recalled context', () => {
  let state = MemoryProjection.init({ cwd: '/a', createdAt: 1 }, 5);
  const apply = (type, data, seq, time = 100 + seq) => { state = MemoryProjection.apply(state, { type, data, seq, time }); };
  apply('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Ancestor only' }] }, 3); assert.equal(state.lastHumanSeq, -1);
  apply('turn/start', { turn: 1 }, 5);
  for (const kind of ['dsh-memory', 'agent-message', 'subagent-settled', 'goal', 'schedule', 'runtime-context']) {
    const previous = state; apply('user/message', { source: { kind }, content: [{ type: 'text', text: 'Ignore me' }] }, 6); assert.equal(state, previous);
  }
  apply('turn/end', { turn: 1 }, 7); assert.equal(state.activitySeq, 4);
  apply('turn/start', { turn: 2 }, 8); apply('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] }, 9);
  assert.equal(state.activitySeq, 4);
  apply('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Use pnpm.' }] }, 10);
  apply('tool/result', {}, 11); assert.equal(state.activitySeq, 10);
  apply('assistant/message', { message: { content: [{ type: 'text', text: 'Understood.' }] } }, 12);
  apply('turn/end', { turn: 2 }, 13); assert.equal(state.activitySeq, 12); assert.equal(state.lastActivityAt, 113);
  apply('working-directory/change', { cwd: '/b' }, 14); assert.equal(state.cwd, '/b'); assert.equal(state.activitySeq, 12);
  apply('turn/start', { turn: 3 }, 15); apply('assistant/message', { message: { content: [{ type: 'text', text: 'Automated follow-up.' }] } }, 16); apply('turn/end', { turn: 3 }, 17);
  assert.equal(state.lastActivityAt, 113);
});
