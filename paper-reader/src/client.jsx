import React from 'react';
import * as pdfjs from 'pdfjs-dist/build/pdf.mjs';
import stylesheet from './styles.css';
import locale from './locale.js';
import {
  newDraftWriterId, isDraftStorageKey, readDraftCopies, writeDraftCopy,
  removeOwnedDraft, removeDraftSnapshot, preserveAndLoadDraftCopy,
} from './notes-storage.js';

const {
  useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
} = React;

export const inject = ['slots', 'locale'];
export const API_ROOT = '/api/paper-reader';
const LAST_PAPER_KEY = 'dsh.paper-reader.selected.v1';
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const TASK_LABELS = {
  'translate-selection': 'taskTranslateSelection', 'translate-full': 'taskTranslateFull',
  'ask-selection': 'taskAskSelection', 'ask-full': 'taskAskFull', summarize: 'taskSummarize',
};
const TASK_STATUS = {
  queued: 'taskQueued', running: 'taskRunning', completed: 'taskCompleted',
  failed: 'taskFailed', cancelled: 'taskCancelled',
};
const TABS = ['summary', 'translation', 'question', 'notes'];

// These helpers intentionally have no DOM/React dependencies, so revision races,
// routing, and page boundaries can be tested without a mock application.
export function clampPage(value, total) {
  const last = Math.max(1, Math.trunc(Number(total)) || 1);
  const number = Number(value);
  return Math.min(last, Math.max(1, Number.isFinite(number) ? Math.trunc(number) : 1));
}

export function modelKey(selection) {
  return selection ? JSON.stringify([selection.provider, selection.model ?? selection.id]) : '';
}

export function modelAvailable(selection, models) {
  if (selection == null) return true;
  const model = models.find(item => modelKey(item) === modelKey(selection));
  return !!model && (!selection.reasoningEffort ||
    (model.reasoningEfforts || []).some(item => item.id === selection.reasoningEffort));
}

export function isTaskActive(task) {
  return task?.status === 'queued' || task?.status === 'running';
}

export function taskFraction(task) {
  const total = Number(task?.total);
  const progress = Number(task?.progress);
  return total > 0 && Number.isFinite(total) && Number.isFinite(progress)
    ? Math.max(0, Math.min(1, progress / total)) : null;
}

export function appendQuote(notes, selection) {
  const quote = `[p.${selection.page}]\n${selection.text}`
    .split(/\r?\n/u).map(line => `> ${line}`).join('\n');
  return `${notes ? `${notes.replace(/\s+$/u, '')}\n\n` : ''}${quote}\n\n`;
}

export function createDraft(paper, stored) {
  const clean = {
    paperId: paper.id, text: paper.notes || '', baseNotes: paper.notes || '',
    expectedRevision: paper.noteRevision, dirty: false, hold: null, server: paper,
  };
  if (!stored || stored.paperId !== paper.id || typeof stored.notes !== 'string' ||
      typeof stored.baseNotes !== 'string' || !Number.isSafeInteger(stored.expectedRevision) ||
      stored.expectedRevision < 0 || stored.notes === clean.text) return clean;
  const sameBase = stored.baseNotes === clean.text;
  return {
    ...clean, text: stored.notes, baseNotes: stored.baseNotes,
    expectedRevision: sameBase ? paper.noteRevision : stored.expectedRevision,
    dirty: true, hold: sameBase ? 'recovery' : 'conflict',
  };
}

export function reconcileDraft(draft, paper) {
  if (draft.paperId !== paper.id) return draft;
  if (paper.noteRevision < draft.expectedRevision || paper.noteRevision < (draft.server?.noteRevision || 0)) return draft;
  if (paper.noteRevision === draft.expectedRevision && (paper.notes || '') === draft.baseNotes) {
    return { ...draft, server: paper };
  }
  if (!draft.dirty || draft.text === (paper.notes || '')) return createDraft(paper);
  if ((paper.notes || '') === draft.baseNotes) {
    return { ...draft, expectedRevision: paper.noteRevision, server: paper };
  }
  return { ...draft, hold: 'conflict', server: paper };
}

export function editDraft(draft, text, pendingText = null) {
  const server = draft.server;
  if (server && text === (server.notes || '') && pendingText === null) return createDraft(server);
  const hold = draft.hold === 'error' ? null : draft.hold;
  return {
    ...draft, text, hold,
    dirty: text !== draft.baseNotes || hold === 'conflict' || (pendingText !== null && text !== pendingText),
  };
}

export function acknowledgeDraft(draft, paper) {
  if (draft.paperId !== paper.id || paper.noteRevision < draft.expectedRevision ||
      paper.noteRevision < (draft.server?.noteRevision || 0)) return draft;
  // Text typed while a save was in flight is not replaced by that response.
  return {
    ...draft, baseNotes: paper.notes || '', expectedRevision: paper.noteRevision,
    dirty: draft.text !== (paper.notes || ''), hold: null, server: paper,
  };
}

export function safeFileName(value) {
  return String(value || 'paper').replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .replace(/[. ]+$/u, '').slice(0, 120) || 'paper';
}

