const { spawn } = require('child_process');

const MAX_BUFFER = 2 * 1024 * 1024;

function publicTask(t) {
  return {
    id: t.id,
    command: t.command,
    cwd: t.cwd,
    status: t.status,
    pid: t.pid,
    exitCode: t.exitCode,
    started: t.started,
    ended: t.ended,
  };
}

// Managed background processes. Unlike run_command, these survive chat turns.
class TaskManager {
  constructor() { this.tasks = new Map(); this.seq = 0; }

  start(command, cwd) {
    command = String(command || '').trim();
    if (!command) throw new Error('command is required');
    const id = `task-${++this.seq}`;
    const t = {
      id, command, cwd, status: 'running', pid: null, exitCode: null,
      started: Date.now(), ended: null, buf: '', start: 0, total: 0,
      stopRequested: false, spawnError: '',
    };
    t.done = new Promise(resolve => { t._resolve = resolve; });

    let child;
    try {
      child = spawn(command, {
        cwd,
        env: process.env,
        shell: true,
        detached: process.platform !== 'win32', // own process group so we can stop the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      t.status = 'failed';
      t.spawnError = e.message;
      t.ended = Date.now();
      this.tasks.set(id, t);
      t._resolve();
      throw new Error(e.message);
    }

    t.child = child;
    t.pid = child.pid || null;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const append = chunk => {
      const s = String(chunk);
      t.buf += s;
      t.total += s.length;
      if (t.buf.length > MAX_BUFFER) {
        const cut = t.buf.length - MAX_BUFFER;
        t.buf = t.buf.slice(cut);
        t.start += cut;
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', e => {
      t.spawnError = e.message;
      append(`\n[task failed to start: ${e.message}]\n`);
    });
    child.on('close', (code, signal) => {
      t.exitCode = typeof code === 'number' ? code : null;
      t.signal = signal || null;
      t.status = t.stopRequested ? 'stopped' : (code === 0 && !t.spawnError ? 'exited' : 'failed');
      t.ended = Date.now();
      t._resolve();
    });
    this.tasks.set(id, t);
    return publicTask(t);
  }

  get(id) {
    const t = this.tasks.get(String(id || ''));
    if (!t) throw new Error(`Unknown task: ${id}. Use list_tasks to see task IDs.`);
    return t;
  }

  read(id, offset, maxChars) {
    const t = this.get(id);
    const cap = Math.min(Math.max(Number(maxChars) || 20000, 1), 100000);
    const total = t.total;
    const explicit = offset !== undefined && offset !== null && offset !== '';
    let from;
    if (explicit) {
      from = Math.max(Number(offset) || 0, t.start);
    } else {
      from = Math.max(t.start, total - cap);
    }
    const to = Math.min(total, from + cap);
    const text = t.buf.slice(from - t.start, to - t.start);
    return {
      ...publicTask(t),
      output: text,
      next_offset: to,
      dropped_before_offset: !!(explicit && Number(offset) < t.start),
    };
  }

  list() {
    return [...this.tasks.values()].sort((a, b) => a.started - b.started).map(publicTask);
  }

  signal(t, sig) {
    if (!t.child || !t.pid) return;
    try {
      if (process.platform === 'win32') t.child.kill(sig === 'SIGKILL' ? undefined : 'SIGTERM');
      else process.kill(-t.pid, sig); // negative pid = process group
    } catch {
      try { t.child.kill(sig); } catch {}
    }
  }

  async stop(id) {
    const t = this.get(id);
    if (t.status !== 'running') return publicTask(t);
    t.stopRequested = true;
    this.signal(t, 'SIGTERM');
    const force = setTimeout(() => { if (t.status === 'running') this.signal(t, 'SIGKILL'); }, 2000);
    force.unref();
    await Promise.race([t.done, new Promise(r => { const x = setTimeout(r, 3000); x.unref(); })]);
    clearTimeout(force);
    return publicTask(t);
  }

  async stopAll() {
    await Promise.all([...this.tasks.values()].filter(t => t.status === 'running').map(t => this.stop(t.id)));
  }
}

module.exports = { TaskManager };
