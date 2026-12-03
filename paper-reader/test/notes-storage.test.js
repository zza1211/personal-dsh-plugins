import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_PREFIX, LEGACY_DRAFT_PREFIX, LEGACY_RECEIPT_PREFIX, draftStorageKey,
  isDraftStorageKey, readDraftCopies, removeDraftSnapshot, removeOwnedDraft,
  writeDraftCopy, preserveAndLoadDraftCopy,
} from '../src/notes-storage.js';

class MemoryStorage {
  values = new Map();
  beforeSet = null;
  beforeRemove = null;
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index] ?? null; }
  getItem(key) { return this.values.get(String(key)) ?? null; }
  setItem(key, value) {
    this.beforeSet?.(key, value);
    this.values.set(String(key), String(value));
  }
  removeItem(key) {
    this.beforeRemove?.(key);
    this.values.delete(String(key));
  }
}

const paperId = 'a'.repeat(64);
const value = (text, extra = {}) => ({ paperId, text, baseNotes: 'server', expectedRevision: 2, dirty: true, ...extra });
function options() {
  let generation = 0;
  return { now: () => 1000 + generation, token: () => `generation-${++generation}` };
}
const texts = storage => readDraftCopies(storage, paperId).map(item => item.draft.notes).sort();

// These tests exercise actual storage reads/writes/removals, not source-text
// assertions. Hooks interleave the critical operations as another window can.
test('two offline writers retain independent copies and own updates cannot overwrite the other', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const a = writeDraftCopy(storage, 'window-a', value('A offline'), null, opts).snapshot;
  const b = writeDraftCopy(storage, 'window-b', value('B offline'), null, opts).snapshot;
  const a2 = writeDraftCopy(storage, 'window-a', value('A updated'), a, opts).snapshot;
  assert.deepEqual(texts(storage), ['A updated', 'B offline']);
  assert.equal(storage.getItem(a.key), null);
  assert.equal(storage.getItem(b.key), b.raw);
  assert.notEqual(a.key, a2.key);
});

test('saving or discarding one writer removes only its owned copy', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const a = writeDraftCopy(storage, 'a', value('A'), null, opts).snapshot;
  const b = writeDraftCopy(storage, 'b', value('B'), null, opts).snapshot;
  assert.equal(removeOwnedDraft(storage, 'a', b), false);
  assert.equal(removeOwnedDraft(storage, 'a', a), true);
  assert.deepEqual(texts(storage), ['B']);
  assert.equal(removeOwnedDraft(storage, 'b', b), true);
  assert.deepEqual(texts(storage), []);
});

test('the same text in two windows still has separate ownership', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const a = writeDraftCopy(storage, 'a', value('same'), null, opts).snapshot;
  const b = writeDraftCopy(storage, 'b', value('same'), null, opts).snapshot;
  removeOwnedDraft(storage, 'a', a);
  assert.equal(storage.getItem(b.key), b.raw);
});

test('loading another copy preserves current edits, source, and independently editable recovery', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const previous = writeDraftCopy(storage, 'a', value('A current'), null, opts).snapshot;
  const selected = writeDraftCopy(storage, 'b', value('B recovery'), null, opts).snapshot;
  const loaded = preserveAndLoadDraftCopy(storage, {
    writerId: 'a', current: value('A latest keystroke'), previous, selected,
    nextWriterId: 'recovery-window', next: value(selected.draft.notes),
  }, opts);
  assert.deepEqual(texts(storage), ['A latest keystroke', 'B recovery', 'B recovery']);
  assert.equal(storage.getItem(selected.key), selected.raw, 'loading alone does not retire the selected source');
  const edited = writeDraftCopy(storage, 'recovery-window', value('B recovered and edited'), loaded.snapshot, opts).snapshot;
  assert.deepEqual(texts(storage), ['A latest keystroke', 'B recovered and edited', 'B recovery']);
  removeOwnedDraft(storage, 'recovery-window', edited);
  removeDraftSnapshot(storage, selected);
  assert.deepEqual(texts(storage), ['A latest keystroke'], 'explicit save clears only owned + explicitly selected unchanged source');
});

