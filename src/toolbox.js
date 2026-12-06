const all = [
  ...require('./tools/fs'),
  ...require('./tools/shell'),
  ...require('./tools/tasks'),
  ...require('./tools/diagnostics'),
  ...require('./tools/git'),
  ...require('./tools/web'),
  ...require('./tools/meta'),
];

// Tools a delegated worker must never get: delegation/interactive/meta tools.
// This prevents recursion and keeps the worker self-contained.
const DELEGATION_BLOCKED = new Set(['run_subagent', 'delegate_task', 'ask_user', 'todo_write']);

// ctx: { getSettings, getSecret, emit, askUser, checkpoints, mcp, tasks, signal, runSubagent, delegateTask }
function buildToolbox(ctx) {
  function list({ subagent = false, delegated = false, allowWrites = false } = {}) {
    let t = all.filter(x => !x.available || x.available(ctx));
    if (subagent) {
      t = t.filter(x => x.readOnly && !x.noSubagent);
    } else if (delegated) {
      t = t.filter(x => !DELEGATION_BLOCKED.has(x.name));
      if (!allowWrites) t = t.filter(x => x.readOnly && !x.noSubagent);
      // Delegated workers never receive MCP tools, matching read-only helpers.
    } else {
      t = [...t, ...ctx.mcp.defs()];
    }
    return t;
  }
  return {
    list,
    find: (name, opts) => list(opts).find(x => x.name === name),
    config: opts => ({ tools: list(opts).map(x => ({ toolSpec: { name: x.name, description: x.description, inputSchema: { json: x.schema } } })) }),
  };
}

module.exports = { buildToolbox, all, DELEGATION_BLOCKED };
