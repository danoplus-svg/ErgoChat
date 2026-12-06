const fs = require('fs');
const path = require('path');
const { resolveInside } = require('./util');

module.exports = [
  {
    name: 'todo_write',
    description: 'Keep a visible checklist for multi-step work. Send the full list each time. status is pending, in_progress or done. Use it for any task with three or more steps, and when finished call it once more with every item marked done.',
    schema: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } }, required: ['content', 'status'] } } }, required: ['todos'] },
    approval: false, readOnly: false, primary: () => '',
    run(i, ctx) {
      const aliases = { complete: 'done', completed: 'done', finished: 'done', 'in-progress': 'in_progress', doing: 'in_progress', todo: 'pending' };
      const todos = (Array.isArray(i.todos) ? i.todos : []).map(t => {
        const raw = String(t && t.status || 'pending').toLowerCase();
        const status = ['done', 'in_progress', 'pending'].includes(raw) ? raw : (aliases[raw] || 'pending');
        return { content: String(t && t.content || ''), status };
      });
      ctx.emit('todos', todos);
      return 'Checklist updated.';
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a question and wait for the answer. Provide short options when the choices are known; the user can always type their own answer. Use it when a wrong guess would be costly.',
    schema: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, required: ['question'] },
    approval: false, readOnly: false, primary: () => '',
    async run(i, ctx) {
      const a = await ctx.askUser(String(i.question || ''), Array.isArray(i.options) ? i.options.map(String) : []);
      return a ? `User answered: ${a}` : 'The user did not answer.';
    },
  },
  {
    name: 'remember_note',
    description: 'Append a durable project note (build commands, conventions, decisions) to ERGO.md in the workspace. It is loaded into every future chat in this workspace. Keep each note to one short line.',
    schema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
    approval: true, readOnly: false, primary: i => i.note,
    preview: i => '+ ' + String(i.note || '').replace(/\n/g, ' '),
    run(i, ctx) {
      const root = ctx.getSettings().workspace;
      const f = resolveInside(root, 'ERGO.md');
      const cp = ctx.checkpoints.begin('remember_note');
      ctx.checkpoints.snapshot(cp, f);
      const prev = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '# Project notes for Ergo\n';
      fs.writeFileSync(f, prev.replace(/\n*$/, '\n') + '- ' + String(i.note).replace(/\n/g, ' ') + '\n', 'utf8');
      return 'Saved to ERGO.md';
    },
  },
  {
    name: 'run_subagent',
    description: 'Hand a self-contained research or reading task to a fresh read-only Ergo helper with its own clean context (it can list, read, search, use git read tools, and fetch the web, but cannot change anything). Returns only its final summary, which keeps this chat\'s context small.',
    schema: { type: 'object', properties: { task: { type: 'string', description: 'Everything the helper needs to know, written as a complete brief' } }, required: ['task'] },
    approval: false, readOnly: false, subagentOnly: false, noSubagent: true, primary: () => '',
    async run(i, ctx) { return await ctx.runSubagent(String(i.task || '')); },
  },
  {
    name: 'delegate_task',
    description: 'Delegate a self-contained job to another model/provider with its own clean context. provider can be bedrock, claude, or local; omit it to use the current provider. model optionally overrides the provider\'s configured model. mode is "read" (default: inspect only, cannot change anything) or "write" (can edit files and run commands using the same approval rules as the main chat, including Auto-approve). The worker cannot use MCP or delegate further. Returns a summary plus provider/model and token usage.',
    schema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Everything the worker needs to know, written as a complete brief' },
        provider: { type: 'string', enum: ['bedrock', 'claude', 'local'], description: 'Provider to run the worker on; default current provider' },
        model: { type: 'string', description: 'Optional model ID/name override for that provider' },
        mode: { type: 'string', enum: ['read', 'write'], description: 'read (default) or write; write uses the normal approval rules' },
      },
      required: ['task'],
    },
    approval: false, readOnly: false, noSubagent: true, primary: i => (i.provider || '') + (i.model ? ' ' + i.model : ''),
    async run(i, ctx) {
      const task = String(i.task || '').trim();
      if (!task) throw new Error('task is required');
      return await ctx.delegateTask(task, { provider: i.provider, model: i.model, mode: i.mode });
    },
  },
];
