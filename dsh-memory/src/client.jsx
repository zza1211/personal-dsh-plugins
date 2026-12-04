import React from 'react';
import css from './styles.css';
import { en, zh } from './locale.js';

const NS = 'dsh-memory';
const PAGE_SIZE = 25;
const UI = React.createContext(null);
const useUI = () => React.useContext(UI);
const activeJob = job => job?.status === 'queued' || job?.status === 'running';
const activeJobs = value => (value?.items || []).some(activeJob);
const routeKey = route => route ? JSON.stringify([route.provider, route.model ?? route.id]) : '';
const positiveInteger = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const validIdle = value => positiveInteger(value) && Number(value) <= 10080;

// Proposal payloads from older Hosts only contain sourceIds. Newer Hosts may
// expose evidence/sourceDetails with quote and provenance fields. Normalize both
// shapes without inventing missing evidence: the UI explicitly marks gaps.
function proposalEvidence(proposal) {
  const raw = Array.isArray(proposal?.evidence) ? proposal.evidence
    : Array.isArray(proposal?.sourceDetails) ? proposal.sourceDetails
      : Array.isArray(proposal?.sources) ? proposal.sources : null;
  const values = raw?.length ? raw : (Array.isArray(proposal?.sourceIds) ? proposal.sourceIds : []);
  return values.map((entry, index) => {
    if (typeof entry === 'string') return { id: entry, key: `${entry}:${index}` };
    const source = entry?.source && typeof entry.source === 'object' ? entry.source : entry;
    return {
      id: entry?.sourceId ?? source?.id ?? null,
      quote: entry?.quote ?? entry?.excerpt ?? source?.excerpt ?? null,
      role: entry?.role ?? source?.role ?? null,
      projectId: entry?.projectId ?? source?.projectId ?? null,
      sessionId: entry?.sessionId ?? source?.sessionId ?? null,
      path: entry?.path ?? source?.path ?? null,
      seq: entry?.seq ?? source?.seq ?? null,
      key: `${entry?.sourceId ?? source?.id ?? 'evidence'}:${index}`,
    };
  });
}

function sourceRoleLabel(t, role) {
  if (!role) return t('source.roleUnknown');
  const key = `source.role.${role}`;
  const translated = t(key);
  return translated === key ? role : translated;
}

function EvidenceList({ entries, review = false }) {
  const { t } = useUI();
  const values = Array.isArray(entries) ? entries : [];
  return <div className="dm-stack dm-gap-sm">
    <h3>{t(review ? 'review.evidence' : 'detail.evidenceSources', { count: values.length })}</h3>
    {values.length ? <ul>{values.map((entry, index) => <li key={entry.key || `${entry.id || 'evidence'}:${index}`} className="dm-stack dm-gap-sm">
      <div className="dm-badges">
        <Badge>{sourceRoleLabel(t, entry.role)}</Badge>
        {entry.id && <span className="dm-code dm-small">{entry.id}</span>}
      </div>
      <p className="dm-small"><span className="dm-muted">{t('source.project')}: </span><span className="dm-code">{entry.projectId || t('source.projectUnknown')}</span></p>
      {entry.sessionId ? <p className="dm-small"><span className="dm-muted">{t('source.session')}: </span><SessionLink sessionId={entry.sessionId} /></p>
        : <p className="dm-small"><span className="dm-muted">{t('source.session')}: </span>{t('source.sessionUnknown')}</p>}
      {entry.path ? <p className="dm-code dm-small">{entry.path}</p> : <p className="dm-small"><span className="dm-muted">{t('source.path')}: </span>{t('source.pathUnknown')}</p>}
      {entry.seq != null && <p className="dm-muted dm-small">{t('source.sequence', { seq: entry.seq })}</p>}
      {entry.quote ? <blockquote className="dm-prewrap dm-evidence-quote">{entry.quote}</blockquote>
        : <p className="dm-warning dm-small">{t(review ? 'review.evidenceQuoteMissing' : 'detail.evidenceQuoteMissing')}</p>}
    </li>)}</ul> : <p className="dm-warning dm-small">{t(review ? 'review.evidenceMissing' : 'detail.evidenceMissing')}</p>}
  </div>;
}

function clientError(code, message = '') {
  return Object.assign(new Error(message), { code });
}

// No read path starts a model request. Mutations are only called from explicit
// user actions; failed mutations are never automatically retried by the Client.
async function rpc(action, args = {}, signal) {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 30000);
  try {
    const response = await fetch('/api/dsh-memory/rpc', {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Memory': '1' },
      body: JSON.stringify({ action, ...args }),
      signal: controller.signal,
    });
    let result;
    try {
      result = await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      throw clientError('INVALID_RESPONSE', `HTTP ${response.status}`);
    }
    if (result?.ok === false) {
      throw clientError(result.error?.code || 'HOST_ERROR', result.error?.message || '');
    }
    if (!response.ok || result?.ok !== true || !Object.prototype.hasOwnProperty.call(result, 'value')) {
      throw clientError('INVALID_RESPONSE', `HTTP ${response.status}`);
    }
    return result.value;
  } catch (error) {
    if (timedOut) throw clientError('TIMEOUT');
    if (error.name === 'AbortError' || error.code) throw error;
    throw clientError('NETWORK', error.message || '');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// Every resource has its own lifetime, argument identity, abort controller, and
// non-overlapping poll timer. Changing scope never displays an old scope's data.
function useResource(action, args = {}, refresh = 0, { enabled = true, poll = null } = {}) {
  const argsKey = JSON.stringify(args);
  const key = `${action}:${argsKey}`;
  const [state, setState] = React.useState({ key: null, data: null, error: null, loading: false });
  React.useEffect(() => {
    if (!enabled) return undefined;
    let disposed = false;
    let timer;
    const controller = new AbortController();
    setState(previous => ({ key, data: previous.key === key ? previous.data : null, loading: true, error: null }));
    async function load() {
      try {
        const data = await rpc(action, JSON.parse(argsKey), controller.signal);
        if (disposed || controller.signal.aborted) return;
        setState({ key, data, loading: false, error: null });
        if (poll && poll(data)) timer = setTimeout(load, 2500);
      } catch (error) {
        if (disposed || controller.signal.aborted) return;
        setState(previous => ({ key, data: previous.key === key ? previous.data : null, loading: false, error }));
        // Errors stop polling. The visible Retry loading button restarts it.
      }
    }
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [action, argsKey, key, refresh, enabled, poll]);
  const current = enabled && state.key === key;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: enabled && (!current || state.loading),
  };
}

// A synchronous ref closes the double-click gap before React paints disabled.
// Non-abortable native picker completions are also ignored after unmount.
function useOperation() {
  const [state, setState] = React.useState(null);
  const live = React.useRef(false);
  const active = React.useRef(null);
  React.useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      active.current?.abort();
      active.current = null;
    };
  }, []);
  const run = React.useCallback(async (work, { pending = 'common.working', success, done } = {}) => {
    if (active.current || !live.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ pending });
    try {
      const value = await work(controller.signal);
      if (!live.current || controller.signal.aborted || active.current !== controller) return;
      setState(success ? { success: typeof success === 'function' ? success(value) : success } : null);
      done?.(value);
    } catch (error) {
      if (!live.current || controller.signal.aborted || active.current !== controller) return;
      setState({ error });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, []);
  const clear = React.useCallback(() => {
    if (!active.current) setState(null);
  }, []);
  return { state, busy: Boolean(state?.pending), run, clear };
}

// Dirty drafts are not overwritten by background reads or silently abandoned
// by navigation within this panel. No global beforeunload handler is installed.
function useDraftGuard(dirty, discard) {
  const { registerDraft } = useUI();
  const id = React.useId();
  const latest = React.useRef(discard);
  latest.current = discard;
  React.useEffect(() => {
    registerDraft(id, dirty, () => latest.current?.());
    return () => registerDraft(id, false);
  }, [id, dirty, registerDraft]);
  return () => registerDraft(id, false);
}

function useJobCompletion(jobs) {
  const { changed } = useUI();
  const previous = React.useRef(new Map());
  React.useEffect(() => {
    if (!jobs) return;
    let completed = false;
    for (const job of jobs) {
      if (previous.current.get(job.id) && !activeJob(job)) completed = true;
      previous.current.set(job.id, activeJob(job));
    }
    if (completed) changed();
  }, [jobs, changed]);
}

function ErrorMessage({ error }) {
  const { t } = useUI();
  if (!error) return null;
  const code = String(error.code || 'CLIENT_ERROR');
  const hint = code === 'TIMEOUT' ? 'common.timeout'
    : ['NETWORK', 'INVALID_RESPONSE'].includes(code) ? 'common.transportError'
      : /revision|stale|conflict/i.test(code) ? 'common.stale' : null;
  return <div className="dm-message dm-error" role="alert">
    <p>{t('common.error')} {hint && t(hint)}</p>
    <p className="dm-small">{t('common.errorCode', { code })}</p>
    {error.message && <p className="dm-prewrap">{String(error.message)}</p>}
  </div>;
}

function Feedback({ state }) {
  const { t } = useUI();
  if (!state) return null;
  if (state.error) return <ErrorMessage error={state.error} />;
  return <p className={`dm-message ${state.success ? 'dm-success' : 'dm-muted'}`} role="status" aria-live="polite">
    {t(state.pending || state.success, state.params)}
  </p>;
}