export function splitMarkdown(text) {
  const blocks = [];
  const lines = String(text || '').replace(/\r\n?/gu, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }
    if (/^\s*```/u.test(line)) {
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```/u.test(lines[index])) code.push(lines[index++]);
      if (index < lines.length) index += 1;
      blocks.push({ type: 'code', text: code.join('\n') });
    } else if (/^#{1,6}\s/u.test(line)) {
      blocks.push({ type: 'heading', text: line.replace(/^#{1,6}\s+/u, '') });
      index += 1;
    } else if (/^\s*[-*+]\s/u.test(line) || /^\s*\d+[.)]\s/u.test(line)) {
      const ordered = /^\s*\d+[.)]\s/u.test(line);
      const pattern = ordered ? /^\s*\d+[.)]\s+/u : /^\s*[-*+]\s+/u;
      const items = [];
      while (index < lines.length && pattern.test(lines[index])) {
        items.push(lines[index++].replace(pattern, ''));
      }
      blocks.push({ type: ordered ? 'ol' : 'ul', items });
    } else if (/^>\s?/u.test(line)) {
      const quote = [];
      while (index < lines.length && /^>\s?/u.test(lines[index])) {
        quote.push(lines[index++].replace(/^>\s?/u, ''));
      }
      blocks.push({ type: 'quote', text: quote.join('\n') });
    } else {
      const paragraph = [line];
      index += 1;
      while (index < lines.length && lines[index].trim() &&
        !/^(?:\s*```|#{1,6}\s|>\s?|\s*[-*+]\s|\s*\d+[.)]\s)/u.test(lines[index])) {
        paragraph.push(lines[index++]);
      }
      blocks.push({ type: 'paragraph', text: paragraph.join('\n') });
    }
  }
  return blocks;
}

class RpcError extends Error {
  constructor(code, message = '', status) {
    super(message);
    this.name = 'PaperReaderError';
    this.code = code;
    this.status = status;
  }
}

export async function rpc(action, args = {}, options = {}) {
  const controller = new AbortController();
  const { signal, keepalive = false, timeoutMs = action === 'import' ? 120000 : 30000 } = options;
  let timedOut = false;
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const response = await fetch(`${API_ROOT}/rpc`, {
      method: 'POST', credentials: 'same-origin', signal: controller.signal, keepalive,
      headers: { 'Content-Type': 'application/json', 'X-DSH-Paper-Reader': '1' },
      body: JSON.stringify({ action, ...args }),
    });
    let payload;
    try { payload = await response.json(); }
    catch { throw new RpcError(response.ok ? 'INVALID_RESPONSE' : 'HTTP', '', response.status); }
    if (!response.ok || payload?.ok !== true) {
      throw new RpcError(payload?.error?.code || 'HTTP', payload?.error?.message || '', response.status);
    }
    return payload.value;
  } catch (error) {
    if (timedOut) throw new RpcError('TIMEOUT');
    if (error instanceof TypeError && !controller.signal.aborted) throw new RpcError('NETWORK');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function errorText(error, t) {
  if (error?.code === 'TIMEOUT') return t('requestTimeout');
  if (error?.code === 'NETWORK') return t('backendUnavailable');
  if (error?.code === 'INVALID_RESPONSE') return t('invalidResponse');
  if (error?.code === 'BUSY') return t('taskBusy');
  return error?.message || t('requestFailed', { status: error?.status || '—' });
}

function useApi() {
  const controllers = useRef(new Set());
  useEffect(() => () => {
    for (const controller of controllers.current) controller.abort();
    controllers.current.clear();
  }, []);
  return useCallback((action, args, options = {}) => {
    // A best-effort unload flush must outlive component disposal. The durable
    // browser draft remains if the browser's keepalive quota rejects the write.
    if (options.keepalive) return rpc(action, args, options);
    const controller = new AbortController();
    controllers.current.add(controller);
    return rpc(action, args, { ...options, signal: controller.signal })
      .finally(() => controllers.current.delete(controller));
  }, []);
}

function useLatest(value) {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

function useLocale(ctx) {
  const subscribe = useCallback(listener => ctx.locale.subscribe(listener), [ctx]);
  const snapshot = useCallback(() => ctx.locale.getSnapshot(), [ctx]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function dateLabel(value, language) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : language || 'en', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(date);
  } catch { return date.toLocaleDateString(); }
}

function routeLabel(selection, models) {
  if (!selection) return '';
  const model = models.find(item => modelKey(item) === modelKey(selection));
  return model ? `${model.providerName || model.provider} / ${model.name || model.id}`
    : `${selection.provider} / ${selection.model}`;
}

function Glyph({ name = 'paper', size = 18, ...props }) {
  const paths = {
    paper: <><path d="M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-12A.5.5 0 0 1 5 20V4a.5.5 0 0 1 .5-.5Z" /><path d="M13 3.5V8h5M8 11.5h7M8 15h5" /><path d="m17 14 3 1.5-3 1.5" /></>,
    library: <><rect x="3.5" y="4" width="4" height="16" rx="1" /><rect x="9.5" y="4" width="4" height="16" rx="1" /><path d="m16 5 3.5-.8L22 19l-3.5.8zM5 8h1M11 8h1" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    upload: <><path d="M12 16V4m-4 4 4-4 4 4M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></>,
    search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4.5 4.5" /></>,
    settings: <><path d="M4 7h16M4 17h16" /><circle cx="9" cy="7" r="2.5" /><circle cx="15" cy="17" r="2.5" /></>,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    chevronLeft: <path d="m14.5 5-7 7 7 7" />,
    chevronRight: <path d="m9.5 5 7 7-7 7" />,
    chevronDown: <path d="m5 9 7 7 7-7" />,
    download: <><path d="M12 3v12m-4-4 4 4 4-4M4 16v4h16v-4" /></>,
    edit: <><path d="m15 4 5 5M4 20l5-1 12-12-5-5L4 14z" /></>,
    trash: <><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7" /></>,
    refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M19 10a7 7 0 0 0-12-5L4 8M5 14a7 7 0 0 0 12 5l3-3" /></>,
    translate: <><path d="M3 5h12M9 3v2M12 5c-.5 5-4 9-9 11M5 8c1.5 3 4 5.5 7 7M14 21l4-11 4 11M15.5 17h5" /></>,
    chat: <path d="M4 4h16v12H9l-5 4zM8 8h8M8 12h5" />,
    notes: <><path d="M5 3h14v18H5zM9 7h6M9 11h6M9 15h4" /></>,
    spark: <><path d="m12 3 2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" /><path d="m20 2 .5 1.5L22 4l-1.5.5L20 6l-.5-1.5L18 4l1.5-.5z" /></>,
    check: <path d="m4 12 5 5L20 6" />,
    alert: <><path d="m12 3 10 18H2zM12 9v5" /><circle cx="12" cy="17.5" r=".6" /></>,
    copy: <><rect x="8" y="8" width="12" height="13" rx="1.5" /><path d="M15 8V3H3v13h5" /></>,
    stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
    arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    focusable="false" {...props}>{paths[name] || paths.paper}</svg>;
}

// sidebar.panellist already owns its navigation button. This component is SVG only.
function SidebarIcon({ size = 20 }) {
  return <Glyph name="paper" size={size} />;
}

function Button({ children, icon, tone = 'default', className = '', busy, ...props }) {
  return <button type="button" className={`pr-button pr-button--${tone} ${className}`}
    aria-busy={busy || undefined} {...props}>
    {busy ? <span className="pr-spinner" aria-hidden="true" /> : icon ? <Glyph name={icon} size={16} /> : null}
    {children}
  </button>;
}

function IconButton({ label, icon, ...props }) {
  return <Button icon={icon} className="pr-icon-button" aria-label={label} title={label} {...props} />;
}

function EmptyState({ icon = 'paper', title, children, compact = false }) {
  return <div className={`pr-empty ${compact ? 'pr-empty--compact' : ''}`}>
    <span className="pr-empty-icon"><Glyph name={icon} size={compact ? 24 : 36} /></span>
    {title && <h3>{title}</h3>}
    {children}
  </div>;
}

function Notice({ kind = 'info', children, onClose, t, className = '' }) {
  return <div className={`pr-notice pr-notice--${kind} ${className}`}
    role={kind === 'error' ? 'alert' : 'status'}>
    <Glyph name={kind === 'error' || kind === 'warning' ? 'alert' : 'check'} size={16} />
    <div>{children}</div>
    {onClose && <IconButton icon="close" label={t('dismiss')} onClick={onClose} />}
  </div>;
}

function Dialog({ title, description, children, onClose, busy = false, t, rootRef, alert = false }) {
  const dialogRef = useRef(null);
  const titleId = useId();
  const descriptionId = useId();
  const latest = useLatest({ onClose, busy });
  useEffect(() => {
    const node = dialogRef.current;
    const previous = document.activeElement;
    node.showModal();
    node.querySelector('[data-autofocus]')?.focus();
    return () => {
      node.close();
      if (previous?.isConnected && rootRef?.current?.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [rootRef]);
  return <dialog ref={dialogRef} className="pr-dialog" role={alert ? 'alertdialog' : 'dialog'}
    aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descriptionId : undefined}
    onCancel={event => { event.preventDefault(); if (!latest.current.busy) latest.current.onClose(); }}>
    <header className="pr-dialog-header">
      <h2 id={titleId}>{title}</h2>
      <IconButton label={t('close')} icon="close" onClick={onClose} disabled={busy} />
    </header>
    <div className="pr-dialog-body">
      {description && <p id={descriptionId} className="pr-muted">{description}</p>}
      {children}
    </div>
  </dialog>;
}

function InlineText({ text, onPage, t }) {
  return String(text).split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\[p\.\s*\d+\])/gu).map((part, index) => {
    const citation = /^\[p\.\s*(\d+)\]$/u.exec(part);
    if (citation && onPage) return <button key={index} type="button" className="pr-citation"
      title={t('openPage', { page: citation[1] })} onClick={() => onPage(Number(citation[1]))}>{part}</button>;
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 1) return <code key={index}>{part.slice(1, -1)}</code>;
    return <React.Fragment key={index}>{part}</React.Fragment>;
  });
}

function RichText({ text, onPage, t }) {
  const blocks = useMemo(() => splitMarkdown(text), [text]);
  return <div className="pr-prose">{blocks.map((block, index) => {
    const content = <InlineText text={block.text || ''} onPage={onPage} t={t} />;
    if (block.type === 'code') return <pre key={index}><code>{block.text}</code></pre>;
    if (block.type === 'heading') return <h4 key={index}>{content}</h4>;
    if (block.type === 'quote') return <blockquote key={index}>{content}</blockquote>;
    if (block.type === 'ul' || block.type === 'ol') {
      const List = block.type;
      return <List key={index}>{block.items.map((item, itemIndex) => <li key={itemIndex}>
        <InlineText text={item} onPage={onPage} t={t} />
      </li>)}</List>;
    }
    return <p key={index}>{content}</p>;
  })}</div>;
}

function readStoredDrafts(paperId) {
  try { return { copies: readDraftCopies(localStorage, paperId), unavailable: false }; }
  catch { return { copies: [], unavailable: true }; }
}

function useNotes({ paper, api, onPaper, onScheduled, notify, t }) {
  const writerId = useRef(null);
  if (!writerId.current) writerId.current = newDraftWriterId();
  const initial = useRef(null);
  if (!initial.current) {
    const stored = readStoredDrafts(paper.id);
    initial.current = { ...stored, selected: stored.copies.find(copy => copy.draft.notes !== (paper.notes || '')) || null };
  }
  const ownedSnapshot = useRef(null);
  const selectedRecovery = useRef(initial.current.selected);
  const draftRef = useRef(null);
  if (!draftRef.current) draftRef.current = createDraft(paper, initial.current.selected?.draft);
  const [view, setView] = useState(() => ({
    ...draftRef.current, status: draftRef.current.hold || 'saved', error: '',
  }));
  const [copies, setCopies] = useState(initial.current.copies);
  const [storageError, setStorageError] = useState(initial.current.unavailable);
  const mounted = useRef(true);
  const timer = useRef(null);
  const inFlight = useRef(null);
  const savingText = useRef(null);
  const flushRef = useRef(null);
  const callbacks = useLatest({ onPaper, onScheduled, notify, t });
  const latestPaper = useLatest(paper);

  const refreshCopies = useCallback(() => {
    try {
      const next = readDraftCopies(localStorage, paper.id);
      if (mounted.current) setCopies(previous => previous.length === next.length &&
        previous.every((copy, index) => copy.key === next[index].key && copy.raw === next[index].raw) ? previous : next);
      return true;
    } catch { if (mounted.current) setStorageError(true); return false; }
  }, [paper.id]);

  const persist = useCallback((draft, forceRemove = false) => {
    try {
      let cleanupFailed = false;
      if (draft.dirty && !forceRemove) {
        const result = writeDraftCopy(localStorage, writerId.current, draft, ownedSnapshot.current);
        ownedSnapshot.current = result.snapshot;
        cleanupFailed = result.cleanupFailed;
      } else {
        removeOwnedDraft(localStorage, writerId.current, ownedSnapshot.current);
        ownedSnapshot.current = null;
      }
      if (mounted.current) { setStorageError(cleanupFailed); refreshCopies(); }
      return !cleanupFailed;
    } catch { if (mounted.current) setStorageError(true); return false; }
  }, [refreshCopies]);

  const retireSelected = useCallback(snapshot => {
    if (!snapshot) return;
    try {
      removeDraftSnapshot(localStorage, snapshot);
      if (selectedRecovery.current === snapshot) selectedRecovery.current = null;
      if (mounted.current) refreshCopies();
    } catch { if (mounted.current) setStorageError(true); }
  }, [refreshCopies]);

  const publish = useCallback((draft, status, error = '', shouldPersist = true) => {
    draftRef.current = draft;
    if (shouldPersist) persist(draft);
    if (mounted.current) setView({ ...draft, status: status || draft.hold || (draft.dirty ? 'dirty' : 'saved'), error });
  }, [persist]);

  const flush = useCallback(async ({ explicit = false, keepalive = false } = {}) => {
    clearTimeout(timer.current);
    if (inFlight.current) {
      const success = await inFlight.current;
      return success ? flushRef.current({ explicit, keepalive }) : false;
    }
    const snapshot = draftRef.current;
    if (!snapshot.dirty) return true;
    if (snapshot.hold === 'conflict' || (snapshot.hold && !explicit)) return false;
    const recoveryToRetire = explicit ? selectedRecovery.current : null;
    savingText.current = snapshot.text;
    publish({ ...snapshot, hold: null }, 'saving');
    const work = (async () => {
      try {
        const result = await api('notes', {
          paperId: snapshot.paperId, notes: snapshot.text, expectedRevision: snapshot.expectedRevision,
        }, { keepalive });
        const next = acknowledgeDraft(draftRef.current, result.paper);
        publish(next, next.dirty ? 'dirty' : 'saved');
        if (!next.dirty) retireSelected(recoveryToRetire);
        if (mounted.current) {
          callbacks.current.onPaper(result.paper);
          if (result.scheduled) callbacks.current.onScheduled(result.paper.id);
        }
        return true;
      } catch (error) {
        if (error?.code === 'CONFLICT') {
          publish({ ...draftRef.current, hold: 'conflict' }, 'conflict', errorText(error, callbacks.current.t));
          if (mounted.current) {
            try {
              const latest = await api('get', { paperId: snapshot.paperId });
              const reconciled = reconcileDraft(draftRef.current, latest);
              publish(reconciled);
              callbacks.current.onPaper(latest);
              return !reconciled.dirty;
            } catch { /* The local draft survives even when conflict reload fails. */ }
          }
        } else {
          publish({ ...draftRef.current, hold: 'error' }, 'error', errorText(error, callbacks.current.t));
        }
        return false;
      }
    })();
    inFlight.current = work;
    let success;
    try { success = await work; }
    finally {
      if (inFlight.current === work) { inFlight.current = null; savingText.current = null; }
    }
    // A switch/export/task waits for text typed during the first write too.
    // Recovery/conflict holds remain explicit and are never silently released.
    if (success && draftRef.current.dirty && !draftRef.current.hold) {
      return flushRef.current({ explicit, keepalive });
    }
    return success;
  }, [api, callbacks, publish, retireSelected]);
  flushRef.current = flush;

  const change = useCallback(text => {
    publish(editDraft(draftRef.current, text, inFlight.current ? savingText.current : null));
  }, [publish]);

  useEffect(() => {
    const next = reconcileDraft(draftRef.current, paper);
    // A response to our own save has already been acknowledged. Reconciliation
    // only reacts to a changed server revision/content, never to a task token.
    if (next.expectedRevision !== draftRef.current.expectedRevision ||
        next.text !== draftRef.current.text || next.hold !== draftRef.current.hold ||
        next.dirty !== draftRef.current.dirty || next.baseNotes !== draftRef.current.baseNotes) publish(next);
  }, [paper.id, paper.noteRevision, paper.notes, publish]);

  useEffect(() => {
    clearTimeout(timer.current);
    if (view.dirty && !view.hold && view.status !== 'saving') {
      timer.current = setTimeout(() => { void flushRef.current(); }, 900);
    }
    return () => clearTimeout(timer.current);
  }, [view.text, view.dirty, view.hold, view.status]);

  useEffect(() => {
    mounted.current = true;
    persist(draftRef.current);
    let copiesTimer;
    const storageChanged = event => {
      if (!isDraftStorageKey(event.key, paper.id)) return;
      clearTimeout(copiesTimer);
      copiesTimer = setTimeout(refreshCopies, 80);
    };
    const preserve = () => {
      persist(draftRef.current);
      if (draftRef.current.dirty && !draftRef.current.hold) void flushRef.current({ keepalive: true });
    };
    const beforeUnload = event => {
      if (!draftRef.current.dirty) return;
      persist(draftRef.current);
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('pagehide', preserve);
    window.addEventListener('storage', storageChanged);
    window.addEventListener('focus', refreshCopies);
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
      clearTimeout(copiesTimer);
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('pagehide', preserve);
      window.removeEventListener('storage', storageChanged);
      window.removeEventListener('focus', refreshCopies);
      preserve();
    };
  }, [persist, paper.id, refreshCopies]);

  const recover = useCallback(selected => {
    if (inFlight.current) return false;
    clearTimeout(timer.current);
    const next = createDraft(latestPaper.current, selected.draft);
    const nextWriterId = newDraftWriterId();
    try {
      const result = preserveAndLoadDraftCopy(localStorage, {
        writerId: writerId.current, current: draftRef.current, previous: ownedSnapshot.current,
        selected, nextWriterId, next,
      });
      writerId.current = nextWriterId;
      ownedSnapshot.current = result.snapshot;
      selectedRecovery.current = selected;
      publish(next, undefined, '', false);
      if (mounted.current) setStorageError(result.cleanupFailed);
      refreshCopies();
      return true;
    } catch (error) {
      refreshCopies();
      if (error?.code === 'DRAFT_CHANGED') throw new Error(callbacks.current.t('draftCopyChanged'));
      if (mounted.current) setStorageError(true);
      throw new Error(callbacks.current.t('draftSwitchBlocked'));
    }
  }, [latestPaper, callbacks, publish, refreshCopies]);

  const reload = useCallback(async () => {
    const latest = await api('get', { paperId: paper.id });
    publish(reconcileDraft(draftRef.current, latest));
    callbacks.current.onPaper(latest);
    return latest;
  }, [api, paper.id, callbacks, publish]);

  const discard = useCallback(async () => {
    if (inFlight.current) await inFlight.current;
    const latest = await api('get', { paperId: paper.id });
    const clean = createDraft(latest);
    persist(clean, true);
    retireSelected(selectedRecovery.current);
    publish(clean, undefined, '', false);
    callbacks.current.onPaper(latest);
  }, [api, paper.id, callbacks, persist, publish, retireSelected]);

  const merge = useCallback(async () => {
    const latest = await api('get', { paperId: paper.id });
    const current = draftRef.current;
    const text = latest.notes && latest.notes !== current.text
      ? `${current.text.replace(/\s+$/u, '')}\n\n---\n\n## ${callbacks.current.t('mergedHeading')}\n\n${latest.notes}\n`
      : current.text;
    publish({ ...current, text, expectedRevision: latest.noteRevision, baseNotes: latest.notes || '',
      server: latest, dirty: text !== (latest.notes || ''), hold: 'review' }, 'review');
    callbacks.current.onPaper(latest);
    callbacks.current.notify('info', callbacks.current.t('mergeReview'));
  }, [api, paper.id, callbacks, publish]);

  return { ...view, storageError, change, flush, reload, discard, merge, recover,
    recoveryCopies: copies.filter(copy => copy.draft.writerId !== writerId.current && copy.draft.notes !== (paper.notes || '')),
    getDraft: () => draftRef.current,
    // Used only after confirmed deletion, so cleanup cannot resurrect the paper.
    forget: () => {
      clearTimeout(timer.current);
      const clean = { ...draftRef.current, dirty: false, hold: null };
      draftRef.current = clean;
      persist(clean, true);
      retireSelected(selectedRecovery.current);
    },
  };
}

