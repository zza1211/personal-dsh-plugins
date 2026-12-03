import { build } from 'esbuild';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const result = await build({
  absWorkingDir: root, entryPoints: ['src/client.jsx'], outfile: 'client.js',
  bundle: true, format: 'cjs', platform: 'browser', target: ['chrome123'],
  jsx: 'transform', loader: { '.css': 'text' }, external: ['react'],
  write: false, minify: false, legalComments: 'inline', charset: 'utf8',
  define: { 'process.env.NODE_ENV': '"production"' },
});
const source = result.outputFiles[0].text;
const wrapper = `/* Paper reader · DSH client module. Generated from src/client.jsx. */\nwindow.__ModuleLoader__.load({\n  id: '@local/dsh-paper-reader',\n  factory(require) {\n    const module = { exports: {} };\n    const exports = module.exports;\n${source}\n    return module.exports;\n  }\n});\n`;
await writeFile(new URL('../client.js', import.meta.url), wrapper, 'utf8');
console.log(`Built client.js (${Buffer.byteLength(wrapper).toLocaleString()} bytes)`);