test('retiring a selected copy cannot remove a newer generation from its live writer', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const selected = writeDraftCopy(storage, 'b', value('B seen'), null, opts).snapshot;
  const newer = writeDraftCopy(storage, 'b', value('B new after selection'), selected, opts).snapshot;
  assert.equal(removeDraftSnapshot(storage, selected), false);
  assert.equal(storage.getItem(newer.key), newer.raw);
  assert.deepEqual(texts(storage), ['B new after selection']);
});

test('new source generation written in the get/remove race survives retirement', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const selected = writeDraftCopy(storage, 'b', value('B seen'), null, opts).snapshot;
  let newer;
  storage.beforeRemove = key => {
    if (key !== selected.key) return;
    storage.beforeRemove = null;
    newer = writeDraftCopy(storage, 'b', value('B raced update'), selected, opts).snapshot;
  };
  removeDraftSnapshot(storage, selected);
  assert.equal(storage.getItem(newer.key), newer.raw);
  assert.deepEqual(texts(storage), ['B raced update']);
});

test('a selected snapshot changed in place is not removed', () => {
  const storage = new MemoryStorage();
  const selected = writeDraftCopy(storage, 'b', value('B seen'), null, options()).snapshot;
  const changed = JSON.stringify({ ...selected.draft, notes: 'external newer text' });
  storage.setItem(selected.key, changed);
  assert.equal(removeDraftSnapshot(storage, selected), false);
  assert.equal(storage.getItem(selected.key), changed);
});

test('stale recovery selection refuses to replace current editor state', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const previous = writeDraftCopy(storage, 'a', value('A current'), null, opts).snapshot;
  const selected = writeDraftCopy(storage, 'b', value('B seen'), null, opts).snapshot;
  writeDraftCopy(storage, 'b', value('B newer'), selected, opts);
  assert.throws(() => preserveAndLoadDraftCopy(storage, {
    writerId: 'a', current: value('A current'), previous, selected,
    nextWriterId: 'recovery', next: value(selected.draft.notes),
  }, opts), { code: 'DRAFT_CHANGED' });
  assert.deepEqual(texts(storage), ['A current', 'B newer']);
});

test('failed durable write never deletes either writer existing recovery data', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const a = writeDraftCopy(storage, 'a', value('A prior'), null, opts).snapshot;
  const b = writeDraftCopy(storage, 'b', value('B prior'), null, opts).snapshot;
  storage.beforeSet = () => { throw new Error('QuotaExceededError'); };
  assert.throws(() => writeDraftCopy(storage, 'a', value('A latest'), a, opts), /Quota/);
  assert.equal(storage.getItem(a.key), a.raw);
  assert.equal(storage.getItem(b.key), b.raw);
});

test('recovery switch fails closed if current unsaved text cannot be preserved', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const previous = writeDraftCopy(storage, 'a', value('A earlier'), null, opts).snapshot;
  const selected = writeDraftCopy(storage, 'b', value('B seen'), null, opts).snapshot;
  storage.beforeSet = () => { throw new Error('storage disabled'); };
  assert.throws(() => preserveAndLoadDraftCopy(storage, {
    writerId: 'a', current: value('A unsaved typing'), previous, selected,
    nextWriterId: 'recovery', next: value(selected.draft.notes),
  }, opts), /storage disabled/);
  assert.deepEqual(texts(storage), ['A earlier', 'B seen']);
});

test('cleanup failure retains both old and newly durable versions instead of losing new text', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const previous = writeDraftCopy(storage, 'a', value('old'), null, opts).snapshot;
  storage.beforeRemove = () => { throw new Error('remove denied'); };
  const next = writeDraftCopy(storage, 'a', value('new'), previous, opts);
  assert.equal(next.cleanupFailed, true);
  assert.deepEqual(texts(storage), ['new', 'old']);
});

