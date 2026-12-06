const fs = require('fs');

// In-memory undo stack for file changes made by Ergo's file tools (not for shell commands).
class Checkpoints {
  constructor(onChange) { this.stack = []; this.onChange = onChange || (() => {}); }
  begin(label) { const cp = { label, files: new Map() }; this.stack.push(cp); this.onChange(this.stack.length); return cp; }
  snapshot(cp, abs) {
    if (cp.files.has(abs)) return;
    const existed = fs.existsSync(abs);
    cp.files.set(abs, { existed, content: existed ? fs.readFileSync(abs) : null });
  }
  undo() {
    const cp = this.stack.pop();
    if (!cp) return null;
    for (const [abs, f] of cp.files) {
      if (f.existed) fs.writeFileSync(abs, f.content); else { try { fs.rmSync(abs, { force: true }); } catch {} }
    }
    this.onChange(this.stack.length);
    return cp.label;
  }
  get count() { return this.stack.length; }
  clear() { this.stack = []; this.onChange(0); }
}

module.exports = { Checkpoints };
