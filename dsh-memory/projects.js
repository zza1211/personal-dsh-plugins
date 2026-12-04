import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { assert, hash, MemoryError, redact, text, throwIfAborted } from './common.js';

export const SOURCE_LIMITS = Object.freeze({ files: 24, perFileBytes: 98304, totalBytes: 393216, chunkChars: 12000 });
export const ALLOWED_SOURCES = Object.freeze([
  'README.md', 'README.zh.md', 'README.zh-CN.md', 'README.en.md', 'README.rst', 'README.txt',
  'AGENTS.md', 'CONTRIBUTING.md', 'ARCHITECTURE.md', 'DEVELOPMENT.md',
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'tsconfig.json', '.editorconfig',
  'docs/README.md', 'docs/architecture.md', 'docs/ARCHITECTURE.md', 'docs/development.md',
  'docs/contributing.md', '.github/copilot-instructions.md',
]);
const preferred = new Set(['README.md', 'README.zh.md', 'AGENTS.md', 'ARCHITECTURE.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']);
export function canonicalKey(value) { const resolved = path.resolve(value); return process.platform === 'win32' ? resolved.toLowerCase() : resolved; }
export function within(root, candidate) { const relative = path.relative(canonicalKey(root), canonicalKey(candidate)); return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); }
async function existsInfo(value) { try { return await lstat(value); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
async function readSmall(value, max) {
  const info = await lstat(value);
  assert(info.isFile() && !info.isSymbolicLink() && info.size <= max, 'UNSAFE_PATH', 'Unsafe or oversized metadata file.');
  const handle = await open(value, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await handle.stat();
    assert(current.isFile() && current.ino === info.ino && current.dev === info.dev, 'FILE_CHANGED', 'File changed while being opened.');
    const buffer = Buffer.alloc(max + 1); let size = 0;
    while (size <= max) { const read = await handle.read(buffer, size, max + 1 - size, null); if (!read.bytesRead) break; size += read.bytesRead; }
    assert(size <= max, 'FILE_TOO_LARGE', 'File exceeds the configured safe reading limit.');
    const after = await handle.stat();
    assert(after.size === current.size && after.mtimeMs === current.mtimeMs, 'FILE_CHANGED', 'File changed while being read. Retry.');
    const value = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    assert(!value.includes('\0'), 'BINARY_FILE', 'Binary files cannot initialize memory.');
    return { content: value, bytes: size };
  } finally { await handle.close(); }
}

/** Git metadata only: no git subprocess, remote URL, hooks, or project scripts. */
export async function identifyProject(directory) {
  const requested = text(directory, 'path', 4096);
  assert(path.isAbsolute(requested), 'INVALID_PATH', 'Select an absolute project directory.');
  const cwd = await realpath(requested);
  assert((await stat(cwd)).isDirectory(), 'INVALID_PATH', 'Project path must be a directory.');
  for (let root = cwd; ; root = path.dirname(root)) {
    const marker = path.join(root, '.git'), info = await existsInfo(marker);
    if (info) {
      assert(!info.isSymbolicLink(), 'UNSAFE_PATH', 'A symlinked .git marker is not supported.');
      let gitDir;
      if (info.isDirectory()) gitDir = await realpath(marker);
      else {
        const metadata = (await readSmall(marker, 4096)).content.trim();
        const match = /^gitdir:\s*([^\r\n]+)$/u.exec(metadata);
        assert(match, 'INVALID_GIT_METADATA', 'The .git file is not a valid gitdir reference.');
        gitDir = await realpath(path.resolve(root, match[1]));
      }
      assert((await stat(gitDir)).isDirectory(), 'INVALID_GIT_METADATA', 'Git metadata directory is unavailable.');
      const commonFile = path.join(gitDir, 'commondir'), commonInfo = await existsInfo(commonFile);
      let commonDir = gitDir;
      if (commonInfo) {
        const common = (await readSmall(commonFile, 4096)).content.trim();
        assert(common && !/[\r\n\0]/u.test(common), 'INVALID_GIT_METADATA', 'Invalid Git common directory.');
        commonDir = await realpath(path.resolve(gitDir, common));
        assert((await stat(commonDir)).isDirectory(), 'INVALID_GIT_METADATA', 'Git common directory is unavailable.');
      }
      return { identity: `git:${canonicalKey(commonDir)}`, root: canonicalKey(root), cwd, name: path.basename(root) || root, git: true };
    }
    if (path.dirname(root) === root) break;
  }
  return { identity: `directory:${canonicalKey(cwd)}`, root: canonicalKey(cwd), cwd, name: path.basename(cwd) || cwd, git: false };
}

async function safeFile(root, relative) {
  assert(ALLOWED_SOURCES.includes(relative), 'UNSAFE_PATH', 'Only the displayed allowlisted project files may be selected.');
  const canonicalRoot = await realpath(root);
  assert(canonicalKey(canonicalRoot) === canonicalKey(root), 'PROJECT_MOVED', 'The project root changed. Bind it again before initialization.');
  let current = canonicalRoot;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const info = await lstat(current);
    assert(!info.isSymbolicLink(), 'UNSAFE_PATH', 'Symlinks and junctions are not read during initialization.');
  }
  const resolved = await realpath(current);
  assert(within(canonicalRoot, resolved) && canonicalKey(resolved) === canonicalKey(current), 'UNSAFE_PATH', 'File escapes the selected project root.');
  const info = await lstat(resolved);
  assert(info.isFile(), 'UNSAFE_PATH', 'Only regular files can initialize memory.');
  assert(info.size <= SOURCE_LIMITS.perFileBytes, 'FILE_TOO_LARGE', 'File exceeds the 96 KiB per-file limit.');
  return { path: resolved, bytes: info.size };
}
export async function listSources(project, signal) {
  const files = [], warnings = [], seen = new Set();
  for (const relative of ALLOWED_SOURCES) {
    throwIfAborted(signal);
    try {
      const file = await safeFile(project.root, relative), key = canonicalKey(file.path);
      if (!seen.has(key)) { files.push({ path: relative, bytes: file.bytes, selected: preferred.has(relative) }); seen.add(key); }
    } catch (error) {
      if (error.code !== 'ENOENT') warnings.push(`${relative}: ${redact(error.message).slice(0, 300)}`);
    }
  }
  if (!files.length) warnings.push('No supported README, project instructions, or configuration files were found. No files were sent to a model.');
  return { files, warnings };
}
export async function readSources(project, selected, signal) {
  assert(Array.isArray(selected) && selected.length > 0 && selected.length <= SOURCE_LIMITS.files, 'INVALID_INPUT', 'Select 1–24 supported source files.');
  const paths = [...new Set(selected)].sort((a, b) => ALLOWED_SOURCES.indexOf(a) - ALLOWED_SOURCES.indexOf(b)), sources = []; let bytes = 0;
  for (const relative of paths) {
    throwIfAborted(signal);
    const file = await safeFile(project.root, relative);
    const read = await readSmall(file.path, SOURCE_LIMITS.perFileBytes);
    // Check containment again after the bounded read, before using the bytes.
    await safeFile(project.root, relative);
    bytes += read.bytes;
    assert(bytes <= SOURCE_LIMITS.totalBytes, 'FILES_TOO_LARGE', 'Selected files exceed the 384 KiB total limit. Select fewer files.');
    const content = redact(read.content), digest = hash(content);
    const codePoints = [...content];
    for (let offset = 0; offset < codePoints.length; offset += SOURCE_LIMITS.chunkChars) {
      const excerpt = codePoints.slice(offset, offset + SOURCE_LIMITS.chunkChars).join('');
      if (excerpt.trim()) sources.push({ id: `file:${hash(`${project.id}\n${relative}\n${digest}\n${offset}`)}`, kind: 'file', projectId: project.id,
        path: relative, excerpt, role: 'file', createdAt: Date.now() });
    }
  }
  assert(sources.length > 0, 'EMPTY_SOURCES', 'The selected files contain no readable text.');
  return { sources, bytes, paths };
}
