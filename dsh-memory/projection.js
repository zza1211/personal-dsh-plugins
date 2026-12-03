import { z } from 'zod';
import { redact } from './common.js';

export function messageText(message) {
  return (message?.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}
export const isHuman = message => message?.source?.kind === 'user';
export const ProjectionState = z.object({
  cwd: z.string().nullable(), inherited: z.number().int(), turn: z.number().int(), step: z.number().int(), humanTurn: z.boolean(),
  activitySeq: z.number().int(), lastActivityAt: z.number(), lastHumanSeq: z.number().int(), query: z.string(),
});
export const MemoryProjection = {
  key: 'local.dsh-memory.activity.v1', stateVersion: 1, stateSchema: ProjectionState,
  init(header, inheritedEventCount) {
    return { cwd: header.cwd ?? null, inherited: inheritedEventCount, turn: 0, step: 0, humanTurn: false,
      activitySeq: inheritedEventCount - 1, lastActivityAt: header.createdAt, lastHumanSeq: -1, query: '' };
  },
  apply(state, event) {
    if (event.type === 'working-directory/change') return { ...state, cwd: event.data.cwd };
    if (event.seq < state.inherited) return state;
    if (event.type === 'turn/start') return { ...state, turn: event.data.turn, step: 0, humanTurn: false };
    if (event.type === 'step/start') return { ...state, turn: event.data.turn, step: event.data.step };
    if (event.type === 'user/message' && isHuman(event.data)) {
      const query = redact(messageText(event.data)).trim();
      if (!query) return state;
      return { ...state, humanTurn: true, activitySeq: event.seq, lastActivityAt: event.time, lastHumanSeq: event.seq,
        query: query.slice(-6000) };
    }
    if (event.type === 'assistant/message' && state.humanTurn && !event.data.interrupted && messageText(event.data.message).trim()) {
      return { ...state, activitySeq: event.seq, lastActivityAt: event.time };
    }
    // The cursor remains on a real source event, not on prepared-session synthetic turn closers.
    if (event.type === 'turn/end' && state.humanTurn) return { ...state, humanTurn: false, lastActivityAt: event.time };
    return state;
  },
};
