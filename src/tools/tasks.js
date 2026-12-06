const { resolveInside } = require('./util');

function cwdFor(ctx, p) {
  const root = ctx.getSettings().workspace;
  return resolveInside(root, p || '.');
}

function formatTask(t) {
  const age = t.ended ? `${Math.round((t.ended - t.started) / 1000)}s` : 'running';
  return `${t.id} [${t.status}] ${t.command}\n  cwd: ${t.cwd}\n  pid: ${t.pid || '-'}  exit: ${t.exitCode === null ? '-' : t.exitCode}  ${age}`;
}

module.exports = [
  {
    name: 'start_task',
    description: 'Start a long-running background command (dev server, watch build, test watcher). Returns a task ID immediately. Output is available with read_task_output. The task survives chat turns and is stopped with stop_task or when the app quits.',
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run in the background' },
        cwd: { type: 'string', description: 'Working directory relative to the workspace, default workspace root' },
      },
      required: ['command'],
    },
    approval: true, readOnly: false, noSubagent: true,
    primary: i => i.command,
    preview: i => `$ ${i.command}\n(in ${i.cwd || '.'})\nStarts a background task; it keeps running until stopped or the app quits.`,
    run(i, ctx) {
      const cwd = cwdFor(ctx, i.cwd);
      const t = ctx.tasks.start(i.command, cwd);
      return `Started ${t.id} (pid ${t.pid || '?'}) in ${cwd}\nUse read_task_output with task_id "${t.id}" to read its output.`;
    },
  },
  {
    name: 'read_task_output',
    description: 'Read output from a background task. Omit offset for the latest output, or pass next_offset from a previous call to read only new output. The result includes status, exit code and the offset to use next.',
    schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        offset: { type: 'integer', description: 'Character offset returned as next_offset by a previous read' },
        max_chars: { type: 'integer', description: 'Maximum output characters, default 20000, max 100000' },
      },
      required: ['task_id'],
    },
    approval: false, readOnly: true, noSubagent: true,
    primary: i => i.task_id,
    run(i, ctx) {
      const r = ctx.tasks.read(i.task_id, i.offset, i.max_chars);
      return [
        `${r.id} [${r.status}]${r.exitCode === null ? '' : ` exit=${r.exitCode}`}`,
        `next_offset: ${r.next_offset}${r.dropped_before_offset ? ' (older output was discarded)' : ''}`,
        r.output || '(no output)',
      ].join('\n');
    },
  },
  {
    name: 'list_tasks',
    description: 'List background tasks started with start_task, including running and finished tasks.',
    schema: { type: 'object', properties: {} },
    approval: false, readOnly: true, noSubagent: true,
    primary: () => '',
    run(_i, ctx) {
      const rows = ctx.tasks.list();
      return rows.length ? rows.map(formatTask).join('\n\n') : 'No background tasks.';
    },
  },
  {
    name: 'stop_task',
    description: 'Stop a background task and its child processes. Safe to call on a task that has already finished.',
    schema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
    approval: true, readOnly: false, noSubagent: true,
    primary: i => i.task_id,
    preview: i => `Stop background task ${i.task_id} and its child processes.`,
    async run(i, ctx) {
      const t = await ctx.tasks.stop(i.task_id);
      return `${t.id} is ${t.status}${t.exitCode === null ? '' : ` (exit ${t.exitCode})`}.`;
    },
  },
];
