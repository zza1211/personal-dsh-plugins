import { Worker } from 'node:worker_threads';
import { MemoryError } from './common.js';

/** One worker owns SQLite. Timed-out mutations are never automatically retried. */
export class StorageClient {
  constructor(path) {
    this.pending = new Map(); this.sequence = 0; this.closed = false; this.failure = null;
    this.worker = new Worker(new URL('./storage-worker.js', import.meta.url), { workerData: { path } });
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.worker.on('message', message => {
      if (message.type === 'ready') { this.readyResolve(message.value); return; }
      if (message.type === 'fatal') { this.fail(new MemoryError(message.error.code, message.error.message)); return; }
      const wait = this.pending.get(message.id);
      if (!wait) return;
      this.pending.delete(message.id); clearTimeout(wait.timer);
      if (message.error) wait.reject(new MemoryError(message.error.code, message.error.message)); else wait.resolve(message.value);
    });
    this.worker.on('error', error => this.fail(error));
    this.worker.on('exit', code => { if (!this.closed || this.pending.size) this.fail(new MemoryError('STORAGE_CLOSED', `Memory storage worker exited (${code}).`)); });
    this.worker.unref();
  }
  fail(error) {
    this.failure = error; this.readyReject(error);
    for (const wait of this.pending.values()) { clearTimeout(wait.timer); wait.reject(error); }
    this.pending.clear();
  }
  async call(method, args = {}) {
    await this.ready;
    if (this.closed) throw new MemoryError('STORAGE_CLOSED', 'Memory storage is closed.');
    if (this.failure) throw this.failure;
    return this.send(method, args);
  }
  send(method, args) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new MemoryError('STORAGE_TIMEOUT', 'Storage operation timed out. Reload before retrying a change.')); }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, method, args });
    });
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    try { await this.ready; if (!this.failure) await this.send('close', {}); } catch { /* Startup/worker failures already surfaced to the caller. */ }
    finally { await this.worker.terminate(); this.fail(new MemoryError('STORAGE_CLOSED', 'Memory storage is closed.')); }
  }
}
