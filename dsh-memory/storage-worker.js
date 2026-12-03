import { parentPort, workerData } from 'node:worker_threads';
import { MemoryStore, STORE_METHODS } from './store.js';

let store;
try {
  store = new MemoryStore(workerData.path);
  parentPort.postMessage({ type: 'ready', value: store.info() });
} catch (error) {
  parentPort.postMessage({ type: 'fatal', error: { code: error.code ?? 'DATABASE_ERROR', message: error.message } });
  parentPort.close();
}
if (store) parentPort.on('message', message => {
  try {
    if (message.method === 'close') {
      store.close(); parentPort.postMessage({ id: message.id, value: null }); parentPort.close(); return;
    }
    if (!STORE_METHODS.includes(message.method)) throw Object.assign(new Error('Unknown storage operation.'), { code: 'UNKNOWN_ACTION' });
    const value = store[message.method](message.args ?? {});
    parentPort.postMessage({ id: message.id, value });
  } catch (error) {
    parentPort.postMessage({ id: message.id, error: { code: error.code ?? 'DATABASE_ERROR', message: error.message } });
  }
});