function useDownload(anchorRef) {
  const resources = useRef(new Map());
  useEffect(() => () => {
    for (const [url, timer] of resources.current) { clearTimeout(timer); URL.revokeObjectURL(url); }
    resources.current.clear();
  }, []);
  return useCallback((fileName, content) => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    anchor.href = url;
    anchor.download = safeFileName(fileName.replace(/\.md$/iu, '')) + '.md';
    anchor.click();
    const timer = setTimeout(() => { URL.revokeObjectURL(url); resources.current.delete(url); }, 1500);
    resources.current.set(url, timer);
  }, [anchorRef]);
}

function PdfPage({ paperId, pageNumber, zoom, t, onTextMode }) {
  const viewportRef = useRef(null);
  const canvasRef = useRef(null);
  const layerRef = useRef(null);
  const [pdf, setPdf] = useState(null);
  const [width, setWidth] = useState(640);
  const [dimensions, setDimensions] = useState(null);
  const [error, setError] = useState('');
  const [rendering, setRendering] = useState(false);
  const [retry, setRetry] = useState(0);
  const renderingTask = useRef(null);
  const textTask = useRef(null);

  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return undefined;
    let frame;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setWidth(Math.max(160, node.clientWidth)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);

  useEffect(() => {
    let alive = true;
    setError('');
    setPdf(null);
    const loadingTask = pdfjs.getDocument({
      url: `${API_ROOT}/pdf/${encodeURIComponent(paperId)}`,
      withCredentials: true,
      cMapUrl: `${API_ROOT}/assets/cmaps/`, cMapPacked: true,
      standardFontDataUrl: `${API_ROOT}/assets/standard_fonts/`,
      wasmUrl: `${API_ROOT}/assets/wasm/`,
      isEvalSupported: false,
    });
    loadingTask.promise.then(document => {
      if (alive) setPdf(document);
    }).catch(cause => {
      if (alive) setError(cause?.message || t('pdfFailed'));
    });
    return () => {
      alive = false;
      renderingTask.current?.cancel();
      textTask.current?.cancel();
      // Destroy also terminates the worker and releases document caches.
      Promise.resolve(loadingTask.destroy()).catch(() => {});
    };
  }, [paperId, retry, t]);

  useEffect(() => {
    if (!pdf) return undefined;
    let alive = true;
    let renderTask;
    let textLayer;
    setRendering(true);
    setError('');
    const previous = renderingTask.current;
    previous?.cancel();
    textTask.current?.cancel();
    (async () => {
      // A canvas must not be used by two render tasks, even during a fast page
      // change or resize. Await the old cancelled render before reusing it.
      if (previous) await previous.promise.catch(() => {});
      const page = await pdf.getPage(pageNumber);
      if (!alive) return;
      const base = page.getViewport({ scale: 1 });
      const scale = zoom === 'fit' ? Math.max(0.15, Math.min(3, (width - 32) / base.width)) : Number(zoom);
      const viewport = page.getViewport({ scale });
      const canvas = canvasRef.current;
      const container = layerRef.current;
      if (!canvas || !container) return;
      // Bound backing-store memory without changing the PDF's CSS selection
      // geometry. One current page is rendered; never all pages offscreen.
      const ratio = Math.min(window.devicePixelRatio || 1, 2,
        Math.sqrt(14000000 / Math.max(1, viewport.width * viewport.height)));
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      container.replaceChildren();
      container.dataset.prPage = String(pageNumber);
      container.dataset.prPaper = paperId;
      container.style.setProperty('--scale-factor', String(scale));
      setDimensions({ width: viewport.width, height: viewport.height, scale });
      renderTask = page.render({
        canvasContext: canvas.getContext('2d'), viewport,
        transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0],
      });
      renderingTask.current = renderTask;
      // Observe both promises immediately, avoiding an unhandled rejection if
      // text extraction fails while canvas rendering is still in flight.
      const textPromise = (async () => {
        const textContent = await page.getTextContent();
        if (!alive) return;
        textLayer = new pdfjs.TextLayer({ textContentSource: textContent, container, viewport });
        textTask.current = textLayer;
        await textLayer.render();
      })();
      await Promise.all([renderTask.promise, textPromise]);
      if (alive) setRendering(false);
    })().catch(cause => {
      if (!alive || cause?.name === 'RenderingCancelledException' || cause?.name === 'AbortException') return;
      alive = false; // Prevent late text extraction from starting a TextLayer after failure.
      renderTask?.cancel();
      textLayer?.cancel();
      setRendering(false);
      setError(cause?.message || t('pdfFailed'));
    });
    return () => {
      alive = false;
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [pdf, pageNumber, width, zoom, t]);

  return <div className="pr-pdf-viewport" ref={viewportRef}>
    {error && <div className="pr-pdf-error">
      <Notice kind="error" t={t}><strong>{t('pdfFailed')}</strong><p>{error}</p></Notice>
      <div className="pr-actions">
        <Button icon="notes" onClick={onTextMode}>{t('useText')}</Button>
        <Button icon="refresh" onClick={() => setRetry(value => value + 1)}>{t('pdfRetry')}</Button>
      </div>
    </div>}
    {!error && (!pdf || rendering) && <div className="pr-pdf-status" role="status">
      <span className="pr-spinner" aria-hidden="true" />{t(pdf ? 'pdfRendering' : 'pdfLoading')}
    </div>}
    <div className={`pr-pdf-page ${error ? 'pr-pdf-page--failed' : ''}`}
      style={dimensions ? { width: dimensions.width, height: dimensions.height,
        '--scale-factor': dimensions.scale } : undefined}>
      <canvas ref={canvasRef} role="img" aria-label={t('pdfCanvasLabel', { page: pageNumber })} />
      <div ref={layerRef} className="pr-text-layer textLayer" data-pr-text />
    </div>
  </div>;
}

function Reader({ paper, page, onPage, selection, onSelection, onSelectionAction, t }) {
  const [mode, setMode] = useState('text');
  const [zoom, setZoom] = useState('fit');
  const [pageInput, setPageInput] = useState(String(page));
  const contentRef = useRef(null);
  const scrollRef = useRef(null);
  const current = useLatest({ page, paperId: paper.id, onSelection });
  const text = useMemo(() => paper.pages.find(item => item.page === page)?.text || '', [paper.pages, page]);
  const readerId = useId();

  useEffect(() => { setPageInput(String(page)); }, [page]);
  useEffect(() => { scrollRef.current?.scrollTo({ top: 0, left: 0 }); }, [page, mode]);
  useEffect(() => {
    let frame;
    const capture = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const selected = window.getSelection();
        const node = contentRef.current;
        // Never read selected text from the rest of DSH, a note editor, or a
        // different document. Outside clicks keep the last valid passage.
        if (!node || !selected || selected.isCollapsed || !selected.rangeCount ||
          !node.contains(selected.anchorNode) || !node.contains(selected.focusNode)) return;
        const textRoot = item => (item?.nodeType === 1 ? item : item?.parentElement)?.closest('[data-pr-text]');
        const start = textRoot(selected.anchorNode);
        const end = textRoot(selected.focusNode);
        if (!start || start !== end || !node.contains(start) || start.dataset.prPaper !== current.current.paperId) return;
        const selectedPage = Number(start.dataset.prPage);
        if (!Number.isSafeInteger(selectedPage) || selectedPage < 1) return;
        const text = selected.toString().trim();
        if (text) current.current.onSelection({
          paperId: current.current.paperId, page: selectedPage, text,
        });
      });
    };
    document.addEventListener('selectionchange', capture);
    const node = contentRef.current;
    node?.addEventListener('pointerup', capture);
    node?.addEventListener('keyup', capture);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', capture);
      node?.removeEventListener('pointerup', capture);
      node?.removeEventListener('keyup', capture);
    };
  }, [current]);

  const commitPage = () => {
    const next = clampPage(pageInput, paper.pageCount);
    setPageInput(String(next));
    onPage(next);
  };
  const clearSelection = () => {
    onSelection(null);
    const selected = window.getSelection();
    if (selected?.anchorNode && contentRef.current?.contains(selected.anchorNode) &&
      contentRef.current?.contains(selected.focusNode)) selected.removeAllRanges();
  };

  return <section className="pr-reader" aria-label={paper.title}>
    <div className="pr-reader-toolbar">
      <div className="pr-segmented" role="group" aria-label={t('readingView')}>
        <button type="button" aria-pressed={mode === 'text'} onClick={() => setMode('text')}>{t('textView')}</button>
        <button type="button" aria-pressed={mode === 'pdf'} onClick={() => setMode('pdf')}>{t('pdfView')}</button>
      </div>
      <div className="pr-page-controls">
        <IconButton label={t('previousPage')} icon="chevronLeft" disabled={page <= 1} onClick={() => onPage(page - 1)} />
        <label className="pr-page-input"><span className="pr-sr-only">{t('pageLabel')}</span>
          <input type="number" inputMode="numeric" min="1" max={paper.pageCount || 1} value={pageInput}
            aria-label={t('pageOf', { page, total: paper.pageCount })}
            onChange={event => setPageInput(event.target.value)} onBlur={commitPage}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); commitPage(); } }} />
          <span aria-hidden="true">/ {paper.pageCount || 1}</span>
        </label>
        <IconButton label={t('nextPage')} icon="chevronRight" disabled={page >= paper.pageCount} onClick={() => onPage(page + 1)} />
      </div>
      {mode === 'pdf' && <select className="pr-zoom" value={zoom} aria-label={t('zoom')}
        onChange={event => setZoom(event.target.value)}>
        <option value="fit">{t('fitWidth')}</option>
        {[0.5, 0.75, 1, 1.25, 1.5, 2].map(value => <option value={value} key={value}>{value * 100}%</option>)}
      </select>}
    </div>
    <div className="pr-reader-scroll" ref={scrollRef} tabIndex={0}
      aria-label={t('readingView')} onKeyDown={event => {
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
          (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault();
          onPage(page + (event.key === 'ArrowRight' ? 1 : -1));
        }
      }}>
      <div ref={contentRef} id={readerId} className="pr-selectable-content">
        {mode === 'pdf' ? <PdfPage paperId={paper.id} pageNumber={page} zoom={zoom} t={t} onTextMode={() => setMode('text')} />
          : <article className="pr-extracted" aria-label={t('extractedPageLabel', { page })}>
            <div className="pr-page-marker" aria-hidden="true">[p.{page}]</div>
            {text ? <div className="pr-page-text" data-pr-text data-pr-page={page} data-pr-paper={paper.id}>{text}</div> : <EmptyState compact title={t('noPageText')} />}
          </article>}
      </div>
    </div>
    <div className={`pr-selection-strip ${selection ? 'pr-selection-strip--active' : ''}`}>
      {selection ? <>
        <div className="pr-selection-heading"><strong>{t('selectionTitle')}</strong>
          <span>{t('selectionPage', { page: selection.page, count: Array.from(selection.text).length })}</span>
          <IconButton label={t('selectionCleared')} icon="close" onClick={clearSelection} />
        </div>
        <p className="pr-selection-preview" title={selection.text}>{selection.text}</p>
        <div className="pr-actions pr-selection-actions">
          <Button icon="translate" onClick={() => onSelectionAction('translation')}>{t('translateSelection')}</Button>
          <Button icon="chat" onClick={() => onSelectionAction('question')}>{t('askSelection')}</Button>
          <Button icon="notes" onClick={() => onSelectionAction('notes')}>{t('addToNotes')}</Button>
        </div>
      </> : <p className="pr-selection-placeholder"><Glyph name="edit" />{t('selectionHint')}</p>}
    </div>
    <footer className="pr-reader-footer"><p>{t(mode === 'text' ? 'extractedHint' : 'shortcuts')}</p></footer>
  </section>;
}

