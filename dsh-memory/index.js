import Schema from '@deepseek-ai/schemastery';
import { MemoryService, profileDataDir } from './service.js';
import { registerHttp } from './http.js';
import { registerTool } from './tool.js';
import { DEFAULT_SETTINGS } from './common.js';

/** Native Host plugin entry for DSH 0.2.2-rc.5. */
export const name = '@local/dsh-memory';
export const inject = ['connection', 'tools', 'agents', 'sessionProjections', 'sessionQuery', 'llm', 'agentDefaultModel', 'timer', 'configEditor', 'profileContext'];

const Model = () => Schema.union([
  Schema.object({ provider: Schema.string().required(), model: Schema.string().required(), reasoningEffort: Schema.string() }),
  Schema.const(null),
]);
export const Config = Schema.object({
  dataDir: Schema.string().description('Optional absolute data directory. The active profile data directory is used by default.'),
  settings: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_SETTINGS.enabled),
    autoSummarize: Schema.boolean().default(DEFAULT_SETTINGS.autoSummarize),
    idleMinutes: Schema.number().min(1).max(10080).default(DEFAULT_SETTINGS.idleMinutes),
    summaryModel: Model().default(null),
    recallLimit: Schema.number().min(1).max(20).default(DEFAULT_SETTINGS.recallLimit),
    recallBudget: Schema.number().min(500).max(20000).default(DEFAULT_SETTINGS.recallBudget),
    embeddingEnabled: Schema.boolean().default(DEFAULT_SETTINGS.embeddingEnabled),
  }).default({ ...DEFAULT_SETTINGS }).volatile().description('Memory policies. Automatic summaries use the selected DSH model and may send bounded source excerpts to that provider.'),
}).default({ settings: { ...DEFAULT_SETTINGS } });

export function apply(ctx, config = {}) {
  const dataDir = profileDataDir(ctx, config.dataDir);
  const editor = ctx?.get?.('configEditor');
  const entry = ctx?.fiber?.entry;
  const readSettings = () => config.settings?.get?.() ?? config.settings ?? DEFAULT_SETTINGS;
  const persistSettings = async settings => {
    if (!editor?.edit || !entry) throw Object.assign(new Error('Configuration editor is unavailable.'), { code: 'CONFIG_UNAVAILABLE' });
    await editor.edit(entry, current => ({ ...current, settings }));
  };
  const service = new MemoryService({ ctx, dataDir, settings: readSettings(), persistSettings });
  const disposers = [];
  const add = disposer => { if (typeof disposer === 'function') disposers.push(disposer); return disposer; };
  add(registerHttp(ctx, service));
  add(registerTool(ctx, service));
  if (ctx?.on) {
    add(ctx.on('session/created', session => { void service.attachSession(session); }));
    add(ctx.on('session/event', (session, event) => { void service.recordEvent(session, event); }));
    add(ctx.on('session/disposed', session => service.detachSession(session)));
    add(ctx.on('agent/created', payload => { void service.attachSession(payload?.agent?.session); }));
    add(ctx.on('agent/disposed', payload => service.detachSession(payload?.agent?.session)));
    add(ctx.on('agent/status', payload => { void service.setAgentStatus(payload); }));
    add(ctx.on('agent/pre-step', (payload, next) => service.recallPreStep(payload, next)));
    add(ctx.on('llm/stream', (options, next) => service.recallStream(options, next)));
  }
  for (const agent of ctx?.agents?.list?.() ?? []) void service.attachSession(agent.session);
  add(ctx?.timer?.interval?.(() => { void service.idleTick(); }, 60_000));
  void service.ready.then(() => service.idleTick()).catch(() => {});
  return async () => {
    for (const dispose of disposers.splice(0).reverse()) { try { await dispose(); } catch { /* unload is best effort */ } }
    await service.close();
  };
}
