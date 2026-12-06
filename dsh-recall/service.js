import { RecallStore } from './store.js';

const NIGHTLY_TITLE = '回想：凌晨审视当天记录';
const MORNING_TITLE = '回想：上午提问';

function timeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch { return 'Asia/Shanghai'; }
}

function asObject(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function normalizeTime(value) {
  const text = String(value ?? '').trim();
  return /^\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(text) ? text : /^\d{2}:\d{2}$/.test(text) ? `${text}:00` : '02:00:00';
}

function toolValue(action, value) {
  if (Array.isArray(value)) {
    if (action === 'note_list') return { notes: value };
    if (action === 'memory_list') return { memories: value };
    if (action === 'pending_questions') return { questions: value };
    return { items: value };
  }
  if (typeof value === 'string') return { value };
  return value && typeof value === 'object' ? value : { value };
}

export class RecallService {
  constructor({ ctx, config } = {}) {
    this.ctx = ctx;
    this.config = { ...config };
    this.store = new RecallStore({ ctx, dataDir: config?.dataDir });
    this.schedule = ctx?.get?.('schedule') ?? ctx?.schedule;
    this.sessions = ctx?.get?.('sessions') ?? ctx?.sessions;
    this.ready = this.store.ready.then(() => this.ensureSchedules());
  }

  async ensureSchedules() {
    if (!this.schedule?.catalog || !this.schedule?.create || this.config.enabled === false) return { enabled: false };
    const catalog = await this.schedule.catalog();
    const fallbackTarget = this.config.targetSessionId ? { kind: 'session', sessionId: this.config.targetSessionId } : this.resolveTarget();
    const zone = this.config.timeZone || timeZone();
    const nightlyTime = normalizeTime(this.config.nightlyTime || '02:00');
    const morningTime = normalizeTime(this.config.morningTime || '08:45');
    const find = title => catalog.find(item => item.title === title && item.status === 'active');
    const created = [];
    const targetFor = item => {
      if (this.config.targetSessionId) return fallbackTarget;
      if (item?.target?.kind === 'session') return item.target;
      if (item?.lastDelivery?.targetSessionId) return { kind: 'session', sessionId: item.lastDelivery.targetSessionId };
      return fallbackTarget;
    };
    const ensureSchedule = async (item, time) => {
      if (!item) return;
      const target = targetFor(item);
      if (!target) throw Object.assign(new Error('No existing DSH Session is available for scheduled delivery.'), { code: 'NO_SESSION_TARGET' });
      const timingOk = item.time === time && item.timeZone === zone;
      const targetOk = item.target?.kind === 'session' && item.target.sessionId === target.sessionId;
      if (timingOk && targetOk) return;
      if (!this.schedule.edit) throw Object.assign(new Error('The DSH schedule service cannot repair its target.'), { code: 'SCHEDULE_EDIT_UNAVAILABLE' });
      await this.schedule.edit({ id: item.id, action: 'update', patch: { timing: { kind: 'daily', daily: { time, time_zone: zone } }, target }, expectedUpdatedAt: item.updatedAt ?? null });
    };
    const nightly = find(NIGHTLY_TITLE);
    const morning = find(MORNING_TITLE);
    await ensureSchedule(nightly, nightlyTime);
    await ensureSchedule(morning, morningTime);
    if (!nightly) {
      if (!fallbackTarget) return { enabled: false, reason: 'NO_SESSION_TARGET' };
      created.push(await this.schedule.create({
        title: NIGHTLY_TITLE,
        prompt: '你是回想插件的凌晨审视代理。请调用 dsh_recall，action=context，period=day，读取当天的自由记录、已有记忆和待处理问题。只依据记录判断：如果内容清晰，调用 action=save_review 保存简洁、具体、可长期使用的记忆；如果有不清晰、需要确认或可能遗漏的内容，也先保存当前清晰部分，再把最多 3 个具体问题通过 action=save_review 的 questions 字段保存。不要在凌晨向用户提问，完成后简短说明处理结果。',
        timing: { kind: 'daily', daily: { time: nightlyTime, time_zone: zone } },
        target: fallbackTarget,
      }));
    }
    if (!morning) {
      created.push(await this.schedule.create({
        title: MORNING_TITLE,
        prompt: '你是回想插件的上午回访代理。请调用 dsh_recall，action=pending_questions，读取昨夜生成的待确认问题。如果没有问题，告诉用户今天没有需要确认的内容。如果有问题，用清晰简短的方式逐条询问用户；用户回复后，对每个问题调用 action=answer_question 保存回答，并说明这些回答已写入长期记忆。不要编造问题，也不要把普通聊天当成记忆，除非用户明确回答。',
        timing: { kind: 'daily', daily: { time: morningTime, time_zone: zone } },
        target: fallbackTarget,
      }));
    }
    return { enabled: true, timeZone: zone, nightlyTime, morningTime, created: created.map(item => item.id) };
  }

  resolveTarget() {
    const list = this.sessions?.list?.() ?? [];
    const candidate = list.find(item => item?.id && !item?.archived && !item?.isDelegated) ?? list[0];
    return candidate?.id ? { kind: 'session', sessionId: candidate.id } : null;
  }

  async dispatch(action, rawArgs = {}, actor = {}) {
    await this.ready;
    const args = asObject(rawArgs);
    let value;
    switch (action) {
      case 'note_list': value = await this.store.listNotes(args); break;
      case 'note_create': value = await this.store.createNote(args); break;
      case 'note_update': value = await this.store.updateNote(args); break;
      case 'note_delete': value = await this.store.deleteNote(args); break;
      case 'memory_list': value = await this.store.listMemories(args); break;
      case 'save_memory': value = await this.store.saveMemory(args); break;
      case 'save_review': value = await this.store.saveReview(args); break;
      case 'pending_questions': value = await this.store.pendingQuestions(args); break;
      case 'answer_question': value = await this.store.answerQuestion(args); break;
      case 'context': value = await this.store.context(args); break;
      case 'export_markdown': value = await this.store.exportMarkdown(args); break;
      case 'review_now': value = await this.runScheduled(NIGHTLY_TITLE); break;
      case 'questions_now': value = await this.runScheduled(MORNING_TITLE); break;
      case 'status': value = await this.status(); break;
      default: throw Object.assign(new Error(`Unknown recall action: ${action}`), { code: 'RECALL_ACTION_UNKNOWN' });
    }
    return actor?.kind === 'agent' ? toolValue(action, value) : value;
  }

  async runScheduled(title) {
    if (!this.schedule?.catalog || !this.schedule?.run) throw Object.assign(new Error('The DSH schedule service is unavailable.'), { code: 'SCHEDULE_UNAVAILABLE' });
    const item = (await this.schedule.catalog()).find(entry => entry.title === title && entry.status === 'active');
    if (!item) throw Object.assign(new Error('The recall schedule has not been created yet.'), { code: 'SCHEDULE_NOT_FOUND' });
    return this.schedule.run({ id: item.id });
  }

  async status() {
    await this.store.ready;
    const [notes, memories, questions] = await Promise.all([
      this.store.listNotes({ limit: 1 }), this.store.listMemories({ limit: 1 }), this.store.pendingQuestions({}),
    ]);
    return { dataDir: this.store.dataDir, noteCount: this.store.state.notes.length, memoryCount: this.store.state.memories.length, pendingQuestionCount: questions.length, latestNote: notes[0] ?? null, latestMemory: memories[0] ?? null, nightlyTime: normalizeTime(this.config.nightlyTime || '02:00'), morningTime: normalizeTime(this.config.morningTime || '08:45'), timeZone: this.config.timeZone || timeZone(), enabled: this.config.enabled !== false };
  }
}

export { NIGHTLY_TITLE, MORNING_TITLE };