test('unchanged owned draft reuses its snapshot but recreates a removed source safely', () => {
  const storage = new MemoryStorage();
  const opts = options();
  const previous = writeDraftCopy(storage, 'a', value('A'), null, opts).snapshot;
  assert.equal(writeDraftCopy(storage, 'a', value('A'), previous, opts).snapshot, previous);
  removeDraftSnapshot(storage, previous);
  const restored = writeDraftCopy(storage, 'a', value('A'), previous, opts).snapshot;
  assert.notEqual(restored.key, previous.key);
  assert.deepEqual(texts(storage), ['A']);
});

test('generation collision cannot overwrite an immutable draft', () => {
  const storage = new MemoryStorage();
  const opts = { token: () => 'fixed', now: () => 1 };
  const previous = writeDraftCopy(storage, 'a', value('original'), null, opts).snapshot;
  assert.throws(() => writeDraftCopy(storage, 'a', value('new'), previous, opts), /already exists/);
  assert.equal(storage.getItem(previous.key), previous.raw);
});

test('legacy recovery uses exact-version receipts and never deletes the mutable v1 key', () => {
  const storage = new MemoryStorage();
  const key = `${LEGACY_DRAFT_PREFIX}${paperId}`;
  const raw = JSON.stringify({ paperId, notes: 'legacy', baseNotes: 'server', expectedRevision: 2, updatedAt: 1 });
  storage.setItem(key, raw);
  const [selected] = readDraftCopies(storage, paperId);
  assert.equal(selected.legacy, true);
  assert.equal(removeDraftSnapshot(storage, selected, { token: () => 'receipt-a' }), true);
  assert.equal(storage.getItem(key), raw);
  assert.deepEqual(texts(storage), []);
  storage.setItem(key, JSON.stringify({ ...selected.draft, notes: 'legacy new', updatedAt: 2 }));
  assert.deepEqual(texts(storage), ['legacy new']);
});

test('legacy writer updating while receipt is written remains visible and intact', () => {
  const storage = new MemoryStorage();
  const key = `${LEGACY_DRAFT_PREFIX}${paperId}`;
  storage.setItem(key, JSON.stringify({ paperId, notes: 'old', baseNotes: '', expectedRevision: 0 }));
  const [selected] = readDraftCopies(storage, paperId);
  const newer = JSON.stringify({ ...selected.draft, notes: 'new during receipt' });
  storage.beforeSet = receiptKey => {
    if (!receiptKey.startsWith(LEGACY_RECEIPT_PREFIX)) return;
    storage.beforeSet = null;
    storage.setItem(key, newer);
  };
  removeDraftSnapshot(storage, selected, { token: () => 'receipt-b' });
  assert.equal(storage.getItem(key), newer);
  assert.deepEqual(texts(storage), ['new during receipt']);
});

test('copies from other papers or malformed/unrelated storage are never read or deleted', () => {
  const storage = new MemoryStorage();
  const opts = options();
  writeDraftCopy(storage, 'a', value('this paper'), null, opts);
  const other = writeDraftCopy(storage, 'b', value('other paper', { paperId: 'other' }), null, opts).snapshot;
  storage.setItem(`${DRAFT_PREFIX}${paperId}:bad:bad`, '{not json');
  storage.setItem('unrelated', 'do not touch');
  assert.deepEqual(texts(storage), ['this paper']);
  assert.equal(storage.getItem(other.key), other.raw);
  assert.equal(storage.getItem('unrelated'), 'do not touch');
  assert.equal(isDraftStorageKey(null, paperId), true);
  assert.equal(isDraftStorageKey(other.key, paperId), false);
  assert.equal(isDraftStorageKey(draftStorageKey(paperId, 'a', 'next'), paperId), true);
});
