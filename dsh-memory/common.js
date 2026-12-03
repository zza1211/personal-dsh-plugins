import { createHash, randomUUID } from 'node:crypto';

export const VERSION = '1.0.0';
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true, autoSummarize: true, idleMinutes: 30, summaryModel: null,
  recallLimit: 8, recallBudget: 6000, embeddingEnabled: true,
});
export const KINDS = ['fact', 'preference', 'convention', 'decision'];
export const STATUSES = ['active', 'disabled', 'forgotten', 'superseded'];
export const id = () => randomUUID();
export const hash = value => createHash('sha256').update(value).digest('hex');
export const contentHash = (content, conditions = '') => hash(`${content.normalize('NFKC').replace(/\s+/gu, ' ').trim()}\n${conditions.normalize('NFKC').replace(/\s+/gu, ' ').trim()}`);
export class MemoryError extends Error {
  constructor(code, message) { super(message); this.name = 'MemoryError'; this.code = code; }
}
export function assert(condition, code, message) { if (!condition) throw new MemoryError(code, message); }
export function text(value, name, max = 4000, allowEmpty = false) {
  assert(typeof value === 'string', 'INVALID_INPUT', `${name} must be text.`);
  const out = value.trim();
  assert((allowEmpty || out.length > 0) && out.length <= max && !out.includes('\0'), 'INVALID_INPUT', `${name} must be ${allowEmpty ? '0' : '1'}–${max} characters.`);
  return out;
}
export function integer(value, name, min, max) {
  assert(Number.isSafeInteger(value) && value >= min && value <= max, 'INVALID_INPUT', `${name} must be an integer from ${min} to ${max}.`);
  return value;
}
export function enumValue(value, values, name) { assert(values.includes(value), 'INVALID_INPUT', `Invalid ${name}.`); return value; }
export function redact(value) {
  return String(value)
    .replace(/-----BEGIN [^-]*(?:PRIVATE KEY|OPENSSH)[^-]*-----[\s\S]*?-----END [^-]+-----/gu, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/gu, '[REDACTED TOKEN]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9_.~+\/-]{12,}/giu, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|client[_-]?secret|secret[_-]?key|token|secret|authorization)\s*["']?\s*[:=]\s*["']?)([^\s"'`,;}{]{4,})/giu, '$1[REDACTED]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/@:]+:[^\s\/@]+@/giu, '$1[REDACTED]@');
}
export function safeContent(value, name = 'content', max = 4000, allowEmpty = false) {
  const out = text(value, name, max, allowEmpty);
  assert(redact(out) === out && !/\[REDACTED(?: TOKEN| PRIVATE KEY)?\]/u.test(out), 'SENSITIVE_CONTENT', 'Do not store passwords, API keys, tokens, or private keys in memory.');
  return out;
}
export function tokens(value, max = 256) {
  const normalized = String(value).normalize('NFKC').replace(/([a-z])([A-Z])/gu, '$1 $2').toLowerCase();
  const found = new Set();
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
  for (const part of normalized.match(cjk) ?? []) {
    const chars = [...part];
    if (chars.length === 1) found.add(part);
    for (let i = 0; i < chars.length - 1 && found.size < max; i++) found.add(chars[i] + chars[i + 1]);
  }
  for (const part of normalized.replace(cjk, ' ').match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (part.length >= 2 && part.length <= 96) found.add(part);
    if (found.size >= max) break;
  }
  return [...found];
}
export function validateSettings(input) {
  assert(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_INPUT', 'Settings must be an object.');
  const settings = { ...DEFAULT_SETTINGS, ...input };
  for (const key of ['enabled', 'autoSummarize', 'embeddingEnabled']) assert(typeof settings[key] === 'boolean', 'INVALID_INPUT', `${key} must be boolean.`);
  integer(settings.idleMinutes, 'idleMinutes', 1, 10080);
  integer(settings.recallLimit, 'recallLimit', 1, 20);
  integer(settings.recallBudget, 'recallBudget', 500, 20000);
  if (settings.summaryModel !== null) {
    const model = settings.summaryModel;
    assert(model && typeof model === 'object', 'INVALID_INPUT', 'Invalid summary model.');
    settings.summaryModel = { provider: text(model.provider, 'provider', 128), model: text(model.model, 'model', 256), ...(model.reasoningEffort ? { reasoningEffort: text(model.reasoningEffort, 'reasoningEffort', 64) } : {}) };
  }
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map(key => [key, settings[key]]));
}
export function errorText(error) { return redact(error instanceof Error ? error.message : String(error)).slice(0, 1200); }
export function throwIfAborted(signal) { if (signal?.aborted) throw signal.reason ?? new MemoryError('CANCELLED', 'Cancelled.'); }
