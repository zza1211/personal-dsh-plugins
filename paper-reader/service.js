import { mkdir, writeFile, rename, unlink, lstat, readFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readImport, extractPdf } from './pdf.js';
import { listModels, runTask } from './engine.js';
import {
  SettingsSchema, PaperSchema, TASK_KINDS, ReaderError, assert, paperMeta, clone, now, checkAbort,
} from './schemas.js';

const ACTIVE = new Set(['queued', 'running']);
const taskGroup = kind => kind.startsWith('translate') ? 'translate' : kind.startsWith('ask') ? 'ask' : 'summary';
function observe(call, signal) {
  checkAbort(signal);
  return new Promise((resolveCall, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => { checkAbort(signal); return call(); }).then(value => {
      cleanup(); if (signal?.aborted) reject(signal.reason); else resolveCall(value);
    }, error => { cleanup(); reject(error); });
  });
}

/** All UI and agent operations use this one stateful application service. */
export class PaperService {
  constructor({ domain, llm, dataDir, getSettings, saveSettings, logger = console, parsePdf = extractPdf, taskRunner = runTask }) {
    Object.assign(this, { domain, llm, getSettings, saveSettings, logger, parsePdf, taskRunner });
    this.baseDir = resolve(dataDir);
    this.papers = domain.table('papers'); this.taskStore = domain.table('tasks');
    this.tasks = new Map(); this.pending = new Map(); this.controllers = new Map();
    this.running = new Map(); this.operations = new Set(); this.locks = new Map();
    this.summaryTimers = new Map(); this.needsSummary = new Set(); this.deleting = new Set();
    this.lifetime = new AbortController(); this.closing = false;
  }

  async init() {
    let { storageId } = this.domain.global.get();
    if (!storageId) { storageId = randomUUID(); await this.domain.global.set({ storageId }); }
    assert(/^[a-f0-9-]{36}$/.test(storageId), 'INVALID_STORAGE', '论文库文件目录标识无效。', 500);
    this.pdfDir = resolve(this.baseDir, storageId);
    assert(dirname(this.pdfDir) === this.baseDir, 'INVALID_STORAGE', '论文库目录无效。', 500);
    await mkdir(this.pdfDir, { recursive: true });
    for (const [id, stored] of this.taskStore.entries()) {
      const task = clone(stored);
      if (ACTIVE.has(task.status)) {
        task.status = 'cancelled'; task.phase = 'interrupted'; task.updatedAt = now();
        task.error = 'DSH 或插件已重新启动，未完成的任务已中断；请手动重试。';
        await this.taskStore.put(id, task);
      }
      this.tasks.set(id, task);
    }
    // No automatic replay on startup: an unexpected restart must not spend model credits.
    await this.pruneTasks();
  }

  dispatch(action, args = {}, context = {}) {
    if (this.closing) return Promise.reject(new ReaderError('UNAVAILABLE', '论文插件正在关闭，请稍后重试。', 503));
    const signal = context.signal ? AbortSignal.any([context.signal, this.lifetime.signal]) : this.lifetime.signal;
    return this.track(this._dispatch(action, args, { ...context, signal }));
  }

  track(promise) {
    this.operations.add(promise);
    void promise.finally(() => this.operations.delete(promise)).catch(() => {});
    return promise;
  }

