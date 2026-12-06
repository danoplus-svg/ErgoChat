const { exec } = require('child_process');
const { MAX_OUT, clip, resolveInside } = require('./util');

function runShell(command, root, timeoutSec, signal) {
  return new Promise(resolve => {
    exec(String(command || ''), { cwd: root, timeout: timeoutSec * 1000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      const code = err ? (err.killed ? 'timeout' : (err.name === 'AbortError' ? 'cancelled' : err.code ?? 1)) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function compressTestOutput(s) {
  if (s.length <= MAX_OUT) return s;
  const lines = s.split('\n');
  const bad = lines.filter(l => /fail|error|✗|✘|panic|traceback|assert/i.test(l)).slice(0, 120);
  return `[output was ${s.length} chars; showing failure lines, then the tail]\n${bad.join('\n')}\n--- tail ---\n${s.slice(-6000)}`;
}

module.exports = [
  {
    name: 'run_command',
    description: 'Run a shell command with the workspace as the working directory (cmd.exe on Windows, sh elsewhere). Returns exit code, stdout and stderr.',
    schema: { type: 'object', properties: { command: { type: 'string' }, timeout_seconds: { type: 'integer', description: 'Default 60, max 600' } }, required: ['command'] },
    approval: true, readOnly: false,
    primary: i => i.command,
    preview: i => '$ ' + i.command,
    async run(i, ctx) {
      const root = ctx.getSettings().workspace; resolveInside(root, '.');
      const t = Math.min(Math.max(Number(i.timeout_seconds) || 60, 1), 600);
      const r = await runShell(i.command, root, t, ctx.signal);
      return clip(`exit: ${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
    },
  },
  {
    name: 'run_tests',
    description: 'Run a test or build command (for example "npm test", "pytest", "cargo build") with a long timeout. If the output is huge, only the failure lines and the tail are returned.',
    schema: { type: 'object', properties: { command: { type: 'string' }, timeout_seconds: { type: 'integer', description: 'Default 300, max 1800' } }, required: ['command'] },
    approval: true, readOnly: false,
    primary: i => i.command,
    preview: i => '$ ' + i.command,
    async run(i, ctx) {
      const root = ctx.getSettings().workspace; resolveInside(root, '.');
      const t = Math.min(Math.max(Number(i.timeout_seconds) || 300, 1), 1800);
      const r = await runShell(i.command, root, t, ctx.signal);
      const body = compressTestOutput(`${r.stdout}${r.stderr ? '\n--- stderr ---\n' + r.stderr : ''}`);
      return clip(`exit: ${r.code}\n${body}`, 30000);
    },
  },
];
