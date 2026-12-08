import { RecallStore } from './store.js';

const NIGHTLY_TITLE = '回想：凌晨审视当天记录';
const MORNING_TITLE = '回想：上午提问';
const NIGHTLY_PROMPT = `你是回想插件的任务审视代理。请调用 dsh_recall，action=context，period=day，读取今天的自由记录和 activeTasks。提问功能已经关闭，不要生成或保存任何问题，也不要调用 save_memory、pending_questions 或 answer_question。

只处理今天的记录：逐条判断是否对应某个进行中的任务。已有任务必须使用 activeTasks 中的 taskId，通过 action=save_review 的 tasks 数组追加一条具体进展；可以在确有必要时同步修正任务描述。没有匹配任务时，创建一个新的任务，必须提供 title、description 和 progressText。进展要写成“这一天发生了什么”，不要把整段日报重复存储。绝不要修改已完成任务；完成状态只能由用户手动设置。若今天没有记录，直接说明没有新进展。完成后简短汇报创建和更新了哪些任务。`;

function timeZone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch { return 'Asia/Shanghai'; } }
function asObject(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
function normalizeTime(value) { const text = String(value ?? '').trim(); return /^\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(text) ? text : /^\d{2}:\d{2}$/.test(text) ? `${text}:00` : '02:00:00'; }
function toolValue(action, value) {
  if (Array.isArray(value)) {
    if (action === 'note_list') return { notes: value };
    if (action === 'task_list') return { tasks: value };
    if (action === 'memory_list') return { memories: value };
    if (action === 'pending_questions') return { questions: value };
    return { items: value };
  }
  if (typeof value === 'string') return { value };
  return value && typeof value === 'object' ? value : { value };
}

export class RecallService {
  constructor({ ctx, config } = {}) {
    this.ctx = ctx; this.config = { ...config }; this.store = new RecallStore({ ctx, dataDir: config?.dataDir }); this.schedule = ctx?.get?.('schedule') ?? ctx?.schedule; this.sessions = ctx?.get?.('sessions') ?? ctx?.sessions; this.ready = this.store.ready.then(() => this.ensureSchedules());
  }

  async disableQuestionSchedules(catalog) {
    const legacy = catalog.filter(item => item.title === MORNING_TITLE && item.status === 'active');
    if (!legacy.length) return [];
    if (!this.schedule?.edit) throw Object.assign(new Error('The DSH schedule service cannot disable the legacy question schedule.'), { code: 'SCHEDULE_EDIT_UNAVAILABLE' });
    const paused = []; for (const item of legacy) paused.push(await this.schedule.edit({ id: item.id, action: 'update', patch: { active: false }, expectedUpdatedAt: item.updatedAt ?? null })); return paused;
  }

  async ensureSchedules() {
    if (!this.schedule?.catalog || !this.schedule?.create) return { enabled: false, reason: 'SCHEDULE_UNAVAILABLE' };
    const catalog = await this.schedule.catalog();
    await this.disableQuestionSchedules(catalog);
    if (this.config.enabled === false) return { enabled: false };
    const fallbackTarget = this.config.targetSessionId ? { kind: 'session', sessionId: this.config.targetSessionId } : this.resolveTarget();
    const zone = this.config.timeZone || timeZone(); const nightlyTime = normalizeTime(this.config.nightlyTime || '02:00'); const find = title => catalog.find(item => item.title === title && item.status === 'active'); const nightly = find(NIGHTLY_TITLE); const created = [];
    const targetFor = item => { if (this.config.targetSessionId) return fallbackTarget; if (item?.target?.kind === 'session') return item.target; if (item?.lastDelivery?.targetSessionId) return { kind: 'session', sessionId: item.lastDelivery.targetSessionId }; return fallbackTarget; };
    const ensureNightly = async item => { if (!item) return; const target = targetFor(item); if (!target) throw Object.assign(new Error('No existing DSH Session is available for scheduled delivery.'), { code: 'NO_SESSION_TARGET' }); const timingOk = item.time === nightlyTime && item.timeZone === zone; const targetOk = item.target?.kind === 'session' && item.target.sessionId === target.sessionId; if (timingOk && targetOk && item.prompt === NIGHTLY_PROMPT) return; if (!this.schedule.edit) throw Object.assign(new Error('The DSH schedule service cannot repair its target.'), { code: 'SCHEDULE_EDIT_UNAVAILABLE' }); await this.schedule.edit({ id: item.id, action: 'update', patch: { prompt: NIGHTLY_PROMPT, timing: { kind: 'daily', daily: { time: nightlyTime, time_zone: zone } }, target }, expectedUpdatedAt: item.updatedAt ?? null }); };
    await ensureNightly(nightly);
    if (!nightly) { if (!fallbackTarget) return { enabled: false, reason: 'NO_SESSION_TARGET' }; created.push(await this.schedule.create({ title: NIGHTLY_TITLE, prompt: NIGHTLY_PROMPT, timing: { kind: 'daily', daily: { time: nightlyTime, time_zone: zone } }, target: fallbackTarget })); }
    return { enabled: true, timeZone: zone, nightlyTime, morningTime: normalizeTime(this.config.morningTime || '08:45'), questionsEnabled: false, created: created.map(item => item.id) };
  }

  resolveTarget() { const list = this.sessions?.list?.() ?? []; const candidate = list.find(item => item?.id && !item?.archived && !item?.isDelegated) ?? list[0]; return candidate?.id ? { kind: 'session', sessionId: candidate.id } : null; }

  async dispatch(action, rawArgs = {}, actor = {}) {
    await this.ready; const args = asObject(rawArgs); let value;
    switch (action) {
      case 'note_list': value = await this.store.listNotes(args); break;
      case 'note_create': value = await this.store.createNote(args); break;
      case 'note_update': value = await this.store.updateNote(args); break;
      case 'note_delete': value = await this.store.deleteNote(args); break;
      case 'task_list': value = await this.store.listTasks(args); break;
      case 'task_create': value = await this.store.createTask(args); break;
      case 'task_update': value = await this.store.updateTask(args); break;
      case 'task_progress_add': value = await this.store.addTaskProgress(args); break;
      case 'task_progress_update': value = await this.store.updateTaskProgress(args); break;
      case 'task_complete': value = await this.store.completeTask(args); break;
      case 'task_reopen': value = await this.store.reopenTask(args); break;
      case 'memory_list': value = []; break;
      case 'save_memory': value = { disabled: true, reason: 'TASK_MODEL_ENABLED' }; break;
      case 'save_review': value = await this.store.saveReview(args); break;
      case 'pending_questions': value = { questions: [], questionsDisabled: true }; break;
      case 'answer_question': throw Object.assign(new Error('Question workflow is disabled.'), { code: 'QUESTIONS_DISABLED' });
      case 'context': value = await this.store.context(args); break;
      case 'export_markdown': value = await this.store.exportMarkdown(args); break;
      case 'review_now': value = await this.runScheduled(NIGHTLY_TITLE); break;
      case 'questions_now': value = { skipped: true, questionsDisabled: true, reason: 'QUESTIONS_DISABLED' }; break;
      case 'status': value = await this.status(); break;
      default: throw Object.assign(new Error(`Unknown recall action: ${action}`), { code: 'RECALL_ACTION_UNKNOWN' });
    }
    return actor?.kind === 'agent' ? toolValue(action, value) : value;
  }

  async runScheduled(title) { if (title === MORNING_TITLE) return { skipped: true, questionsDisabled: true, reason: 'QUESTIONS_DISABLED' }; if (!this.schedule?.catalog || !this.schedule?.run) throw Object.assign(new Error('The DSH schedule service is unavailable.'), { code: 'SCHEDULE_UNAVAILABLE' }); const item = (await this.schedule.catalog()).find(entry => entry.title === title && entry.status === 'active'); if (!item) throw Object.assign(new Error('The recall schedule has not been created yet.'), { code: 'SCHEDULE_NOT_FOUND' }); return this.schedule.run({ id: item.id }); }

  async status() { await this.store.ready; const [notes, tasks] = await Promise.all([this.store.listNotes({ limit: 1 }), this.store.listTasks({ status: 'all', limit: 200 })]); const activeTasks = tasks.filter(item => item.status === 'active'); return { dataDir: this.store.dataDir, noteCount: this.store.state.notes.length, taskCount: tasks.length, activeTaskCount: activeTasks.length, completedTaskCount: tasks.length - activeTasks.length, memoryCount: 0, legacyMemoryCount: this.store.state.memories.length, pendingQuestionCount: 0, questionsEnabled: false, morningScheduleEnabled: false, latestNote: notes[0] ?? null, latestTask: tasks[0] ?? null, nightlyTime: normalizeTime(this.config.nightlyTime || '02:00'), morningTime: normalizeTime(this.config.morningTime || '08:45'), timeZone: this.config.timeZone || timeZone(), enabled: this.config.enabled !== false }; }
}

export { NIGHTLY_TITLE, MORNING_TITLE, NIGHTLY_PROMPT };
