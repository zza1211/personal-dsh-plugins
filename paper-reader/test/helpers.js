import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import assert from 'node:assert/strict';
import { DomainSpec, clone } from '../schemas.js';

export function makePdf(pages = ['Paper reader test page one.', 'Evidence on page two.']) {
  const objects = [];
  const push = text => { objects.push(text); return objects.length; };
  push('<< /Type /Catalog /Pages 2 0 R >>');
  push(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`);
  push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const text of pages) {
    const safe = text.replace(/([\\()])/g, '\\$1');
    const stream = `BT /F1 12 Tf 48 750 Td (${safe}) Tj ET`;
    const pageNumber = objects.length + 1;
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageNumber + 1} 0 R >>`);
    push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

export function createDomainState() { return { global: clone(DomainSpec.global.initial), tables: { papers: new Map(), tasks: new Map() } }; }
export function memoryDomain(state = createDomainState()) {
  let closed = false;
  const check = () => assert.equal(closed, false, 'Domain used after close');
  return {
    global: { get: () => { check(); return clone(state.global); }, set: async value => { check(); state.global = DomainSpec.global.schema.parse(clone(value)); } },
    table(name) {
      const map = state.tables[name], schema = DomainSpec.tables[name].valueSchema;
      return {
        get: key => { check(); return map.has(key) ? clone(map.get(key)) : undefined; },
        entries: () => { check(); return [...map.entries()].map(([key, value]) => [key, clone(value)])[Symbol.iterator](); },
        get size() { return map.size; },
        put: async (key, value) => { check(); map.set(key, schema.parse(clone(value))); },
        delete: async key => { check(); return map.delete(key); },
      };
    },
    close: async () => { closed = true; },
  };
}
export const mockLlm = {
  listProviders: () => [{ id: 'mock', name: 'Mock' }],
  listModels: provider => ['translation', 'analysis'].map(id => ({ provider, id, name: id })),
  resolveModelInfo: async (provider, id) => ({ provider, id, name: id, contextWindow: 32000 }),
};
export async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-paper-reader-test-'));
  t.after(async () => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.match(basename(directory), /^dsh-paper-reader-test-/);
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}
export function deferred() {
  let resolvePromise, reject;
  const promise = new Promise((resolve, rejectPromise) => { resolvePromise = resolve; reject = rejectPromise; });
  return { promise, resolve: resolvePromise, reject };
}
export async function settle(service) {
  await new Promise(resolve => setImmediate(resolve));
  while (service.pending.size || service.running.size) {
    await Promise.allSettled([...service.running.values()]);
    await new Promise(resolve => setImmediate(resolve));
  }
}
