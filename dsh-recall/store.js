import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_NOTE_TEXT = 20000;
const MAX_TITLE = 240;
const MAX_SUMMARY = 24000;
const MAX_QUESTION = 2000;

function clean(value, max) {
  return String(value ?? '').trim().slice(0, max);
}
function dayOf(value = Date.now()) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function nowIso() { return new Date().toISOString(); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function ensureArray(value) { return Array.isArray(value) ? value : []; }

function initialState() {
  return { version: 1, notes: [], memories: [], questions: [], updatedAt: nowIso() };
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
      this.state = {
        ...initialState(), ...parsed,
        notes: ensureArray(parsed?.notes), memories: ensureArray(parsed?.memories), questions: ensureArray(parsed?.questions),
      };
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
    const run = this.writeQueue.then(async () => {
      const result = await fn(this.state);
      await this.persist();
      return clone(result);
    });
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async read(fn) {
    await this.ready;
    return clone(await fn(this.state));
  }

  async listNotes({ date, from, to, limit = 100 } = {}) {
    return this.read(state => state.notes
      .filter(note => (!date || note.day === date) && (!from || note.createdAt >= from) && (!to || note.createdAt <= to))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200)));
  }

  async createNote({ title, content, day } = {}) {
    const safeContent = clean(content, MAX_NOTE_TEXT);
    if (!safeContent) throw Object.assign(new Error('Note content cannot be empty.'), { code: 'NOTE_EMPTY' });
    const timestamp = nowIso();
    const note = { id: randomUUID(), day: clean(day, 10) || dayOf(), title: clean(title, MAX_TITLE), content: safeContent, createdAt: timestamp, updatedAt: timestamp };
    return this.mutate(state => { state.notes.push(note); return note; });
  }

  async updateNote({ id, title, content, day } = {}) {
    if (!id) throw Object.assign(new Error('Note id is required.'), { code: 'NOTE_ID_REQUIRED' });
    return this.mutate(state => {
      const note = state.notes.find(item => item.id === id);
      if (!note) throw Object.assign(new Error('Note not found.'), { code: 'NOTE_NOT_FOUND' });
      if (title !== undefined) note.title = clean(title, MAX_TITLE);
      if (content !== undefined) {
        const next = clean(content, MAX_NOTE_TEXT);
        if (!next) throw Object.assign(new Error('Note content cannot be empty.'), { code: 'NOTE_EMPTY' });
        note.content = next;
      }
      if (day !== undefined) note.day = clean(day, 10) || note.day;
      note.updatedAt = nowIso();
      return note;
    });
  }

  async deleteNote({ id } = {}) {
    return this.mutate(state => {
      const before = state.notes.length;
      state.notes = state.notes.filter(note => note.id !== id);
      return { id, deleted: state.notes.length < before };
    });
  }

  async listMemories({ limit = 100, query } = {}) {
    const needle = clean(query, 400).toLowerCase();
    return this.read(state => state.memories
      .filter(memory => !needle || `${memory.summary} ${memory.date} ${memory.kind}`.toLowerCase().includes(needle))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.min(Math.max(Number(limit) || 100, 1), 200)));
  }

  async saveMemory({ date, summary, kind = 'daily', sourceNoteIds = [], sourceQuestionIds = [] } = {}) {
    const text = clean(summary, MAX_SUMMARY);
    if (!text) throw Object.assign(new Error('Memory summary cannot be empty.'), { code: 'MEMORY_EMPTY' });
    return this.mutate(state => {
      const memory = { id: randomUUID(), date: clean(date, 10) || dayOf(), kind: clean(kind, 30) || 'daily', summary: text, sourceNoteIds: ensureArray(sourceNoteIds).slice(0, 100), sourceQuestionIds: ensureArray(sourceQuestionIds).slice(0, 100), createdAt: nowIso() };
      state.memories.push(memory);
      return memory;
    });
  }

  async saveReview({ date, summary, questions = [], sourceNoteIds = [] } = {}) {
    return this.mutate(state => {
      const reviewDate = clean(date, 10) || dayOf();
      const text = clean(summary, MAX_SUMMARY);
      if (!text) throw Object.assign(new Error('Review summary cannot be empty.'), { code: 'MEMORY_EMPTY' });
      const memory = { id: randomUUID(), date: reviewDate, kind: 'daily', summary: text, sourceNoteIds: ensureArray(sourceNoteIds).slice(0, 100), sourceQuestionIds: [], createdAt: nowIso() };
      state.memories.push(memory);
      const pending = ensureArray(questions).map(question => ({ id: randomUUID(), date: reviewDate, question: clean(question, MAX_QUESTION), answer: '', status: 'pending', createdAt: nowIso(), answeredAt: null })).filter(item => item.question);
      state.questions = state.questions.filter(item => !(item.date === reviewDate && item.status === 'pending'));
      state.questions.push(...pending);
      return { memory, questions: pending };
    });
  }

  async pendingQuestions({ date } = {}) {
    return this.read(state => state.questions.filter(item => item.status === 'pending' && (!date || item.date === date)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
  }

  async answerQuestion({ id, answer } = {}) {
    const text = clean(answer, MAX_NOTE_TEXT);
    if (!text) throw Object.assign(new Error('Answer cannot be empty.'), { code: 'ANSWER_EMPTY' });
    return this.mutate(state => {
      const item = state.questions.find(question => question.id === id);
      if (!item) throw Object.assign(new Error('Question not found.'), { code: 'QUESTION_NOT_FOUND' });
      item.answer = text; item.status = 'answered'; item.answeredAt = nowIso();
      const memory = { id: randomUUID(), date: item.date, kind: 'clarification', summary: `Question: ${item.question}\nAnswer: ${text}`, sourceNoteIds: [], sourceQuestionIds: [item.id], createdAt: nowIso() };
      state.memories.push(memory);
      return { question: item, memory };
    });
  }

  async context({ date, period = 'day', question, limit = 100 } = {}) {
    const anchor = clean(date, 10) || dayOf();
    const notes = await this.listNotes({ date: period === 'day' ? anchor : undefined, limit });
    const memories = await this.listMemories({ limit, query: question });
    const pendingQuestions = await this.pendingQuestions({ date: period === 'day' ? anchor : undefined });
    return { date: anchor, period, question: clean(question, 1000), notes, memories, pendingQuestions, truncated: notes.length >= limit || memories.length >= limit };
  }

  async exportMarkdown({ date, period = 'day' } = {}) {
    const data = await this.context({ date, period });
    const lines = [`# Recall ${data.date}`, '', `## Notes (${data.notes.length})`, ''];
    for (const note of data.notes) lines.push(`### ${note.title || 'Untitled note'}`, '', note.content, '');
    lines.push(`## Memories (${data.memories.length})`, '');
    for (const memory of data.memories) lines.push(`### ${memory.kind} · ${memory.date}`, '', memory.summary, '');
    return lines.join('\n');
  }
}