function ModelPicker({ label, hint, selection, models, onChange, t, disabled }) {
  const modelId = useId();
  const effortId = useId();
  const current = models.find(item => modelKey(item) === modelKey(selection));
  const groups = new Map();
  for (const model of models) {
    const group = groups.get(model.provider) || { name: model.providerName || model.provider, models: [] };
    group.models.push(model);
    groups.set(model.provider, group);
  }
  const efforts = current?.reasoningEfforts || [];
  const unavailableEffort = selection?.reasoningEffort && !efforts.some(item => item.id === selection.reasoningEffort);
  return <fieldset className="pr-model-picker" disabled={disabled}>
    <legend>{label}</legend>
    <p className="pr-muted pr-small">{hint}</p>
    <label className="pr-sr-only" htmlFor={modelId}>{label}</label>
    <select id={modelId} value={modelKey(selection)} onChange={event => {
      const model = models.find(item => modelKey(item) === event.target.value);
      onChange(model ? { provider: model.provider, model: model.id } : null);
    }}>
      <option value="">{t('modelUnset')}</option>
      {selection && !current && <option value={modelKey(selection)}>
        {t('modelUnavailable', { model: `${selection.provider} / ${selection.model}` })}
      </option>}
      {[...groups].map(([provider, group]) => <optgroup key={provider} label={group.name}>
        {group.models.map(model => <option key={modelKey(model)} value={modelKey(model)}>{model.name || model.id}</option>)}
      </optgroup>)}
    </select>
    {(efforts.length > 0 || unavailableEffort) && <label className="pr-field" htmlFor={effortId}>
      <span>{t('reasoningEffort')}</span>
      <select id={effortId} value={selection?.reasoningEffort || ''} onChange={event => {
        if (!selection) return;
        const next = { provider: selection.provider, model: selection.model };
        if (event.target.value) next.reasoningEffort = event.target.value;
        onChange(next);
      }}>
        <option value="">{t('reasoningDefault')}</option>
        {unavailableEffort && <option value={selection.reasoningEffort}>
          {t('modelUnavailable', { model: selection.reasoningEffort })}
        </option>}
        {efforts.map(effort => <option key={effort.id} value={effort.id}>{effort.name || effort.id}</option>)}
      </select>
    </label>}
  </fieldset>;
}

function SettingsDialog({ settings, models, modelError, api, onModels, onSaved, onClose, t, rootRef }) {
  const [draft, setDraft] = useState(() => ({ ...settings }));
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const autoLabelId = useId();
  const autoDescriptionId = useId();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const update = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
  const refreshModels = async () => {
    setRefreshing(true);
    setError('');
    try { const result = await api('models'); if (alive.current) onModels(result.models, result.modelError || ''); }
    catch (cause) { if (alive.current) setError(errorText(cause, t)); }
    finally { if (alive.current) setRefreshing(false); }
  };
  const save = async event => {
    event.preventDefault();
    if (busy) return;
    if (!draft.targetLanguage.trim()) { setError(t('languageRequired')); return; }
    if (!modelAvailable(draft.translationModel, models) || !modelAvailable(draft.analysisModel, models)) {
      setError(t('modelInvalid')); return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api('settings', { settings: { ...draft, targetLanguage: draft.targetLanguage.trim() } });
      if (alive.current) onSaved(result);
    } catch (cause) { if (alive.current) setError(`${t('settingsSaveError')} ${errorText(cause, t)}`); }
    finally { if (alive.current) setBusy(false); }
  };
  return <Dialog title={t('modelsTitle')} description={t('settingsHint')} onClose={onClose}
    busy={busy} t={t} rootRef={rootRef}>
    <form onSubmit={save}>
      <div className="pr-settings-models">
        <ModelPicker label={t('translationModel')} hint={t('translationModelHint')}
          selection={draft.translationModel} models={models} onChange={value => update('translationModel', value)} t={t} disabled={busy || refreshing} />
        <ModelPicker label={t('analysisModel')} hint={t('analysisModelHint')}
          selection={draft.analysisModel} models={models} onChange={value => update('analysisModel', value)} t={t} disabled={busy || refreshing} />
      </div>
      {modelError && <Notice kind="warning" t={t}>
        <strong>{t('modelCatalogWarning')}</strong><p className="pr-model-error">{modelError}</p>
      </Notice>}
      {!models.length && <Notice kind="warning" t={t}>{t('noModels')}</Notice>}
      <Button icon="refresh" onClick={refreshModels} busy={refreshing} disabled={refreshing || busy}>{t('refreshModels')}</Button>
      <label className="pr-field pr-setting-language"><span>{t('targetLanguage')}</span>
        <input value={draft.targetLanguage} onChange={event => update('targetLanguage', event.target.value)}
          placeholder={t('languagePlaceholder')} required disabled={busy} />
      </label>
      <div className="pr-switch-row">
        <div><strong id={autoLabelId}>{t('autoSummary')}</strong>
          <p className="pr-muted pr-small" id={autoDescriptionId}>
            {t('autoSummaryHint', { seconds: settings.summaryDebounceMs / 1000 })}
          </p>
        </div>
        <button type="button" role="switch" className="pr-switch" aria-checked={draft.autoSummary}
          aria-labelledby={autoLabelId} aria-describedby={autoDescriptionId}
          disabled={busy} onClick={() => update('autoSummary', !draft.autoSummary)}><span /></button>
      </div>
      <p className="pr-policy-note">{t('backgroundTasksHint')}</p>
      <p className="pr-muted pr-small">{t('privacyHint')}</p>
      {error && <Notice kind="error" t={t}>{error}</Notice>}
      <footer className="pr-dialog-actions">
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button type="submit" tone="primary" icon="check" busy={busy} disabled={busy || refreshing}>{t('saveSettings')}</Button>
      </footer>
    </form>
  </Dialog>;
}

function Library({ papers, selectedId, activePaperIds, importing, onOpen, onImport, t, language, hidden, fileRef, libraryId }) {
  const [search, setSearch] = useState('');
  const [path, setPath] = useState('');
  const listId = useId();
  const query = search.trim().toLocaleLowerCase();
  const filtered = papers.filter(paper => `${paper.title}\n${paper.fileName}`.toLocaleLowerCase().includes(query));
  return <aside className="pr-library" id={libraryId} aria-label={t('library')} hidden={hidden}>
    <div className="pr-library-heading"><h2>{t('library')}</h2><span>{papers.length}</span></div>
    <div className="pr-import-controls">
      <Button tone="primary" icon="upload" className="pr-import-button" disabled={importing}
        busy={importing} onClick={() => fileRef.current?.click()}>{t(importing ? 'importing' : 'chooseFile')}</Button>
      <input ref={fileRef} className="pr-sr-only" type="file" accept="application/pdf,.pdf" tabIndex={-1}
        aria-label={t('chooseFile')} disabled={importing} onChange={event => {
          const file = event.target.files?.[0];
          if (file) void onImport({ file });
          event.target.value = '';
        }} />
      <details className="pr-path-import">
        <summary>{t('importPath')}</summary>
        <form onSubmit={event => {
          event.preventDefault();
          if (path.trim()) void onImport({ path: path.trim().replace(/^"(.*)"$/u, '$1') });
        }}>
          <label className="pr-field"><span>{t('pathLabel')}</span>
            <input value={path} onChange={event => setPath(event.target.value)} placeholder={t('pathPlaceholder')}
              disabled={importing} autoComplete="off" spellCheck={false} required />
          </label>
          <Button type="submit" icon="plus" disabled={importing || !path.trim()}>{t('import')}</Button>
          <p className="pr-muted pr-small">{t('pathHint')}</p>
        </form>
      </details>
      <p className="pr-import-hint">{t('importHint')}</p>
    </div>
    <label className="pr-library-search"><Glyph name="search" size={16} />
      <input type="search" value={search} onChange={event => setSearch(event.target.value)}
        placeholder={t('searchLibrary')} aria-label={t('searchLibrary')} aria-controls={listId} />
    </label>
    <div className="pr-paper-list" id={listId}>
      {!filtered.length ? <p className="pr-library-empty">{t(papers.length ? 'noSearchResults' : 'libraryEmpty')}</p>
        : filtered.map(paper => <button type="button" className="pr-paper-card" key={paper.id}
          aria-current={selectedId === paper.id ? 'true' : undefined}
          onClick={() => onOpen(paper.id)} title={paper.title}>
          <span className="pr-paper-card-icon"><Glyph name="paper" size={19} /></span>
          <span className="pr-paper-card-body"><strong>{paper.title}</strong>
            <span>{t('pages', { count: paper.pageCount })}<span aria-hidden="true"> · </span>{dateLabel(paper.updatedAt, language)}</span>
          </span>
          {activePaperIds.has(paper.id) && <span className="pr-spinner pr-paper-running" aria-label={t('taskRunning')} />}
        </button>)}
    </div>
  </aside>;
}

function ScopeSelector({ value, onChange, t }) {
  return <div className="pr-segmented pr-scope" role="group" aria-label={t('scope')}>
    <button type="button" aria-pressed={value === 'selection'} onClick={() => onChange('selection')}>{t('selectionOnly')}</button>
    <button type="button" aria-pressed={value === 'full'} onClick={() => onChange('full')}>{t('wholePaper')}</button>
  </div>;
}

function ModelReminder({ kind, settings, onSettings, t }) {
  if (settings[kind === 'translation' ? 'translationModel' : 'analysisModel']) return null;
  return <Notice kind="warning" t={t}>
    <p>{t(kind === 'translation' ? 'translationModelRequired' : 'analysisModelRequired')}</p>
    <Button onClick={onSettings} icon="settings">{t('configureModels')}</Button>
  </Notice>;
}

function SelectionSource({ selection, t }) {
  return selection ? <details className="pr-source-details">
    <summary>{t('selectionSource')} <span>{t('selectionPage', { page: selection.page, count: Array.from(selection.text).length })}</span></summary>
    <blockquote>{selection.text}</blockquote>
  </details> : <p className="pr-muted pr-scope-hint">{t('selectionMissing')}</p>;
}

