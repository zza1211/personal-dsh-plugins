import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSessionRange } from '../extraction.js';

const header = { id: 's', cwd: 'C:/repo', origin: undefined };
function obs(events, cursor = events.at(-1)?.seq ?? 0) { return { header, inheritedEventCount: 0, events, cursor }; }
const user = (seq, text) => ({ seq, time: seq + 100, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } } });
const assistant = (seq, text) => ({ seq, time: seq + 100, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } } });
test('cursor follows real source events, not synthetic closers or tool noise', () => {
  const events = [
    { seq: 0, time: 100, type: 'turn/start', data: { turn: 1 } },
    user(1, 'Use pnpm.'),
    { seq: 2, time: 102, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 103, type: 'tool/result', data: {} },
    assistant(4, 'Understood.'),
    { seq: 5, time: 105, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 6, time: 106, type: 'turn/end', data: { turn: 1 } },
  ];
  const result = extractSessionRange(obs(events), { from: -1, to: 6, projectId: 'project-a' });
  assert.equal(result.sources.every(source => source.projectId === 'project-a'), true);
  assert.equal(result.to, 4);
  assert.equal(result.partial, true);
  assert.equal(result.sources.length, 2);
});
test('empty human messages do not authorize assistant evidence', () => {
  const events = [
    { seq: 0, time: 100, type: 'turn/start', data: { turn: 1 } },
    user(1, '   '),
    assistant(2, 'Assistant-only claim.'),
    { seq: 3, time: 103, type: 'turn/end', data: { turn: 1 } },
  ];
  const result = extractSessionRange(obs(events), { from: -1, to: 3, projectId: 'project-a' });
  assert.deepEqual(result.sources, []);
  assert.equal(result.to, -1);
});

test('oversized batches are lossless: no source means no cursor movement', () => {
  const events = [{ seq: 0, time: 100, type: 'tool/result', data: {} }, { seq: 1, time: 101, type: 'turn/end', data: {} }];
  const result = extractSessionRange(obs(events), { from: -1, to: 1 });
  assert.equal(result.to, -1);
  assert.equal(result.partial, true);
  assert.deepEqual(result.sources, []);
});
