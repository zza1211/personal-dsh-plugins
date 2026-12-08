import { RecallService } from './service.js';
import { registerRecallHttp } from './http.js';
import { registerRecallTool } from './tool.js';

export const name = '@local/dsh-recall';
export const inject = ['connection', 'tools', 'schedule', 'sessions', 'profileContext'];

const DEFAULT_CONFIG = { enabled: true, nightlyTime: '02:00', morningTime: '08:45', questionsEnabled: false, timeZone: '', dataDir: '' };

export function apply(ctx, config = {}) {
  const service = new RecallService({ ctx, config: { ...DEFAULT_CONFIG, ...config } });
  const connection = ctx?.get?.('connection') ?? ctx?.connection;
  const tools = ctx?.get?.('tools') ?? ctx?.tools;
  const disposers = [registerRecallTool(tools, service), registerRecallHttp(connection, service)].filter(Boolean);
  service.ready.catch(error => ctx?.logger?.warn?.(`dsh-recall startup: ${error?.message ?? error}`));
  return async () => {
    for (const dispose of disposers.reverse()) { try { await dispose?.(); } catch { /* best effort */ } }
  };
}
