const { execFile } = require('child_process');
const { clip, resolveInside } = require('./util');

function git(root, args, signal) {
  return new Promise(resolve => {
    execFile('git', args, { cwd: root, timeout: 30000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve('Error: git is not installed or not on PATH.');
      resolve(((stdout || '') + (stderr ? '\n' + stderr : '')).trim() || (err ? 'git failed: ' + err.message : '(no output)'));
    });
  });
}

module.exports = [
  {
    name: 'git_status', description: 'Show git branch and changed files (short format) for the workspace repository.',
    schema: { type: 'object', properties: {} }, approval: false, readOnly: true, primary: () => '',
    async run(_i, ctx) { const r = ctx.getSettings().workspace; resolveInside(r, '.'); return clip(await git(r, ['status', '--short', '--branch'], ctx.signal)); },
  },
  {
    name: 'git_diff', description: 'Show uncommitted changes. Set staged=true for staged changes. Optionally limit to one path.',
    schema: { type: 'object', properties: { staged: { type: 'boolean' }, path: { type: 'string' } } }, approval: false, readOnly: true, primary: i => i.path || '',
    async run(i, ctx) {
      const r = ctx.getSettings().workspace; resolveInside(r, '.');
      const args = ['diff', ...(i.staged ? ['--staged'] : [])];
      if (i.path) { resolveInside(r, i.path); args.push('--', i.path); }
      return clip(await git(r, args, ctx.signal), 30000);
    },
  },
  {
    name: 'git_log', description: 'Show recent commits (one line each).',
    schema: { type: 'object', properties: { count: { type: 'integer', description: 'Default 15, max 100' } } }, approval: false, readOnly: true, primary: () => '',
    async run(i, ctx) { const r = ctx.getSettings().workspace; resolveInside(r, '.'); return clip(await git(r, ['log', '--oneline', '-n', String(Math.min(Number(i.count) || 15, 100))], ctx.signal)); },
  },
  {
    name: 'git_commit', description: 'Create a commit. With add_all=true it first stages everything (git add -A). It never pushes.',
    schema: { type: 'object', properties: { message: { type: 'string' }, add_all: { type: 'boolean' } }, required: ['message'] },
    approval: true, readOnly: false, primary: i => i.message,
    async preview(i, ctx) {
      const r = ctx.getSettings().workspace; resolveInside(r, '.');
      return `${i.add_all ? 'git add -A, then ' : ''}git commit -m ${JSON.stringify(i.message)}\n\n` + (await git(r, ['status', '--short'], ctx.signal));
    },
    async run(i, ctx) {
      const r = ctx.getSettings().workspace; resolveInside(r, '.');
      let out = '';
      if (i.add_all) out += (await git(r, ['add', '-A'], ctx.signal)) + '\n';
      return clip(out + (await git(r, ['commit', '-m', String(i.message)], ctx.signal)));
    },
  },
];
