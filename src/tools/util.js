const path = require('path');

const MAX_OUT = 20000;

function clip(s, n = MAX_OUT) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `\n…[truncated ${s.length - n} chars]` : s;
}

// Resolve a path and make sure it stays inside the workspace.
function resolveInside(root, p) {
  if (!root) throw new Error('No workspace folder is set. Ask the user to choose one.');
  const full = path.resolve(root, p || '.');
  const rel = path.relative(path.resolve(root), full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Path is outside the workspace: ' + p);
  return full;
}

function globToRe(g) {
  // supports ** , * and ?
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

module.exports = { MAX_OUT, clip, resolveInside, globToRe };