function TaskCard({ task, onCancel, cancelling, onPage, t }) {
  const [dismissed, setDismissed] = useState(null);
  if (!task || task.status === 'completed' || dismissed === task.id) return null;
  const active = isTaskActive(task);
  const fraction = taskFraction(task);
  return <section className={`pr-task-card ${task.status === 'failed' ? 'pr-task-card--error' : ''}`}
    aria-label={t(TASK_LABELS[task.kind])}>
    <div className="pr-task-heading">
      <strong>{t(TASK_LABELS[task.kind])}</strong>
      <span className="pr-task-status" role="status">{t(TASK_STATUS[task.status] || 'taskRunning')}</span>
      {active ? <IconButton icon="stop" label={t(cancelling ? 'taskCancelling' : 'taskCancel')}
        disabled={cancelling} onClick={() => onCancel(task.id)} />
        : <IconButton icon="close" label={t('dismiss')} onClick={() => setDismissed(task.id)} />}
    </div>
    {active && <>
      <progress max="1" value={fraction == null ? undefined : fraction} aria-label={t('taskProgress')} />
      <div className="pr-task-meta">
        <span>{task.total > 0 ? t('taskChunks', { progress: task.progress, total: task.total }) : t('taskRunning')}</span>
        {fraction != null && <span>{Math.round(fraction * 100)}%</span>}
      </div>
    </>}
    {task.phase && <p className="pr-task-phase">{t('taskPhase', { phase: task.phase })}</p>}
    {task.error && <p className="pr-task-error" role="alert">{task.error}</p>}
    {task.text && <details className="pr-task-output" open={active || undefined}>
      <summary>{t(active ? 'liveOutput' : 'partialOutput')}</summary>
      {task.textTruncated && <p className="pr-preview-hint">{t('taskPreviewHint')}</p>}
      <RichText text={task.text} onPage={onPage} t={t} />
    </details>}
  </section>;
}

function SummaryPanel({ paper, notes, task, pending, settings, models, onSettings, onStart, onCancel,
  cancelling, starting, onCopy, onPage, t, language }) {
  const summary = paper.summary;
  const stale = !!summary && summary.noteRevision !== paper.noteRevision;
  return <>
    <div className="pr-panel-heading"><h3>{t('summaryTitle')}</h3>
      {summary && <span className={`pr-badge ${stale || notes.dirty ? 'pr-badge--warning' : 'pr-badge--success'}`}>
        {t(stale || notes.dirty ? 'summaryStale' : 'summaryCurrent')}
      </span>}
    </div>
    <ModelReminder kind="analysis" settings={settings} onSettings={onSettings} t={t} />
    <div className="pr-actions">
      <Button tone="primary" icon="spark" onClick={() => onStart('summarize')}
        busy={starting === 'summarize'} disabled={!settings.analysisModel || !paper.hasText || isTaskActive(task) || !!starting}>
        {t(summary ? 'regenerate' : 'generateSummary')}
      </Button>
      {summary && <IconButton label={t('copy')} icon="copy" onClick={() => onCopy(summary.text)} />}
    </div>
    {notes.dirty && <p className="pr-status-note pr-status-note--warning">{t('summaryDraftHint')}</p>}
    {stale && <p className="pr-status-note pr-status-note--warning">{t('summaryStaleHint')}</p>}
    {pending && (!summary || stale || notes.dirty) && !isTaskActive(task) && <p className="pr-status-note" role="status">{t('summaryQueued')}</p>}
    {!settings.autoSummary && <p className="pr-muted pr-small">{t('autoSummaryOff')}</p>}
    <TaskCard task={task} onCancel={onCancel} cancelling={cancelling.has(task?.id)} onPage={onPage} t={t} />
    {summary ? <article className="pr-summary-result">
      <div className="pr-result-meta"><span>{t('summaryRevision', { revision: summary.noteRevision })}</span>
        <span>{dateLabel(summary.updatedAt, language)}</span></div>
      <RichText text={summary.text} onPage={onPage} t={t} />
      <p className="pr-model-credit">{routeLabel(summary.model, models)}</p>
    </article> : !isTaskActive(task) && <EmptyState icon="spark" compact title={t('summaryEmpty')}>
      <p>{t('summaryEmptyHint')}</p>
    </EmptyState>}
    <p className="pr-panel-footnote">{t('summaryCaveat')}</p>
  </>;
}

function TranslationPanel({ paper, selection, scope, onScope, settings, models, onSettings, task, onStart,
  starting, onCancel, cancelling, onPage, onCopy, t, language }) {
  const [expanded, setExpanded] = useState(null);
  const history = useMemo(() => [...(paper.translations || [])].reverse(), [paper.translations]);
  const newestId = history[0]?.id;
  useEffect(() => { if (newestId) setExpanded(newestId); }, [newestId]);
  const disabled = !settings.translationModel || !!starting || isTaskActive(task) ||
    (scope === 'selection' ? !selection : !paper.hasText);
  return <>
    <div className="pr-panel-heading"><h3>{t('translationTitle')}</h3><Glyph name="translate" /></div>
    <ModelReminder kind="translation" settings={settings} onSettings={onSettings} t={t} />
    <ScopeSelector value={scope} onChange={onScope} t={t} />
    {scope === 'selection' ? <SelectionSource selection={selection} t={t} />
      : <p className="pr-scope-hint">{t('fullTranslationHint', { count: paper.pageCount })}</p>}
    <div className="pr-translation-controls">
      <button type="button" className="pr-language-chip" onClick={onSettings} title={t('settings')}>
        <span>{t('targetLanguage')}</span><strong>{settings.targetLanguage}</strong><Glyph name="chevronDown" size={14} />
      </button>
      <Button tone="primary" icon="translate" disabled={disabled} busy={starting?.startsWith('translate-')}
        onClick={() => onStart(`translate-${scope}`, scope === 'selection' ? { selection: selection.text, page: selection.page } : {})}>
        {t('translate')}
      </Button>
    </div>
    <TaskCard task={task} onCancel={onCancel} cancelling={cancelling.has(task?.id)} onPage={onPage} t={t} />
    {!history.length && !isTaskActive(task) && <EmptyState compact icon="translate" title={t('noTranslations')} />}
    {!!history.length && <div className="pr-translation-history"><h4>{t('translationHistory')}</h4>
      {history.map(item => <details className="pr-translation-result" key={item.id} open={expanded === item.id}
        onToggle={event => {
          if (event.currentTarget.open) setExpanded(item.id);
          else setExpanded(previous => previous === item.id ? null : previous);
        }}>
        <summary><strong>{t(item.scope === 'full' ? 'translatedFull' : 'translatedSelection', { page: item.page || 1 })}</strong>
          <span>{item.language}<span aria-hidden="true"> · </span>{dateLabel(item.createdAt, language)}</span></summary>
        {expanded === item.id && <div className="pr-translation-result-body">
          <div className="pr-result-actions"><span className="pr-model-credit">{routeLabel(item.model, models)}</span>
            <IconButton label={t('copy')} icon="copy" onClick={() => onCopy(item.text)} /></div>
          {item.source && <details className="pr-source-details"><summary>{t('selectionSource')}</summary><blockquote>{item.source}</blockquote></details>}
          <RichText text={item.text} onPage={onPage} t={t} />
        </div>}
      </details>)}
    </div>}
  </>;
}

function QuestionPanel({ paper, selection, scope, onScope, settings, onSettings, task, onStart,
  starting, onCancel, cancelling, onPage, onCopy, inputRef, t, language }) {
  const [question, setQuestion] = useState('');
  const disabled = !settings.analysisModel || !!starting || isTaskActive(task) || !question.trim() ||
    (scope === 'selection' ? !selection : !paper.hasText);
  const submit = async event => {
    event?.preventDefault();
    if (disabled) return;
    const sentText = question;
    const success = await onStart(`ask-${scope}`, {
      question: sentText.trim(), ...(scope === 'selection' ? { selection: selection.text, page: selection.page } : {}),
    });
    // Do not erase another question typed while the request was in flight.
    if (success) setQuestion(current => current === sentText ? '' : current);
  };
  return <>
    <div className="pr-panel-heading"><h3>{t('questionTitle')}</h3><Glyph name="chat" /></div>
    <ModelReminder kind="analysis" settings={settings} onSettings={onSettings} t={t} />
    <ScopeSelector value={scope} onChange={onScope} t={t} />
    {scope === 'selection' ? <SelectionSource selection={selection} t={t} />
      : <p className="pr-scope-hint">{t('fullQuestionHint')}</p>}
    <form className="pr-question-form" onSubmit={submit}>
      <label className="pr-sr-only" htmlFor="pr-reader-question">{t('questionLabel')}</label>
      <textarea ref={inputRef} id="pr-reader-question" value={question} rows={4}
        placeholder={t(scope === 'selection' ? 'questionSelectionPlaceholder' : 'questionPlaceholder')}
        onChange={event => setQuestion(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault(); void submit();
          }
        }} />
      <div className="pr-question-submit"><span>{t('askHint')}</span>
        <Button type="submit" tone="primary" icon="arrow" disabled={disabled} busy={starting?.startsWith('ask-')}>{t('ask')}</Button></div>
    </form>
    <div className="pr-conversation">
      {!paper.conversation.length && !isTaskActive(task) && <EmptyState compact icon="chat" title={t('noConversation')} />}
      {paper.conversation.map(message => <article className={`pr-message pr-message--${message.role === 'user' ? 'user' : 'assistant'}`} key={message.id}>
        <header><strong>{t(message.role === 'user' ? 'you' : 'assistant')}</strong>
          <span>{dateLabel(message.createdAt, language)}</span>
          {message.role === 'assistant' && <IconButton label={t('copy')} icon="copy" onClick={() => onCopy(message.text)} />}</header>
        <div className="pr-message-context">{t(message.scope === 'selection' ? 'selectionContext' : 'fullContext', { page: message.page || 1 })}</div>
        {message.selection && <details className="pr-source-details"><summary>{t('selectionSource')}</summary><blockquote>{message.selection}</blockquote></details>}
        <RichText text={message.text} onPage={onPage} t={t} />
      </article>)}
      <TaskCard task={task} onCancel={onCancel} cancelling={cancelling.has(task?.id)} onPage={onPage} t={t} />
    </div>
  </>;
}

