import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, Config, inject } from '../index.js';
import { DEFAULT_SETTINGS, clone } from '../schemas.js';
import { memoryDomain, mockLlm, tempDirectory } from './helpers.js';

async function fixture(t, { failSave = false, failApply = false } = {}) {
  const directory = await tempDirectory(t), effects = [], registrations = { routes: [], tools: [] };
  let settings = clone(DEFAULT_SETTINGS), raw = { dataDir: directory, settings, preservedField: 'keep me' };
  const entry = { id: 'paper-reader-test' }, domain = memoryDomain();
  let closeCount = 0, edits = 0;
  const originalClose = domain.close;
  domain.close = async () => { closeCount++; await originalClose(); };
  const ctx = {
    fiber: { entry },
    get(name) { return this[name]; },
    logger: { warn() {}, error() {} },
    llm: mockLlm,
    storageDomain: { async open(spec) { assert.equal(spec.name, 'paper_reader'); return domain; } },
    connection: { admit() { return { rejection: 401 }; } },
    webServer: { register(route) { registrations.routes.push(route); return () => { registrations.routes.splice(registrations.routes.indexOf(route), 1); }; } },
    tools: { register(tool) { registrations.tools.push(tool); return () => { registrations.tools.splice(registrations.tools.indexOf(tool), 1); }; } },
    effect(factory) { effects.push(factory()); },
    configEditor: { async edit(actualEntry, recipe) {
      edits++; assert.equal(actualEntry, entry);
      if (failSave) throw new Error('Persistence refused');
      raw = await recipe(raw, {});
      if (!failApply) settings = clone(raw.settings);
      // edit resolves only after the new volatile value is applied.
      await Promise.resolve();
    } },
  };
  await apply(ctx, { dataDir: directory, settings: { get: () => clone(settings) } });
  let disposed = false;
  const dispose = async () => { if (disposed) return; disposed = true; for (const effect of [...effects].reverse()) await effect(); };
  t.after(dispose);
  return { registrations, raw: () => raw, settings: () => settings, edits: () => edits, closeCount: () => closeCount, dispose };
}
const exec = { signal: new AbortController().signal };

test('host configuration has safe defaults and exact required service injection', () => {
  const parsed = Config({ dataDir: 'C:\\paper-reader-fixture' });
  assert.equal(typeof parsed.settings.get, 'function');
  assert.deepEqual(parsed.settings.get(), DEFAULT_SETTINGS);
  assert.deepEqual(inject, ['storageDomain', 'llm', 'webServer', 'connection', 'tools', 'configEditor']);
  assert.throws(() => Config({}), /dataDir/);
});

test('host registers one authenticated prefix and one tool; disposal removes both and closes the domain', async t => {
  const { registrations, dispose, closeCount } = await fixture(t);
  assert.equal(registrations.routes.length, 1); assert.equal(registrations.routes[0].kind, 'prefix'); assert.equal(registrations.routes[0].path, '/api/paper-reader');
  assert.equal(registrations.tools.length, 1); assert.equal(registrations.tools[0].name, 'paper_reader');
  const result = await registrations.tools[0].execute({ action: 'bootstrap' }, exec);
  assert.deepEqual(JSON.parse(result.text).papers, []); assert.equal(JSON.parse(result.text).settings.translationModel, null);
  await dispose(); assert.equal(closeCount(), 1); assert.deepEqual(registrations, { routes: [], tools: [] });
});

test('volatile settings persist through ConfigEditor without dropping unrelated raw configuration', async t => {
  const { registrations, settings, raw, edits } = await fixture(t);
  const next = { ...clone(DEFAULT_SETTINGS), translationModel: { provider: 'mock', model: 'translation' }, analysisModel: { provider: 'mock', model: 'analysis' }, autoSummary: false };
  const result = await registrations.tools[0].execute({ action: 'settings', settings: next }, exec);
  assert.equal(edits(), 1); assert.deepEqual(JSON.parse(result.text), next); assert.deepEqual(settings(), next);
  assert.equal(raw().preservedField, 'keep me'); assert.equal(typeof raw().dataDir, 'string');
});

test('persistence and reconciliation failures are surfaced, not reported as a successful save', async t => {
  for (const mode of ['failSave', 'failApply']) {
    const { registrations, settings } = await fixture(t, { [mode]: true });
    await assert.rejects(registrations.tools[0].execute({ action: 'settings', settings: { ...clone(DEFAULT_SETTINGS), autoSummary: true } }, exec), mode === 'failSave' ? /Persistence refused/ : { code: 'CONFIG_NOT_APPLIED' });
    assert.deepEqual(settings(), DEFAULT_SETTINGS);
  }
});
