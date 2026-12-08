const TASK_UPDATE = {
  type: 'object', additionalProperties: false,
  properties: {
    taskId: { type: 'string', description: 'Existing active task id. Omit this when creating a new task.' },
    title: { type: 'string', description: 'New task title when no taskId matches.' },
    description: { type: 'string', description: 'Task outcome or scope.' },
    progressText: { type: 'string', description: 'One concrete dated progress entry.' },
    date: { type: 'string', description: 'Progress date YYYY-MM-DD.' },
  },
};
const PARAMETERS = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['context', 'note_list', 'note_create', 'note_update', 'note_delete', 'task_list', 'task_create', 'task_update', 'task_progress_add', 'task_progress_update', 'task_complete', 'task_reopen', 'save_review', 'export_markdown', 'review_now', 'status'], description: 'Recall operation. Use context before answering, task_list to search active or completed tasks, save_review during nightly review, and task_complete only when the user explicitly says a task is done.' },
    date: { type: 'string', description: 'Local date YYYY-MM-DD. Defaults to today.' },
    period: { type: 'string', enum: ['day', 'week', 'month'], description: 'Context period. Defaults to day.' },
    question: { type: 'string', description: 'Search text or question, up to 1000 characters.' },
    id: { type: 'string', description: 'Note, task, or progress id.' },
    progressId: { type: 'string', description: 'Progress entry id for task_progress_update.' },
    title: { type: 'string', description: 'Task or note title.' },
    content: { type: 'string', description: 'Free-form note body.' },
    description: { type: 'string', description: 'Task description: the outcome or scope.' },
    progressText: { type: 'string', description: 'One dated task progress entry.' },
    status: { type: 'string', enum: ['active', 'completed', 'all'], description: 'Task filter. Defaults to active.' },
    tasks: { type: 'array', items: TASK_UPDATE, description: 'Nightly task updates for save_review.' },
    updates: { type: 'array', items: TASK_UPDATE, description: 'Alias for tasks in save_review.' },
    limit: { type: 'integer', description: 'Maximum records returned, bounded by the plugin.' },
  }, required: ['action'],
};

export function registerRecallTool(tools, service) {
  if (!tools?.register) return () => {};
  return tools.register({
    name: 'dsh_recall',
    description: 'Recall is a daily notes and task-progress workspace. Active tasks have a title, description, dated progress entries, and a manual completion state. Nightly review reads only active tasks, appends progress to matches, and creates tasks for new work. Completed tasks remain searchable. Question generation and the morning question workflow are disabled.',
    parameters: PARAMETERS,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) { return service.dispatch(args?.action, args, { kind: 'agent', agent: exec?.agent }); },
  });
}

export { PARAMETERS };
