import Schema from '@deepseek-ai/schemastery';
import { createRequire } from 'node:module';
import { dirname, isAbsolute } from 'node:path';
import { DomainSpec, DEFAULT_SETTINGS, SettingsSchema, assert } from './schemas.js';
import { PaperService } from './service.js';
import { createHttpHandler, PREFIX } from './http.js';
import { createReaderTool } from './tool.js';

export const name = 'paper-reader';
export const inject = ['storageDomain', 'llm', 'webServer', 'connection', 'tools', 'configEditor'];

const Model = () => Schema.union([
  Schema.object({ provider: Schema.string().required(), model: Schema.string().required(), reasoningEffort: Schema.string() }),
  Schema.const(null),
]).default(null);
export const Config = Schema.object({
  dataDir: Schema.string().required().description('PDF 副本的根目录 / Root directory for imported PDF snapshots. Each data domain receives an isolated subdirectory.'),
  settings: Schema.object({
    translationModel: Model().description('翻译使用的 DSH 模型 / DSH translation model'),
    analysisModel: Model().description('问答与总结使用的 DSH 模型 / DSH analysis model'),
    targetLanguage: Schema.string().default('简体中文'),
    autoSummary: Schema.boolean().default(false),
    summaryDebounceMs: Schema.number().min(2000).max(60000).default(6000),
  }).default({ ...DEFAULT_SETTINGS }).volatile().description('在论文阅读面板中选择模型、目标语言和自动总结选项。/ Configure models and live summaries in the reader panel.'),
});

export async function apply(ctx, config) {
  assert(isAbsolute(config.dataDir), 'INVALID_CONFIG', 'PDF 副本目录必须是绝对路径。');
  const domain = await ctx.storageDomain.open(DomainSpec);
  let service;
  ctx.effect(() => async () => { if (service) await service.close(); else await domain.close(); });
  service = new PaperService({
    domain, llm: ctx.llm, dataDir: config.dataDir,
    getSettings: () => SettingsSchema.parse(config.settings.get()),
    saveSettings: async settings => {
      const entry = ctx.fiber.entry, editor = ctx.get('configEditor');
      assert(entry && editor, 'CONFIG_UNAVAILABLE', '配置编辑服务不可用，设置没有保存。', 503);
      await editor.edit(entry, current => ({ ...current, settings }));
      // A resolved write must also have reached the running volatile cell.
      assert(JSON.stringify(SettingsSchema.parse(config.settings.get())) === JSON.stringify(settings), 'CONFIG_NOT_APPLIED', '模型设置未应用，请刷新页面后检查。', 409);
    },
    logger: ctx.logger,
  });
  await service.init();
  const require = createRequire(import.meta.url);
  const assetRoot = dirname(require.resolve('pdfjs-dist/package.json'));
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler: createHttpHandler({ service, connection: ctx.connection, assetRoot }) }));
  ctx.effect(() => ctx.tools.register(createReaderTool(service)));
}
