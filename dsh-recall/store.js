import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_NOTE_TEXT = 20000;
const MAX_TITLE = 240;
const MAX_DESCRIPTION = 20000;
const MAX_PROGRESS = 12000;
const MAX_SUMMARY = 24000;

function clean(value, max) { return String(value ?? '').trim().slice(0, max); }
function dayOf(value = Date.now()) { const date = new Date(value); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
function safeDay(value, fallback = dayOf()) { const text = clean(value, 10); return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : fallback; }
function nowIso() { return new Date().toISOString(); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function ensureArray(value) { return Array.isArray(value) ? value : []; }
function initialState() { return { version: 2, notes: [], memories: [], questions: [], tasks: [], updatedAt: nowIso() }; }
function progressFrom(text, date, timestamp = nowIso()) { return { id: randomUUID(), date: safeDay(date), text: clean(text, MAX_PROGRESS), createdAt: timestamp, updatedAt: timestamp }; }
function taskFromLegacy(memory) {
  const text = clean(memory?.summary, MAX_DESCRIPTION);
  if (!text || memory?.kind === 'clarification') return null;
  const timestamp = memory?.createdAt || nowIso();
  return { id: `legacy-${memory.id || randomUUID()}`, title: clean(text.split('\n')[0], MAX_TITLE) || 'Imported task', description: text, status: 'active', progress: [progressFrom(text, memory?.date, timestamp)], createdAt: timestamp, updatedAt: memory?.updatedAt || timestamp, completedAt: null };
}
function normalizeTask(task) {
  if (!task || !clean(task.title, MAX_TITLE)) return null;
  const createdAt = task.createdAt || nowIso();
  const progress = ensureArray(task.progress).map(item => ({ id: item.id || randomUUID(), date: safeDay(item.date, dayOf(createdAt)), text: clean(item.text, MAX_PROGRESS), createdAt: item.createdAt || createdAt, updatedAt: item.updatedAt || item.createdAt || createdAt })).filter(item => item.text);
  const status = task.status === 'completed' ? 'completed' : 'active';
  return { id: clean(task.id, 120) || randomUUID(), title: clean(task.title, MAX_TITLE), description: clean(task.description, MAX_DESCRIPTION), status, progress, createdAt, updatedAt: task.updatedAt || createdAt, completedAt: status === 'completed' ? (task.completedAt || task.updatedAt || createdAt) : null };
}

export function recallDataDir(ctx, configured) {
  if (configured) return configured;
  const profile = ctx?.get?.('profileContext');
  const base = profile?.dir ?? profile?.profileDir ?? process.env.DSH_PROFILE_DIR;
  if (!base) throw Object.assign(new Error('The active DSH profile directory is unavailable.'), { code: 'PROFILE_UNAVAILABLE' });
  return join(base, 'data', 'dsh-recall');
}

export class RecallStore {
  constructor({ ctx, dataDir } = {}) {
    this.dataDir = recallDataDir(ctx, dataDir);
    this.file = join(this.dataDir, 'recall.json');
    this.state = initialState();
    this.ready = this.load();
    this.writeQueue = Promise.resolve();
  }

  async load() {
    await mkdir(this.dataDir, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      const legacyTasks = ensureArray(parsed?.tasks).length ? ensureArray(parsed.tasks) : ensureArray(parsed?.memories).map(taskFromLegacy).filter(Boolean);
      const needsMigration = Number(parsed?.version || 1) < 2 || !Array.isArray(parsed?.tasks);
      this.state = { ...initialState(), ...parsed, version: 2, notes: ensureArray(parsed?.notes), memories: ensureArray(parsed?.memories), questions: ensureArray(parsed?.questions), tasks: legacyTasks.map(normalizeTask).filter(Boolean) };
      if (needsMigration) await this.persist();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await this.persist();
    }
    return this.state;
  }

  async persist() {
    const snapshot = JSON.stringify({ ...this.state, updatedAt: nowIso() }, null, 2);
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, snapshot, 'utf8');
    await rename(temp, this.file);
  }

  async mutate(fn) {
    await this.ready;
    const run = this.writeQueue.then(async () => { const result = await fn(this.state); await this.persist(); return clone(result); });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async read(fn) { await this.ready; return clone(await fn(this.state)); }

  async listNotes({ date, from, to, limit = 100 } = {}) { return this.read(state => state.notes.filter(note => (!date || note.day === date) && (!from || note.createdAt >= from) && (!to || note.createdAt <= to)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200))); }

  async createNote({ title, content, day } = {}) {
    const safeContent = clean(content, MAX_NOTE_TEXT); if (!safeContent) throw Object.assign(new Error('Note content cannot be empty.'), { code: 'NOTE_EMPTY' });
    const timestamp = nowIso(); const note = { id: randomUUID(), day: safeDay(day), title: clean(title, MAX_TITLE), content: safeContent, createdAt: timestamp, updatedAt: timestamp };
    return this.mutate(state => { state.notes.push(note); return note; });
  }

  async updateNote({ id, title, content, day } = {}) {
    if (!id) throw Object.assign(new Error('Note id is required.'), { code: 'NOTE_ID_REQUIRED' });
    return this.mutate(state => { const note = state.notes.find(item => item.id === id); if (!note) throw Object.assign(new Error('Note not found.'), { code: 'NOTE_NOT_FOUND' }); if (title !== undefined) note.title = clean(title, MAX_TITLE); if (content !== undefined) { const next = clean(content, MAX_NOTE_TEXT); if (!next) throw Object.assign(new Error('Note content cannot be empty.'), { code: 'NOTE_EMPTY' }); note.content = next; } if (day !== undefined) note.day = safeDay(day, note.day); note.updatedAt = nowIso(); return note; });
  }

  async deleteNote({ id } = {}) { return this.mutate(state => { const before = state.notes.length; state.notes = state.notes.filter(note => note.id !== id); return { id, deleted: state.notes.length < before }; }); }

  async listTasks({ status = 'active', query, limit = 100 } = {}) {
    const wanted = ['active', 'completed', 'all'].includes(status) ? status : 'active'; const needle = clean(query, 400).toLowerCase();
    return this.read(state => state.tasks.filter(task => (wanted === 'all' || task.status === wanted) && (!needle || `${task.title} ${task.description} ${task.progress.map(item => item.text).join(' ')}`.toLowerCase().includes(needle))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200)));
  }

  async createTask({ title, description = '', date, progressText, progress } = {}) {
    const safeTitle = clean(title, MAX_TITLE); if (!safeTitle) throw Object.assign(new Error('Task title cannot be empty.'), { code: 'TASK_TITLE_EMPTY' });
    const timestamp = nowIso(); const firstProgress = clean(progressText ?? progress, MAX_PROGRESS); const task = { id: randomUUID(), title: safeTitle, description: clean(description, MAX_DESCRIPTION), status: 'active', progress: firstProgress ? [progressFrom(firstProgress, date, timestamp)] : [], createdAt: timestamp, updatedAt: timestamp, completedAt: null };
    return this.mutate(state => { state.tasks.push(task); return task; });
  }

  async updateTask({ id, title, description } = {}) {
    if (!id) throw Object.assign(new Error('Task id is required.'), { code: 'TASK_ID_REQUIRED' });
    return this.mutate(state => { const task = state.tasks.find(item => item.id === id); if (!task) throw Object.assign(new Error('Task not found.'), { code: 'TASK_NOT_FOUND' }); if (title !== undefined) { const next = clean(title, MAX_TITLE); if (!next) throw Object.assign(new Error('Task title cannot be empty.'), { code: 'TASK_TITLE_EMPTY' }); task.title = next; } if (description !== undefined) task.description = clean(description, MAX_DESCRIPTION); task.updatedAt = nowIso(); return task; });
  }

  async addTaskProgress({ id, text, date } = {}) {
    const safeText = clean(text, MAX_PROGRESS); if (!safeText) throw Object.assign(new Error('Progress cannot be empty.'), { code: 'PROGRESS_EMPTY' });
    return this.mutate(state => { const task = state.tasks.find(item => item.id === id); if (!task) throw Object.assign(new Error('Task not found.'), { code: 'TASK_NOT_FOUND' }); if (task.status === 'completed') throw Object.assign(new Error('Completed tasks cannot receive new progress.'), { code: 'TASK_COMPLETED' }); const timestamp = nowIso(); task.progress.push(progressFrom(safeText, date, timestamp)); task.updatedAt = timestamp; return task; });
  }

  async updateTaskProgress({ id, progressId, text, date } = {}) {
    return this.mutate(state => { const task = state.tasks.find(item => item.id === id); if (!task) throw Object.assign(new Error('Task not found.'), { code: 'TASK_NOT_FOUND' }); const item = task.progress.find(entry => entry.id === progressId); if (!item) throw Object.assign(new Error('Progress not found.'), { code: 'PROGRESS_NOT_FOUND' }); if (text !== undefined) { const next = clean(text, MAX_PROGRESS); if (!next) throw Object.assign(new Error('Progress cannot be empty.'), { code: 'PROGRESS_EMPTY' }); item.text = next; } if (date !== undefined) item.date = safeDay(date, item.date); item.updatedAt = nowIso(); task.updatedAt = item.updatedAt; return task; });
  }

  async completeTask({ id } = {}) { return this.mutate(state => { const task = state.tasks.find(item => item.id === id); if (!task) throw Object.assign(new Error('Task not found.'), { code: 'TASK_NOT_FOUND' }); const timestamp = nowIso(); task.status = 'completed'; task.completedAt = timestamp; task.updatedAt = timestamp; return task; }); }
  async reopenTask({ id } = {}) { return this.mutate(state => { const task = state.tasks.find(item => item.id === id); if (!task) throw Object.assign(new Error('Task not found.'), { code: 'TASK_NOT_FOUND' }); task.status = 'active'; task.completedAt = null; task.updatedAt = nowIso(); return task; }); }

  async listMemories({ limit = 100, query } = {}) { const needle = clean(query, 400).toLowerCase(); return this.read(state => state.memories.filter(memory => !needle || `${memory.summary} ${memory.date} ${memory.kind}`.toLowerCase().includes(needle)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200))); }
  async saveMemory({ date, summary, kind = 'legacy', sourceNoteIds = [], sourceQuestionIds = [] } = {}) { const text = clean(summary, MAX_SUMMARY); if (!text) throw Object.assign(new Error('Memory summary cannot be empty.'), { code: 'MEMORY_EMPTY' }); return this.mutate(state => { const memory = { id: randomUUID(), date: safeDay(date), kind: clean(kind, 30) || 'legacy', summary: text, sourceNoteIds: ensureArray(sourceNoteIds).slice(0, 100), sourceQuestionIds: ensureArray(sourceQuestionIds).slice(0, 100), createdAt: nowIso() }; state.memories.push(memory); return { deprecated: true, memory }; }); }

  async saveReview({ date, tasks = [], updates = [], questions = [] } = {}) {
    const items = ensureArray(tasks).length ? ensureArray(tasks) : ensureArray(updates);
    return this.mutate(state => {
      const reviewDate = safeDay(date); const created = []; const updated = []; const skipped = [];
      for (const item of items) {
        const taskId = clean(item?.taskId || item?.id, 120); const progressText = clean(item?.progressText ?? item?.progress ?? item?.text, MAX_PROGRESS); let task = taskId ? state.tasks.find(entry => entry.id === taskId && entry.status === 'active') : null;
        if (taskId && !task) { skipped.push({ taskId, reason: 'TASK_NOT_ACTIVE' }); continue; }
        if (!task) {
          const title = clean(item?.title, MAX_TITLE); if (!title || !progressText) { skipped.push({ title, reason: 'TITLE_AND_PROGRESS_REQUIRED' }); continue; }
          const timestamp = nowIso(); task = { id: randomUUID(), title, description: clean(item?.description, MAX_DESCRIPTION), status: 'active', progress: [progressFrom(progressText, item?.date || reviewDate, timestamp)], createdAt: timestamp, updatedAt: timestamp, completedAt: null }; state.tasks.push(task); created.push(task); continue;
        }
        if (item?.description !== undefined) task.description = clean(item.description, MAX_DESCRIPTION);
        if (item?.title !== undefined && clean(item.title, MAX_TITLE)) task.title = clean(item.title, MAX_TITLE);
        if (progressText) task.progress.push(progressFrom(progressText, item?.date || reviewDate));
        task.updatedAt = nowIso(); updated.push(task);
      }
      return { created, updated, skipped, questions: [], questionsDisabled: true };
    });
  }

  async pendingQuestions() { return []; }
  async answerQuestion() { throw Object.assign(new Error('Question workflow is disabled.'), { code: 'QUESTIONS_DISABLED' }); }

  async context({ date, period = 'day', question, limit = 100 } = {}) {
    const anchor = safeDay(date); const notes = await this.listNotes({ date: period === 'day' ? anchor : undefined, limit }); const activeTasks = await this.listTasks({ status: 'active', query: question, limit });
    return { date: anchor, period, question: clean(question, 1000), notes, tasks: activeTasks, activeTasks, memories: [], pendingQuestions: [], truncated: notes.length >= limit || activeTasks.length >= limit };
  }

  async exportMarkdown({ date, period = 'day' } = {}) {
    const data = await this.context({ date, period }); const allTasks = await this.listTasks({ status: 'all', limit: 200 }); const lines = [`# Recall ${data.date}`, '', `## Notes (${data.notes.length})`, ''];
    for (const note of data.notes) lines.push(`### ${note.title || 'Untitled note'}`, '', note.content, '');
    lines.push(`## Tasks (${allTasks.length})`, ''); for (const task of allTasks) { lines.push(`### [${task.status}] ${task.title}`, '', task.description, ''); for (const item of task.progress) lines.push(`- ${item.date}: ${item.text}`); lines.push(''); }
    return lines.join('\n');
  }
}
