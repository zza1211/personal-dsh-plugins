import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { assert, contentHash, enumValue, hash, id, integer, KINDS, MemoryError, redact, safeContent, STATUSES, text, tokens } from './common.js';

const json = value => JSON.stringify(value);
const parse = value => { if (value == null) return null; try { return JSON.parse(value); } catch { return null; } };
const number = value => Number(value ?? 0);
function ensureColumn(db, table, column, definition) {
  const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
  if (!columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
const memorySelect = `SELECT m.*, (SELECT COUNT(*) FROM usages u WHERE u.memory_id=m.id) AS usage_count,
  (SELECT MAX(created_at) FROM usages u WHERE u.memory_id=m.id) AS last_used_at,
  (SELECT COUNT(*) FROM memory_sources s WHERE s.memory_id=m.id) AS source_count FROM memories m`;
function memory(row) {
  if (!row) return null;
  return { id: row.id, scope: row.scope, projectId: row.project_id, kind: row.kind, content: row.content,
    conditions: row.conditions, status: row.status, locked: Boolean(row.locked), revision: row.revision,
    confidence: Number(row.confidence ?? 0.5), directness: Number(row.directness ?? 0.5), ambiguity: Number(row.ambiguity ?? 0),
    validFrom: row.valid_from ?? null, validTo: row.valid_to ?? null, observedAt: row.observed_at ?? null,
    supersededBy: row.superseded_by ?? null, conflictGroup: row.conflict_group ?? null,
    sourceQuality: Number(row.source_quality ?? 0.5), lastEvidenceAt: row.last_evidence_at ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at, lastConfirmedAt: row.last_confirmed_at,
    lastUsedAt: row.last_used_at ?? null, usageCount: number(row.usage_count), sourceCount: number(row.source_count) };
}
function job(row, withPayload = false) {
  if (!row) return null;
  return { id: row.id, kind: row.kind, projectId: row.project_id, sessionId: row.session_id, status: row.status,
    phase: row.phase, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at, attempts: row.attempts,
    progress: row.progress, total: row.total, proposalCount: row.proposal_count,
    ...(withPayload ? { payload: parse(row.payload), notBefore: row.not_before } : {}) };
}
function proposal(row) {
  if (!row) return null;
  return { id: row.id, projectId: row.project_id, scope: row.scope, operation: row.operation,
    targetId: row.target_id, expectedRevision: row.expected_revision, content: row.content, conditions: row.conditions,
    kind: row.kind, reason: row.reason, sourceIds: parse(row.source_ids) ?? [], evidence: parse(row.evidence_json) ?? [], status: row.status, createdAt: row.created_at, jobId: row.job_id };
}

/** Synchronous database owner. Production calls run exclusively in storage-worker.js. */
export class MemoryStore {
  constructor(path, { now = Date.now } = {}) {
    this.now = now;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const version = this.db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get();
    if (version && !['1', '2'].includes(version.value)) { this.db.close(); throw new MemoryError('DB_VERSION', 'Unsupported memory database schema. Back up and upgrade the plugin.'); }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, name TEXT NOT NULL, root TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, initialized_at INTEGER,
        auto_summarize INTEGER NOT NULL DEFAULT 1, idle_minutes INTEGER);
      CREATE TABLE IF NOT EXISTS project_roots (root TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id));
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project')),
        project_id TEXT REFERENCES projects(id), kind TEXT NOT NULL, content TEXT NOT NULL,
        conditions TEXT NOT NULL DEFAULT '', content_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active', locked INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL,
        confidence REAL NOT NULL DEFAULT 0.5, directness REAL NOT NULL DEFAULT 0.5, ambiguity REAL NOT NULL DEFAULT 0,
        valid_from INTEGER, valid_to INTEGER, observed_at INTEGER, superseded_by TEXT, conflict_group TEXT,
        source_quality REAL NOT NULL DEFAULT 0.5, last_evidence_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_confirmed_at INTEGER NOT NULL,
        CHECK((scope='global' AND project_id IS NULL) OR (scope='project' AND project_id IS NOT NULL)));
      CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope, project_id, status);
      CREATE INDEX IF NOT EXISTS memories_hash ON memories(content_hash);
      CREATE TABLE IF NOT EXISTS versions (
        memory_id TEXT NOT NULL REFERENCES memories(id), revision INTEGER NOT NULL, content TEXT NOT NULL,
        conditions TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, locked INTEGER NOT NULL,
        reason TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(memory_id,revision));
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT REFERENCES projects(id), session_id TEXT,
        seq INTEGER, path TEXT, excerpt TEXT NOT NULL, role TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_sources (
        memory_id TEXT NOT NULL REFERENCES memories(id), source_id TEXT NOT NULL REFERENCES sources(id),
        PRIMARY KEY(memory_id,source_id));
      CREATE TABLE IF NOT EXISTS source_ignores (
        source_id TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memories(id), created_at INTEGER NOT NULL,
        PRIMARY KEY(source_id,memory_id));
      CREATE TABLE IF NOT EXISTS usages (
        session_id TEXT NOT NULL, turn INTEGER NOT NULL, memory_id TEXT NOT NULL REFERENCES memories(id),
        revision INTEGER NOT NULL, created_at INTEGER NOT NULL, delivery_id TEXT NOT NULL,
        PRIMARY KEY(session_id,turn,memory_id));
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER NOT NULL, message_id TEXT NOT NULL,
        refs TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER);
      CREATE INDEX IF NOT EXISTS deliveries_session ON deliveries(session_id,turn);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT REFERENCES projects(id), session_id TEXT,
        status TEXT NOT NULL, phase TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, progress INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
        proposal_count INTEGER NOT NULL DEFAULT 0, not_before INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_pending ON jobs(status,not_before);
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), scope TEXT NOT NULL, operation TEXT NOT NULL,
        target_id TEXT REFERENCES memories(id), expected_revision INTEGER, content TEXT NOT NULL,
        conditions TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, source_ids TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL, created_at INTEGER NOT NULL, job_id TEXT REFERENCES jobs(id));
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id), cwd TEXT, title TEXT NOT NULL DEFAULT '',
        cursor INTEGER NOT NULL, activity_seq INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
        running INTEGER NOT NULL DEFAULT 0, due_at INTEGER, blocked_seq INTEGER NOT NULL DEFAULT -1);
      CREATE TABLE IF NOT EXISTS embeddings (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id), content_hash TEXT NOT NULL,
        fingerprint TEXT NOT NULL, dimensions INTEGER NOT NULL, vector BLOB NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED, tokens, tokenize='unicode61');
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [column, definition] of [
        ['confidence', 'REAL NOT NULL DEFAULT 0.5'], ['directness', 'REAL NOT NULL DEFAULT 0.5'], ['ambiguity', 'REAL NOT NULL DEFAULT 0'],
        ['valid_from', 'INTEGER'], ['valid_to', 'INTEGER'], ['observed_at', 'INTEGER'], ['superseded_by', 'TEXT'], ['conflict_group', 'TEXT'],
        ['source_quality', 'REAL NOT NULL DEFAULT 0.5'], ['last_evidence_at', 'INTEGER']
      ]) ensureColumn(this.db, 'memories', column, definition);
      ensureColumn(this.db, 'proposals', 'evidence_json', "TEXT NOT NULL DEFAULT '[]'");
      this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('schemaVersion','2')").run();
      this.db.prepare("UPDATE meta SET value='2' WHERE key='schemaVersion'").run();
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error; }
    this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('installedAt',?)").run(String(this.now()));
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  close() { if (this.db.isOpen) this.db.close(); }
  info() {
    return { schemaVersion: 2, installedAt: Number(this.db.prepare("SELECT value FROM meta WHERE key='installedAt'").get().value),
      fts5: true, stats: { active: this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status='active'").get().n,
        pending: this.db.prepare("SELECT COUNT(*) AS n FROM proposals WHERE status='pending'").get().n,
        usage: this.db.prepare('SELECT COUNT(*) AS n FROM usages').get().n } };
  }
  ensureProject(input) {
    const identity = text(input.identity, 'identity', 8192), root = text(input.root, 'root', 4096);
    return this.tx(() => {
      let row = this.db.prepare('SELECT * FROM projects WHERE identity=?').get(identity);
      if (!row) {
        const projectId = id(), now = this.now();
        this.db.prepare('INSERT INTO projects(id,identity,name,root,created_at,updated_at) VALUES(?,?,?,?,?,?)')
          .run(projectId, identity, text(input.name, 'name', 200), root, now, now);
        row = { id: projectId };
      }
      const existing = this.db.prepare('SELECT project_id FROM project_roots WHERE root=?').get(root);
      assert(!existing || existing.project_id === row.id, 'PROJECT_BINDING_CONFLICT', 'This directory is already bound to a different project.');
      this.db.prepare('INSERT OR IGNORE INTO project_roots(root,project_id) VALUES(?,?)').run(root, row.id);
      return this.project({ id: row.id });
    });
  }
  project({ id: projectId }) {
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
    assert(row, 'NOT_FOUND', 'Project not found.');
    return { id: row.id, name: row.name, root: row.root, identity: row.identity,
      roots: this.db.prepare('SELECT root FROM project_roots WHERE project_id=? ORDER BY root').all(row.id).map(v => v.root),
      createdAt: row.created_at, updatedAt: row.updated_at, initializedAt: row.initialized_at,
      memoryCount: this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE project_id=? AND status='active'").get(row.id).n,
      autoSummarize: Boolean(row.auto_summarize), idleMinutes: row.idle_minutes };
  }
  projects({ projectId } = {}) {
    const rows = projectId
      ? this.db.prepare('SELECT id FROM projects WHERE id=? ORDER BY name,id').all(projectId)
      : this.db.prepare('SELECT id FROM projects ORDER BY name,id').all();
    return { items: rows.map(row => this.project(row)) };
  }
  projectUpdate(input) {
    const current = this.project(input);
    const name = input.name === undefined ? current.name : text(input.name, 'name', 200);
    const auto = input.autoSummarize === undefined ? current.autoSummarize : input.autoSummarize;
    assert(typeof auto === 'boolean', 'INVALID_INPUT', 'autoSummarize must be boolean.');
    const idle = input.idleMinutes === undefined ? current.idleMinutes : input.idleMinutes;
    if (idle !== null) integer(idle, 'idleMinutes', 1, 10080);
    this.db.prepare('UPDATE projects SET name=?, auto_summarize=?, idle_minutes=?, updated_at=? WHERE id=?')
      .run(name, Number(auto), idle, this.now(), current.id);
    return this.project(input);
  }
  _scope(input) {
    const scope = enumValue(input.scope, ['project', 'global'], 'scope');
    const projectId = scope === 'project' ? text(input.projectId, 'projectId', 128) : null;
    if (projectId) this.project({ id: projectId });
    return { scope, projectId };
  }
  _raw(memoryId) {
    const row = this.db.prepare('SELECT * FROM memories WHERE id=?').get(memoryId);
    assert(row, 'NOT_FOUND', 'Memory not found.'); return row;
  }
  _version(row, reason) {
    this.db.prepare('INSERT INTO versions(memory_id,revision,content,conditions,kind,status,locked,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.revision, row.content, row.conditions, row.kind, row.status, row.locked, reason, this.now());
  }
  _index(row) {
    this.db.prepare('DELETE FROM memories_fts WHERE memory_id=?').run(row.id);
    if (row.status === 'active') this.db.prepare('INSERT INTO memories_fts(memory_id,tokens) VALUES(?,?)').run(row.id, tokens(`${row.content} ${row.conditions}`, 2048).join(' '));
  }
  _putSources(sources) {
    for (const source of sources) {
      assert(source && ['session','file','manual'].includes(source.kind), 'INVALID_SOURCE', 'Invalid evidence kind.');
      text(source.id, 'sourceId', 256);
      const createdAt = this._time(source.createdAt, this.now(), 'source.createdAt', false);
      const seq = source.seq === undefined || source.seq === null ? null : integer(source.seq, 'source.seq', 0, 1000000000);
      this.db.prepare('INSERT OR IGNORE INTO sources(id,kind,project_id,session_id,seq,path,excerpt,role,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(source.id, source.kind, source.projectId ?? null, source.sessionId ?? null, seq, source.path ?? null,
          redact(text(source.excerpt, 'source excerpt', 16000, true)), source.role ?? null, createdAt);
    }
  }
  _link(memoryId, sourceIds) {
    for (const sourceId of sourceIds) this.db.prepare('INSERT OR IGNORE INTO memory_sources(memory_id,source_id) VALUES(?,?)').run(memoryId, sourceId);
    if (sourceIds.length) {
      const latest = this.db.prepare(`SELECT MAX(s.created_at) AS at, AVG(CASE WHEN s.role='user' THEN 1.0 WHEN s.role='file' THEN 0.8 WHEN s.role='assistant' THEN 0.2 ELSE 0.5 END) AS quality
        FROM sources s WHERE s.id IN (${sourceIds.map(() => '?').join(',')})`).get(...sourceIds);
      this.db.prepare('UPDATE memories SET last_confirmed_at=?,last_evidence_at=?,source_quality=? WHERE id=?')
        .run(this.now(), latest?.at ?? this.now(), Number(latest?.quality ?? 0.5), memoryId);
    }
  }
  _bounded(value, fallback, name) {
    const next = value === undefined || value === null ? Number(fallback ?? 0.5) : Number(value);
    assert(Number.isFinite(next) && next >= 0 && next <= 1, 'INVALID_INPUT', `${name} must be between 0 and 1.`);
    return next;
  }
  _time(value, fallback, name, nullable = true) {
    if (value === undefined || value === null) { if (fallback !== undefined && fallback !== null) return fallback; assert(nullable, 'INVALID_INPUT', `${name} is required.`); return null; }
    assert(Number.isSafeInteger(value) && value >= 0, 'INVALID_INPUT', `${name} must be a non-negative epoch millisecond.`); return value;
  }
  _lifecycle(input, row = null, manual = false) {
    const confidence = this._bounded(input.confidence, row?.confidence ?? (manual ? 1 : 0.5), 'confidence');
    const directness = this._bounded(input.directness, row?.directness ?? (manual ? 1 : 0.5), 'directness');
    const ambiguity = this._bounded(input.ambiguity, row?.ambiguity ?? 0, 'ambiguity');
    const validFrom = this._time(input.validFrom, row?.valid_from, 'validFrom');
    const validTo = this._time(input.validTo, row?.valid_to, 'validTo');
    assert(validFrom === null || validTo === null || validTo >= validFrom, 'INVALID_INPUT', 'validTo must be after validFrom.');
    return { confidence, directness, ambiguity, validFrom, validTo, observedAt: this._time(input.observedAt, row?.observed_at ?? this.now(), 'observedAt', false),
      supersededBy: input.supersededBy === undefined ? row?.superseded_by ?? null : input.supersededBy,
      conflictGroup: input.conflictGroup === undefined ? row?.conflict_group ?? null : input.conflictGroup,
      sourceQuality: this._bounded(input.sourceQuality, row?.source_quality ?? (manual ? 1 : 0.5), 'sourceQuality') };
  }
  _create(input, sourceIds, reason, manual = false) {
    const { scope, projectId } = this._scope(input);
    const content = safeContent(input.content), conditions = safeContent(input.conditions ?? '', 'conditions', 1000, true);
    assert(safeContent(content) === content, 'INVALID_INPUT', 'Invalid content.');
    const lifecycle = this._lifecycle(input, null, manual);
    const fingerprint = contentHash(content, conditions);
    const existing = this.db.prepare('SELECT * FROM memories WHERE scope=? AND project_id IS ? AND content_hash=? ORDER BY created_at LIMIT 1').get(scope, projectId, fingerprint);
    if (existing) {
      assert(existing.status !== 'forgotten', 'FORGOTTEN', 'This memory was forgotten. Only an explicit restore can bring it back.');
      this._link(existing.id, sourceIds); return existing.id;
    }
    const memoryId = id(), now = this.now();
    this.db.prepare(`INSERT INTO memories(id,scope,project_id,kind,content,conditions,content_hash,status,locked,revision,
      confidence,directness,ambiguity,valid_from,valid_to,observed_at,superseded_by,conflict_group,source_quality,last_evidence_at,
      created_at,updated_at,last_confirmed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(memoryId, scope, projectId, enumValue(input.kind ?? 'fact', KINDS, 'kind'), content, conditions, fingerprint, 'active', Number(manual), 1,
        lifecycle.confidence, lifecycle.directness, lifecycle.ambiguity, lifecycle.validFrom, lifecycle.validTo, lifecycle.observedAt, lifecycle.supersededBy, lifecycle.conflictGroup,
        lifecycle.sourceQuality, now, now, now, now);
    const row = this._raw(memoryId); this._version(row, reason); this._index(row); this._link(memoryId, sourceIds); return memoryId;
  }
  createMemory(input) {
    return this.tx(() => {
      const sourceId = `manual:${id()}`;
      this._putSources([{ id: sourceId, kind: 'manual', projectId: input.scope === 'project' ? input.projectId : null, excerpt: safeContent(input.content), role: 'user' }]);
      return this.get({ id: this._create(input, [sourceId], 'Manual creation', true) });
    });
  }
  _update(input, reason, allowLocked = true) {
    const row = this._raw(input.id);
    assert(row.revision === input.expectedRevision, 'REVISION_CONFLICT', 'Memory changed. Reload before editing.');
    assert(row.status !== 'forgotten', 'FORGOTTEN', 'Restore the memory explicitly before editing.');
    assert(allowLocked || !row.locked, 'LOCKED', 'Memory is locked. Unlock it explicitly before accepting a replacement.');
    const content = input.content === undefined ? row.content : safeContent(input.content);
    const conditions = input.conditions === undefined ? row.conditions : safeContent(input.conditions, 'conditions', 1000, true);
    const kind = input.kind === undefined ? row.kind : enumValue(input.kind, KINDS, 'kind');
    const status = input.status === undefined ? row.status : enumValue(input.status, ['active','disabled','superseded'], 'status');
    const lifecycle = this._lifecycle(input, row);
    const lifecycleChanged = lifecycle.confidence !== Number(row.confidence ?? 0.5) || lifecycle.directness !== Number(row.directness ?? 0.5) || lifecycle.ambiguity !== Number(row.ambiguity ?? 0)
      || lifecycle.validFrom !== row.valid_from || lifecycle.validTo !== row.valid_to || lifecycle.observedAt !== row.observed_at || lifecycle.supersededBy !== row.superseded_by
      || lifecycle.conflictGroup !== row.conflict_group || lifecycle.sourceQuality !== Number(row.source_quality ?? 0.5);
    const changed = content !== row.content || conditions !== row.conditions || kind !== row.kind;
    assert(input.locked === undefined || typeof input.locked === 'boolean', 'INVALID_INPUT', 'locked must be boolean.');
    const locked = input.locked === undefined ? (allowLocked && changed ? 1 : row.locked) : Number(input.locked);
    if (!changed && !lifecycleChanged && status === row.status && locked === row.locked) return row.id;
    const fingerprint = contentHash(content, conditions);
    assert(!this.db.prepare("SELECT id FROM memories WHERE scope=? AND project_id IS ? AND content_hash=? AND status='forgotten' AND id<>?").get(row.scope, row.project_id, fingerprint, row.id), 'FORGOTTEN', 'This content was forgotten; use explicit restore.');
    this.db.prepare(`UPDATE memories SET content=?,conditions=?,kind=?,content_hash=?,status=?,locked=?,revision=revision+1,
      confidence=?,directness=?,ambiguity=?,valid_from=?,valid_to=?,observed_at=?,superseded_by=?,conflict_group=?,source_quality=?,last_evidence_at=?,updated_at=? WHERE id=?`)
      .run(content, conditions, kind, fingerprint, status, locked, lifecycle.confidence, lifecycle.directness, lifecycle.ambiguity, lifecycle.validFrom, lifecycle.validTo, lifecycle.observedAt, lifecycle.supersededBy,
        lifecycle.conflictGroup, lifecycle.sourceQuality, lifecycleChanged ? this.now() : row.last_evidence_at, changed || lifecycleChanged ? this.now() : row.updated_at, row.id);
    const next = this._raw(row.id); this._version(next, reason); this._index(next); return row.id;
  }
  updateMemory(input) { return this.tx(() => this.get({ id: this._update(input, 'Manual edit') })); }
  forget(input) {
    return this.tx(() => {
      const row = this._raw(input.id);
      assert(row.revision === input.expectedRevision, 'REVISION_CONFLICT', 'Memory changed. Reload before forgetting.');
      if (row.status !== 'forgotten') {
        this.db.prepare("UPDATE memories SET status='forgotten',locked=1,revision=revision+1 WHERE id=?").run(row.id);
        this.db.prepare('INSERT OR IGNORE INTO source_ignores(source_id,memory_id,created_at) SELECT source_id,memory_id,? FROM memory_sources WHERE memory_id=?').run(this.now(), row.id);
        this._version(this._raw(row.id), 'Explicitly forgotten; source replay is blocked'); this._index(this._raw(row.id));
      }
      return this.get(input);
    });
  }
  restore(input) {
    return this.tx(() => {
      const row = this._raw(input.id);
      assert(row.revision === input.expectedRevision, 'REVISION_CONFLICT', 'Memory changed. Reload before restoring.');
      assert(row.status === 'forgotten', 'INVALID_STATE', 'Only forgotten memories can be restored.');
      this.db.prepare("UPDATE memories SET status='active',locked=1,revision=revision+1 WHERE id=?").run(row.id);
      this.db.prepare('DELETE FROM source_ignores WHERE memory_id=?').run(row.id);
      this._version(this._raw(row.id), 'Explicitly restored by user'); this._index(this._raw(row.id)); return this.get(input);
    });
  }
  proposalDetails(row) {
    const item = proposal(row);
    if (!item) return null;
    item.evidence = item.sourceIds.map(sourceId => {
      const source = this.db.prepare('SELECT id,kind,project_id AS projectId,session_id AS sessionId,seq,path,excerpt,role,created_at AS createdAt FROM sources WHERE id=?').get(sourceId);
      const saved = item.evidence.find(entry => entry.sourceId === sourceId) ?? {};
      return source ? { sourceId: source.id, ...source, ...(saved.quote ? { quote: saved.quote, quoteHash: saved.quoteHash ?? contentHash(saved.quote) } : {}) } : { sourceId, ...saved };
    });
    return item;
  }
  get({ id: memoryId }) {
    const item = memory(this.db.prepare(`${memorySelect} WHERE m.id=?`).get(memoryId));
    assert(item, 'NOT_FOUND', 'Memory not found.');
    return { ...item,
      versions: this.db.prepare('SELECT revision,content,conditions,kind,status,locked,reason,created_at AS createdAt FROM versions WHERE memory_id=? ORDER BY revision DESC LIMIT 200').all(memoryId),
      sources: this.db.prepare('SELECT s.id,s.kind,s.project_id AS projectId,s.session_id AS sessionId,s.seq,s.path,s.excerpt,s.role,s.created_at AS createdAt FROM sources s JOIN memory_sources ms ON s.id=ms.source_id WHERE ms.memory_id=? ORDER BY s.created_at DESC LIMIT 100').all(memoryId),
      usages: this.db.prepare('SELECT session_id AS sessionId,turn,revision,created_at AS createdAt FROM usages WHERE memory_id=? ORDER BY created_at DESC LIMIT 100').all(memoryId),
      historyLimits: { versions: 200, sources: 100, usages: 100 } };
  }
  list(input = {}) {
    const clauses = [], values = [];
    if (input.scope && input.scope !== 'all') { enumValue(input.scope, ['project','global'], 'scope'); clauses.push('m.scope=?'); values.push(input.scope); }
    if (input.projectId) { clauses.push('m.project_id=?'); values.push(input.projectId); }
    if (Object.hasOwn(input, 'visibleProjectId')) { clauses.push("(m.scope='global' OR m.project_id=?)"); values.push(input.visibleProjectId ?? null); }
    if ((input.status ?? 'active') !== 'all') { clauses.push('m.status=?'); values.push(enumValue(input.status ?? 'active', STATUSES, 'status')); }
    if (input.query?.trim()) { clauses.push("(m.content LIKE ? ESCAPE '\\' OR m.conditions LIKE ? ESCAPE '\\')"); const q = `%${text(input.query, 'query', 1000).replace(/[\\%_]/g, '\\$&')}%`; values.push(q, q); }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const limit = integer(input.limit ?? 100, 'limit', 1, 500), offset = integer(input.offset ?? 0, 'offset', 0, 1000000);
    return { items: this.db.prepare(`${memorySelect}${where} ORDER BY m.updated_at DESC,m.id LIMIT ? OFFSET ?`).all(...values, limit, offset).map(memory),
      total: this.db.prepare(`SELECT COUNT(*) AS n FROM memories m${where}`).get(...values).n };
  }
  candidates({ projectId, limit = 200 }) {
    return this.db.prepare(`${memorySelect} WHERE m.scope='global' OR m.project_id=? ORDER BY m.updated_at DESC LIMIT ?`).all(projectId ?? null, integer(limit, 'limit', 1, 1000)).map(memory);
  }
  ignoredSources({ ids }) { return { ids: ids.filter(sourceId => this.db.prepare('SELECT 1 FROM source_ignores WHERE source_id=? LIMIT 1').get(sourceId)) }; }
  _stage(input, jobId, forcePending = true) {
    const scope = this._scope(input), sourceIds = [...new Set(input.sourceIds ?? [])];
    assert(sourceIds.length > 0 && sourceIds.length <= 30, 'INVALID_SOURCE', 'Every proposal needs bounded source evidence.');
    for (const sourceId of sourceIds) {
      const source = this.db.prepare('SELECT * FROM sources WHERE id=?').get(sourceId);
      assert(source, 'INVALID_SOURCE', 'Unknown evidence source.');
      assert(scope.scope === 'global' || source.project_id === scope.projectId, 'SCOPE_VIOLATION', 'Evidence belongs to another project.');
    }
    const operation = enumValue(input.operation, ['ADD','UPDATE','NOOP','CONFLICT'], 'operation');
    const target = input.targetId ? this._raw(input.targetId) : null;
    if (operation !== 'ADD') assert(target, 'INVALID_TARGET', 'This operation requires an existing memory.');
    if (target) {
      assert(target.scope === scope.scope && target.project_id === scope.projectId, 'SCOPE_VIOLATION', 'Target memory belongs to another scope.');
      if (target.status === 'forgotten') return null;
    }
    if (target && sourceIds.some(sourceId => this.db.prepare('SELECT 1 FROM source_ignores WHERE source_id=? AND memory_id=? LIMIT 1').get(sourceId, target.id))) return null;
    const content = safeContent(input.content || target?.content), conditions = safeContent(input.conditions ?? target?.conditions ?? '', 'conditions', 1000, true);
    if (this.db.prepare("SELECT id FROM memories WHERE scope=? AND project_id IS ? AND content_hash=? AND status='forgotten'").get(scope.scope, scope.projectId, contentHash(content, conditions))) return null;
    const expectedRevision = input.expectedRevision ?? target?.revision ?? null;
    const matching = !target || target.revision === expectedRevision;
    const auto = !forcePending && scope.scope === 'project' && matching && (!target || (!target.locked && target.status === 'active')) && operation !== 'CONFLICT';
    const proposalId = id();
    const evidence = Array.isArray(input.evidence) ? input.evidence : sourceIds.map(sourceId => {
      const source = this.db.prepare('SELECT excerpt FROM sources WHERE id=?').get(sourceId);
      return { sourceId, ...(source?.excerpt?.includes(input.content ?? '') && String(input.content ?? '').length <= 2000 ? { quote: input.content } : {}) };
    });
    assert(evidence.length > 0 && evidence.length <= 8 && evidence.every(item => item?.sourceId && sourceIds.includes(item.sourceId)), 'INVALID_SOURCE', 'Proposal evidence is invalid.');
    const safeEvidence = evidence.map(item => {
      const source = this.db.prepare('SELECT excerpt,role FROM sources WHERE id=?').get(item.sourceId);
      const quote = text(item.quote ?? '', 'evidence quote', 2000, true);
      assert(!quote || source.excerpt.includes(quote), 'INVALID_QUOTE', 'Proposal evidence quote is not contained in its source.');
      return { sourceId: item.sourceId, ...(quote ? { quote, quoteHash: item.quoteHash ?? contentHash(quote) } : {}), role: item.role ?? source.role ?? null };
    });
    this.db.prepare('INSERT INTO proposals(id,project_id,scope,operation,target_id,expected_revision,content,conditions,kind,reason,source_ids,evidence_json,status,created_at,job_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(proposalId, scope.projectId, scope.scope, matching ? operation : 'CONFLICT', target?.id ?? null, expectedRevision,
        content, conditions, enumValue(input.kind ?? target?.kind ?? 'fact', KINDS, 'kind'), text(input.reason ?? 'Evidence reconciliation', 'reason', 2000),
        json(sourceIds), json(safeEvidence), 'pending', this.now(), jobId ?? null);
    if (!forcePending && operation === 'NOOP' && matching && target.status !== 'forgotten' && contentHash(target.content, target.conditions) === contentHash(content, conditions)) {
      this._link(target.id, sourceIds); this.db.prepare("UPDATE proposals SET status='accepted' WHERE id=?").run(proposalId);
    } else if (auto) this._accept(proposalId);
    return proposalId;
  }
  stageProposal({ proposal: item, sources = [] }) {
    return this.tx(() => { this._putSources(sources); const proposalId = this._stage(item, null, true); return proposalId ? this.proposalDetails(this.db.prepare('SELECT * FROM proposals WHERE id=?').get(proposalId)) : { status: 'rejected', reason: 'Forgotten source or content is blocked.' }; });
  }
  _accept(proposalId) {
    const row = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(proposalId);
    assert(row?.status === 'pending', 'INVALID_STATE', 'Proposal is not pending.');
    const item = proposal(row);
    assert(item.operation !== 'CONFLICT', 'CONFLICT_PROPOSAL', 'Conflict proposals require explicit resolution and cannot be accepted.');
    const sourceIds = item.sourceIds;
    let memoryId;
    if (item.operation === 'ADD') memoryId = this._create(item, sourceIds, item.reason);
    else {
      const target = this._raw(item.targetId);
      if (target.revision !== item.expectedRevision || target.status === 'forgotten') {
        this.db.prepare("UPDATE proposals SET status='stale' WHERE id=?").run(proposalId); return;
      }
      assert(target.scope === item.scope && target.project_id === item.projectId, 'SCOPE_VIOLATION', 'Target scope changed.');
      assert(!sourceIds.some(sourceId => this.db.prepare('SELECT 1 FROM source_ignores WHERE source_id=? AND memory_id=? LIMIT 1').get(sourceId, target.id)), 'FORGOTTEN', 'Proposal contains evidence forgotten for this memory.');
      if (item.operation === 'NOOP') {
        assert(contentHash(target.content, target.conditions) === contentHash(item.content, item.conditions), 'INVALID_NOOP', 'NOOP cannot replace content.');
        memoryId = target.id;
      } else memoryId = this._update({ id: target.id, expectedRevision: item.expectedRevision, content: item.content, conditions: item.conditions, kind: item.kind }, item.reason, false);
      this._link(memoryId, sourceIds);
    }
    this.db.prepare("UPDATE proposals SET status='accepted' WHERE id=?").run(proposalId);
  }
  resolve({ id: proposalId, decision }) {
    enumValue(decision, ['accept','reject'], 'decision');
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(proposalId);
      assert(row, 'NOT_FOUND', 'Proposal not found.');
      assert(row.status === 'pending', 'INVALID_STATE', 'Proposal is not pending.');
      if (decision === 'accept') this._accept(proposalId);
      else this.db.prepare("UPDATE proposals SET status='rejected' WHERE id=?").run(proposalId);
      return this.proposalDetails(this.db.prepare('SELECT * FROM proposals WHERE id=?').get(proposalId));
    });
  }
  proposals({ projectId, status = 'pending' } = {}) {
    const clauses = [], values = [];
    if (projectId) { clauses.push('project_id=?'); values.push(projectId); }
    if (status !== 'all') { clauses.push('status=?'); values.push(enumValue(status, ['pending','accepted','rejected','stale'], 'status')); }
    return { items: this.db.prepare(`SELECT * FROM proposals${clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 500`).all(...values).map(row => this.proposalDetails(row)) };
  }
  queueJob(input) {
    const kind = enumValue(input.kind, ['summarize','initialize','reindex'], 'kind');
    if (input.sessionId) {
      const existing = this.db.prepare("SELECT * FROM jobs WHERE session_id=? AND status IN ('queued','running') ORDER BY created_at LIMIT 1").get(input.sessionId);
      if (existing) return job(existing);
    }
    if (kind === 'initialize') {
      const existing = this.db.prepare("SELECT * FROM jobs WHERE kind='initialize' AND project_id=? AND status IN ('queued','running') LIMIT 1").get(input.projectId);
      if (existing) return job(existing);
    }
    if (kind === 'reindex') {
      const existing = this.db.prepare("SELECT * FROM jobs WHERE kind='reindex' AND status IN ('queued','running') LIMIT 1").get();
      if (existing) return job(existing);
    }
    const jobId = id(), now = this.now();
    this.db.prepare('INSERT INTO jobs(id,kind,project_id,session_id,status,phase,created_at,updated_at,payload,total) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(jobId, kind, input.projectId ?? null, input.sessionId ?? null, 'queued', 'queued', now, now, json(input.payload ?? {}), input.total ?? 0);
    return this.job({ id: jobId });
  }
  job({ id: jobId, internal = false }) { const result = job(this.db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId), internal); assert(result, 'NOT_FOUND', 'Job not found.'); return result; }
  jobs({ projectId } = {}) {
    return { items: this.db.prepare(`SELECT * FROM jobs ${projectId ? 'WHERE project_id=?' : ''} ORDER BY created_at DESC LIMIT 200`).all(...(projectId ? [projectId] : [])).map(v => job(v)) };
  }
  nextJob() { return job(this.db.prepare("SELECT * FROM jobs WHERE status='queued' AND not_before<=? ORDER BY created_at LIMIT 1").get(this.now()), true); }
  startJob({ id: jobId }) {
    const change = this.db.prepare("UPDATE jobs SET status='running',phase='preparing',attempts=attempts+1,updated_at=?,error=NULL WHERE id=? AND status='queued'").run(this.now(), jobId);
    assert(change.changes, 'INVALID_STATE', 'Job is no longer queued.'); return this.job({ id: jobId, internal: true });
  }
  deferJob({ id: jobId, delay = 15000 }) {
    this.db.prepare("UPDATE jobs SET not_before=?,phase='waiting for idle',updated_at=? WHERE id=? AND status='queued'").run(this.now() + delay, this.now(), jobId);
  }
  resetIndex() {
    return this.tx(() => {
      this.db.exec('DELETE FROM embeddings; DELETE FROM memories_fts;');
      for (const row of this.db.prepare("SELECT * FROM memories WHERE status='active'").all()) this._index(row);
    });
  }
  clearAll() {
    return this.tx(() => {
      const counts = {};
      for (const table of ['proposals','jobs','sessions','deliveries','usages','source_ignores','memory_sources','versions','embeddings','memories','sources','project_roots','projects']) {
        counts[table] = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
      }
      this.db.exec(`DELETE FROM deliveries; DELETE FROM usages; DELETE FROM source_ignores; DELETE FROM memory_sources;
        DELETE FROM embeddings; DELETE FROM proposals; DELETE FROM jobs; DELETE FROM sessions; DELETE FROM versions;
        DELETE FROM memories_fts; DELETE FROM memories; DELETE FROM sources; DELETE FROM project_roots; DELETE FROM projects;`);
      return { cleared: true, counts, stats: this.info().stats };
    });
  }
  progress({ id: jobId, phase, progress = 0, total = 0 }) {
    this.db.prepare("UPDATE jobs SET phase=?,progress=?,total=?,updated_at=? WHERE id=? AND status='running'").run(text(phase, 'phase', 200), progress, total, this.now(), jobId);
  }
  finishJob({ id: jobId, error = null, interrupted = false }) {
    const current = this.job({ id: jobId, internal: true });
    if (current.status !== 'running') return current;
    const retry = Boolean(error) && (interrupted || current.attempts < 3);
    this.db.prepare('UPDATE jobs SET status=?,phase=?,error=?,updated_at=?,not_before=? WHERE id=?')
      .run(error ? (retry ? 'queued' : 'failed') : 'completed', error ? (retry ? 'retrying' : 'failed') : 'completed', error,
        this.now(), retry ? this.now() + (interrupted ? 0 : 60000 * 2 ** (current.attempts - 1)) : 0, jobId);
    if (error && !retry && current.sessionId) this.db.prepare('UPDATE sessions SET blocked_seq=MAX(blocked_seq,?) WHERE id=?').run(current.payload.to ?? -1, current.sessionId);
    return this.job({ id: jobId });
  }
  cancel({ id: jobId }) {
    return this.tx(() => {
      const current = this.job({ id: jobId, internal: true });
      assert(['queued','running','failed'].includes(current.status), 'INVALID_STATE', 'This job cannot be cancelled.');
      this.db.prepare("UPDATE jobs SET status='cancelled',phase='cancelled',updated_at=? WHERE id=?").run(this.now(), jobId);
      if (current.sessionId) this.db.prepare('UPDATE sessions SET blocked_seq=MAX(blocked_seq,?) WHERE id=?').run(current.payload.to ?? -1, current.sessionId);
      return this.job({ id: jobId });
    });
  }
  bindJobProject({ id: jobId, projectId }) {
    const current = this.job({ id: jobId, internal: true });
    assert(current.kind === 'summarize' && current.status === 'failed', 'INVALID_STATE', 'Only failed summary jobs can be repaired.');
    assert(!current.projectId && projectId, 'INVALID_INPUT', 'This summary job already has a project or no project was supplied.');
    const session = current.sessionId ? this.session({ id: current.sessionId }) : null;
    assert(session?.projectId === projectId, 'PROJECT_SCOPE', 'The repaired job project does not match its session.');
    this.db.prepare('UPDATE jobs SET project_id=?,updated_at=? WHERE id=?').run(projectId, this.now(), jobId);
    return this.job({ id: jobId });
  }
  retry({ id: jobId }) {
    return this.tx(() => {
      const current = this.job({ id: jobId, internal: true });
      assert(['failed','cancelled'].includes(current.status), 'INVALID_STATE', 'Only failed or cancelled jobs can be retried.');
      if (current.sessionId) {
        const s = this.session({ id: current.sessionId });
        assert(s && s.cursor === current.payload.from, 'STALE_JOB', 'The session cursor has moved. Summarize the remaining range instead.');
        assert(!this.db.prepare("SELECT 1 FROM jobs WHERE session_id=? AND status IN ('queued','running') LIMIT 1").get(current.sessionId), 'JOB_BUSY', 'Another summary is already queued for this session.');
        this.db.prepare('UPDATE sessions SET blocked_seq=-1 WHERE id=?').run(current.sessionId);
      }
      this.db.prepare("UPDATE jobs SET status='queued',phase='queued',attempts=0,progress=0,error=NULL,not_before=0,updated_at=? WHERE id=?").run(this.now(), jobId);
      return this.job({ id: jobId });
    });
  }
  recover() {
    this.db.prepare("UPDATE jobs SET status='queued',phase='interrupted; resuming',not_before=0,updated_at=? WHERE status='running'").run(this.now());
    this.db.prepare('UPDATE sessions SET running=0').run();
    this.db.prepare('DELETE FROM deliveries WHERE (delivered_at IS NOT NULL AND created_at<?) OR created_at<?').run(this.now() - 7 * 86400000, this.now() - 90 * 86400000);
    return this.info();
  }
  commitBatch({ jobId, groups = [], cursor = null, automatic = false }) {
    return this.tx(() => {
      const current = this.job({ id: jobId, internal: true });
      assert(current.status === 'running', 'CANCELLED', 'Job was cancelled before commit.');
      if (cursor) {
        const session = this.session({ id: cursor.sessionId });
        assert(current.sessionId === cursor.sessionId && session && session.cursor === cursor.from && cursor.to >= cursor.from,
          'CURSOR_CONFLICT', 'Summary cursor changed; nothing was committed.');
        assert(Number.isSafeInteger(current.payload.from) && Number.isSafeInteger(current.payload.to)
          && current.payload.from === cursor.from && cursor.to <= current.payload.to,
          'CURSOR_CONFLICT', 'Summary cursor is outside the durable job range; nothing was committed.');
      }
      let count = 0;
      for (const group of groups) {
        this._putSources(group.sources);
        const allowed = new Set(group.sources.map(source => source.id));
        for (const item of group.operations) {
          assert(item.scope === 'global' || item.projectId === group.projectId, 'SCOPE_VIOLATION', 'Generated memory belongs to another project.');
          assert(item.sourceIds.every(sourceId => allowed.has(sourceId)), 'INVALID_SOURCE', 'Generated memory cites an unknown source.');
          if (current.kind === 'summarize') {
            assert(item.sourceIds.every(sourceId => group.sources.find(source => source.id === sourceId)?.role === 'user'),
              'UNSUPPORTED_CLAIM', 'Conversation summaries require direct human evidence; assistant text is context only.');
          }
          // The model's confidence is not authority: auto-apply only literal human evidence, never files or assistant claims.
          const human = item.sourceIds.every(sourceId => group.sources.find(s => s.id === sourceId)?.role === 'user');
          const literal = item.sourceIds.some(sourceId => group.sources.find(s => s.id === sourceId)?.excerpt.includes(item.content))
            && (!item.conditions || item.sourceIds.some(sourceId => group.sources.find(s => s.id === sourceId)?.excerpt.includes(item.conditions)));
          const auto = automatic && human && literal && item.confidence >= 0.95 && item.direct === true && item.scope === 'project' && ['ADD','NOOP'].includes(item.operation);
          if (this._stage(item, jobId, !auto)) count++;
        }
      }
      const hasSourceBatch = groups.some(group => Array.isArray(group.sources) && group.sources.length > 0);
      const hasOperations = groups.some(group => Array.isArray(group.operations) && group.operations.length > 0);
      if (cursor && (hasOperations || !hasSourceBatch)) {
        this.db.prepare('UPDATE sessions SET cursor=?,due_at=CASE WHEN activity_seq>? THEN due_at ELSE NULL END,blocked_seq=-1 WHERE id=?')
          .run(cursor.to, cursor.to, cursor.sessionId);
      } else if (cursor && hasSourceBatch) {
        // Preserve the source range for an explicit retry; prevent idle automation from looping forever.
        this.db.prepare('UPDATE sessions SET blocked_seq=MAX(blocked_seq,?),due_at=NULL WHERE id=?').run(cursor.to, cursor.sessionId);
      }
      if (current.kind === 'initialize' && current.projectId) this.db.prepare('UPDATE projects SET initialized_at=?,updated_at=? WHERE id=?').run(this.now(), this.now(), current.projectId);
      const phase = hasSourceBatch && !hasOperations ? 'completed; no durable memories' : 'completed';
      this.db.prepare("UPDATE jobs SET status='completed',phase=?,proposal_count=?,progress=total,updated_at=?,error=NULL WHERE id=?").run(phase, count, this.now(), jobId);
      return this.job({ id: jobId });
    });
  }
  session({ id: sessionId }) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId);
    return row ? { id: row.id, projectId: row.project_id, cwd: row.cwd, title: row.title, cursor: row.cursor,
      activitySeq: row.activity_seq, lastActivityAt: row.last_activity_at, running: Boolean(row.running), dueAt: row.due_at,
      blockedSeq: row.blocked_seq, pending: row.activity_seq > row.cursor } : null;
  }
  trackSession(input) {
    const existing = this.session(input);
    if (!existing) {
      this.db.prepare('INSERT INTO sessions(id,project_id,cwd,title,cursor,activity_seq,last_activity_at,running,due_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(input.id, input.projectId ?? null, input.cwd ?? null, input.title ?? '', input.baseline ?? input.activitySeq, input.activitySeq,
          input.lastActivityAt, Number(input.running), input.dueAt ?? null);
    } else if (input.activitySeq >= existing.activitySeq) {
      this.db.prepare('UPDATE sessions SET project_id=?,cwd=?,title=?,activity_seq=?,last_activity_at=?,running=?,due_at=? WHERE id=?')
        .run(input.projectId ?? existing.projectId ?? null, input.cwd ?? existing.cwd, input.title ?? existing.title, input.activitySeq, input.lastActivityAt,
          Number(input.running), input.activitySeq > existing.cursor ? input.dueAt ?? null : null, input.id);
    }
    return this.session(input);
  }
  setRunning({ id: sessionId, running }) { this.db.prepare('UPDATE sessions SET running=? WHERE id=?').run(Number(running), sessionId); }
  sessions({ projectId } = {}) {
    return { items: this.db.prepare(`SELECT id FROM sessions ${projectId ? 'WHERE project_id=?' : ''} ORDER BY last_activity_at DESC LIMIT 1000`).all(...(projectId ? [projectId] : [])).map(row => this.session(row)) };
  }
  dueSessions({ idleMinutes }) {
    return this.db.prepare(`SELECT s.id FROM sessions s LEFT JOIN projects p ON p.id=s.project_id
      WHERE s.activity_seq>s.cursor AND s.activity_seq>s.blocked_seq AND s.running=0
      AND (p.auto_summarize IS NULL OR p.auto_summarize=1)
      AND s.last_activity_at + COALESCE(p.idle_minutes,?)*60000 <= ?
      AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.session_id=s.id AND j.status IN ('running','queued'))
      ORDER BY s.last_activity_at LIMIT 20`).all(idleMinutes, this.now()).map(row => this.session(row));
  }
  planDelivery({ sessionId, turn, messageId, refs, deliveryId }) {
    assert(refs.length > 0 && refs.length <= 20, 'INVALID_INPUT', 'Invalid delivery.');
    for (const ref of refs) {
      const row = this._raw(ref.id);
      assert(row.status === 'active' && row.revision === ref.revision, 'REVISION_CONFLICT', 'Memory changed before delivery.');
    }
    this.db.prepare('INSERT INTO deliveries(id,session_id,turn,message_id,refs,created_at) VALUES(?,?,?,?,?,?)')
      .run(deliveryId, sessionId, turn, messageId, json(refs), this.now());
  }
  recordDelivery({ deliveryId, sessionId, turn, messageId, at }) {
    return this.tx(() => {
      const row = this.db.prepare('SELECT * FROM deliveries WHERE id=?').get(deliveryId);
      if (!row || row.session_id !== sessionId || row.turn !== turn || row.message_id !== messageId) return { inserted: 0 };
      let inserted = 0;
      for (const ref of parse(row.refs)) {
        if (!this.db.prepare('SELECT 1 FROM versions WHERE memory_id=? AND revision=?').get(ref.id, ref.revision)) continue;
        inserted += Number(this.db.prepare('INSERT OR IGNORE INTO usages(session_id,turn,memory_id,revision,created_at,delivery_id) VALUES(?,?,?,?,?,?)')
          .run(sessionId, turn, ref.id, ref.revision, at ?? this.now(), deliveryId).changes);
      }
      this.db.prepare('UPDATE deliveries SET delivered_at=COALESCE(delivered_at,?) WHERE id=?').run(at ?? this.now(), deliveryId);
      return { inserted };
    });
  }
  pendingDeliveries() {
    return { items: this.db.prepare('SELECT id AS deliveryId,session_id AS sessionId,turn,message_id AS messageId,created_at AS createdAt FROM deliveries WHERE delivered_at IS NULL ORDER BY created_at LIMIT 1000').all() };
  }
  embeddingWork({ fingerprint, limit = 100 }) {
    return { items: this.db.prepare(`SELECT m.id,m.content,m.conditions,m.content_hash AS contentHash FROM memories m
      LEFT JOIN embeddings e ON e.memory_id=m.id WHERE m.status='active' AND (e.memory_id IS NULL OR e.fingerprint<>? OR e.content_hash<>m.content_hash)
      ORDER BY m.updated_at LIMIT ?`).all(fingerprint, integer(limit, 'limit', 1, 500)) };
  }
  putEmbedding({ id: memoryId, contentHash: fingerprintOfText, fingerprint, vector }) {
    assert(Array.isArray(vector) && vector.length === 384 && vector.every(Number.isFinite), 'INVALID_VECTOR', 'Expected a finite 384-dimensional embedding.');
    const row = this._raw(memoryId);
    if (row.content_hash !== fingerprintOfText || row.status !== 'active') return { stored: false };
    const values = Float32Array.from(vector), bytes = Buffer.from(values.buffer);
    this.db.prepare('INSERT INTO embeddings(memory_id,content_hash,fingerprint,dimensions,vector) VALUES(?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET content_hash=excluded.content_hash,fingerprint=excluded.fingerprint,dimensions=excluded.dimensions,vector=excluded.vector')
      .run(memoryId, fingerprintOfText, fingerprint, vector.length, bytes);
    return { stored: true };
  }
  recall({ projectId = null, query, vector = null, fingerprint = null, limit = 8, asOf = this.now() }) {
    integer(limit, 'limit', 1, 20); this._time(asOf, this.now(), 'asOf', false);
    const words = tokens(text(query, 'query', 16000), 48), ranks = new Map();
    const valid = "m.status='active' AND (m.valid_from IS NULL OR m.valid_from<=?) AND (m.valid_to IS NULL OR m.valid_to>?) AND (m.conflict_group IS NULL OR NOT EXISTS (SELECT 1 FROM memories c WHERE c.conflict_group=m.conflict_group AND c.status='active' AND c.id<>m.id AND (c.updated_at>m.updated_at OR (c.updated_at=m.updated_at AND c.id>m.id))))";
    const add = (row, score, source, rank = null) => {
      const prev = ranks.get(row.id) ?? { row, score: 0, keyword: false, cosine: 0, keywordRank: null, vectorRank: null };
      prev.score += score;
      if (source === 'keyword') { prev.keyword = true; prev.keywordRank = rank; } else { prev.cosine = Math.max(prev.cosine, source); prev.vectorRank = rank; }
      ranks.set(row.id, prev);
    };
    if (words.length) {
      const match = words.map(word => `"${word.replaceAll('"', '""')}"`).join(' OR ');
      const rows = this.db.prepare(`SELECT m.*,bm25(memories_fts) AS rank FROM memories_fts JOIN memories m ON m.id=memories_fts.memory_id
        WHERE memories_fts MATCH ? AND ${valid} AND (m.scope='global' OR m.project_id=?) ORDER BY rank LIMIT 80`).all(match, asOf, asOf, projectId);
      rows.forEach((row, i) => add(row, 1 / (60 + i + 1), 'keyword', i + 1));
    }
    let mode = 'keyword';
    if (Array.isArray(vector) && vector.length === 384 && vector.every(Number.isFinite) && fingerprint) {
      const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
      const scored = [];
      if (norm > 0) for (const row of this.db.prepare(`SELECT m.*,e.vector FROM embeddings e JOIN memories m ON m.id=e.memory_id
        WHERE e.fingerprint=? AND e.dimensions=384 AND e.content_hash=m.content_hash AND ${valid} AND (m.scope='global' OR m.project_id=?)`).iterate(fingerprint, asOf, asOf, projectId)) {
        const bytes = row.vector;
        if (bytes.byteLength !== 384 * 4) continue;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let dot = 0, squared = 0;
        for (let i = 0; i < 384; i++) { const v = view.getFloat32(i * 4, true); dot += vector[i] * v; squared += v * v; }
        const cosine = squared > 0 ? dot / (norm * Math.sqrt(squared)) : 0;
        if (cosine >= 0.8) scored.push({ row, cosine });
      }
      scored.sort((a, b) => b.cosine - a.cosine || String(a.row.id).localeCompare(String(b.row.id))).slice(0, 80).forEach((entry, i) => add(entry.row, 1 / (60 + i + 1), entry.cosine, i + 1));
      mode = 'hybrid';
    }
    const ranked = [...ranks.values()].sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at || String(a.row.id).localeCompare(String(b.row.id))).slice(0, limit);
    return { items: ranked.map(entry => ({ ...memory(this.db.prepare(`${memorySelect} WHERE m.id=?`).get(entry.row.id)),
      recallScore: Number(entry.score.toFixed(6)), matchType: entry.keyword && entry.cosine ? 'hybrid' : entry.keyword ? 'keyword' : 'semantic',
      keywordRank: entry.keywordRank, cosine: entry.cosine || null, vectorRank: entry.vectorRank,
      rationale: entry.keyword && entry.cosine ? 'keyword+semantic match' : entry.keyword ? 'keyword match' : 'semantic match' })), mode };
  }
}

export const STORE_METHODS = Object.freeze(['info','ensureProject','project','projects','projectUpdate','createMemory','updateMemory','forget','restore','get','list','candidates','ignoredSources','stageProposal','resolve','proposals','queueJob','job','jobs','nextJob','startJob','deferJob','resetIndex','progress','finishJob','cancel','bindJobProject','retry','recover','commitBatch','session','trackSession','setRunning','sessions','dueSessions','planDelivery','recordDelivery','pendingDeliveries','embeddingWork','putEmbedding','clearAll','recall']);