function NotesPanel({ notes, settings, onDiscard, onDownload, notify, inputRef, t, language }) {
  const [working, setWorking] = useState(false);
  const [copyKey, setCopyKey] = useState('');
  const selectedCopy = notes.recoveryCopies.find(copy => copy.key === copyKey);
  const run = async operation => {
    if (working) return;
    setWorking(true);
    try { await operation(); }
    catch (error) { notify('error', errorText(error, t)); }
    finally { setWorking(false); }
  };
  const statusKeys = { saving: 'noteSaving', saved: 'noteSaved', dirty: 'noteDirty',
    recovery: 'noteRecovered', conflict: 'noteConflict', error: 'noteError', review: 'noteDirty' };
  return <div className="pr-notes-panel">
    <div className="pr-panel-heading"><h3>{t('notesTitle')}</h3><Glyph name="notes" /></div>
    <div className="pr-notes-status-row">
      <span className={`pr-note-status pr-note-status--${notes.status}`} role="status">
        {notes.status === 'saving' && <span className="pr-spinner" aria-hidden="true" />}
        {t(statusKeys[notes.status] || 'noteDirty')}
      </span>
      <Button icon="check" onClick={() => void notes.flush({ explicit: true })}
        disabled={!notes.dirty || notes.status === 'saving' || notes.hold === 'conflict'} busy={notes.status === 'saving'}>{t('save')}</Button>
    </div>
    {notes.storageError && <Notice kind="error" t={t}>{t('storageWarning')}</Notice>}
    {notes.recoveryCopies.length > 0 && <details className="pr-recovery-copies">
      <summary>{t('draftCopies', { count: notes.recoveryCopies.length })}</summary>
      <p className="pr-small pr-muted">{t('draftCopiesHint')}</p>
      <label className="pr-field"><span>{t('draftCopyLabel')}</span>
        <select value={selectedCopy ? copyKey : ''} onChange={event => setCopyKey(event.target.value)}
          disabled={working || notes.status === 'saving'}>
          <option value="">{t('chooseDraftCopy')}</option>
          {notes.recoveryCopies.map((copy, index) => <option key={copy.key} value={copy.key}>
            {t('draftCopyOption', { index: index + 1, time: formatDate(copy.draft.updatedAt, language), count: copy.draft.notes.length })}
          </option>)}
        </select>
      </label>
      {selectedCopy && <pre>{selectedCopy.draft.notes || t('emptyDraftCopy')}</pre>}
      <div className="pr-actions">
        <Button onClick={() => run(() => notes.recover(selectedCopy))}
          disabled={!selectedCopy || working || notes.status === 'saving' || selectedCopy.draft.notes === notes.text}>
          {t('loadDraftCopy')}
        </Button>
        <Button icon="download" onClick={() => onDownload(selectedCopy)} disabled={!selectedCopy}>
          {t('downloadDraftCopy')}
        </Button>
      </div>
    </details>}
    {notes.hold === 'recovery' && <Notice kind="warning" t={t}>
      <p>{t('noteRecoveryHint')}</p><div className="pr-actions">
        <Button tone="primary" onClick={() => void notes.flush({ explicit: true })}>{t('saveRecovered')}</Button>
        <Button onClick={onDiscard}>{t('useServerNotes')}</Button>
      </div>
    </Notice>}
    {notes.hold === 'conflict' && <Notice kind="warning" t={t}>
      <p>{t('conflictHint')}</p><div className="pr-actions">
        <Button onClick={() => run(notes.reload)} busy={working} disabled={working}>{t('reloadConflict')}</Button>
        <Button onClick={() => run(notes.merge)} disabled={working}>{t('mergeServerNotes')}</Button>
        <Button onClick={onDiscard} disabled={working}>{t('useServerNotes')}</Button>
      </div>
    </Notice>}
    {notes.hold === 'review' && <Notice kind="info" t={t}>{t('mergeReview')}</Notice>}
    {notes.error && notes.hold !== 'conflict' && <Notice kind="error" t={t}>{notes.error}</Notice>}
    {(notes.hold === 'conflict' || notes.hold === 'recovery') && notes.server && <details className="pr-server-notes">
      <summary>{t('compareServerNotes')}</summary>
      <p className="pr-small pr-muted">{t('latestServerNotes', { revision: notes.server.noteRevision })}</p>
      <pre>{notes.server.notes || t('emptyServerNotes')}</pre>
    </details>}
    <textarea ref={inputRef} className="pr-note-editor" value={notes.text} rows={16}
      aria-label={t('notesLabel')} placeholder={t('notesPlaceholder')}
      onChange={event => notes.change(event.target.value)} spellCheck />
    <div className="pr-notes-footer"><span>{t('noteRevision', { revision: notes.expectedRevision })}</span>
      <Button icon="download" onClick={onDownload}>{t('draftDownload')}</Button></div>
    <p className="pr-panel-footnote">{t('noteAutosaveHint')}
      {settings.autoSummary && settings.analysisModel ? ` ${t('noteAutoSummaryHint')}` : ''}</p>
  </div>;
}