function ResourceFeedback({ resource, onRetry }) {
  const { t } = useUI();
  return <>
    {resource.loading && <p className="dm-muted" role="status">{t('common.loading')}</p>}
    {resource.error && <div className="dm-stack dm-gap-sm">
      <ErrorMessage error={resource.error} />
      <div><button type="button" className="dm-button" onClick={onRetry} disabled={resource.loading}>{t('common.retryLoad')}</button></div>
    </div>}
  </>;
}

function ConfirmSection({ title, children, confirmLabel, danger = false, busy = false, disabled = false, onConfirm, onCancel }) {
  const { t } = useUI();
  const id = React.useId();
  const heading = React.useRef(null);
  const section = React.useRef(null);
  const restoreTo = React.useRef(null);
  React.useEffect(() => {
    restoreTo.current = document.activeElement;
    heading.current?.focus();
    return () => {
      const focused = document.activeElement;
      if ((!focused || focused === document.body || section.current?.contains(focused)) && restoreTo.current?.isConnected) {
        restoreTo.current.focus?.();
      }
    };
  }, []);
  return <section className={`dm-confirm ${danger ? 'dm-confirm-danger' : ''}`} aria-labelledby={id} ref={section}
    onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); onCancel(); } }}>
    <h3 id={id} ref={heading} tabIndex={-1}>{t(title)}</h3>
    {children}
    <div className="dm-actions">
      <button type="button" className={`dm-button ${danger ? 'dm-danger' : 'dm-primary'}`} disabled={busy || disabled} onClick={onConfirm}>
        {t(busy ? 'common.working' : confirmLabel || 'common.confirm')}
      </button>
      <button type="button" className="dm-button" disabled={busy} onClick={onCancel}>{t('common.cancel')}</button>
    </div>
  </section>;
}

function ProjectSelect({ value, onChange, label = 'scope.projectLabel', disabled = false, projects: supplied }) {
  const { t, projects } = useUI();
  return <label className="dm-field dm-project-select">
    <span>{t(label)}</span>
    <select value={value || ''} disabled={disabled} onChange={event => onChange(event.target.value)}>
      <option value="">{t('scope.choose')}</option>
      {(supplied || projects).map(project => <option key={project.id} value={project.id}>{project.name} — {project.root}</option>)}
    </select>
  </label>;
}

function ScopeName({ scope, projectId }) {
  const { t, projects } = useUI();
  if (scope === 'global' || !projectId) return <span>{t('scope.global')}</span>;
  const project = projects.find(item => item.id === projectId);
  return <span title={project?.root}>{project?.name || t('scope.unknownProject', { id: projectId })}</span>;
}

function ScopeFilter({ scope, projectId, onScope, onProject }) {
  const { t, projects } = useUI();
  return <div className="dm-filters">
    <label className="dm-field"><span>{t('scope.label')}</span>
      <select value={scope} onChange={event => onScope(event.target.value)}>
        {['all', 'global', 'project'].map(value => <option key={value} value={value}>{t(`scope.${value}`)}</option>)}
      </select>
    </label>
    {scope === 'project' && <ProjectSelect value={projectId} onChange={onProject} />}
    {scope === 'project' && !projects.length && <p className="dm-muted">{t('scope.noProjects')}</p>}
  </div>;
}

function Badge({ children, tone }) {
  return <span className="dm-badge" data-tone={tone || undefined}>{children}</span>;
}

function MemoryBadges({ memory }) {
  const { t } = useUI();
  return <div className="dm-badges">
    <Badge><ScopeName scope={memory.scope} projectId={memory.projectId} /></Badge>
    <Badge>{t(`kind.${memory.kind}`)}</Badge>
    <Badge tone={memory.status === 'active' ? 'success' : 'muted'}>{t(`status.${memory.status}`)}</Badge>
    {memory.locked && <Badge>{t('memory.locked')}</Badge>}
  </div>;
}

