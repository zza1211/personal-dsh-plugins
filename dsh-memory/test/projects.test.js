import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { identifyProject, listSources, readSources, canonicalKey, within } from '../projects.js';

async function fixture(t) { const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-project-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
test('Git common-directory identity merges worktrees; nested submodules remain separate', async t => {
  const dir = await fixture(t), main = join(dir, 'main'), work = join(dir, 'work'), sub = join(main, 'sub');
  await mkdir(join(main, '.git', 'worktrees', 'work'), { recursive: true }); await mkdir(work); await mkdir(join(main, '.git', 'modules', 'sub'), { recursive: true }); await mkdir(sub);
  await writeFile(join(work, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'work')}\n`);
  await writeFile(join(main, '.git', 'worktrees', 'work', 'commondir'), '../..\n');
  await writeFile(join(sub, '.git'), `gitdir: ${join(main, '.git', 'modules', 'sub')}\n`);
  const a = await identifyProject(main), b = await identifyProject(work), c = await identifyProject(sub);
  assert.equal(a.identity, b.identity); assert.notEqual(a.identity, c.identity); assert.notEqual(a.root, b.root);
});
test('initialization reads only selected allowlisted files, redacts secrets, and executes nothing', async t => {
  const dir = await fixture(t); await writeFile(join(dir, 'README.md'), 'Use pnpm.\napi_key=sk-' + 'X'.repeat(30));
  await writeFile(join(dir, '.env'), 'PRIVATE_VALUE=never-read');
  await writeFile(join(dir, 'package.json'), '{"scripts":{"postinstall":"touch SHOULD_NOT_RUN"}}');
  const project = { id: 'p', root: canonicalKey(dir) }, listing = await listSources(project);
  assert.ok(listing.files.some(x => x.path === 'README.md')); assert.ok(!listing.files.some(x => x.path === '.env'));
  const read = await readSources(project, ['README.md']);
  assert.equal(read.paths.length, 1); assert.ok(read.sources[0].excerpt.includes('[REDACTED')); assert.ok(!read.sources[0].excerpt.includes('X'.repeat(30)));
  await assert.rejects(readSources(project, ['.env']), { code: 'UNSAFE_PATH' });
  await assert.rejects(readSources(project, ['../README.md']), { code: 'UNSAFE_PATH' });
  await assert.rejects(readSources(project, []), { code: 'INVALID_INPUT' });
  assert.equal(within(dir, dir + '-sibling'), false);
});
test('initialization rejects oversized and binary files', async t => {
  const dir = await fixture(t), project = { id: 'p', root: canonicalKey(dir) };
  await writeFile(join(dir, 'README.md'), Buffer.alloc(100000, 65));
  await assert.rejects(readSources(project, ['README.md']), { code: 'FILE_TOO_LARGE' });
  await writeFile(join(dir, 'README.md'), Buffer.from([65, 0, 66]));
  await assert.rejects(readSources(project, ['README.md']), { code: 'BINARY_FILE' });
});
test('symlinked source directories cannot escape initialization root', async t => {
  const dir = await fixture(t), outside = await fixture(t); await writeFile(join(outside, 'README.md'), 'outside private text');
  try { await symlink(outside, join(dir, 'docs'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('OS disallows symlink creation'); return; } throw error; }
  await assert.rejects(readSources({ id: 'p', root: canonicalKey(dir) }, ['docs/README.md']), { code: 'UNSAFE_PATH' });
});