  async _dispatch(action, args, context) {
    checkAbort(context.signal);
    assert(args && typeof args === 'object' && !Array.isArray(args), 'INVALID_INPUT', '操作参数无效。');
    switch (action) {
      case 'bootstrap': return { papers: this.listPapers(), settings: clone(this.getSettings()), ...await this.discoverModels(context.signal), tasks: this.listTasks(), version: '1.0.0' };
      case 'list': return { papers: this.listPapers() };
      case 'get': return this.getPaper(args.paperId);
      case 'models': return this.discoverModels(context.signal);
      case 'settings': return this.withLock('settings', () => this.updateSettings(args.settings, context.signal));
      case 'import': return this.withLock('import', () => this.importPaper(args, context));
      case 'notes': return this.saveNotes(args, context.signal);
      case 'rename': return this.withLock(args.paperId, async () => {
        checkAbort(context.signal);
        const paper = this.getPaper(args.paperId);
        assert(typeof args.title === 'string' && args.title.trim().length > 0 && args.title.trim().length <= 300, 'INVALID_TITLE', '标题须为 1–300 个字符。');
        paper.title = args.title.trim(); paper.updatedAt = now();
        await this.papers.put(paper.id, paper); return clone(paper);
      });
      case 'delete': return this.deletePaper(args.paperId, context.signal);
      case 'start': return this.startTask(args, context.signal);
      case 'tasks': return { tasks: this.listTasks(args.paperId) };
      case 'task': return clone(this.getTask(args.taskId));
      case 'cancel': return this.cancelTask(args.taskId);
      case 'export': return this.exportPaper(args.paperId);
      default: throw new ReaderError('UNKNOWN_ACTION', '未知的论文插件操作。');
    }
  }

  withLock(key, operation) {
    const previous = this.locks.get(key) || Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    const settled = result.catch(() => {});
    this.locks.set(key, settled);
    void settled.then(() => { if (this.locks.get(key) === settled) this.locks.delete(key); });
    return result;
  }

