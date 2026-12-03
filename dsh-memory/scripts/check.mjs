import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const files = ['index.js', 'service.js', 'http.js', 'tool.js', 'store.js', 'storage.js', 'storage-worker.js', 'projects.js', 'projection.js', 'summary.js', 'extraction.js', 'embedding.js', 'embedding-worker.js'];
for (const file of files) {
  await stat(join(root, file));
}
for (const file of files) await build({ entryPoints: [join(root, file)], bundle: false, format: 'esm', platform: 'node', target: ['node24'], write: false, logLevel: 'silent' });
await build({ entryPoints: [join(root, 'src', 'client.jsx')], bundle: true, format: 'cjs', platform: 'browser', target: ['es2022'], external: ['react'], loader: { '.css': 'text' }, write: false, logLevel: 'silent' });
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (packageJson.name !== '@local/dsh-memory' || packageJson.version !== '1.0.0') throw new Error('package identity mismatch');
if (!packageJson.dsh?.bundle?.patch || !packageJson.dsh?.client?.immediately) throw new Error('bundle manifest incomplete');
console.log('memory plugin static checks passed');