function PaperDesk({ paper, settings, models, tasks, autoPending, api, onPaper, onScheduled,
  onStartTask, onCancel, cancelling, onSettings, onNotesHandle, notify, download, t, language, rootRef }) {
  const [page, setPage] = useState(1);
  const [selection, setSelection] = useState(null);
  const [tab, setTab] = useState('summary');
  const [translationScope, setTranslationScope] = useState('selection');
  const [questionScope, setQuestionScope] = useState('full');
  const [starting, setStarting] = useState('');
  const startLock = useRef(false);
  const [discardDialog, setDiscardDialog] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const [focusTarget, setFocusTarget] = useState(null);
  const noteInputRef = useRef(null);
  const questionInputRef = useRef(null);
  const tabListRef = useRef(null);
  const id = useId();
  const notes = useNotes({ paper, api, onPaper, onScheduled, notify, t });
  const notesRef = useLatest(notes);
  const active = tasks.filter(isTaskActive);
  const latestTask = prefix => [...tasks].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .find(task => task.kind.startsWith(prefix));
  const translationTask = latestTask('translate-');
  const questionTask = latestTask('ask-');
  const summaryTask = latestTask('summarize');
  const onPage = useCallback(value => setPage(clampPage(value, paper.pageCount)), [paper.pageCount]);

  useEffect(() => {
    const handle = {
      flush: options => notesRef.current.flush(options),
      getDraft: () => notesRef.current.getDraft(),
      forget: () => notesRef.current.forget(),
      show: () => setTab('notes'),
    };
    onNotesHandle(handle);
    return () => onNotesHandle(null, handle);
  }, [onNotesHandle, notesRef]);

  useEffect(() => {
    if (!focusTarget) return undefined;
    const frame = requestAnimationFrame(() => {
      const input = focusTarget.target === 'notes' ? noteInputRef.current : questionInputRef.current;
      input?.focus();
      if (focusTarget.target === 'notes' && input) {
        input.setSelectionRange(input.value.length, input.value.length);
        input.scrollTop = input.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focusTarget]);

  const onSelectionAction = target => {
    if (!selection || selection.paperId !== paper.id) return;
    if (target === 'notes') {
      notes.change(appendQuote(notes.getDraft().text, selection));
      notify('success', t('quoteAdded'));
    }
    if (target === 'translation') setTranslationScope('selection');
    if (target === 'question') setQuestionScope('selection');
    setTab(target);
    if (target === 'notes' || target === 'question') setFocusTarget({ target });
  };
  const onCopy = async text => {
    try { await navigator.clipboard.writeText(text); notify('success', t('copied')); }
    catch { notify('error', t('copyFailed')); }
  };
  const start = async (kind, args = {}) => {
    if (startLock.current) return false;
    startLock.current = true;
    setStarting(kind);
    try {
      const saved = await notes.flush();
      if (!saved || notes.getDraft().dirty) {
        setTab('notes'); notify('warning', t('saveBeforeAction')); return false;
      }
      return await onStartTask({ paperId: paper.id, kind, ...args });
    } finally { startLock.current = false; setStarting(''); }
  };
  const downloadDraft = source => {
    const text = typeof source?.draft?.notes === 'string' ? source.draft.notes : notes.getDraft().text;
    download(`${paper.title}-${t('localDraftSuffix')}.md`, `# ${paper.title}\n\n${text}`);
    notify('success', t('draftDownloaded'));
  };
  const discard = async () => {
    setDiscarding(true); setDiscardError('');
    try { await notes.discard(); setDiscardDialog(false); }
    catch (error) { setDiscardError(errorText(error, t)); }
    finally { setDiscarding(false); }
  };
  const selectTab = (next, focus = false) => {
    setTab(next);
    if (focus) tabListRef.current?.querySelector(`[data-tab="${next}"]`)?.focus();
  };

  return <>
    <Reader paper={paper} page={page} onPage={onPage} selection={selection}
      onSelection={next => setSelection(previous => next && previous?.text === next.text && previous?.page === next.page ? previous : next)}
      onSelectionAction={onSelectionAction} t={t} />
    <aside className="pr-workbench" aria-label={t('workspace')}>
      <div className="pr-workbench-heading"><h2>{t('workspace')}</h2>
        {notes.dirty && <span className="pr-unsaved-dot" title={t('noteDirty')} aria-label={t('noteDirty')} />}</div>
      <div className="pr-tabs" role="tablist" ref={tabListRef} aria-label={t('workspace')}
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = TABS.indexOf(tab);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1
            : (index + (event.key === 'ArrowRight' ? 1 : -1) + TABS.length) % TABS.length;
          selectTab(TABS[next], true);
        }}>
        {TABS.map(item => <button key={item} type="button" role="tab" data-tab={item}
          id={`${id}-tab-${item}`} aria-controls={`${id}-panel-${item}`} aria-selected={tab === item}
          tabIndex={tab === item ? 0 : -1} onClick={() => setTab(item)}>{t(`${item}Tab`)}</button>)}
      </div>
      {!!active.length && <div className="pr-active-task-links">
        {active.map(task => <button key={task.id} type="button" onClick={() => selectTab(
          task.kind.startsWith('translate-') ? 'translation' : task.kind.startsWith('ask-') ? 'question' : 'summary')}>
          <span className="pr-spinner" aria-hidden="true" /><span>{t(TASK_LABELS[task.kind])}</span>
          {task.total > 0 && <span>{Math.round((taskFraction(task) || 0) * 100)}%</span>}
        </button>)}
      </div>}
      <div className="pr-panel-scroll">
        {!paper.hasText && <Notice kind="warning" t={t}>{t('noDocumentText')}</Notice>}
        {paper.warnings?.map((warning, index) => <p className="pr-import-warning" key={index}>{warning}</p>)}
        <section role="tabpanel" id={`${id}-panel-summary`} aria-labelledby={`${id}-tab-summary`} hidden={tab !== 'summary'} tabIndex={0}>
          <SummaryPanel paper={paper} notes={notes} settings={settings} models={models} task={summaryTask}
            pending={autoPending} starting={starting} onSettings={onSettings} onStart={start}
            onCancel={onCancel} cancelling={cancelling} onCopy={onCopy} onPage={onPage} t={t} language={language} />
        </section>
        <section role="tabpanel" id={`${id}-panel-translation`} aria-labelledby={`${id}-tab-translation`} hidden={tab !== 'translation'} tabIndex={0}>
          <TranslationPanel paper={paper} selection={selection} scope={translationScope} onScope={setTranslationScope}
            settings={settings} models={models} task={translationTask} onSettings={onSettings} onStart={start}
            starting={starting} onCancel={onCancel} cancelling={cancelling} onPage={onPage} onCopy={onCopy} t={t} language={language} />
        </section>
        <section role="tabpanel" id={`${id}-panel-question`} aria-labelledby={`${id}-tab-question`} hidden={tab !== 'question'} tabIndex={0}>
          <QuestionPanel paper={paper} selection={selection} scope={questionScope} onScope={setQuestionScope}
            settings={settings} task={questionTask} onSettings={onSettings} onStart={start}
            starting={starting} onCancel={onCancel} cancelling={cancelling} onPage={onPage} onCopy={onCopy}
            inputRef={questionInputRef} t={t} language={language} />
        </section>
        <section role="tabpanel" id={`${id}-panel-notes`} aria-labelledby={`${id}-tab-notes`} hidden={tab !== 'notes'} tabIndex={0}>
          <NotesPanel notes={notes} settings={settings} onDiscard={() => setDiscardDialog(true)}
            onDownload={downloadDraft} notify={notify} inputRef={noteInputRef} t={t} language={language} />
        </section>
      </div>
    </aside>
    {discardDialog && <Dialog title={t('discardDraftTitle')} description={t('discardDraftDescription')}
      busy={discarding} t={t} rootRef={rootRef} onClose={() => setDiscardDialog(false)} alert>
      {discardError && <Notice kind="error" t={t}>{discardError}</Notice>}
      <div className="pr-dialog-actions">
        <Button onClick={downloadDraft} icon="download" disabled={discarding}>{t('draftDownload')}</Button>
        <Button onClick={() => setDiscardDialog(false)} disabled={discarding} data-autofocus>{t('cancel')}</Button>
        <Button tone="danger" onClick={discard} disabled={discarding} busy={discarding}>{t('discardDraftConfirm')}</Button>
      </div>
    </Dialog>}
  </>;
}

function Workspace({ ctx, t }) {
  const language = useLocale(ctx).active;
  const api = useApi();
  const rootRef = useRef(null);
  const libraryId = useId();
  const downloadRef = useRef(null);
  const fileInputRef = useRef(null);
  const fileReaderRef = useRef(null);
  const download = useDownload(downloadRef);
  const mounted = useRef(true);
  const [papers, setPapers] = useState([]);
  const papersRef = useLatest(papers);
  const [settings, setSettings] = useState(null);
  const settingsRef = useLatest(settings);
  const [models, setModels] = useState([]);
  const [modelError, setModelError] = useState('');
  const [tasks, setTasks] = useState([]);
  const tasksRef = useRef([]);
  const [selectedId, setSelectedId] = useState(null);
  const selectedRef = useRef(null);
  const [paper, setPaper] = useState(null);
  const paperRef = useRef(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [paperLoading, setPaperLoading] = useState(false);
  const [paperError, setPaperError] = useState('');
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [importing, setImporting] = useState(false);
  const importLock = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshLock = useRef(false);
  const refreshQueued = useRef(false);
  const bootstrapSequence = useRef(0);
  const [notice, setNotice] = useState(null);
  const noticeTimer = useRef(null);
  const [dialog, setDialog] = useState(null);
  const [dialogError, setDialogError] = useState('');
  const [renameTitle, setRenameTitle] = useState('');
  const [operation, setOperation] = useState('');
  const operationLock = useRef(false);
  const [cancelling, setCancelling] = useState(new Set());
  const cancelRequests = useRef(new Set());
  const notesHandle = useRef(null);
  const openingSequence = useRef(0);
  const opening = useRef(false);
  const switchLock = useRef(false);
  const deletedIds = useRef(new Set());
  const [watchUntil, setWatchUntil] = useState(0);
  const watchUntilRef = useRef(0);
  const [autoPending, setAutoPending] = useState({});
  const [pollError, setPollError] = useState(false);
  const refreshRef = useRef(null);

  const notify = useCallback((kind, text) => {
    if (!mounted.current) return;
    clearTimeout(noticeTimer.current);
    setNotice({ kind, text });
    if (kind === 'success') noticeTimer.current = setTimeout(() => setNotice(null), 5000);
  }, []);
  const dismissNotice = () => { clearTimeout(noticeTimer.current); setNotice(null); };
  const watchTasks = useCallback((milliseconds = 20000) => {
    const until = Date.now() + milliseconds;
    watchUntilRef.current = Math.max(watchUntilRef.current, until);
    setWatchUntil(watchUntilRef.current);
  }, []);
  const scheduleAuto = useCallback(paperId => {
    const until = Date.now() + (settingsRef.current?.summaryDebounceMs || 6000) + 30000;
    setAutoPending(previous => ({ ...previous, [paperId]: until }));
    watchTasks(until - Date.now());
  }, [settingsRef, watchTasks]);

  const acceptPaper = useCallback(incoming => {
    if (!mounted.current || deletedIds.current.has(incoming.id)) return;
    setPapers(previous => {
      const existing = previous.find(item => item.id === incoming.id);
      if (existing && existing.noteRevision > incoming.noteRevision) return previous;
      if (existing && existing.noteRevision === incoming.noteRevision &&
        String(existing.updatedAt) > String(incoming.updatedAt)) return previous;
      return [...previous.filter(item => item.id !== incoming.id), incoming]
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    });
    if (selectedRef.current !== incoming.id) return;
    const previous = paperRef.current;
    if (previous && (previous.noteRevision > incoming.noteRevision ||
      (previous.noteRevision === incoming.noteRevision && String(previous.updatedAt) > String(incoming.updatedAt)))) return;
    paperRef.current = incoming;
    setPaper(incoming);
  }, []);

  const acceptTasks = useCallback((incoming, replace = true) => {
    if (!mounted.current) return;
    const previous = tasksRef.current;
    const next = (replace ? incoming : [
      ...previous.filter(item => !incoming.some(task => task.id === item.id)), ...incoming,
    ]).filter(item => !deletedIds.current.has(item.paperId));
    const ended = next.some(item => !isTaskActive(item) &&
      (!previous.some(old => old.id === item.id) || previous.some(old => old.id === item.id && isTaskActive(old))));
    tasksRef.current = next;
    setTasks(next);
    if (ended) void refreshRef.current?.(true);
  }, []);

  const performOpen = useCallback(async (paperId, supplied) => {
    const sequence = ++openingSequence.current;
    opening.current = true;
    selectedRef.current = paperId;
    setSelectedId(paperId);
    paperRef.current = null;
    setPaper(null);
    setPaperLoading(true);
    setPaperError('');
    try { localStorage.setItem(LAST_PAPER_KEY, paperId); } catch { /* Optional UI preference. */ }
    try {
      const result = supplied || await api('get', { paperId });
      if (!mounted.current || sequence !== openingSequence.current) return;
      acceptPaper(result);
      watchTasks((settingsRef.current?.summaryDebounceMs || 6000) + 15000);
      // Re-entering the panel or opening another paper resumes persisted tasks.
      const status = await api('tasks');
      if (mounted.current && sequence === openingSequence.current) acceptTasks(status.tasks);
    } catch (error) {
      if (mounted.current && sequence === openingSequence.current && error?.name !== 'AbortError') {
        if (paperRef.current) setPollError(true);
        else setPaperError(errorText(error, t));
      }
    } finally {
      if (mounted.current && sequence === openingSequence.current) {
        opening.current = false; setPaperLoading(false);
      }
    }
  }, [api, acceptPaper, acceptTasks, settingsRef, t, watchTasks]);

  const openPaper = useCallback(async (paperId, supplied) => {
    if (paperId === selectedRef.current && paperRef.current) {
      if (supplied) acceptPaper(supplied);
      return;
    }
    if (switchLock.current) return;
    switchLock.current = true;
    try {
      const saved = await (notesHandle.current?.flush() ?? Promise.resolve(true));
      if (!mounted.current) return;
      if (!saved || notesHandle.current?.getDraft().dirty) {
        setDialogError(''); setDialog({ kind: 'switch', paperId, supplied });
        return;
      }
      await performOpen(paperId, supplied);
    } finally { switchLock.current = false; }
  }, [acceptPaper, performOpen]);

  const bootstrap = useCallback(async () => {
    const sequence = ++bootstrapSequence.current;
    setLoading(true); setLoadError('');
    try {
      const result = await api('bootstrap');
      if (!result?.settings || !Array.isArray(result.papers) || !Array.isArray(result.models) || !Array.isArray(result.tasks)) {
        throw new RpcError('INVALID_RESPONSE');
      }
      if (!mounted.current || sequence !== bootstrapSequence.current) return;
      setSettings(result.settings); settingsRef.current = result.settings;
      setModels(result.models); setModelError(result.modelError || ''); setPapers(result.papers);
      tasksRef.current = result.tasks; setTasks(result.tasks);
      let remembered;
      try { remembered = localStorage.getItem(LAST_PAPER_KEY); } catch { /* Optional UI preference. */ }
      const next = result.papers.find(item => item.id === remembered) || result.papers[0];
      if (next) await performOpen(next.id);
    } catch (error) {
      if (mounted.current && sequence === bootstrapSequence.current && error?.name !== 'AbortError') setLoadError(errorText(error, t));
    } finally { if (mounted.current && sequence === bootstrapSequence.current) setLoading(false); }
  }, [api, performOpen, settingsRef, t]);

  const refreshAll = useCallback(async (silent = false) => {
    if (!settingsRef.current) return;
    if (refreshLock.current) { refreshQueued.current = true; return; }
    refreshLock.current = true;
    if (!silent) setRefreshing(true);
    const id = selectedRef.current;
    try {
      const [library, state, document] = await Promise.all([
        api('list'), api('tasks'), id && !opening.current ? api('get', { paperId: id }) : null,
      ]);
      if (!mounted.current) return;
      setPapers(library.papers.filter(item => !deletedIds.current.has(item.id)));
      acceptTasks(state.tasks);
      if (document && selectedRef.current === id) { acceptPaper(document); setPaperError(''); }
      setPollError(false);
    } catch (error) {
      if (mounted.current && error?.name !== 'AbortError') {
        setPollError(true);
        if (!silent) notify('error', errorText(error, t));
      }
    } finally {
      refreshLock.current = false;
      if (mounted.current) {
        setRefreshing(false);
        if (refreshQueued.current) {
          refreshQueued.current = false;
          void refreshRef.current?.(true);
        }
      }
    }
  }, [api, acceptPaper, acceptTasks, notify, settingsRef, t]);
  refreshRef.current = refreshAll;

  useEffect(() => {
    mounted.current = true;
    void bootstrap();
    return () => {
      mounted.current = false;
      openingSequence.current += 1;
      bootstrapSequence.current += 1;
      clearTimeout(noticeTimer.current);
      if (fileReaderRef.current?.readyState === FileReader.LOADING) fileReaderRef.current.abort();
      // Host-owned tasks deliberately continue. Only our network polling,
      // canvases, timers, listeners, and local resources are disposed here.
    };
  }, [bootstrap]);

  const hasActiveTasks = tasks.some(isTaskActive);
  useEffect(() => {
    if (!hasActiveTasks && watchUntil <= Date.now()) return undefined;
    let alive = true;
    let timer;
    const tick = async () => {
      let failed = false;
      if (!document.hidden) {
        try {
          const result = await api('tasks');
          if (!alive) return;
          acceptTasks(result.tasks); setPollError(false);
        } catch (error) {
          if (!alive) return;
          if (error?.name !== 'AbortError') { failed = true; setPollError(true); }
        }
      }
      if (!alive) return;
      setAutoPending(previous => {
        const entries = Object.entries(previous).filter(([, until]) => until > Date.now());
        return entries.length === Object.keys(previous).length ? previous : Object.fromEntries(entries);
      });
      if (tasksRef.current.some(isTaskActive) || Date.now() < watchUntilRef.current) {
        timer = setTimeout(tick, failed || document.hidden ? 5000 : 1400);
      }
    };
    timer = setTimeout(tick, 500);
    return () => { alive = false; clearTimeout(timer); };
  }, [api, acceptTasks, hasActiveTasks, watchUntil]);

  useEffect(() => {
    let last = 0;
    const refresh = () => {
      if (document.hidden || Date.now() - last < 800) return;
      last = Date.now();
      void refreshRef.current?.(true);
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const onNotesHandle = useCallback((handle, oldHandle) => {
    if (handle || notesHandle.current === oldHandle) notesHandle.current = handle;
  }, []);

  const importPaper = async ({ file, path }) => {
    if (importLock.current) return;
    importLock.current = true; setImporting(true);
    try {
      let args;
      if (file) {
        if (file.size > MAX_UPLOAD_BYTES) throw new Error(t('fileTooLarge'));
        if (!/\.pdf$/iu.test(file.name) && file.type !== 'application/pdf') throw new Error(t('invalidFile'));
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          fileReaderRef.current = reader;
          reader.onerror = () => reject(new Error(t('fileReadError')));
          reader.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
          reader.onload = () => {
            const content = String(reader.result || '');
            const comma = content.indexOf(',');
            if (comma < 0) reject(new Error(t('fileReadError')));
            else resolve(content.slice(comma + 1));
          };
          reader.readAsDataURL(file);
        });
        args = { fileName: file.name, base64 };
      } else args = { path };
      const result = await api('import', args);
      if (!mounted.current) return;
      deletedIds.current.delete(result.paper.id);
      acceptPaper(result.paper);
      if (settingsRef.current?.autoSummary && settingsRef.current.analysisModel && result.paper.hasText && !result.duplicate) {
        scheduleAuto(result.paper.id);
      }
      notify('success', t(result.duplicate ? 'importDuplicate' : 'importSuccess'));
      await openPaper(result.paper.id, result.paper);
    } catch (error) {
      if (mounted.current && error?.name !== 'AbortError') notify('error', errorText(error, t));
    } finally {
      importLock.current = false; fileReaderRef.current = null;
      if (mounted.current) setImporting(false);
    }
  };

  const startTask = async args => {
    try {
      const task = await api('start', args);
      if (!mounted.current) return false;
      acceptTasks([task], false); watchTasks();
      notify('success', t('taskStarted'));
      // The server may have added the user question to conversation already.
      void refreshAll(true);
      return true;
    } catch (error) {
      if (mounted.current && error?.name !== 'AbortError') {
        notify('error', errorText(error, t));
        watchTasks(); void refreshAll(true);
      }
      return false;
    }
  };

  const cancelTask = async taskId => {
    if (cancelRequests.current.has(taskId)) return;
    cancelRequests.current.add(taskId); setCancelling(new Set(cancelRequests.current));
    try {
      const result = await api('cancel', { taskId });
      if (mounted.current) { acceptTasks([result], false); notify('info', t('taskCancelledNotice')); }
    } catch (error) { if (mounted.current && error?.name !== 'AbortError') notify('error', errorText(error, t)); }
    finally {
      cancelRequests.current.delete(taskId);
      if (mounted.current) setCancelling(new Set(cancelRequests.current));
    }
  };

  const exportPaper = async () => {
    if (!paper || operationLock.current) return;
    operationLock.current = true; setOperation('export');
    const id = paper.id;
    try {
      const saved = await notesHandle.current?.flush();
      if (saved === false || notesHandle.current?.getDraft().dirty) {
        notesHandle.current?.show(); notify('warning', t('saveBeforeAction')); return;
      }
      const result = await api('export', { paperId: id });
      if (mounted.current) { download(result.fileName, result.markdown); notify('success', t('exportSuccess')); }
    } catch (error) { if (mounted.current && error?.name !== 'AbortError') notify('error', errorText(error, t)); }
    finally { operationLock.current = false; if (mounted.current) setOperation(''); }
  };

  const deletePaper = async () => {
    if (!dialog || operationLock.current) return;
    const id = dialog.paperId;
    operationLock.current = true; setOperation('delete'); setDialogError('');
    try {
      await api('delete', { paperId: id });
      if (!mounted.current) return;
      deletedIds.current.add(id);
      if (selectedRef.current === id) notesHandle.current?.forget();
      // forget() retires only this editor's copies; other windows keep their recovery data.
      const remaining = papersRef.current.filter(item => item.id !== id);
      setPapers(remaining);
      acceptTasks(tasksRef.current.filter(item => item.paperId !== id));
      setDialog(null); notify('success', t('deleted'));
      if (selectedRef.current === id) {
        selectedRef.current = null; setSelectedId(null); paperRef.current = null; setPaper(null);
        if (remaining[0]) await performOpen(remaining[0].id);
      }
    } catch (error) { if (mounted.current && error?.name !== 'AbortError') setDialogError(errorText(error, t)); }
    finally { operationLock.current = false; if (mounted.current) setOperation(''); }
  };

  const renamePaper = async event => {
    event.preventDefault();
    if (!dialog || !renameTitle.trim() || operationLock.current) return;
    operationLock.current = true; setOperation('rename'); setDialogError('');
    try {
      const result = await api('rename', { paperId: dialog.paperId, title: renameTitle.trim() });
      if (mounted.current) { acceptPaper(result); setDialog(null); notify('success', t('renameSuccess')); }
    } catch (error) { if (mounted.current && error?.name !== 'AbortError') setDialogError(errorText(error, t)); }
    finally { operationLock.current = false; if (mounted.current) setOperation(''); }
  };

  const openSettings = () => { if (settings) { setDialogError(''); setDialog({ kind: 'settings' }); } };
  const downloadCurrentDraft = () => {
    const draft = notesHandle.current?.getDraft();
    if (draft && paperRef.current) download(`${paperRef.current.title}-${t('localDraftSuffix')}.md`, draft.text);
  };
  const activeTasks = tasks.filter(isTaskActive);
  const activePaperIds = new Set(activeTasks.map(task => task.paperId));

  return <div className="pr-workspace" ref={rootRef} onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!event.target.closest('dialog')) void notesHandle.current?.flush({ explicit: true });
    }
  }}>
    <style>{stylesheet}</style>
    <a ref={downloadRef} className="pr-download-anchor" hidden aria-hidden="true" tabIndex={-1} />
    <header className="pr-app-header">
      <div className="pr-app-brand"><span className="pr-brand-icon"><Glyph name="paper" size={24} /></span>
        <div><strong>{t('title')}</strong><span>{t('subtitle')}</span></div></div>
      <div className="pr-app-actions">
        {!!activeTasks.length && <span className="pr-background-count" role="status">{t('activeTasks', { count: activeTasks.length })}</span>}
        <IconButton label={t('toggleLibrary')} icon="library" aria-expanded={libraryOpen} aria-controls={libraryId}
          onClick={() => setLibraryOpen(value => !value)} />
        <IconButton label={t('refresh')} icon="refresh" onClick={() => void refreshAll()} disabled={loading || refreshing} busy={refreshing} />
        <Button icon="settings" onClick={openSettings} disabled={!settings}>{t('settings')}</Button>
      </div>
    </header>
    {notice && <Notice kind={notice.kind} t={t} onClose={dismissNotice} className="pr-global-notice">{notice.text}</Notice>}
    {modelError && <Notice kind="warning" t={t} className="pr-global-notice">
      {t('modelCatalogWarning')} <Button icon="settings" onClick={openSettings}>{t('settings')}</Button>
    </Notice>}
    {pollError && <Notice kind="warning" t={t} className="pr-global-notice">
      {t('pollingError')} <Button onClick={() => void refreshAll()} disabled={refreshing}>{t('refresh')}</Button>
    </Notice>}
    {loading && !settings ? <div className="pr-loading-screen" role="status"><span className="pr-spinner" />{t('loading')}</div>
      : loadError ? <EmptyState icon="alert" title={t('loadFailed')}><p>{loadError}</p>
        <Button onClick={() => void bootstrap()} icon="refresh">{t('retry')}</Button></EmptyState>
        : settings && <>
          {paper && <div className="pr-paper-heading">
            <div className="pr-paper-title"><h1 title={paper.title}>{paper.title}</h1>
              <div><span>{paper.fileName}</span><span>{t('pages', { count: paper.pageCount })}</span><span>{t('sourceSnapshot')}</span></div></div>
            <div className="pr-actions pr-paper-actions">
              <IconButton label={t('rename')} icon="edit" onClick={() => {
                setRenameTitle(paper.title); setDialogError(''); setDialog({ kind: 'rename', paperId: paper.id });
              }} disabled={!!operation} />
              <Button icon="download" onClick={exportPaper} disabled={!!operation} busy={operation === 'export'}>{t('export')}</Button>
              <IconButton label={t('delete')} icon="trash" tone="danger" disabled={!!operation} onClick={() => {
                setDialogError(''); setDialog({ kind: 'delete', paperId: paper.id, title: paper.title });
              }} />
            </div>
          </div>}
          <div className="pr-layout" data-library={libraryOpen ? 'true' : 'false'}>
            <Library papers={papers} selectedId={selectedId} activePaperIds={activePaperIds} importing={importing}
              hidden={!libraryOpen} fileRef={fileInputRef} libraryId={libraryId} onOpen={openPaper} onImport={importPaper} t={t} language={language} />
            {paper ? <PaperDesk key={paper.id} paper={paper} settings={settings} models={models}
              tasks={tasks.filter(task => task.paperId === paper.id)} autoPending={!!autoPending[paper.id]}
              api={api} onPaper={acceptPaper} onScheduled={scheduleAuto} onStartTask={startTask}
              onCancel={cancelTask} cancelling={cancelling} onSettings={openSettings} onNotesHandle={onNotesHandle}
              notify={notify} download={download} t={t} language={language} rootRef={rootRef} />
              : <div className="pr-start-area">
                {paperLoading ? <div className="pr-loading-screen" role="status"><span className="pr-spinner" />{t('loading')}</div>
                  : paperError ? <EmptyState compact icon="alert" title={t('loadFailed')}><p>{paperError}</p>
                    <Button icon="refresh" onClick={() => void performOpen(selectedId)}>{t('retry')}</Button></EmptyState>
                    : <div className="pr-welcome">
                      <div className="pr-welcome-mark"><Glyph name="paper" size={48} /></div>
                      <h1>{t('welcomeTitle')}</h1><p className="pr-welcome-lead">{t('welcomeText')}</p>
                      <div className="pr-welcome-actions"><Button tone="primary" icon="upload" disabled={importing}
                        onClick={() => fileInputRef.current?.click()}>{t('chooseFile')}</Button>
                        <Button icon="settings" onClick={openSettings}>{t('configureModels')}</Button></div>
                      <div className="pr-welcome-steps">
                        <article><Glyph name="upload" /><h3>{t('welcomeImportTitle')}</h3><p>{t('welcomeImportText')}</p></article>
                        <article><Glyph name="settings" /><h3>{t('welcomeModelsTitle')}</h3><p>{t('welcomeModelsText')}</p></article>
                        <article><Glyph name="notes" /><h3>{t('welcomeReadTitle')}</h3><p>{t('welcomeReadText')}</p></article>
                      </div>
                      <p className="pr-welcome-privacy">{t('localFirst')}</p>
                    </div>}
              </div>}
          </div>
        </>}
    {dialog?.kind === 'settings' && <SettingsDialog settings={settings} models={models} modelError={modelError} api={api}
      onModels={(catalog, warning) => { setModels(catalog); setModelError(warning); }}
      onSaved={value => { setSettings(value); settingsRef.current = value; setDialog(null); notify('success', t('settingsSaved')); watchTasks(); }}
      onClose={() => setDialog(null)} t={t} rootRef={rootRef} />}
    {dialog?.kind === 'delete' && <Dialog title={t('deleteTitle')} description={t('deleteDescription', { title: dialog.title })}
      onClose={() => setDialog(null)} busy={operation === 'delete'} t={t} rootRef={rootRef} alert>
      {notesHandle.current?.getDraft().dirty && <Notice kind="warning" t={t}>
        <p>{t('deleteDraftWarning')}</p><Button icon="download" onClick={downloadCurrentDraft}>{t('draftDownload')}</Button>
      </Notice>}
      {dialogError && <Notice kind="error" t={t}>{dialogError}</Notice>}
      <footer className="pr-dialog-actions"><Button onClick={() => setDialog(null)} disabled={!!operation} data-autofocus>{t('cancel')}</Button>
        <Button tone="danger" icon="trash" onClick={deletePaper} disabled={!!operation} busy={operation === 'delete'}>{t('deleteConfirm')}</Button></footer>
    </Dialog>}
    {dialog?.kind === 'rename' && <Dialog title={t('rename')} onClose={() => setDialog(null)} busy={operation === 'rename'} t={t} rootRef={rootRef}>
      <form onSubmit={renamePaper}><label className="pr-field"><span>{t('paperTitle')}</span>
        <input value={renameTitle} onChange={event => setRenameTitle(event.target.value)} required data-autofocus disabled={!!operation} /></label>
        {dialogError && <Notice kind="error" t={t}>{dialogError}</Notice>}
        <footer className="pr-dialog-actions"><Button onClick={() => setDialog(null)} disabled={!!operation}>{t('cancel')}</Button>
          <Button type="submit" tone="primary" disabled={!!operation || !renameTitle.trim()} busy={operation === 'rename'}>{t('save')}</Button></footer>
      </form>
    </Dialog>}
    {dialog?.kind === 'switch' && <Dialog title={t('unsavedSwitchTitle')} description={t('unsavedSwitchDescription')}
      onClose={() => { setDialog(null); notesHandle.current?.show(); }} t={t} rootRef={rootRef} alert>
      <footer className="pr-dialog-actions"><Button icon="download" onClick={downloadCurrentDraft}>{t('draftDownload')}</Button>
        <Button onClick={() => { setDialog(null); notesHandle.current?.show(); }} data-autofocus>{t('returnToNotes')}</Button>
        <Button onClick={() => { const next = dialog; setDialog(null); void performOpen(next.paperId, next.supplied); }}>{t('keepDraftSwitch')}</Button></footer>
    </Dialog>}
  </div>;
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register('paper-reader', 'zh', locale.zh));
  ctx.effect(() => ctx.locale.register('paper-reader', 'en', locale.en));
  const t = ctx.locale.bind('paper-reader');
  ctx.effect(() => {
    const previous = pdfjs.GlobalWorkerOptions.workerSrc;
    const worker = `${API_ROOT}/assets/pdf.worker.min.mjs`;
    pdfjs.GlobalWorkerOptions.workerSrc = worker;
    return () => {
      if (pdfjs.GlobalWorkerOptions.workerSrc === worker) pdfjs.GlobalWorkerOptions.workerSrc = previous;
    };
  });
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'paper-reader', order: 20, label: () => t('title'),
  }, SidebarIcon));
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'paper-reader' },
    () => <Workspace ctx={ctx} t={t} />));
}
