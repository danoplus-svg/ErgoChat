const all = [
  ...require('./tools/fs'),
  ...require('./tools/shell'),
  ...require('./tools/tasks'),
  ...require('./tools/diagnostics'),
  ...require('./tools/git'),
  ...require('./tools/web'),
  ...require('./tools/meta'),
];

// ctx: { getSettings, getSecret, emit, askUser, checkpoints, mcp, tasks, signal, runSubagent }
function buildToolbox(ctx) {
  function list({ subagent = false } = {}) {
    let t = all.filter(x => !x.available || x.available(ctx));
    if (subagent) t = t.filter(x => x.readOnly && !x.noSubagent);
    else t = [...t, ...ctx.mcp.defs()];
    return t;
  }
  return {
    list,
    find: (name, opts) => list(opts).find(x => x.name === name),
    config: opts => ({ tools: list(opts).map(x => ({ toolSpec: { name: x.name, description: x.description, inputSchema: { json: x.schema } } })) }),
  };
}

module.exports = { buildToolbox, all };
