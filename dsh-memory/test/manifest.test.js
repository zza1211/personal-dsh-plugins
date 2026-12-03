import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
test('bundle metadata exports localized detail, icon, and one host patch row', async () => {
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@local/dsh-memory');
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  const patch = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*local-memory/u);
  assert.doesNotMatch(patch, /dsh\.client/u);
  for (const locale of ['en', 'zh']) {
    const value = JSON.parse(await readFile(resolve(root, 'locale', `${locale}.json`), 'utf8'));
    assert.equal(typeof value.meta.title, 'string');
    assert.equal(typeof value.meta.description, 'string');
    assert.equal(value.meta.detail, 'docs/DETAIL.md');
  }
  assert.match(await readFile(resolve(root, 'icon.svg'), 'utf8'), /^<svg\b/u);
});