  listPapers() { return [...this.papers.entries()].map(([, value]) => paperMeta(value)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  getPaper(id) {
    assert(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id), 'INVALID_ID', '论文标识无效。');
    assert(!this.deleting.has(id), 'BUSY', '该论文正在删除。', 409);
    const paper = this.papers.get(id);
    assert(paper, 'NOT_FOUND', '论文不存在，可能已被删除。', 404);
    return clone(paper);
  }
  getTask(id) {
    const task = this.tasks.get(id);
    assert(task, 'NOT_FOUND', '任务不存在或已从最近任务中清理。', 404);
    return task;
  }
  listTasks(paperId) {
    return [...this.tasks.values()].filter(task => !paperId || task.paperId === paperId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(task => {
        let start = Math.max(0, task.text.length - 12_000);
        if (start > 0 && /[\uDC00-\uDFFF]/u.test(task.text[start])) start++;
        return clone({ ...task, text: task.text.slice(start), textTruncated: start > 0, textLength: task.text.length });
      });
  }
  snapshotPath(id) {
    assert(/^[a-f0-9]{64}$/.test(id), 'INVALID_ID', '论文标识无效。');
    const file = resolve(this.pdfDir, `${id}.pdf`);
    assert(dirname(file) === this.pdfDir, 'INVALID_ID', '论文文件路径无效。');
    return file;
  }
  async pdfBytes(id) {
    this.getPaper(id);
    const file = this.snapshotPath(id), stat = await lstat(file);
    assert(stat.isFile() && !stat.isSymbolicLink(), 'INVALID_STORAGE', '已保存的 PDF 不是普通文件。');
    return readFile(file);
  }
  async storeSnapshot(id, bytes) {
    const destination = this.snapshotPath(id);
    const temporary = join(this.pdfDir, `${id}.${randomUUID()}.tmp`);
    // Both paths are verified beneath the plugin-owned namespace before atomic publication.
    assert(dirname(resolve(temporary)) === this.pdfDir && dirname(destination) === this.pdfDir, 'INVALID_STORAGE', '文件保存路径无效。');
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') this.logger.warn('paper-reader: temporary PDF cleanup failed', error); }); }
  }
  async importPaper(args, context) {
    checkAbort(context.signal);
    const input = await readImport(args, context);
    return this.withLock(input.id, async () => {
      checkAbort(context.signal);
      assert(!this.deleting.has(input.id), 'BUSY', '该论文正在删除，请稍后重新导入。', 409);
      if (this.papers.get(input.id)) {
        await this.storeSnapshot(input.id, input.bytes);
        return { paper: this.getPaper(input.id), duplicate: true };
      }
      const extracted = await this.parsePdf(input.bytes, { signal: context.signal });
      checkAbort(context.signal);
      const timestamp = now();
      const paper = PaperSchema.parse({
        id: input.id, title: extracted.title || input.fileName.replace(/\.pdf$/i, ''), fileName: input.fileName,
        ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
        pageCount: extracted.pageCount, pages: extracted.pages, hasText: extracted.hasText, warnings: extracted.warnings,
        createdAt: timestamp, updatedAt: timestamp, noteRevision: 0, summaryRevision: -1,
        notes: '', summary: null, translations: [], conversation: [],
      });
      try {
        await this.storeSnapshot(paper.id, input.bytes);
        checkAbort(context.signal);
        await this.papers.put(paper.id, paper);
      } catch (error) {
        if (!this.papers.get(paper.id)) await unlink(this.snapshotPath(paper.id)).catch(cleanup => { if (cleanup.code !== 'ENOENT') this.logger.warn('paper-reader: unpublished PDF cleanup failed', cleanup); });
        throw error;
      }
      this.scheduleSummary(paper.id);
      return { paper: clone(paper), duplicate: false };
    });
  }

  async discoverModels(signal = this.lifetime.signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    try { return { models: await listModels(this.llm, deadline) }; }
    catch (error) {
      checkAbort(signal);
      // Optional metadata failure must not hide the library or every healthy route.
      // Fall back only to exact routes returned by the DSH catalog, with a visible warning.
      const models = [], errors = [String(error.message || error).slice(0, 600)];
      const fallbackSignal = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
      try {
        const providers = await observe(() => this.llm.listProviders(), fallbackSignal);
        for (const provider of providers) {
          try {
            const catalog = await observe(() => this.llm.listModels(provider.id), fallbackSignal);
            for (const model of catalog) {
              if (model.provider !== provider.id || typeof model.id !== 'string' || !model.id) continue;
              models.push({ provider: provider.id, id: model.id, name: model.name || model.id, providerName: provider.name || provider.id });
            }
          } catch (failure) { errors.push(`${provider.id}: ${String(failure.message || failure).slice(0, 300)}`); }
        }
      } catch (failure) { errors.push(String(failure.message || failure).slice(0, 300)); }
      checkAbort(signal);
      return { models, modelError: `部分模型或推理选项未能加载。可继续阅读，或选择可用模型后重试；缺失的推理选项不会被猜测。${errors.join('；').slice(0, 1200)}` };
    }
  }

  async validateModel(model, signal = this.lifetime.signal) {
    checkAbort(signal);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    try {
      const providers = await observe(() => this.llm.listProviders(), deadline);
      assert(providers.some(item => item.id === model.provider), 'MODEL_UNAVAILABLE', `模型提供方 ${model.provider} 已不可用，请重新选择。`);
      const catalog = await observe(() => this.llm.listModels(model.provider), deadline);
      assert(catalog.some(item => item.provider === model.provider && item.id === model.model), 'MODEL_UNAVAILABLE', `模型 ${model.provider} / ${model.model} 已不可用，请重新选择。`);
      const info = await observe(() => this.llm.resolveModelInfo(model.provider, model.model, deadline), deadline);
      assert(info?.provider === model.provider && info.id === model.model, 'INVALID_MODEL_CATALOG', 'DSH 返回了不同的模型，请检查提供方配置。');
      assert(!info.inputModalities || info.inputModalities.includes('text'), 'MODEL_UNAVAILABLE', '所选模型不支持文本，请选择文本模型。');
      assert(model.reasoningEffort === undefined || info.reasoning?.efforts?.some(item => item.id === model.reasoningEffort), 'UNSUPPORTED_REASONING_EFFORT', '该模型不支持所选推理强度，请重新选择。');
    } catch (error) {
      checkAbort(signal);
      if (deadline.aborted) throw new ReaderError('MODEL_TIMEOUT', '读取模型配置超时，请检查 DSH 模型提供方后重试。', 504);
      throw error;
    }
  }

  async updateSettings(value, signal) {
    const settings = SettingsSchema.parse(value);
    for (const model of [settings.translationModel, settings.analysisModel]) if (model) await this.validateModel(model, signal);
    checkAbort(signal);
    await this.saveSettings(settings);
    if (!settings.autoSummary || !settings.analysisModel) {
      for (const timer of this.summaryTimers.values()) clearTimeout(timer);
      this.summaryTimers.clear(); this.needsSummary.clear();
    }
    // Model selection does not trigger a surprise bulk regeneration of the existing library.
    return clone(settings);
  }

  async saveNotes(args, signal = this.lifetime.signal) {
    return this.withLock(args.paperId, async () => {
      checkAbort(signal);
      const paper = this.getPaper(args.paperId);
      assert(typeof args.notes === 'string' && args.notes.length <= 120_000, 'INVALID_NOTES', '笔记最多支持 12 万个字符。');
      assert(Number.isInteger(args.expectedRevision) && args.expectedRevision === paper.noteRevision, 'CONFLICT', '笔记已在另一窗口修改。请先保留草稿并重新加载，不会覆盖已保存笔记。', 409);
      if (paper.notes !== args.notes) {
        paper.notes = args.notes; paper.noteRevision++; paper.updatedAt = now();
        await this.papers.put(paper.id, paper);
      }
      const scheduled = paper.summaryRevision !== paper.noteRevision && this.scheduleSummary(paper.id);
      return { paper: clone(paper), scheduled: Boolean(scheduled) };
    });
  }

  automaticSummaryNeeded(id) {
    if (this.closing || this.deleting.has(id)) return false;
    const settings = this.getSettings(), paper = this.papers.get(id);
    return Boolean(paper?.hasText && settings.autoSummary && settings.analysisModel && paper.summaryRevision !== paper.noteRevision);
  }

  scheduleSummary(id) {
    if (!this.automaticSummaryNeeded(id)) return false;
    const settings = this.getSettings();
    if (this.summaryTimers.has(id)) clearTimeout(this.summaryTimers.get(id));
    const timer = setTimeout(() => {
      this.summaryTimers.delete(id);
      if (!this.automaticSummaryNeeded(id)) return;
      const active = [...this.tasks.values()].some(task => task.paperId === id && task.kind === 'summarize' && ACTIVE.has(task.status));
      if (active) { this.needsSummary.add(id); return; }
      void this.track(this.startTask({ paperId: id, kind: 'summarize' }, this.lifetime.signal, true).catch(async error => {
        if (this.closing || this.deleting.has(id) || error.code === 'BUSY') return;
        this.logger.warn('paper-reader: automatic summary could not start', error);
        // Surface automatic admission failures in the same task UI, without retry loops or charges.
        await this.withLock(id, async () => {
          if (!this.automaticSummaryNeeded(id)) return;
          const timestamp = now(), task = { id: randomUUID(), paperId: id, kind: 'summarize', status: 'failed', progress: 0, total: 0,
            phase: 'failed', text: '', error: `自动总结未能启动：${String(error.message || error).slice(0, 1600)}`, createdAt: timestamp, updatedAt: timestamp,
            model: clone(this.getSettings().analysisModel), noteRevision: this.papers.get(id).noteRevision };
          await this.taskStore.put(task.id, task); this.tasks.set(task.id, task); await this.pruneTasks();
        });
      })).catch(error => this.logger.error('paper-reader: automatic summary status could not be saved', error));
    }, settings.summaryDebounceMs);
    timer.unref?.(); this.summaryTimers.set(id, timer); return true;
  }

  async startTask(args, signal = this.lifetime.signal, automatic = false) {
    checkAbort(signal);
    assert(!this.closing, 'UNAVAILABLE', '论文插件正在关闭。', 503);
    assert(TASK_KINDS.includes(args.kind), 'INVALID_TASK', '任务类型无效。');
    this.getPaper(args.paperId);
    if (automatic && !this.automaticSummaryNeeded(args.paperId)) return null;
    const settings = SettingsSchema.parse(clone(this.getSettings()));
    const model = args.kind.startsWith('translate') ? settings.translationModel : settings.analysisModel;
    assert(model, 'MODEL_REQUIRED', args.kind.startsWith('translate') ? '请先设置翻译模型。' : '请先设置问答与总结模型。');
    await this.validateModel(model, signal);
    // Same-paper writes coordinate with deletion/import. The short inner lock also bounds total admission across papers.
    return this.withLock(args.paperId, () => this.withLock('task-admission', async () => {
      checkAbort(signal);
      assert(!this.closing, 'UNAVAILABLE', '论文插件正在关闭。', 503);
      const paper = this.getPaper(args.paperId);
      if (automatic && !this.automaticSummaryNeeded(paper.id)) return null;
      assert(paper.hasText, 'NO_TEXT', '该 PDF 没有可提取文本，请先做 OCR 再导入。');
      if (args.kind.endsWith('selection')) assert(typeof args.selection === 'string' && args.selection.trim() && args.selection.length <= 30_000, 'SELECTION_REQUIRED', '请先选择 1–30000 个字符的论文原文。');
      if (args.kind.startsWith('ask')) assert(typeof args.question === 'string' && args.question.trim() && args.question.length <= 8000, 'QUESTION_REQUIRED', '请输入 1–8000 个字符的问题。');
      if (args.page !== undefined) assert(Number.isInteger(args.page) && args.page > 0 && args.page <= paper.pageCount, 'INVALID_PAGE', '页码超出范围。');
      assert(![...this.tasks.values()].some(task => task.paperId === paper.id && taskGroup(task.kind) === taskGroup(args.kind) && ACTIVE.has(task.status)), 'BUSY', '同类任务正在处理，请等待或取消当前任务。', 409);
      assert([...this.tasks.values()].filter(task => ACTIVE.has(task.status)).length < 20, 'BUSY', '等待中的任务较多，请等当前任务完成后重试。', 409);
      const timestamp = now();
      const task = {
        id: randomUUID(), paperId: paper.id, kind: args.kind, status: 'queued', progress: 0, total: 0,
        phase: 'queued', text: '', createdAt: timestamp, updatedAt: timestamp, model: clone(model),
        ...(args.kind === 'summarize' ? { noteRevision: paper.noteRevision } : {}),
      };
      await this.taskStore.put(task.id, task);
      if (signal.aborted) {
        task.status = 'cancelled'; task.phase = 'cancelled'; task.error = '请求在任务启动前已取消。'; task.updatedAt = now();
        await this.taskStore.put(task.id, task); this.tasks.set(task.id, task); checkAbort(signal);
      }
      this.tasks.set(task.id, task);
      this.pending.set(task.id, { args: clone(args), settings, paper });
      this.controllers.set(task.id, new AbortController());
      if (args.kind === 'summarize') {
        clearTimeout(this.summaryTimers.get(paper.id)); this.summaryTimers.delete(paper.id); this.needsSummary.delete(paper.id);
      }
      const result = clone(task);
      queueMicrotask(() => this.pump());
      return result;
    }));
  }

  pump() {
    if (this.closing) return;
    for (const [id, params] of this.pending) {
      if (this.running.size >= 2) break;
      this.pending.delete(id);
      const task = this.tasks.get(id);
      if (!task || task.status !== 'queued') continue;
      const promise = this.executeTask(task, params);
      this.running.set(id, promise);
      void promise.finally(() => {
        this.running.delete(id); this.controllers.delete(id); this.pump();
      }).catch(error => this.logger.error('paper-reader: task finalization failed', error));
    }
  }

  async executeTask(task, { args, settings, paper }) {
    const controller = this.controllers.get(task.id);
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    const timeout = setTimeout(() => controller.abort(new ReaderError('TASK_TIMEOUT', '任务超过 20 分钟，已停止。可拆分论文后重试。')), 20 * 60_000);
    timeout.unref?.(); let lastPersist = 0;
    try {
      checkAbort(signal);
      if (task.kind === 'summarize') {
        paper = await this.withLock(task.paperId, () => {
          checkAbort(signal);
          const current = this.getPaper(task.paperId);
          // This snapshot covers already-admitted note writes; only later edits may request another run.
          this.needsSummary.delete(task.paperId);
          clearTimeout(this.summaryTimers.get(task.paperId)); this.summaryTimers.delete(task.paperId);
          return current;
        });
        task.noteRevision = paper.noteRevision;
      }
      checkAbort(signal);
      task.status = 'running'; task.phase = 'starting'; task.updatedAt = now();
      await this.taskStore.put(task.id, clone(task));
      checkAbort(signal);
      const result = await this.taskRunner({
        llm: this.llm, kind: task.kind, paper, settings, selection: args.selection,
        question: args.question, page: args.page, signal,
        onUpdate: async update => {
          checkAbort(signal);
          if (typeof update.text === 'string') {
            assert(update.text.length <= 8_000_000, 'OUTPUT_TOO_LARGE', '结果过大，请拆分论文后重试。'); task.text = update.text;
          }
          for (const field of ['progress', 'total']) if (Number.isFinite(update[field]) && update[field] >= 0) task[field] = update[field];
          if (typeof update.phase === 'string') task.phase = update.phase;
          task.updatedAt = now();
          if (Date.now() - lastPersist > 2500) { await this.taskStore.put(task.id, clone(task)); lastPersist = Date.now(); }
        },
      });
      checkAbort(signal);
      assert(typeof result.text === 'string' && result.text.trim(), 'EMPTY_RESULT', '模型未返回可见文本。');
      await this.withLock(task.paperId, async () => {
        checkAbort(signal);
        const current = this.getPaper(task.paperId);
        if (task.kind === 'summarize') {
          if (current.noteRevision !== task.noteRevision) {
            this.needsSummary.add(task.paperId);
            throw new ReaderError('STALE_SUMMARY', '笔记已更新，本次旧总结不会覆盖当前总结；启用自动更新时将重新生成。', 409);
          }
          current.summary = { text: result.text, updatedAt: now(), noteRevision: task.noteRevision, model: clone(result.model) };
          current.summaryRevision = task.noteRevision;
        } else if (task.kind.startsWith('translate')) {
          current.translations.push({
            id: task.id, scope: task.kind.endsWith('selection') ? 'selection' : 'full', source: args.selection || '',
            text: result.text, language: settings.targetLanguage, createdAt: now(), model: clone(result.model),
            ...(args.page ? { page: args.page } : {}),
          });
        } else {
          const common = { scope: task.kind.endsWith('selection') ? 'selection' : 'full', createdAt: now(), ...(args.page ? { page: args.page } : {}) };
          current.conversation.push({ ...common, id: `${task.id}-q`, role: 'user', text: args.question, ...(args.selection ? { selection: args.selection } : {}) });
          current.conversation.push({ ...common, id: `${task.id}-a`, role: 'assistant', text: result.text, model: clone(result.model) });
        }
        current.updatedAt = now();
        await this.papers.put(current.id, PaperSchema.parse(current));
      });
      task.text = result.text; task.status = 'completed'; task.phase = 'completed';
      task.progress = task.total || task.progress;
    } catch (error) {
      const cancelled = signal.aborted || error?.name === 'AbortError' || ['CANCELLED', 'STALE_SUMMARY'].includes(error?.code);
      task.status = cancelled ? 'cancelled' : 'failed'; task.phase = error?.code === 'STALE_SUMMARY' ? 'stale' : task.status;
      task.error = String(signal.aborted && signal.reason?.message ? signal.reason.message : error?.message || error).slice(0, 2000);
    } finally {
      clearTimeout(timeout); task.updatedAt = now();
      try { await this.taskStore.put(task.id, clone(task)); } catch (error) { this.logger.error('paper-reader: task persistence failed', error); task.error = `任务状态保存失败：${error.message}`; }
      if (task.kind === 'summarize' && this.needsSummary.delete(task.paperId)) this.scheduleSummary(task.paperId);
      await this.pruneTasks();
    }
  }

  async cancelTask(id) {
    const task = this.getTask(id);
    if (!ACTIVE.has(task.status)) return clone(task);
    if (task.kind === 'summarize') {
      this.needsSummary.delete(task.paperId);
      clearTimeout(this.summaryTimers.get(task.paperId)); this.summaryTimers.delete(task.paperId);
    }
    this.controllers.get(id)?.abort(new ReaderError('CANCELLED', '任务已取消；未完成结果不会替换已保存内容。'));
    if (task.status === 'queued') {
      this.pending.delete(id); this.controllers.delete(id);
      task.status = 'cancelled'; task.phase = 'cancelled'; task.error = '任务已取消。';
    } else { task.phase = 'cancelling'; }
    task.updatedAt = now(); await this.taskStore.put(id, clone(task)); return clone(task);
  }

  async pruneTasks() {
    const old = [...this.tasks.values()].filter(task => !ACTIVE.has(task.status)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(100);
    for (const task of old) { await this.taskStore.delete(task.id); this.tasks.delete(task.id); }
  }

  async deletePaper(id, signal = this.lifetime.signal) {
    let tasks;
    // Close admission and capture every task under the very same lock as task/import publication.
    await this.withLock(id, async () => {
      checkAbort(signal); this.getPaper(id);
      this.deleting.add(id);
      clearTimeout(this.summaryTimers.get(id)); this.summaryTimers.delete(id); this.needsSummary.delete(id);
      tasks = [...this.tasks.values()].filter(task => task.paperId === id);
      for (const task of tasks) if (ACTIVE.has(task.status)) this.controllers.get(task.id)?.abort(new ReaderError('CANCELLED', '论文已请求删除，相关任务已停止。'));
    });
    try {
      for (const task of tasks) if (ACTIVE.has(task.status)) await this.cancelTask(task.id);
      // Never await runners while holding their commit lock.
      await Promise.allSettled(tasks.map(task => this.running.get(task.id)).filter(Boolean));
      return await this.withLock(id, async () => {
        await this.papers.delete(id);
        for (const task of tasks) { await this.taskStore.delete(task.id); this.tasks.delete(task.id); }
        const file = this.snapshotPath(id); // ID and containment are checked; never touch sourcePath.
        try { await unlink(file); } catch (error) {
          if (error.code !== 'ENOENT') return { deleted: true, warning: '论文记录已删除，但 PDF 副本清理失败；原文件未改动。' };
        }
        return { deleted: true };
      });
    } finally { this.deleting.delete(id); }
  }

  exportPaper(id) {
    const paper = this.getPaper(id);
    const sections = [`# ${paper.title}`, `导出时间 / Exported: ${now()}`, `文件 / File: ${paper.fileName} · ${paper.pageCount} pages`,
      `笔记版本 / Notes revision: ${paper.noteRevision} · 总结版本 / Summary revision: ${paper.summaryRevision}`,
      '## 总结与思考 / Summary and reflections', paper.summary?.text || '尚未生成 / Not generated',
      paper.summary ? `模型 / Model: ${paper.summary.model.provider} / ${paper.summary.model.model}\n更新 / Updated: ${paper.summary.updatedAt}` : '',
      '## 人工笔记 / Human notes', paper.notes || '暂无 / None', '## 翻译 / Translations'];
    for (const result of paper.translations) sections.push(`### ${result.scope === 'full' ? '全文 / Full document' : `划词 / Selection${result.page ? ` · p.${result.page}` : ''}`} · ${result.language}`, `Model: ${result.model.provider} / ${result.model.model}`, ...(result.source ? [`> ${result.source.replaceAll('\n', '\n> ')}`] : []), result.text);
    sections.push('## 问答 / Questions and answers');
    for (const message of paper.conversation) sections.push(`### ${message.role === 'user' ? '问题 / Question' : '回答 / Answer'}${message.page ? ` · p.${message.page}` : ''}`, ...(message.selection ? [`> ${message.selection.replaceAll('\n', '\n> ')}`] : []), message.text);
    sections.push('## 提取说明 / Extraction notes', ...paper.warnings);
    return { fileName: `${paper.title.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').slice(0, 100)}.md`, markdown: sections.filter(Boolean).join('\n\n') + '\n' };
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    for (const timer of this.summaryTimers.values()) clearTimeout(timer);
    this.summaryTimers.clear(); this.needsSummary.clear();
    this.lifetime.abort(new ReaderError('CANCELLED', '论文插件已停止。'));
    await Promise.allSettled([...this.operations]);
    for (const task of this.tasks.values()) if (ACTIVE.has(task.status)) await this.cancelTask(task.id).catch(error => this.logger.warn(error));
    await Promise.allSettled([...this.running.values()]);
    await this.domain.close();
  }
}
