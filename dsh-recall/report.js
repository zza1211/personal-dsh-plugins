const MAX_SESSIONS = 40;
const MAX_EVENTS_PER_SESSION = 40;
const MAX_TEXT_PER_EVENT = 360;
const MAX_TOTAL_TEXT = 14000;

function abortIfNeeded(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('Recall request aborted.');
}

function localDate(value) {
  const date = value ? new Date(`${value}T00:00:00`) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function rangeFor(period, requestedDate) {
  const anchor = localDate(requestedDate);
  const start = new Date(anchor);
  start.setHours(0, 0, 0, 0);
  if (period === 'week') {
    const day = start.getDay();
    start.setDate(start.getDate() - (day === 0 ? 6 : day - 1));
  } else if (period === 'month') {
    start.setDate(1);
  }
  const end = new Date(start);
  if (period === 'week') end.setDate(end.getDate() + 7);
  else if (period === 'month') end.setMonth(end.getMonth() + 1, 1);
  else end.setDate(end.getDate() + 1);
  return { start, end };
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_PER_EVENT);
}

async function sessionTitle(sessionQuery, record, signal) {
  const id = record?.header?.id;
  if (id && sessionQuery?.readTitleSnapshot) {
    try {
      const snapshot = await sessionQuery.readTitleSnapshot(id, signal);
      const title = snapshot?.title?.title;
      if (title) return cleanText(title).slice(0, 120);
    } catch {
      // Fall back to stable header metadata when title folding is unavailable.
    }
  }
  return cleanText(record?.header?.cwd || 'Untitled session').slice(0, 120);
}

function isoDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * Build bounded, evidence-backed material. The DSH model performs the prose
 * summary after this tool returns; the plugin never invents activity.
 */
export async function buildRecallReport(sessionQuery, args = {}, signal) {
  if (!sessionQuery?.listSessions || !sessionQuery?.filterEvents) {
    throw Object.assign(new Error('The DSH SessionQuery service is unavailable.'), { code: 'SESSION_QUERY_UNAVAILABLE' });
  }
  abortIfNeeded(signal);
  const period = ['day', 'week', 'month'].includes(args?.period) ? args.period : 'day';
  const { start, end } = rangeFor(period, typeof args?.date === 'string' ? args.date : undefined);
  const from = start.getTime();
  const to = end.getTime() - 1;
  const all = await sessionQuery.listSessions(signal);
  const requestedId = typeof args?.sessionId === 'string' && args.sessionId ? args.sessionId : null;
  const candidates = all.filter(record => !requestedId || record?.header?.id === requestedId);
  const sessions = [];
  let eventCount = 0;
  let usedText = 0;
  let sessionBoundReached = false;

  for (const record of candidates) {
    if (sessions.length >= MAX_SESSIONS) {
      sessionBoundReached = true;
      break;
    }
    abortIfNeeded(signal);
    const id = record?.header?.id;
    if (!id) continue;
    let events;
    try {
      events = await sessionQuery.filterEvents(id, [{ kind: 'time', from, to }]);
    } catch {
      continue;
    }
    if (!events?.length) continue;
    const items = [];
    for (const event of events.slice(0, MAX_EVENTS_PER_SESSION)) {
      abortIfNeeded(signal);
      const text = cleanText(event?.text);
      if (!text) continue;
      if (usedText + text.length > MAX_TOTAL_TEXT) break;
      usedText += text.length;
      eventCount += 1;
      items.push({ seq: Number(event.seq), time: Number(event.time), type: String(event.type), text });
    }
    if (items.length) sessions.push({ id, title: await sessionTitle(sessionQuery, record, signal), cwd: record?.header?.cwd ?? null, events: items });
    if (usedText >= MAX_TOTAL_TEXT) break;
  }

  const dateLabel = start.toLocaleDateString();
  const question = typeof args?.question === 'string' ? args.question.trim().slice(0, 1000) : '';
  return {
    period,
    date: dateLabel,
    anchorDate: isoDate(start),
    from,
    to,
    sessionCount: sessions.length,
    eventCount,
    sessions,
    question,
    prompt: question
      ? `Use the evidence below to answer the user's question: ${question}`
      : `Summarize what the user worked on during this ${period}. Separate completed work, decisions, blockers, and next steps. Do not claim anything not supported by the evidence.`,
    truncated: usedText >= MAX_TOTAL_TEXT || sessionBoundReached,
  };
}
