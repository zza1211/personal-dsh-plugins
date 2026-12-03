import { assert, hash, redact, throwIfAborted } from './common.js';
import { isHuman, messageText } from './projection.js';

/** Read a bounded, lossless prefix of eligible source events. Never truncate then advance over the remainder. */
export function extractSessionRange(observation, { from, to, projectId = null, maxChars = 48000, maxEvents = 6000, maxSources = 60, signal } = {}) {
  assert(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= observation.inheritedEventCount - 1
    && to >= from && to <= observation.cursor, 'INVALID_RANGE', 'The requested source range is no longer available.');
  assert(observation.header.origin !== 'subagent', 'INELIGIBLE_SESSION', 'Subagent conversations are not automatically ingested.');
  let cwd = observation.header.cwd ?? null, humanTurn = false, consumedTo = from, chars = 0, count = 0;
  const sources = [];
  for (const event of observation.events) {
    if (event.seq > to) break;
    throwIfAborted(signal);
    if (event.type === 'working-directory/change') cwd = event.data.cwd;
    if (event.seq < observation.inheritedEventCount) continue;
    if (event.type === 'turn/start') humanTurn = false;
    if (event.type === 'user/message' && isHuman(event.data) && messageText(event.data).trim()) humanTurn = true;
    if (event.seq <= from) { if (event.type === 'turn/end') humanTurn = false; continue; }
    if (count >= maxEvents) break;
    let role = null, value = '';
    if (event.type === 'user/message' && isHuman(event.data)) { role = 'user'; value = messageText(event.data); }
    if (event.type === 'assistant/message' && humanTurn && !event.data.interrupted) { role = 'assistant'; value = messageText(event.data.message); }
    if (role && value.trim()) {
      const cleaned = redact(value).trim();
      // Oversized single messages are visible failures, not silently truncated facts or skipped cursors.
      if (sources.length && (chars + cleaned.length > maxChars || sources.length + Math.ceil(cleaned.length / 12000) > maxSources)) break;
      assert(cleaned.length <= maxChars, 'SOURCE_TOO_LARGE', 'A single conversation message exceeds the summary input limit. Its cursor has not been advanced.');
      for (let offset = 0; offset < cleaned.length; offset += 12000) {
        const excerpt = cleaned.slice(offset, offset + 12000);
        sources.push({ id: `session:${hash(`${observation.header.id}\n${event.seq}\n${offset}\n${excerpt}`)}`, kind: 'session',
          projectId, sessionId: observation.header.id, seq: event.seq, cwd, role, excerpt, createdAt: event.time });
      }
      chars += cleaned.length;
      // Persistent cursor advances only across meaningful human/assistant source events.
      consumedTo = event.seq;
    }
    count++;
    if (event.type === 'turn/end') humanTurn = false;
  }
  return { sources, to: consumedTo, partial: consumedTo < to };
}
