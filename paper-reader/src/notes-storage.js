// Browser recovery copies are intentionally independent of the server revision
// protocol. No window may overwrite another window's recovery record.
//
// Each write creates an immutable generation key. Replacing a writer's own
// previous generation happens only AFTER the new copy is durable. Therefore a
// recovery window retiring an older snapshot cannot race away a newer edit.
export const DRAFT_PREFIX = 'dsh.paper-reader.draft.v2:';
export const LEGACY_DRAFT_PREFIX = 'dsh.paper-reader.draft.v1:';
export const LEGACY_RECEIPT_PREFIX = 'dsh.paper-reader.draft.legacy-receipt.v2:';

export function newDraftWriterId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function paperPrefix(paperId) {
  return `${DRAFT_PREFIX}${encodeURIComponent(paperId)}:`;
}

function receiptPrefix(paperId) {
  return `${LEGACY_RECEIPT_PREFIX}${encodeURIComponent(paperId)}:`;
}

export function isDraftStorageKey(key, paperId) {
  return key === null || key === `${LEGACY_DRAFT_PREFIX}${paperId}` ||
    key.startsWith(paperPrefix(paperId)) || key.startsWith(receiptPrefix(paperId));
}

export function draftStorageKey(paperId, writerId, generation) {
  if (!paperId || !writerId || !generation) throw new TypeError('A draft needs a paper, writer, and generation.');
  return `${paperPrefix(paperId)}${encodeURIComponent(writerId)}:${encodeURIComponent(generation)}`;
}

function validDraft(value, paperId) {
  return value && value.paperId === paperId && typeof value.notes === 'string' &&
    typeof value.baseNotes === 'string' && Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0;
}

function parse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function keys(storage) {
  // Snapshot names before parsing. A different window may add/remove a key
  // while enumerating; the storage event/focus refresh picks up its next copy.
  const result = [];
  for (let index = 0, length = storage.length; index < length; index += 1) {
    const key = storage.key(index);
    if (key !== null) result.push(key);
  }
  return [...new Set(result)];
}

export function readDraftCopies(storage, paperId) {
  const names = keys(storage);
  const prefix = paperPrefix(paperId);
  const copies = [];
  for (const key of names) {
    if (!key.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    const draft = parse(raw);
    if (!validDraft(draft, paperId) || draft.version !== 2 || typeof draft.writerId !== 'string' ||
        typeof draft.generation !== 'string' || !draft.writerId || !draft.generation) continue;
    if (draftStorageKey(paperId, draft.writerId, draft.generation) !== key) continue;
    copies.push({ key, raw, draft, legacy: false });
  }

  // v1 had a mutable shared key. Never remove it: an older open window could
  // write between getItem and removeItem. A receipt hides ONLY the exact raw
  // version explicitly handled by this UI; a later v1 write stays recoverable.
  const legacyKey = `${LEGACY_DRAFT_PREFIX}${paperId}`;
  const legacyRaw = storage.getItem(legacyKey);
  const legacyDraft = parse(legacyRaw);
  if (validDraft(legacyDraft, paperId)) {
    const handled = names.some(key => {
      if (!key.startsWith(receiptPrefix(paperId))) return false;
      const receipt = parse(storage.getItem(key));
      return receipt?.paperId === paperId && receipt.sourceRaw === legacyRaw;
    });
    if (!handled) copies.push({ key: legacyKey, raw: legacyRaw, draft: legacyDraft, legacy: true });
  }
  return copies.sort((left, right) => (Number(right.draft.updatedAt) || 0) - (Number(left.draft.updatedAt) || 0) ||
    left.key.localeCompare(right.key));
}

export function snapshotIsCurrent(storage, snapshot) {
  return !!snapshot && storage.getItem(snapshot.key) === snapshot.raw;
}

export function removeDraftSnapshot(storage, snapshot, { token = newDraftWriterId } = {}) {
  if (!snapshot || !snapshotIsCurrent(storage, snapshot)) return false;
  const { draft, key, raw } = snapshot;
  if (!validDraft(draft, draft?.paperId)) return false;
  if (snapshot.legacy) {
    if (key !== `${LEGACY_DRAFT_PREFIX}${draft.paperId}`) return false;
    const receiptKey = `${receiptPrefix(draft.paperId)}${encodeURIComponent(token())}`;
    if (storage.getItem(receiptKey) !== null) throw new Error('A draft receipt key already exists.');
    storage.setItem(receiptKey, JSON.stringify({ paperId: draft.paperId, sourceRaw: raw }));
    return true;
  }
  if (key !== draftStorageKey(draft.paperId, draft.writerId, draft.generation)) return false;
  // Keys are immutable, including their generation. A concurrently written
  // successor has a DIFFERENT key and cannot be removed by this operation.
  storage.removeItem(key);
  return true;
}

export function removeOwnedDraft(storage, writerId, snapshot) {
  if (!snapshot || snapshot.legacy || snapshot.draft.writerId !== writerId) return false;
  return removeDraftSnapshot(storage, snapshot);
}

export function writeDraftCopy(storage, writerId, value, previous = null, {
  now = Date.now, token = newDraftWriterId,
} = {}) {
  const draft = {
    version: 2, paperId: value.paperId, writerId,
    notes: value.text, baseNotes: value.baseNotes, expectedRevision: value.expectedRevision,
  };
  if (!validDraft(draft, value.paperId) || !writerId) throw new TypeError('Invalid recovery draft.');
  if (previous && !previous.legacy && previous.draft.writerId === writerId &&
      previous.draft.paperId === value.paperId && previous.draft.notes === value.text &&
      previous.draft.baseNotes === value.baseNotes && previous.draft.expectedRevision === value.expectedRevision &&
      snapshotIsCurrent(storage, previous)) return { snapshot: previous, cleanupFailed: false };

  draft.updatedAt = now();
  draft.generation = token();
  const key = draftStorageKey(draft.paperId, writerId, draft.generation);
  if (storage.getItem(key) !== null) throw new Error('An immutable draft generation already exists.');
  const raw = JSON.stringify(draft);
  storage.setItem(key, raw); // Quota/storage failure MUST leave previous copies intact.
  const snapshot = { key, raw, draft, legacy: false };
  let cleanupFailed = false;
  try { removeOwnedDraft(storage, writerId, previous); }
  catch { cleanupFailed = true; } // New data is durable; retaining an older copy is safe.
  return { snapshot, cleanupFailed };
}

export function preserveAndLoadDraftCopy(storage, {
  writerId, current, previous, selected, nextWriterId, next,
}, options) {
  if (!selected || selected.draft.paperId !== current.paperId || next.paperId !== current.paperId ||
      nextWriterId === writerId || nextWriterId === selected.draft.writerId) throw new TypeError('Invalid recovery switch.');
  if (!snapshotIsCurrent(storage, selected)) {
    const error = new Error('The recovery copy changed. Refresh and choose it again.');
    error.code = 'DRAFT_CHANGED';
    throw error;
  }
  // Do not switch an editor until its existing unsaved content is durable.
  // Rotating the writer leaves that copy selectable, rather than overwriting it
  // with the selected recovery text. Never retire the source merely on load.
  const kept = current.dirty ? writeDraftCopy(storage, writerId, current, previous, options) : null;
  const loaded = next.dirty ? writeDraftCopy(storage, nextWriterId, next, null, options) : null;
  return {
    previous: kept?.snapshot || previous,
    snapshot: loaded?.snapshot || null,
    cleanupFailed: !!(kept?.cleanupFailed || loaded?.cleanupFailed),
  };
}