function Metadata({ entries }) {
  return <dl className="dm-meta">{entries.map(([label, value], index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

function Empty({ title, help, children }) {
  const { t } = useUI();
  return <div className="dm-empty"><p>{t(title)}</p>{help && <p className="dm-muted">{t(help)}</p>}{children}</div>;
}

function SessionLink({ sessionId }) {
  const { ctx, t, navigate } = useUI();
  const op = useOperation();
  const available = typeof ctx.get('uiWorkspace')?.openSession === 'function';
  return <div className="dm-session-link">
    <span className="dm-code">{sessionId}</span>
    <button type="button" className="dm-text-button" disabled={!available || op.busy}
      title={!available ? t('source.sessionUnavailable') : undefined}
      onClick={() => navigate(() => op.run(async () => {
        const workspace = ctx.get('uiWorkspace');
        if (!workspace?.openSession) throw clientError('SERVICE_UNAVAILABLE', t('source.sessionUnavailable'));
        workspace.openSession(sessionId);
      }, { success: 'source.sessionOpened' }))}>{t('source.openSession')}</button>
    <Feedback state={op.state} />
  </div>;
}

function ModelDisclosure({ settings: supplied, text = 'init.disclosure' }) {
  const { settings, status, t } = useUI();
  const selected = supplied || settings;
  return <div className="dm-disclosure">
    <p>{t(text)}</p>
    <p className="dm-small">
      {selected.summaryModel
        ? t('settings.modelCurrent', selected.summaryModel)
        : t('settings.defaultModel')}
      {!selected.summaryModel && status.summaryModel && <><br />{t('settings.modelCurrent', status.summaryModel)}</>}
    </p>
  </div>;
}

function MemoryPanel({ ctx }) {
  const subscribe = React.useCallback(listener => ctx.locale.subscribe(listener), [ctx]);
  const snapshot = React.useCallback(() => ctx.locale.getSnapshot(), [ctx]);
  const locale = React.useSyncExternalStore(subscribe, snapshot, snapshot);
  const t = React.useMemo(() => ctx.locale.bind(NS), [ctx]);
  const [revision, setRevision] = React.useState(0);
  const [tab, setTab] = React.useState('memories');
  const [scope, setScope] = React.useState('all');
  const [projectId, setProjectId] = React.useState('');
  const [view, setView] = React.useState(null);
  const heading = React.useRef(null);
  const panel = React.useRef(null);
  React.useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    if (panel.current) panel.current.scrollTop = 0;
  }, [tab, view?.type, view?.id]);
  const [jobFilter, setJobFilter] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const drafts = React.useRef(new Map());
  const [navigation, setNavigation] = React.useState(null);
  const registerDraft = React.useCallback((id, dirty, discard) => {
    if (dirty) drafts.current.set(id, discard); else drafts.current.delete(id);
  }, []);
  const navigate = React.useCallback(perform => {
    if (drafts.current.size) setNavigation(() => perform); else perform();
  }, []);
  const resource = useResource('bootstrap', {}, revision);
  const data = resource.data;
  const reload = React.useCallback(() => setRevision(value => value + 1), []);
  const changed = React.useCallback((key, params) => {
    if (key) setNotice({ success: key, params });
    reload();
  }, [reload]);
  const openMemory = id => navigate(() => setView({ type: 'detail', id }));
  const reviewJob = job => navigate(() => {
    setView(null);
    setTab('pending');
    setScope(job.projectId ? 'project' : 'all');
    if (job.projectId) setProjectId(job.projectId);
    setJobFilter(job.id);
  });
  const formatNumber = value => new Intl.NumberFormat(locale.active).format(Number(value) || 0);
  const date = value => {
    if (value == null) return t('common.never');
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? t('common.unavailable') : parsed.toLocaleString(locale.active);
  };
  const environment = { ctx, t, locale: locale.active, date, number: formatNumber,
    projects: data?.projects || [], models: data?.models || [], settings: data?.settings, status: data?.status,
    revision, changed, openMemory, reviewJob, navigate, registerDraft };
  const needsProject = scope === 'project' && !projectId;
  return <UI.Provider value={environment}>
    <section className="dsh-memory" aria-label={t('title')} ref={panel}>
      <style>{css}</style>
      <div className="dm-page">
        <header className="dm-header">
          <div><h1 tabIndex={-1} ref={heading}>{t('title')}</h1><p className="dm-muted">{t('subtitle')}</p></div>
          <div className="dm-actions">
            <button type="button" className="dm-button" disabled={resource.loading} onClick={reload}>{t(resource.loading ? 'common.loading' : 'common.refresh')}</button>
            {data && !view && <>
              <button type="button" className="dm-button" onClick={() => navigate(() => { setNotice(null); setView({ type: 'initialize' }); })}>{t('init.title')}</button>
              <button type="button" className="dm-button dm-primary" onClick={() => navigate(() => { setNotice(null); setView({ type: 'create' }); })}>{t('memory.new')}</button>
            </>}
          </div>
        </header>
        {data && <>
          <div className="dm-stats" title={t('stats.usageHelp')}>
            <span>{t('stats.active', { count: formatNumber(data.status.stats.active) })}</span>
            <span>{t('stats.pending', { count: formatNumber(data.status.stats.pending) })}</span>
            <span>{t('stats.usage', { count: formatNumber(data.status.stats.usage) })}</span>
          </div>
          <p className="dm-muted dm-small">{t('stats.usageHelp')}</p>
        </>}
        <ResourceFeedback resource={resource} onRetry={reload} />
        <Feedback state={notice} />
        {navigation && <ConfirmSection title="common.discardTitle" confirmLabel="common.discard" onCancel={() => setNavigation(null)} onConfirm={() => {
          const perform = navigation;
          for (const discard of drafts.current.values()) discard?.();
          drafts.current.clear();
          setNavigation(null);
          perform();
        }}><p>{t('common.discardText')}</p></ConfirmSection>}
        {data?.status.warnings?.length > 0 && <details className="dm-disclosure"><summary>{t('common.warnings')}</summary>
          <ul>{data.status.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>
        </details>}
        {data && (view ? <>
          {view.type === 'detail' && <MemoryDetail key={view.id} id={view.id} onBack={() => setView(null)} />}
          {view.type === 'create' && <CreateMemory initialScope={scope} initialProjectId={projectId} onBack={() => setView(null)} />}
          {view.type === 'initialize' && <InitializeProject initialProjectId={scope === 'project' ? projectId : ''} onBack={() => setView(null)} />}
        </> : <>
          <nav className="dm-tabs" aria-label={t('nav.label')}>
            {['memories', 'pending', 'jobs', 'settings'].map(value => <button type="button" key={value}
              aria-current={tab === value ? 'page' : undefined} onClick={() => { if (tab !== value) navigate(() => { setTab(value); setNotice(null); }); }}>
              {t(`nav.${value}`)}
            </button>)}
          </nav>
          {tab !== 'settings' && <ScopeFilter scope={scope} projectId={projectId} onScope={value => { setScope(value); setJobFilter(null); }}
            onProject={value => { setProjectId(value); setJobFilter(null); }} />}
          {tab !== 'settings' && needsProject ? <Empty title="scope.chooseHelp" /> : <>
            {tab === 'memories' && <Memories key={`${scope}:${projectId}`} scope={scope} projectId={projectId} />}
            {tab === 'pending' && <Proposals key={`${scope}:${projectId}:${jobFilter || ''}`} scope={scope} projectId={projectId}
              jobId={jobFilter} onClearJob={() => setJobFilter(null)} />}
            {tab === 'jobs' && <Jobs key={`${scope}:${projectId}`} scope={scope} projectId={projectId} />}
            {tab === 'settings' && <Settings selectedProjectId={projectId} onProject={value => { if (value !== projectId) navigate(() => setProjectId(value)); }} />}
          </>}
        </>)}
      </div>
    </section>
  </UI.Provider>;
}

function MemoryList({ items }) {
  const { t, date, number, openMemory } = useUI();
  return <ul className="dm-memory-list">{items.map(memory => <li key={memory.id} className="dm-memory-row">
    <button type="button" className="dm-memory-open" onClick={() => openMemory(memory.id)}><span>{memory.content}</span></button>
    <MemoryBadges memory={memory} />
    <Metadata entries={[
      [t('memory.usage'), number(memory.usageCount)],
      [t('common.created'), date(memory.createdAt)],
      [t('common.updated'), date(memory.updatedAt)],
    ]} />
  </li>)}</ul>;
}

function Download({ value }) {
  const { t } = useUI();
  const [link, setLink] = React.useState(null);
  React.useEffect(() => {
    if (!value) { setLink(null); return undefined; }
    const url = URL.createObjectURL(new Blob([value.markdown], { type: 'text/markdown;charset=utf-8' }));
    setLink({ url, value });
    return () => URL.revokeObjectURL(url);
  }, [value]);
  return link?.value === value ? <a className="dm-download" href={link.url} download={value.fileName}>{t('memory.download', { name: value.fileName })}</a> : null;
}

function Memories({ scope, projectId }) {
  const { t, revision } = useUI();
  const [query, setQuery] = React.useState('');
  const [status, setStatus] = React.useState('active');
  const [offset, setOffset] = React.useState(0);
  const [retry, setRetry] = React.useState(0);
  const [exported, setExported] = React.useState(null);
  const op = useOperation();
  const args = { scope, ...(scope === 'project' ? { projectId } : {}), status, query, offset, limit: PAGE_SIZE };
  const resource = useResource('list', args, `${revision}:${retry}`);
  const data = resource.data;
  React.useEffect(() => {
    if (data && offset && offset >= data.total) setOffset(Math.max(0, Math.ceil(data.total / PAGE_SIZE) - 1) * PAGE_SIZE);
  }, [data, offset]);
  return <section className="dm-stack" aria-label={t('nav.memories')}>
    <div className="dm-filters">
      <label className="dm-field dm-grow"><span>{t('memory.search')}</span><input type="search" value={query}
        placeholder={t('memory.searchPlaceholder')} onChange={event => { setQuery(event.target.value); setOffset(0); }} /></label>
      <label className="dm-field"><span>{t('memory.statusFilter')}</span><select value={status}
        onChange={event => { setStatus(event.target.value); setOffset(0); }}>
        {['active', 'disabled', 'forgotten', 'superseded', 'all'].map(value => <option key={value} value={value}>{t(`status.${value}`)}</option>)}
      </select></label>
    </div>
    <ResourceFeedback resource={resource} onRetry={() => setRetry(value => value + 1)} />
    {data && <>
      <p className="dm-muted dm-small">{t('common.resultCount', { count: data.total })}</p>
      {data.items.length ? <MemoryList items={data.items} /> : <Empty title="memory.empty" help="memory.emptyHelp" />}
      {data.total > PAGE_SIZE && <div className="dm-pagination">
        <button type="button" className="dm-button" disabled={!offset || resource.loading} onClick={() => setOffset(value => Math.max(0, value - PAGE_SIZE))}>{t('common.previous')}</button>
        <span className="dm-muted">{t('common.page', { page: Math.floor(offset / PAGE_SIZE) + 1, pages: Math.ceil(data.total / PAGE_SIZE) })}</span>
        <button type="button" className="dm-button" disabled={offset + PAGE_SIZE >= data.total || resource.loading} onClick={() => setOffset(value => value + PAGE_SIZE)}>{t('common.next')}</button>
      </div>}
    </>}
    <div className="dm-section dm-stack dm-gap-sm">
      <div className="dm-actions"><button type="button" className="dm-button" disabled={op.busy} onClick={() => {
        setExported(null);
        void op.run(signal => rpc('export', { scope, ...(scope === 'project' ? { projectId } : {}) }, signal), {
          pending: 'memory.exporting', success: 'memory.exportReady', done: setExported,
        });
      }}>{t(op.busy ? 'memory.exporting' : 'memory.export')}</button><Download value={exported} /></div>
      <p className="dm-muted dm-small">{t('memory.exportHelp')}</p><Feedback state={op.state} />
    </div>
  </section>;
}

function MemoryFields({ draft, setDraft, disabled, readOnly = false }) {
  const { t } = useUI();
  return <>
    <label className="dm-field"><span>{t('memory.kind')}</span><select value={draft.kind} disabled={disabled || readOnly}
      onChange={event => setDraft(previous => ({ ...previous, kind: event.target.value }))}>
      {['fact', 'preference', 'convention', 'decision'].map(kind => <option key={kind} value={kind}>{t(`kind.${kind}`)}</option>)}
    </select></label>
    <label className="dm-field"><span>{t('memory.content')}</span><textarea rows={7} required value={draft.content} disabled={disabled} readOnly={readOnly}
      onChange={event => setDraft(previous => ({ ...previous, content: event.target.value }))} /></label>
    <label className="dm-field"><span>{t('memory.conditions')}</span><textarea rows={3} value={draft.conditions} disabled={disabled} readOnly={readOnly}
      placeholder={t('memory.conditionsPlaceholder')} onChange={event => setDraft(previous => ({ ...previous, conditions: event.target.value }))} /></label>
  </>;
}

function CreateMemory({ initialScope, initialProjectId, onBack }) {
  const { t, changed, openMemory } = useUI();
  const [scope, setScope] = React.useState(initialScope === 'project' ? 'project' : 'global');
  const [projectId, setProjectId] = React.useState(initialProjectId || '');
  const [draft, setDraft] = React.useState({ kind: 'fact', content: '', conditions: '' });
  const [discard, setDiscard] = React.useState(false);
  const op = useOperation();
  const clearDraft = useDraftGuard(Boolean(draft.content || draft.conditions), () => setDraft({ kind: 'fact', content: '', conditions: '' }));
  return <section className="dm-stack">
    <div className="dm-actions"><button type="button" className="dm-button" disabled={op.busy} onClick={() => {
      if (draft.content || draft.conditions) setDiscard(true); else onBack();
    }}>{t('common.back')}</button></div>
    <div><h2>{t('create.title')}</h2><p className="dm-muted">{t('create.help')}</p></div>
    {discard && <ConfirmSection title="common.discardTitle" confirmLabel="common.discard" onConfirm={onBack} onCancel={() => setDiscard(false)}>
      <p>{t('common.discardText')}</p>
    </ConfirmSection>}
    <form className="dm-stack" onSubmit={event => {
      event.preventDefault();
      if (!draft.content.trim() || (scope === 'project' && !projectId)) return;
      void op.run(signal => rpc('create', { ...draft, scope, ...(scope === 'project' ? { projectId } : {}) }, signal), {
        pending: 'common.saving', success: 'memory.created', done: memory => { clearDraft(); changed('memory.created'); openMemory(memory.id); },
      });
    }}>
      <div className="dm-filters"><label className="dm-field"><span>{t('scope.label')}</span><select value={scope} disabled={op.busy} onChange={event => setScope(event.target.value)}>
        {['global', 'project'].map(value => <option key={value} value={value}>{t(`scope.${value}`)}</option>)}
      </select></label>{scope === 'project' && <ProjectSelect value={projectId} onChange={setProjectId} disabled={op.busy} />}</div>
      <MemoryFields draft={draft} setDraft={setDraft} disabled={op.busy} />
      <div><button className="dm-button dm-primary" type="submit" disabled={op.busy || !draft.content.trim() || (scope === 'project' && !projectId)}>{t(op.busy ? 'common.saving' : 'create.submit')}</button></div>
    </form>
    <Feedback state={op.state} />
  </section>;
}

function MemoryDetail({ id, onBack }) {
  const { t, revision } = useUI();
  const [retry, setRetry] = React.useState(0);
  const resource = useResource('get', { id }, `${revision}:${retry}`);
  return <section className="dm-stack">
    {!resource.data && <div><button type="button" className="dm-button" onClick={onBack}>{t('common.back')}</button></div>}
    <ResourceFeedback resource={resource} onRetry={() => setRetry(value => value + 1)} />
    {resource.data && <MemoryEditor key={id} memory={resource.data} refreshing={resource.loading}
      onBack={onBack} onReload={() => setRetry(value => value + 1)} />}
  </section>;
}

function MemoryEditor({ memory: incoming, refreshing, onBack, onReload }) {
  const { t, date, number, changed } = useUI();
  const fields = value => ({ content: value.content, conditions: value.conditions || '', kind: value.kind });
  const [memory, setMemory] = React.useState(incoming);
  const [draft, setDraft] = React.useState(() => fields(incoming));
  const [confirmation, setConfirmation] = React.useState(null);
  const op = useOperation();
  const dirty = draft.content !== memory.content || draft.conditions !== (memory.conditions || '') || draft.kind !== memory.kind;
  const stale = incoming.revision > memory.revision;
  const clearDraft = useDraftGuard(dirty, () => setDraft(fields(memory)));
  React.useEffect(() => {
    // A refreshed record may update usage/evidence without a new revision.
    // New revisions never replace a dirty editor. The user must reload it.
    if (incoming.revision > memory.revision) setConfirmation(null);
    if (incoming.revision < memory.revision || (dirty && incoming.revision !== memory.revision)) return;
    setMemory(incoming);
    if (!dirty) setDraft(fields(incoming));
  }, [incoming]);
  const adopt = value => {
    setMemory(previous => ({ ...previous, ...value }));
    setDraft(fields(value));
    clearDraft();
    setConfirmation(null);
  };
  const reload = () => {
    const latest = incoming.revision >= memory.revision ? incoming : memory;
    setMemory(latest); setDraft(fields(latest)); setConfirmation(null); clearDraft(); op.clear(); onReload();
  };
  const writable = memory.status === 'active' || memory.status === 'disabled';
  const blocked = op.busy || refreshing;
  const update = (patch, success) => op.run(signal => rpc('update', { id: memory.id, expectedRevision: memory.revision, ...patch }, signal), {
    pending: 'common.saving', success, done: value => { adopt(value); changed(success); },
  });
  const finish = () => {
    if (confirmation === 'back') { onBack(); return; }
    if (confirmation === 'reload') { reload(); return; }
    const action = confirmation;
    void op.run(signal => rpc(action, { id: memory.id, expectedRevision: memory.revision }, signal), {
      success: action === 'forget' ? 'detail.forgotten' : 'detail.restored',
      done: value => { adopt(value); changed(action === 'forget' ? 'detail.forgotten' : 'detail.restored'); },
    });
  };
  return <div className="dm-stack">
    <div className="dm-actions">
      <button type="button" className="dm-button" disabled={op.busy} onClick={() => dirty ? setConfirmation('back') : onBack()}>{t('common.back')}</button>
      <button type="button" className="dm-button" disabled={blocked} onClick={() => dirty ? setConfirmation('reload') : reload()}>{t('detail.reload')}</button>
    </div>
    <div><h2>{t('detail.title')}</h2><p className="dm-code dm-muted">{memory.id} · {t('memory.revision', { revision: memory.revision })}</p></div>
    <MemoryBadges memory={memory} />
    <Metadata entries={[
      [t('memory.usage'), number(memory.usageCount)], [t('common.created'), date(memory.createdAt)],
      [t('common.updated'), date(memory.updatedAt)], [t('detail.lastUsed'), date(memory.lastUsedAt)],
      [t('detail.confirmed'), date(memory.lastConfirmedAt)],
    ]} />
    {stale && <p className="dm-message dm-warning" role="status">{t('common.stale')}</p>}
    <form className="dm-stack" onSubmit={event => { event.preventDefault(); if (writable && dirty && !stale && draft.content.trim()) void update(draft, 'memory.saved'); }}>
      <MemoryFields draft={draft} setDraft={setDraft} disabled={blocked} readOnly={!writable} />
      {writable ? <div className="dm-actions">
        <button type="submit" className="dm-button dm-primary" disabled={blocked || stale || !dirty || !draft.content.trim()}>{t(op.busy ? 'common.saving' : 'common.save')}</button>
        {dirty && <><span className="dm-muted">{t('common.unsaved')}</span><button type="button" className="dm-text-button" disabled={blocked}
          onClick={() => setDraft({ content: memory.content, conditions: memory.conditions || '', kind: memory.kind })}>{t('common.discard')}</button></>}
      </div> : <p className="dm-muted">{t('detail.readOnly')}</p>}
    </form>
    <Feedback state={op.state} />
    <div className="dm-section dm-stack dm-gap-sm">
      <div className="dm-actions">
        {writable && <>
          <button type="button" className="dm-button" disabled={blocked || dirty || stale} onClick={() => update({ locked: !memory.locked }, 'detail.lockChanged')}>{t(memory.locked ? 'detail.unlock' : 'detail.lock')}</button>
          <button type="button" className="dm-button" disabled={blocked || dirty || stale} onClick={() => update({ status: memory.status === 'active' ? 'disabled' : 'active' }, 'detail.statusChanged')}>{t(memory.status === 'active' ? 'detail.disable' : 'detail.enable')}</button>
        </>}
        {memory.status !== 'forgotten' && <button type="button" className="dm-button dm-danger" disabled={blocked || dirty || stale} onClick={() => setConfirmation('forget')}>{t('detail.forget')}</button>}
        {memory.status === 'forgotten' && <button type="button" className="dm-button" disabled={blocked} onClick={() => setConfirmation('restore')}>{t('detail.restore')}</button>}
      </div>
      <p className="dm-muted dm-small">{t(dirty ? 'detail.finishEdits' : 'detail.lockHelp')}</p>
    </div>
    {confirmation && <ConfirmSection
      title={confirmation === 'back' ? 'common.discardTitle' : confirmation === 'reload' ? 'detail.reloadTitle' : `detail.${confirmation}Title`}
      confirmLabel={['back', 'reload'].includes(confirmation) ? 'common.discard' : `detail.${confirmation}`}
      danger={confirmation === 'forget'} busy={op.busy} disabled={!['back', 'reload'].includes(confirmation) && (refreshing || stale)} onConfirm={finish} onCancel={() => setConfirmation(null)}>
      <p>{t(['back', 'reload'].includes(confirmation) ? 'common.discardText' : `detail.${confirmation}Text`)}</p>
    </ConfirmSection>}
    <MemoryHistory memory={memory} />
  </div>;
}

function MemoryHistory({ memory }) {
  const { t, date } = useUI();
  const sources = memory.sources || [];
  const versions = memory.versions || [];
  const usages = memory.usages || [];
  return <div className="dm-stack dm-section">
    <details className="dm-history" open><summary>{t('detail.evidence', { count: sources.length })}</summary>
      {sources.length ? <ul>{sources.map(source => <li key={source.id}>
        <div className="dm-badges"><Badge>{t(`source.${source.kind}`)}</Badge><Badge>{sourceRoleLabel(t, source.role)}</Badge><span className="dm-muted">{date(source.createdAt)}</span></div>
        <p className="dm-small"><span className="dm-muted">{t('source.project')}: </span><span className="dm-code">{source.projectId || t('source.projectUnknown')}</span></p>
        {source.path ? <p className="dm-code">{source.path}</p> : <p className="dm-small"><span className="dm-muted">{t('source.path')}: </span>{t('source.pathUnknown')}</p>}
        {source.sessionId ? <p className="dm-small"><span className="dm-muted">{t('source.session')}: </span><SessionLink sessionId={source.sessionId} /></p>
          : <p className="dm-small"><span className="dm-muted">{t('source.session')}: </span>{t('source.sessionUnknown')}</p>}
        {source.seq != null && <p className="dm-muted dm-small">{t('source.sequence', { seq: source.seq })}</p>}
        <p className="dm-prewrap">{source.excerpt}</p>
      </li>)}</ul> : <p className="dm-muted">{t('detail.noEvidence')}</p>}
    </details>
    <details className="dm-history"><summary>{t('detail.versions', { count: versions.length })}</summary>
      {versions.length ? <ul>{versions.map((version, index) => <li key={`${version.revision}:${index}`}>
        <div className="dm-badges"><strong>{t('memory.revision', { revision: version.revision })}</strong><Badge>{t(`status.${version.status}`)}</Badge><span className="dm-muted">{date(version.createdAt)}</span></div>
        <p className="dm-prewrap">{version.content}</p>
        {version.conditions && <p className="dm-prewrap"><span className="dm-muted">{t('memory.conditions')}: </span>{version.conditions}</p>}
        {version.reason && <p className="dm-prewrap dm-muted">{t('detail.reason')}: {version.reason}</p>}
      </li>)}</ul> : <p className="dm-muted">{t('detail.noVersions')}</p>}
    </details>
    <details className="dm-history"><summary>{t('detail.usages', { count: usages.length })}</summary>
      <p className="dm-muted">{t('detail.usageHelp')}</p>
      {usages.length ? <ul>{usages.map((usage, index) => <li key={`${usage.sessionId}:${usage.turn}:${index}`}>
        <p>{t('source.turn', usage)} <span className="dm-muted">· {date(usage.createdAt)}</span></p>
        <SessionLink sessionId={usage.sessionId} />
      </li>)}</ul> : <p className="dm-muted">{t('detail.noUsages')}</p>}
    </details>
  </div>;
}

function Proposals({ scope = 'all', projectId, jobId, onClearJob, embedded = false }) {
  const { t, revision } = useUI();
  const [status, setStatus] = React.useState(embedded ? 'all' : 'pending');
  const [retry, setRetry] = React.useState(0);
  const resource = useResource('proposals', { ...(scope === 'project' && projectId ? { projectId } : {}), status }, `${revision}:${retry}`);
  const items = (resource.data?.items || []).filter(item => (scope !== 'global' || item.scope === 'global') && (!jobId || item.jobId === jobId));
  return <section className="dm-stack" aria-label={t('nav.pending')}>
    {!embedded && <div><h2>{t('review.title')}</h2><p className="dm-muted">{t('review.permission')}</p></div>}
    <div className="dm-filters">
      <label className="dm-field"><span>{t('review.show')}</span><select value={status} onChange={event => setStatus(event.target.value)}>
        <option value="pending">{t('review.pending')}</option><option value="all">{t('review.all')}</option>
      </select></label>
      {jobId && <div className="dm-stack dm-gap-sm"><p className="dm-small dm-code">{t('review.jobFilter', { id: jobId })}</p>
        {onClearJob && <button type="button" className="dm-text-button" onClick={onClearJob}>{t('review.clearJob')}</button>}
      </div>}
    </div>
    <ResourceFeedback resource={resource} onRetry={() => setRetry(value => value + 1)} />
    {resource.data && (items.length ? <div className="dm-stack">{items.map(proposal => <ProposalCard key={`${proposal.id}:${proposal.status}`} proposal={proposal} refresh={revision} />)}</div>
      : <Empty title="review.empty" help="review.emptyHelp" />)}
  </section>;
}

function ProposalCard({ proposal: incoming, refresh }) {
  const { t, date, changed, openMemory } = useUI();
  const [resolved, setResolved] = React.useState(null);
  const proposal = resolved || incoming;
  const [compare, setCompare] = React.useState(false);
  const [decision, setDecision] = React.useState(null);
  const [retry, setRetry] = React.useState(0);
  const op = useOperation();
  const target = useResource('get', { id: proposal.targetId }, `${refresh}:${retry}`, { enabled: Boolean(proposal.targetId && (compare || decision === 'accept')) });
  const current = target.data;
  const stale = current && proposal.expectedRevision != null && current.revision !== proposal.expectedRevision;
  const pending = proposal.status === 'pending';
  const conflict = proposal.operation === 'CONFLICT';
  const inactive = current && ['forgotten', 'superseded'].includes(current.status);
  const acceptBlocked = conflict || Boolean(proposal.targetId && (target.loading || target.error || !current || current.locked || stale || inactive));
  const evidence = proposalEvidence(proposal);
  const resolve = () => {
    if (decision === 'accept' && conflict) return;
    return op.run(signal => rpc('resolve', { id: proposal.id, decision }, signal), {
    success: decision === 'accept' ? 'review.accepted' : 'review.rejected',
    done: value => { setResolved(value); setDecision(null); changed(decision === 'accept' ? 'review.accepted' : 'review.rejected'); },
  });
  };
  return <article className="dm-card dm-stack dm-gap-sm">
    <div className="dm-card-head"><div className="dm-badges">
      <Badge tone={proposal.operation === 'CONFLICT' ? 'warn' : undefined}>{t(`review.operation.${proposal.operation}`)}</Badge>
      <Badge>{t(`review.status.${proposal.status}`)}</Badge>
      <Badge><ScopeName scope={proposal.scope} projectId={proposal.projectId} /></Badge>
      <Badge>{t(`kind.${proposal.kind}`)}</Badge>
    </div><span className="dm-muted dm-small">{date(proposal.createdAt)}</span></div>
    {proposal.operation === 'CONFLICT' && <p className="dm-warning">{t('review.conflict')}</p>}
    {proposal.operation === 'NOOP' && <p className="dm-muted">{t('review.noop')}</p>}
    <h3>{t('review.proposed')}</h3><p className="dm-prewrap">{proposal.content}</p>
    {proposal.conditions && <p className="dm-prewrap"><span className="dm-muted">{t('memory.conditions')}: </span>{proposal.conditions}</p>}
    {proposal.reason && <p className="dm-prewrap dm-muted">{t('detail.reason')}: {proposal.reason}</p>}
     <EvidenceList entries={evidence} review />
    {proposal.targetId && <div className="dm-actions">
      <button type="button" className="dm-text-button" aria-expanded={compare || decision === 'accept'} onClick={() => setCompare(value => !value)}>{t('review.compare')}</button>
      <button type="button" className="dm-text-button" onClick={() => openMemory(proposal.targetId)}>{t('review.target')}</button>
      {proposal.expectedRevision != null && <span className="dm-muted dm-small">{t('review.expectedRevision', { revision: proposal.expectedRevision })}</span>}
    </div>}
    {(compare || decision === 'accept') && proposal.targetId && <div className="dm-comparison">
      <h3>{t('review.current')}</h3><ResourceFeedback resource={target} onRetry={() => setRetry(value => value + 1)} />
      {current && <><MemoryBadges memory={current} /><p className="dm-prewrap">{current.content}</p>
        {current.conditions && <p className="dm-prewrap">{t('memory.conditions')}: {current.conditions}</p>}
        <p className="dm-muted dm-small">{t('memory.revision', { revision: current.revision })}</p>
      </>}
      {current?.locked && <p className="dm-warning">{t('review.locked')}</p>}
      {stale && <p className="dm-warning">{t('review.stale')}</p>}
      {inactive && <p className="dm-warning">{t('detail.readOnly')}</p>}
    </div>}
    {proposal.sourceIds?.length > 0 && <details className="dm-small"><summary>{t('review.sourceIds')}</summary><ul>
      {proposal.sourceIds.map(id => <li key={id} className="dm-code">{id}</li>)}
    </ul></details>}
    {pending && !decision && <div className="dm-actions">
      <button type="button" className="dm-button dm-primary" disabled={op.busy || conflict} onClick={() => setDecision('accept')}>{t('review.accept')}</button>
      <button type="button" className="dm-button" disabled={op.busy} onClick={() => setDecision('reject')}>{t('review.reject')}</button>
    </div>}
    {pending && decision && <ConfirmSection title={`review.${decision}Title`} confirmLabel={`review.${decision}`} busy={op.busy}
      disabled={decision === 'accept' && acceptBlocked} onConfirm={resolve} onCancel={() => setDecision(null)}>
      <p>{t(`review.${decision}Text`)}</p>
    </ConfirmSection>}
    <Feedback state={op.state} />
  </article>;
}

function JobCard({ job: incoming, onUpdate }) {
  const { t, date, changed, reviewJob } = useUI();
  const [acknowledged, setAcknowledged] = React.useState(null);
  const job = acknowledged && (incoming.id !== acknowledged.id || incoming.updatedAt < acknowledged.updatedAt) ? acknowledged : incoming;
  const [retrying, setRetrying] = React.useState(false);
  const op = useOperation();
  const perform = action => op.run(signal => rpc(action, { id: job.id }, signal), {
    success: action === 'cancel' ? 'jobs.cancelled' : 'jobs.retried',
    done: next => { setAcknowledged(next); setRetrying(false); onUpdate?.(next); changed(action === 'cancel' ? 'jobs.cancelled' : 'jobs.retried'); },
  });
  const progress = Math.max(0, Number(job.progress) || 0);
  const total = Math.max(0, Number(job.total) || 0);
  return <article className="dm-card dm-stack dm-gap-sm">
    <div className="dm-card-head"><h3>{t(`job.kind.${job.kind}`)}</h3><Badge tone={job.status === 'failed' ? 'error' : job.status === 'completed' ? 'success' : undefined}>{t(`job.status.${job.status}`)}</Badge></div>
    <p className="dm-code dm-muted dm-small">{job.id}</p>
    <div className="dm-badges"><ScopeName scope={job.projectId ? 'project' : 'global'} projectId={job.projectId} />
      <span className="dm-muted">{t('jobs.attempts', { count: job.attempts })}</span><span>{t('jobs.proposals', { count: job.proposalCount })}</span>
    </div>
    <div className="dm-stack dm-gap-sm">
      <p>{t('jobs.phase', { phase: job.phase || t(`job.status.${job.status}`) })}</p>
      {activeJob(job) && <progress aria-label={t(`job.kind.${job.kind}`)} max={total || 1} value={total ? Math.min(progress, total) : undefined} />}
      <p className="dm-muted dm-small">{t(total ? 'jobs.progress' : 'jobs.progressUnknown', { progress, total })}</p>
    </div>
    <Metadata entries={[[t('common.created'), date(job.createdAt)], [t('common.updated'), date(job.updatedAt)]]} />
    {job.sessionId && <SessionLink sessionId={job.sessionId} />}
    {job.error && <div className="dm-message dm-error" role="alert"><p className="dm-prewrap">{job.error}</p></div>}
    <div className="dm-actions">
      {activeJob(job) && <button type="button" className="dm-button" disabled={op.busy} onClick={() => perform('cancel')}>{t(op.busy ? 'common.working' : 'jobs.cancel')}</button>}
      {['failed', 'cancelled'].includes(job.status) && <button type="button" className="dm-button" disabled={op.busy} onClick={() => job.kind === 'reindex' ? perform('retry') : setRetrying(true)}>{t('jobs.retry')}</button>}
      {(job.proposalCount > 0 || job.status === 'completed') && job.kind !== 'reindex' && <button type="button" className="dm-text-button" onClick={() => reviewJob(job)}>{t('jobs.review')}</button>}
    </div>
    {retrying && <ConfirmSection title="jobs.retryTitle" confirmLabel="jobs.retry" busy={op.busy} onConfirm={() => perform('retry')} onCancel={() => setRetrying(false)}>
      <ModelDisclosure text="jobs.retryText" />
    </ConfirmSection>}
    <Feedback state={op.state} />
  </article>;
}

function Jobs({ scope, projectId }) {
  const { t, revision } = useUI();
  const [filter, setFilter] = React.useState('all');
  const [retry, setRetry] = React.useState(0);
  const resource = useResource('jobs', scope === 'project' ? { projectId } : {}, `${revision}:${retry}`, { poll: activeJobs });
  useJobCompletion(resource.data?.items);
  const items = (resource.data?.items || []).filter(job => (scope !== 'global' || !job.projectId)
    && (filter === 'all' || (filter === 'active' ? activeJob(job) : job.status === 'failed')));
  return <section className="dm-stack" aria-label={t('nav.jobs')}>
    <p className="dm-muted">{t('jobs.help')}</p>
    <label className="dm-field dm-narrow"><span>{t('jobs.filter')}</span><select value={filter} onChange={event => setFilter(event.target.value)}>
      <option value="all">{t('status.all')}</option><option value="active">{t('jobs.active')}</option><option value="failed">{t('jobs.failed')}</option>
    </select></label>
    <ResourceFeedback resource={resource} onRetry={() => setRetry(value => value + 1)} />
    {resource.data && (items.length ? <div className="dm-stack">{items.map(job => <JobCard key={job.id} job={job} onUpdate={() => setRetry(value => value + 1)} />)}</div> : <Empty title="jobs.empty" />)}
    {scope === 'project' && projectId && <TrackedSessions projectId={projectId} />}
  </section>;
}

function TrackedSessions({ projectId }) {
  const { t, revision } = useUI();
  const [open, setOpen] = React.useState(false);
  const [retry, setRetry] = React.useState(0);
  const resource = useResource('sessions', { projectId }, `${revision}:${retry}`, { enabled: open });
  return <section className="dm-section dm-stack">
    <button type="button" className="dm-text-button dm-section-title" aria-expanded={open} onClick={() => setOpen(value => !value)}>{t('sessions.title')}</button>
    {open && <><p className="dm-muted">{t('sessions.help')}</p><ResourceFeedback resource={resource} onRetry={() => setRetry(value => value + 1)} />
      {resource.data && (resource.data.items.length ? resource.data.items.map(session => <SessionSummary key={session.id} session={session} />) : <Empty title="sessions.empty" />)}
    </>}
  </section>;
}

function SessionSummary({ session }) {
  const { t, date, changed } = useUI();
  const op = useOperation();
  const [confirm, setConfirm] = React.useState(false);
  const [started, setStarted] = React.useState(null);
  return <article className="dm-card dm-stack dm-gap-sm">
    <h3>{session.title || t('sessions.untitled')}</h3><SessionLink sessionId={session.id} />
    <p className="dm-muted dm-small">{t('sessions.activity')}: {date(session.lastActivityAt)}</p>
    <Badge>{t(session.pending ? 'sessions.pending' : 'sessions.caughtUp')}</Badge>
    {!started && <div><button type="button" className="dm-button" disabled={op.busy || !session.pending} onClick={() => setConfirm(true)}>{t('sessions.summarize')}</button></div>}
    {confirm && <ConfirmSection title="sessions.confirmTitle" confirmLabel="sessions.summarize" busy={op.busy} onCancel={() => setConfirm(false)}
      onConfirm={() => op.run(signal => rpc('summarize', { sessionId: session.id }, signal), {
        success: 'sessions.started', done: job => { setConfirm(false); setStarted(job); changed('sessions.started'); },
      })}><ModelDisclosure text="sessions.disclosure" /></ConfirmSection>}
    <Feedback state={op.state} />
    {started && <JobMonitor initialJob={started} />}
  </article>;
}

function JobMonitor({ initialJob, preview = false, onJobChange }) {
  const { t, revision } = useUI();
  const [seed, setSeed] = React.useState(initialJob);
  const [retry, setRetry] = React.useState(0);
  const resource = useResource('job', { id: seed.id }, `${revision}:${retry}`, { poll: activeJob });
  const job = resource.data && resource.data.updatedAt >= seed.updatedAt ? resource.data : seed;
  const monitored = React.useMemo(() => [job], [job]);
  useJobCompletion(monitored);
  React.useEffect(() => { onJobChange?.(job); }, [job, onJobChange]);
  return <section className="dm-stack">
    <ResourceFeedback resource={resource} onRetry={() => setRetry(value => value + 1)} />
    {job && <JobCard key={job.id} job={job} onUpdate={next => { setSeed(next); setRetry(value => value + 1); onJobChange?.(next); }} />}
    {preview && job && !activeJob(job) && <section className="dm-stack">
      <h3>{t('init.reviewPreview')}</h3><p className="dm-muted">{t('init.noAutoApply')}</p>
      <Proposals key={job.id} scope={job.projectId ? 'project' : 'all'} projectId={job.projectId} jobId={job.id} embedded />
    </section>}
  </section>;
}

function InitializeProject({ initialProjectId, onBack }) {
  const { t, ctx, projects, number, changed, settings, status } = useUI();
  const modelIdentity = JSON.stringify([settings.summaryModel, status.summaryModel]);
  const [selectedId, setSelectedId] = React.useState(initialProjectId || '');
  const [boundProject, setBoundProject] = React.useState(null);
  const [path, setPath] = React.useState('');
  const [name, setName] = React.useState('');
  const [documents, setDocuments] = React.useState(null);
  const [paths, setPaths] = React.useState([]);
  const [consent, setConsent] = React.useState(false);
  React.useEffect(() => { setConsent(false); }, [modelIdentity]);
  const [job, setJob] = React.useState(null);
  const op = useOperation();
  const selected = (boundProject?.id === selectedId ? boundProject : projects.find(project => project.id === selectedId));
  const choices = boundProject && !projects.some(project => project.id === boundProject.id) ? [...projects, boundProject] : projects;
  const pickerAvailable = typeof ctx.get('uiWorkspace')?.pickDirectory === 'function';
  const selectProject = id => { setSelectedId(id); setDocuments(null); setPaths([]); setConsent(false); op.clear(); };
  return <section className="dm-stack">
    <div><button type="button" className="dm-button" disabled={op.busy} onClick={onBack}>{t('common.back')}</button></div>
    <div><h2>{t('init.title')}</h2><p className="dm-muted">{t('init.intro')}</p></div>
    {job ? <>
      <p className="dm-muted">{t('init.jobHelp')}</p><Feedback state={op.state} />
      <JobMonitor key={job.id} initialJob={job} preview />
      <div><button type="button" className="dm-button" onClick={() => { setJob(null); setDocuments(null); setPaths([]); setConsent(false); op.clear(); }}>{t('init.another')}</button></div>
    </> : <>
      <section className="dm-stack dm-section">
        <h3>{t('init.stepProject')}</h3>
        <ProjectSelect value={selectedId} label="init.existing" projects={choices} disabled={op.busy} onChange={selectProject} />
        {selected && <p className="dm-code dm-muted">{selected.root}</p>}
        <details className="dm-stack"><summary>{t('init.orPath')}</summary>
          <form className="dm-stack dm-form-inset" onSubmit={event => {
            event.preventDefault();
            if (!path.trim()) return;
            void op.run(signal => rpc('project', { path: path.trim(), ...(name.trim() ? { name: name.trim() } : {}) }, signal), {
              success: 'init.bound', done: project => {
                setBoundProject(project); setSelectedId(project.id); setDocuments(null); setPaths([]); setConsent(false); changed('init.bound');
              },
            });
          }}>
            <label className="dm-field"><span>{t('init.path')}</span><input value={path} disabled={op.busy} required
              placeholder={t('init.pathPlaceholder')} onChange={event => setPath(event.target.value)} /></label>
            <div className="dm-actions"><button type="button" className="dm-button" disabled={op.busy || !pickerAvailable}
              onClick={() => op.run(async () => {
                const workspace = ctx.get('uiWorkspace');
                if (!workspace?.pickDirectory) throw clientError('SERVICE_UNAVAILABLE', t('init.pickUnavailable'));
                return workspace.pickDirectory();
              }, { pending: 'init.picking', success: value => value ? 'init.picked' : 'init.pickCancelled', done: value => { if (value) setPath(value); } })}>
              {t('init.pick')}</button>{!pickerAvailable && <span className="dm-muted dm-small">{t('init.pickUnavailable')}</span>}</div>
            <label className="dm-field"><span>{t('init.name')}</span><input value={name} disabled={op.busy} onChange={event => setName(event.target.value)} /></label>
            <p className="dm-muted dm-small">{t('init.bindingHelp')}</p>
            <div><button type="submit" className="dm-button" disabled={op.busy || !path.trim()}>{t(op.busy ? 'common.working' : 'init.bind')}</button></div>
          </form>
        </details>
        <div><button type="button" className="dm-button" disabled={op.busy || !selected} onClick={() => {
          setDocuments(null); setPaths([]); setConsent(false);
          void op.run(signal => rpc('sources', { projectId: selectedId }, signal), {
            pending: 'init.inspecting', success: 'init.inspected', done: value => { setDocuments(value); setPaths(value.files.filter(file => file.selected).map(file => file.path)); },
          });
        }}>{t(op.state?.pending === 'init.inspecting' ? 'init.inspecting' : 'init.inspect')}</button></div>
      </section>
      <Feedback state={op.state} />
      {documents && <section className="dm-section dm-stack">
        <h3>{t('init.stepFiles')}</h3><p className="dm-muted">{t('init.filesHelp')}</p>
        {documents.warnings?.length > 0 && <ul className="dm-warning">{documents.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
        {documents.files.length ? <>
          <div className="dm-actions">
            <button type="button" className="dm-text-button" disabled={op.busy} onClick={() => { setPaths(documents.files.map(file => file.path)); setConsent(false); }}>{t('init.selectAll')}</button>
            <button type="button" className="dm-text-button" disabled={op.busy} onClick={() => { setPaths([]); setConsent(false); }}>{t('init.selectNone')}</button>
          </div>
          <fieldset className="dm-files" disabled={op.busy}><legend className="dm-sr-only">{t('init.file')}</legend>
            {documents.files.map(file => <label className="dm-file" key={file.path}>
              <input type="checkbox" checked={paths.includes(file.path)} onChange={event => {
                const checked = event.target.checked;
                setPaths(previous => checked ? [...previous, file.path] : previous.filter(value => value !== file.path)); setConsent(false);
              }} /><span className="dm-code">{file.path}</span><span className="dm-muted dm-small">{t('init.bytes', { count: number(file.bytes) })}</span>
            </label>)}
          </fieldset><p className="dm-muted">{t('init.selection', { count: paths.length })}</p>
        </> : <Empty title="init.noFiles" />}
      </section>}
      {documents?.files.length > 0 && <section className="dm-section dm-stack">
        <h3>{t('init.stepGenerate')}</h3><ModelDisclosure />
        <label className="dm-check"><input type="checkbox" checked={consent} disabled={op.busy} onChange={event => setConsent(event.target.checked)} /><span>{t('init.consent')}</span></label>
        <p className="dm-muted">{t('init.noAutoApply')}</p>
        <div><button type="button" className="dm-button dm-primary" disabled={op.busy || !consent || !paths.length || !selected}
          onClick={() => op.run(signal => rpc('initialize', { projectId: selectedId, paths }, signal), {
            pending: 'init.generating', success: 'init.queued', done: value => { setJob(value); changed('init.queued'); },
          })}>{t(op.state?.pending === 'init.generating' ? 'init.generating' : 'init.generate')}</button></div>
      </section>}
    </>}
  </section>;
}

function CheckSetting({ label, help, checked, onChange, disabled }) {
  const { t } = useUI();
  return <label className="dm-setting-check"><input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    <span><strong>{t(label)}</strong>{help && <span className="dm-muted dm-setting-help">{t(help)}</span>}</span>
  </label>;
}

function Settings({ selectedProjectId, onProject }) {
  const { t, settings, models, projects } = useUI();
  return <div className="dm-stack dm-settings">
    <SettingsForm initial={settings} models={models} />
    <section className="dm-section dm-stack"><h2>{t('settings.project')}</h2><p className="dm-muted">{t('settings.projectHelp')}</p>
      <ProjectSelect value={selectedProjectId} onChange={onProject} />
      {projects.find(project => project.id === selectedProjectId) && <ProjectSettings key={selectedProjectId} project={projects.find(project => project.id === selectedProjectId)} />}
    </section>
    <IndexDiagnostics key={selectedProjectId || 'global'} projectId={selectedProjectId} />
    <DataReset />
    <section className="dm-section dm-stack dm-gap-sm"><h2>{t('settings.permissions')}</h2><p className="dm-muted">{t('settings.permissionsHelp')}</p></section>
  </div>;
}

function DataReset() {
  const { t, changed } = useUI();
  const [confirm, setConfirm] = React.useState(false);
  const [token, setToken] = React.useState('');
  const op = useOperation();
  const clear = () => op.run(signal => rpc('clearAll', { confirm: token }, signal), {
    pending: 'reset.running', success: 'reset.completed', done: () => { setConfirm(false); setToken(''); changed('reset.completed'); },
  });
  const cancel = () => { setConfirm(false); setToken(''); op.clear(); };
  return <section className="dm-section dm-stack dm-gap-sm">
    <h2>{t('reset.title')}</h2><p className="dm-muted">{t('reset.help')}</p>
    {!confirm && <button type="button" className="dm-button dm-danger" disabled={op.busy} onClick={() => { op.clear(); setToken(''); setConfirm(true); }}>{t('reset.button')}</button>}
    {confirm && <ConfirmSection title="reset.confirmTitle" confirmLabel="reset.confirm" danger busy={op.busy} disabled={token !== 'CLEAR_ALL_MEMORY_DATA'} onConfirm={clear} onCancel={cancel}>
      <p className="dm-warning">{t('reset.confirmText')}</p><label className="dm-field"><span>{t('reset.tokenLabel')}</span><input value={token} onChange={event => setToken(event.target.value)} autoComplete="off" spellCheck="false" /></label>
    </ConfirmSection>}
    <Feedback state={op.state} />
  </section>;
}

function SettingsForm({ initial, models }) {
  const { t, changed } = useUI();
  const [form, setForm] = React.useState(() => ({ ...initial }));
  const [baseline, setBaseline] = React.useState(initial);
  const [confirm, setConfirm] = React.useState(false);
  const op = useOperation();
  const update = patch => { setForm(previous => ({ ...previous, ...patch })); setConfirm(false); op.clear(); };
  const modelKey = routeKey(form.summaryModel);
  const model = models.find(item => routeKey(item) === modelKey);
  const valid = validIdle(form.idleMinutes) && positiveInteger(form.recallLimit) && positiveInteger(form.recallBudget);
  const normalized = { ...form, idleMinutes: Number(form.idleMinutes), recallLimit: Number(form.recallLimit), recallBudget: Number(form.recallBudget) };
  const dirty = JSON.stringify(normalized) !== JSON.stringify(baseline);
  const changedElsewhere = dirty && JSON.stringify(initial) !== JSON.stringify(baseline);
  const discard = () => { setForm(initial); setBaseline(initial); setConfirm(false); op.clear(); };
  const clearDraft = useDraftGuard(dirty, discard);
  React.useEffect(() => {
    // Refresh pristine forms, but never replace a user's unsaved policy draft.
    if (!dirty) { setForm(initial); setBaseline(initial); setConfirm(false); }
  }, [initial]);
  const save = () => op.run(signal => rpc('settings', { settings: normalized }, signal), {
    pending: 'common.saving', success: 'settings.saved', done: value => { setForm(value); setBaseline(value); setConfirm(false); clearDraft(); changed('settings.saved'); },
  });
  return <section className="dm-stack">
    <h2>{t('settings.title')}</h2>
    <form className="dm-stack" onSubmit={event => {
      event.preventDefault(); if (!valid || !dirty || changedElsewhere) return;
      if (form.enabled && form.autoSummarize) setConfirm(true); else void save();
    }}>
      <CheckSetting label="settings.enabled" help="settings.enabledHelp" checked={form.enabled} disabled={op.busy} onChange={enabled => update({ enabled })} />
      <CheckSetting label="settings.auto" help="settings.autoHelp" checked={form.autoSummarize} disabled={op.busy} onChange={autoSummarize => update({ autoSummarize })} />
      <label className="dm-field"><span>{t('settings.idle')}</span><input className="dm-number" type="number" min="1" max="10080" step="1" required value={form.idleMinutes} disabled={op.busy} onChange={event => update({ idleMinutes: event.target.value })} />
        <span className="dm-muted dm-small">{t('settings.idleHelp')}</span></label>
      <label className="dm-field"><span>{t('settings.model')}</span><select value={modelKey} disabled={op.busy} onChange={event => {
        const selected = models.find(item => routeKey(item) === event.target.value);
        update({ summaryModel: selected ? { provider: selected.provider, model: selected.id } : null });
      }}><option value="">{t('settings.defaultModel')}</option>
        {form.summaryModel && !model && <option value={modelKey}>{t('settings.modelUnavailable', form.summaryModel)}</option>}
        {models.map(item => <option key={routeKey(item)} value={routeKey(item)}>{item.providerName || item.provider} / {item.name || item.id}</option>)}
      </select><span className="dm-muted dm-small">{t('settings.defaultModelHelp')}</span></label>
      {model?.reasoningEfforts?.length > 0 && <label className="dm-field"><span>{t('settings.reasoning')}</span>
        <select value={form.summaryModel?.reasoningEffort || ''} disabled={op.busy} onChange={event => {
          const summaryModel = { provider: form.summaryModel.provider, model: form.summaryModel.model };
          if (event.target.value) summaryModel.reasoningEffort = event.target.value;
          update({ summaryModel });
        }}><option value="">{t('settings.reasoningDefault')}</option>
          {form.summaryModel?.reasoningEffort && !model.reasoningEfforts.some(item => item.id === form.summaryModel.reasoningEffort) && <option value={form.summaryModel.reasoningEffort}>{form.summaryModel.reasoningEffort}</option>}
          {model.reasoningEfforts.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
        </select></label>}
      <CheckSetting label="settings.embeddings" help="settings.embeddingsHelp" checked={form.embeddingEnabled} disabled={op.busy} onChange={embeddingEnabled => update({ embeddingEnabled })} />
      <div className="dm-filters">
        <label className="dm-field"><span>{t('settings.recallLimit')}</span><input type="number" min="1" step="1" required value={form.recallLimit} disabled={op.busy} onChange={event => update({ recallLimit: event.target.value })} /></label>
        <label className="dm-field"><span>{t('settings.recallBudget')}</span><input type="number" min="1" step="1" required value={form.recallBudget} disabled={op.busy} onChange={event => update({ recallBudget: event.target.value })} /></label>
      </div><p className="dm-muted dm-small">{t('settings.budgetHelp')}</p>
      {!valid && <p className="dm-warning" role="status">{t('settings.validation')}</p>}
      {changedElsewhere && <p className="dm-warning" role="status">{t('settings.changedElsewhere')}</p>}
      <div className="dm-actions"><button type="submit" className="dm-button dm-primary" disabled={op.busy || !valid || !dirty || changedElsewhere}>{t(op.busy ? 'common.saving' : 'common.save')}</button>
        {dirty && <><span className="dm-muted dm-small">{t('common.unsaved')}</span><button type="button" className="dm-text-button" disabled={op.busy} onClick={discard}>{t('common.discard')}</button></>}
      </div>
    </form>
    {confirm && <ConfirmSection title="settings.saveTitle" confirmLabel="common.save" busy={op.busy} disabled={!valid || !dirty || changedElsewhere} onConfirm={save} onCancel={() => setConfirm(false)}>
      <ModelDisclosure settings={normalized} text="settings.saveDisclosure" />
    </ConfirmSection>}
    <Feedback state={op.state} />
  </section>;
}

function ProjectSettings({ project }) {
  const { t, changed } = useUI();
  const [auto, setAuto] = React.useState(project.autoSummarize);
  const [inherit, setInherit] = React.useState(project.idleMinutes == null);
  const [minutes, setMinutes] = React.useState(project.idleMinutes ?? 30);
  const [baseline, setBaseline] = React.useState({ autoSummarize: project.autoSummarize, idleMinutes: project.idleMinutes });
  const [confirm, setConfirm] = React.useState(false);
  const op = useOperation();
  const patch = { autoSummarize: auto, idleMinutes: inherit ? null : Number(minutes) };
  const dirty = JSON.stringify(patch) !== JSON.stringify(baseline);
  const changedElsewhere = dirty && (project.autoSummarize !== baseline.autoSummarize || project.idleMinutes !== baseline.idleMinutes);
  const valid = inherit || validIdle(minutes);
  const discard = () => {
    setAuto(project.autoSummarize); setInherit(project.idleMinutes == null); setMinutes(project.idleMinutes ?? 30);
    setBaseline({ autoSummarize: project.autoSummarize, idleMinutes: project.idleMinutes }); setConfirm(false); op.clear();
  };
  const clearDraft = useDraftGuard(dirty, discard);
  React.useEffect(() => { if (!dirty) discard(); }, [project]);
  const edit = callback => value => { callback(value); setConfirm(false); op.clear(); };
  const save = () => op.run(signal => rpc('projectUpdate', { id: project.id, ...patch }, signal), {
    pending: 'common.saving', success: 'settings.projectSaved', done: value => {
      setAuto(value.autoSummarize); setInherit(value.idleMinutes == null); setMinutes(value.idleMinutes ?? 30);
      setBaseline({ autoSummarize: value.autoSummarize, idleMinutes: value.idleMinutes }); setConfirm(false); clearDraft(); changed('settings.projectSaved');
    },
  });
  return <div className="dm-stack">
    <p className="dm-code dm-muted">{project.root}</p>
    <form className="dm-stack" onSubmit={event => { event.preventDefault(); if (!valid || !dirty || changedElsewhere) return; if (auto) setConfirm(true); else void save(); }}>
      <CheckSetting label="settings.projectAuto" checked={auto} onChange={edit(setAuto)} disabled={op.busy} />
      <CheckSetting label="settings.inherit" checked={inherit} onChange={edit(setInherit)} disabled={op.busy} />
      {!inherit && <label className="dm-field dm-narrow"><span>{t('settings.projectIdle')}</span><input type="number" min="1" max="10080" step="1" required value={minutes} disabled={op.busy} onChange={event => edit(setMinutes)(event.target.value)} /></label>}
      {!valid && <p className="dm-warning">{t('settings.validation')}</p>}
      {changedElsewhere && <p className="dm-warning" role="status">{t('settings.changedElsewhere')}</p>}
      <div className="dm-actions"><button type="submit" className="dm-button" disabled={op.busy || !valid || !dirty || changedElsewhere}>{t(op.busy ? 'common.saving' : 'common.save')}</button>
        {dirty && <><span className="dm-muted dm-small">{t('common.unsaved')}</span><button type="button" className="dm-text-button" disabled={op.busy} onClick={discard}>{t('common.discard')}</button></>}
      </div>
    </form>
    {confirm && <ConfirmSection title="settings.projectSaveTitle" confirmLabel="common.save" busy={op.busy} disabled={!valid || !dirty || changedElsewhere} onConfirm={save} onCancel={() => setConfirm(false)}>
      <ModelDisclosure text="settings.projectDisclosure" />
    </ConfirmSection>}
    <Feedback state={op.state} />
  </div>;
}

function IndexDiagnostics({ projectId }) {
  const { t, status, changed } = useUI();
  const [query, setQuery] = React.useState('');
  const [result, setResult] = React.useState(null);
  const [job, setJob] = React.useState(null);
  const search = useOperation();
  const rebuild = useOperation();
  const embedding = status.embedding;
  return <section className="dm-section dm-stack">
    <h2>{t('index.title')}</h2>
    <Metadata entries={[
      [t('index.state'), t(`index.state.${embedding.state}`)],
      [t('index.model'), embedding.model || t('common.unavailable')],
      [t('common.details'), t('index.dimensions', { count: embedding.dimensions })],
    ]} />
    {embedding.error && <p className="dm-message dm-error dm-prewrap" role="alert">{embedding.error}</p>}
    <p className="dm-muted dm-small">{t('settings.embeddingsHelp')}</p>
    <div><button type="button" className="dm-button" disabled={rebuild.busy || activeJob(job)} onClick={() => rebuild.run(signal => rpc('reindex', {}, signal), {
      success: 'index.reindexStarted', done: value => { setJob(value); changed('index.reindexStarted'); },
    })}>{t(rebuild.busy ? 'common.working' : 'index.reindex')}</button></div>
    <p className="dm-muted dm-small">{t('index.reindexHelp')}</p><Feedback state={rebuild.state} />
    {job && <JobMonitor key={job.id} initialJob={job} onJobChange={setJob} />}
    <form className="dm-stack" onSubmit={event => {
      event.preventDefault(); if (!query.trim()) return; setResult(null);
      void search.run(signal => rpc('search', { query: query.trim(), ...(projectId ? { projectId } : {}) }, signal), {
        pending: 'index.searching', success: 'index.searched', done: setResult,
      });
    }}>
      <label className="dm-field"><span>{t('index.query')}</span><input type="search" required value={query} disabled={search.busy} onChange={event => { setQuery(event.target.value); setResult(null); search.clear(); }} /></label>
      <p className="dm-muted dm-small">{t('index.searchHelp')} {t('index.scopeHelp')}</p>
      <div><button type="submit" className="dm-button" disabled={search.busy || !query.trim()}>{t(search.busy ? 'index.searching' : 'index.search')}</button></div>
    </form><Feedback state={search.state} />
    {result && <section className="dm-stack dm-gap-sm"><h3>{t('index.results')}</h3><Badge>{t(`index.mode.${result.mode}`)}</Badge>
      {result.warning && <p className="dm-warning">{result.warning}</p>}
      {result.items.length ? <MemoryList items={result.items} /> : <Empty title="memory.empty" />}
    </section>}
    <details className="dm-small"><summary>{t('index.dataDir')}</summary><p className="dm-code">{status.dataDir}</p></details>
  </section>;
}

function MemoryIcon({ size, active }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={active ? 1.9 : 1.65}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M9 4.5a3 3 0 0 0-5 2.2A3.6 3.6 0 0 0 3 13a3.6 3.6 0 0 0 2 5.9A3 3 0 0 0 11 19V5a2 2 0 0 0-2-2m6 1.5a3 3 0 0 1 5 2.2 3.6 3.6 0 0 1 1 6.3 3.6 3.6 0 0 1-2 5.9A3 3 0 0 1 13 19V5a2 2 0 0 1 2-2" />
    <path d="M6 9c2 0 3 1 3 3m-4 3c2-1 4 0 4 2m9-8c-2 0-3 1-3 3m4 3c-2-1-4 0-4 2" />
  </svg>;
}

export const inject = ['slots', 'locale'];

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, 'zh', zh));
  ctx.effect(() => ctx.locale.register(NS, 'en', en));
  const t = ctx.locale.bind(NS);
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: 'dsh-memory', order: 30, label: () => t('title'),
  }, MemoryIcon));
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: 'dsh-memory',
  }, function MemoryMain() { return <MemoryPanel ctx={ctx} />; }));
}
