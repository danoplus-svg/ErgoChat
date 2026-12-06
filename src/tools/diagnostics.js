const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { clip, resolveInside } = require('./util');
const { parse } = require('../diagnostics');

function runShell(command, cwd, timeoutSec, signal) {
  return new Promise(resolve => {
    exec(String(command || ''), { cwd, timeout: timeoutSec * 1000, maxBuffer: 20 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}) }, (err, stdout, stderr) => {
      const code = err ? (err.killed ? 'timeout' : (err.name === 'AbortError' ? 'cancelled' : err.code ?? 1)) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function hasBuildScript(cwd) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    return !!(p.scripts && p.scripts.build);
  } catch { return false; }
}

function defaultCommand(cwd) {
  if (hasBuildScript(cwd)) return 'npm run build';
  if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) return 'npx --no-install tsc --noEmit --pretty false';
  return '';
}

function formatDiagnostics(diags, cwd, workspace) {
  if (!diags.length) return 'No diagnostics found.';
  const rel = f => {
    const abs = path.isAbsolute(f) ? f : path.resolve(cwd, f);
    const r = path.relative(workspace, abs);
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : f;
  };
  const lines = diags.map(d => {
    const loc = `${d.file ? rel(d.file) : '(no file)'}${d.line ? `:${d.line}` : ''}${d.column ? `:${d.column}` : ''}`;
    return `${d.severity === 'error' ? '✗' : d.severity === 'warning' ? '⚠' : 'ℹ'} ${loc} ${d.code ? `[${d.code}] ` : ''}${d.message}`;
  });
  const errors = diags.filter(d => d.severity === 'error').length;
  const warnings = diags.filter(d => d.severity === 'warning').length;
  return `${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}\n${lines.join('\n')}`;
}

module.exports = [
  {
    name: 'get_diagnostics',
    description: 'Run a compiler or linter and return structured file/line/column diagnostics. Defaults to `npm run build` when package.json has a build script, else `npx tsc --noEmit` when tsconfig.json exists. Supports TypeScript, ESLint, GCC/Clang, Go, Python tracebacks, Rust text and cargo JSON output.',
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Compiler/linter command. Required when no project default is detected.' },
        cwd: { type: 'string', description: 'Working directory relative to the workspace, default workspace root' },
        timeout_seconds: { type: 'integer', description: 'Default 300, max 1800' },
      },
    },
    approval: true, readOnly: false, noSubagent: true,
    primary(i, ctx) {
      const root = ctx.getSettings().workspace;
      const cwd = i.cwd ? resolveInside(root, i.cwd) : resolveInside(root, '.');
      return i.command || defaultCommand(cwd) || 'no command detected';
    },
    preview(i, ctx) {
      const root = ctx.getSettings().workspace;
      const cwd = i.cwd ? resolveInside(root, i.cwd) : resolveInside(root, '.');
      const cmd = i.command || defaultCommand(cwd);
      return `$ ${cmd || '(no default command detected; pass command)'}\n(in ${i.cwd || '.'})\nRuns a compiler/linter and parses diagnostics.`;
    },
    async run(i, ctx) {
      const root = ctx.getSettings().workspace;
      const cwd = i.cwd ? resolveInside(root, i.cwd) : resolveInside(root, '.');
      const cmd = i.command || defaultCommand(cwd);
      if (!cmd) throw new Error('No diagnostics command was given and no package.json build script or tsconfig.json was found. Pass a command such as "npx tsc --noEmit".');
      const t = Math.min(Math.max(Number(i.timeout_seconds) || 300, 1), 1800);
      const r = await runShell(cmd, cwd, t, ctx.signal);
      if (r.code === 'cancelled') return 'Diagnostics cancelled.';
      const output = [r.stdout, r.stderr].filter(Boolean).join('\n');
      const diags = parse(output);
      const status = r.code === 'timeout' ? ` (timed out after ${t}s)` : '';
      return clip(`Command: ${cmd}\nExit: ${r.code}${status}\n${formatDiagnostics(diags, cwd, root)}`, 30000);
    },
  },
];
