const PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['context', 'note_list', 'note_create', 'note_update', 'note_delete', 'memory_list', 'save_memory', 'save_review', 'pending_questions', 'answer_question', 'export_markdown', 'review_now', 'questions_now', 'status'], description: 'Recall operation. Use context to answer questions, save_review after the nightly review, and answer_question after morning replies.' },
    date: { type: 'string', description: 'Local date YYYY-MM-DD. Defaults to today.' },
    period: { type: 'string', enum: ['day', 'week', 'month'], description: 'Context period. Defaults to day.' },
    question: { type: 'string', description: 'Question to answer from notes and memories, up to 1000 characters.' },
    id: { type: 'string', description: 'Note or question id for update, delete, or answer.' },
    title: { type: 'string', description: 'Free-form note title.' },
    content: { type: 'string', description: 'Free-form note body.' },
    summary: { type: 'string', description: 'Durable memory or nightly review summary.' },
    questions: { type: 'array', items: { type: 'string' }, description: 'At most three concise questions to ask the user later.' },
    answer: { type: 'string', description: 'The user answer to one pending question.' },
    kind: { type: 'string', description: 'Memory kind, such as daily, clarification, weekly, or monthly.' },
    sourceNoteIds: { type: 'array', items: { type: 'string' } },
    sourceQuestionIds: { type: 'array', items: { type: 'string' } },
    limit: { type: 'integer', description: 'Maximum records returned, bounded by the plugin.' },
  }, required: ['action'],
};

export function registerRecallTool(tools, service) {
  if (!tools?.register) return () => {};
  return tools.register({
    name: 'dsh_recall',
    description: 'The Recall workspace: read and write the user’s free-form daily notes, durable memories, and pending morning questions. Use context before answering what the user did or writing a report. The scheduled DSH agents use save_review and answer_question automatically.',
    parameters: PARAMETERS,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) { return service.dispatch(args?.action, args, { kind: 'agent', agent: exec?.agent }); },
  });
}

export { PARAMETERS };
