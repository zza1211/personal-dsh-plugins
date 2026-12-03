import { z } from 'zod';

export const MAX_PDF_BYTES = 30 * 1024 * 1024;
export const MAX_PAGES = 600;
export const MAX_TEXT_CHARS = 2_000_000;
export const TASK_KINDS = ['translate-selection', 'translate-full', 'ask-selection', 'ask-full', 'summarize'];
export const DEFAULT_SETTINGS = Object.freeze({
  translationModel: null,
  analysisModel: null,
  targetLanguage: '简体中文',
  autoSummary: false,
  summaryDebounceMs: 6000,
});

export const ModelSchema = z.object({
  provider: z.string().min(1).max(200),
  model: z.string().min(1).max(300),
  reasoningEffort: z.string().min(1).max(100).optional(),
}).strict();
export const SettingsSchema = z.object({
  translationModel: ModelSchema.nullable(),
  analysisModel: ModelSchema.nullable(),
  targetLanguage: z.string().trim().min(1).max(80),
  autoSummary: z.boolean(),
  summaryDebounceMs: z.number().int().min(2000).max(60000),
}).strict();
const Text = z.string().max(8_000_000);
const Timestamp = z.string();
export const SummarySchema = z.object({
  text: Text, updatedAt: Timestamp, noteRevision: z.number().int().nonnegative(), model: ModelSchema,
});
export const TranslationSchema = z.object({
  id: z.string(), scope: z.enum(['selection', 'full']), source: z.string(), text: Text,
  language: z.string(), createdAt: Timestamp, model: ModelSchema, page: z.number().int().positive().optional(),
});
export const MessageSchema = z.object({
  id: z.string(), role: z.enum(['user', 'assistant']), text: Text, createdAt: Timestamp,
  scope: z.enum(['selection', 'full']), selection: z.string().optional(),
  page: z.number().int().positive().optional(), model: ModelSchema.optional(),
});
export const PaperSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), title: z.string().min(1).max(300), fileName: z.string().max(300),
  pageCount: z.number().int().min(1).max(MAX_PAGES), createdAt: Timestamp, updatedAt: Timestamp,
  noteRevision: z.number().int().nonnegative(), summaryRevision: z.number().int().min(-1),
  hasText: z.boolean(), warnings: z.array(z.string()), sourcePath: z.string().optional(),
  pages: z.array(z.object({ page: z.number().int().positive(), text: z.string() })).max(MAX_PAGES),
  notes: z.string().max(120_000), summary: SummarySchema.nullable(),
  translations: z.array(TranslationSchema), conversation: z.array(MessageSchema),
});
export const TaskSchema = z.object({
  id: z.string(), paperId: z.string(), kind: z.enum(TASK_KINDS),
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  progress: z.number().nonnegative(), total: z.number().nonnegative(), phase: z.string(), text: Text,
  error: z.string().optional(), createdAt: Timestamp, updatedAt: Timestamp,
  model: ModelSchema, noteRevision: z.number().int().nonnegative().optional(),
});
export const DomainSpec = {
  name: 'paper_reader', version: 1, layout: 'per-record',
  // Never silently discard human notes if validation fails; fail with the stored record's identity.
  global: { schema: z.object({ storageId: z.string() }), initial: { storageId: '' } },
  tables: { papers: { valueSchema: PaperSchema }, tasks: { valueSchema: TaskSchema } },
};

export class ReaderError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'ReaderError'; this.code = code; this.status = status; }
}
export function assert(condition, code, message, status = 400) {
  if (!condition) throw new ReaderError(code, message, status);
}
export function paperMeta(paper) {
  const { id, title, fileName, pageCount, createdAt, updatedAt, noteRevision, summaryRevision, hasText, warnings } = paper;
  return { id, title, fileName, pageCount, createdAt, updatedAt, noteRevision, summaryRevision, hasText, warnings };
}
export function clone(value) { return structuredClone(value); }
export function now() { return new Date().toISOString(); }
export function checkAbort(signal) { signal?.throwIfAborted(); }
