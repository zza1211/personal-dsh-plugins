import { errorText } from './common.js';

const PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['list', 'get', 'create', 'update', 'search', 'proposals', 'sessions', 'jobs', 'job', 'export'], description: 'Memory action.' },
    args: { type: 'object', description: 'Action arguments. Agent scope is derived from the live session and cannot be widened here.' },
  }, required: ['action'],
};

/** Register one agent-scoped, read/propose-only memory tool. */
export function registerTool(ctx, service) {
  const tools = ctx?.tools;
  if (!tools?.register) return () => {};
  return tools.register({
    name: 'dsh_memory',
    description: 'Read durable project/global memory or submit a scoped proposal. Mutating authority remains in the Memory panel.',
    parameters: PARAMETERS,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      try {
        const action = args?.action;
        const payload = { ...(args?.args && typeof args.args === 'object' ? args.args : {}), ...Object.fromEntries(Object.entries(args ?? {}).filter(([key]) => key !== 'action' && key !== 'args')) };
        return await service.dispatch(action, payload, { kind: 'agent', agent: exec?.agent });
      } catch (error) {
        throw Object.assign(new Error(errorText(error)), { code: error?.code ?? 'MEMORY_ERROR' });
      }
    },
  });
}
