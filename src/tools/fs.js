const fs = require('fs');
const path = require('path');
const { createTwoFilesPatch } = require('diff');
const { MAX_OUT, clip, resolveInside, globToRe } = require('./util');

const IGNORE = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv', '.DS_Store']);

function diffText(rel, oldT, newT) {
  return createTwoFilesPatch('a/' + rel, 'b/' + rel, oldT, newT, '', '', { context: 2 }).replace(/^Index:.*\n=+\n/, '');
}

// Apply edits in memory; nothing is written unless every edit matches.
function planEdits(root, edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error('edits must be a non-empty array');
  const cur = new Map(), orig = new Map();
  edits.forEach((e, i) => {
    const f = resolveInside(root, e.path);
    if (!cur.has(f)) {
      const exists = fs.existsSync(f);
      orig.set(f, exists ? fs.readFileSync(f, 'utf8') : null);
      cur.set(f, exists ? orig.get(f) : '');
    }
    const t = cur.get(f), o = String(e.old_text ?? ''), n = String(e.new_text ?? '');
    if (o === '') {
      if (t !== '') throw new Error(`edit #${i + 1}: old_text is empty but ${e.path} already has content (use write_file to replace a whole file)`);
      cur.set(f, n);
      return;
    }
    const count = t.split(o).length - 1;
    if (count !== 1) throw new Error(`edit #${i + 1} (${e.path}): old_text must match exactly once; it matched ${count} times`);
    cur.set(f, t.replace(o, () => n));
  });
  return { cur, orig };
}

function applyPlan(root, plan, ctx, label) {
  const cp = ctx.checkpoints.begin(label);
  for (const [f, text] of plan.cur) {
    ctx.checkpoints.snapshot(cp, f);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text, 'utf8');
  }
  return [...plan.cur.keys()].map(f => path.relative(root, f)).join(', ');
}

function previewPlan(root, plan) {
  const out = [];
  for (const [f, text] of plan.cur) {
    const rel = path.relative(root, f);
    const before = plan.orig.get(f);
    out.push(before === null ? `new file ${rel}\n` + diffText(rel, '', text) : diffText(rel, before, text));
  }
  return out.join('\n');
}

const editItem = {
  type: 'object',
  properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } },
  required: ['path', 'old_text', 'new_text'],
};

function* walk(dir, state) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (state.files > 20000) return;
    if (IGNORE.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(full, state);
    else if (e.isFile()) { state.files++; yield full; }
  }
}

module.exports = [
  {
    name: 'list_dir',
    description: 'List files and folders in a directory inside the workspace. Path is relative to the workspace root.',
    schema: { type: 'object', properties: { path: { type: 'string', description: 'Relative directory, "." for the root' } }, required: ['path'] },
    approval: false, readOnly: true,
    primary: i => i.path,
    run(i, ctx) {
      const dir = resolveInside(ctx.getSettings().workspace, i.path);
      const entries = fs.readdirSync(dir, { withFileTypes: true }).map(e => (e.isDirectory() ? e.name + '/' : e.name)).sort();
      return entries.length ? clip(entries.join('\n')) : '(empty)';
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the workspace. Optionally read a 1-based inclusive line range.',
    schema: { type: 'object', properties: { path: { type: 'string' }, max_chars: { type: 'integer', description: 'Optional cap, default 20000' }, start_line: { type: 'integer', description: 'First line to read (1-based)' }, end_line: { type: 'integer', description: 'Last line to read (inclusive)' } }, required: ['path'] },
    approval: false, readOnly: true,
    primary: i => i.path,
    run(i, ctx) {
      const f = resolveInside(ctx.getSettings().workspace, i.path);
      const text = fs.readFileSync(f, 'utf8');
      const cap = Math.min(Math.max(Number(i.max_chars) || MAX_OUT, 1), 200000);
      if (i.start_line === undefined && i.end_line === undefined) {
        return text.length > cap ? text.slice(0, cap) + `\n…[truncated, file has ${text.length} chars]` : text;
      }
      const start = i.start_line === undefined ? 1 : Number(i.start_line);
      const end = i.end_line === undefined ? Infinity : Number(i.end_line);
      if (!Number.isInteger(start) || start < 1) throw new Error('start_line must be a positive integer');
      if (end !== Infinity && (!Number.isInteger(end) || end < start)) throw new Error('end_line must be an integer greater than or equal to start_line');
      const lines = text.split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      if (start > lines.length) throw new Error(`start_line ${start} is past the end of the file (${lines.length} lines)`);
      const selected = lines.slice(start - 1, end === Infinity ? lines.length : end);
      const actualEnd = start + selected.length - 1;
      const body = selected.join('\n');
      const shown = body.length > cap ? body.slice(0, cap) + `\n…[truncated]` : body;
      return `Lines ${start}-${actualEnd} of ${lines.length}\n${shown}`;
    },
  },
  {
    name: 'search_files',
    description: 'Search the workspace. With "pattern" it greps file contents (regex, falls back to literal text) and returns path:line: text. With only "glob" it lists matching file paths. Skips .git, node_modules, build output and binary files.',
    schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex or text to find inside files' },
        glob: { type: 'string', description: 'Limit to files matching this glob, e.g. "**/*.js" or "*.md"' },
        path: { type: 'string', description: 'Folder to search, default "."' },
        ignore_case: { type: 'boolean' },
        max_results: { type: 'integer', description: 'Default 100' },
      },
    },
    approval: false, readOnly: true,
    primary: i => i.pattern || i.glob || '',
    run(i, ctx) {
      const root = ctx.getSettings().workspace;
      const base = resolveInside(root, i.path || '.');
      const max = Math.min(Number(i.max_results) || 100, 500);
      const globRe = i.glob ? globToRe(i.glob) : null;
      let re = null;
      if (i.pattern) {
        try { re = new RegExp(i.pattern, i.ignore_case ? 'i' : ''); }
        catch { re = new RegExp(i.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), i.ignore_case ? 'i' : ''); }
      }
      if (!re && !globRe) throw new Error('Give a pattern, a glob, or both.');
      const out = [];
      const state = { files: 0 };
      for (const f of walk(base, state)) {
        const rel = path.relative(root, f).split(path.sep).join('/');
        if (globRe && !(globRe.test(rel) || (!i.glob.includes('/') && globRe.test(path.basename(f))))) continue;
        if (!re) { out.push(rel); if (out.length >= max) break; continue; }
        let text;
        try { if (fs.statSync(f).size > 2e6) continue; text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        if (text.slice(0, 4096).includes('\u0000')) continue;
        const lines = text.split('\n');
        for (let n = 0; n < lines.length; n++) {
          if (re.test(lines[n])) { out.push(`${rel}:${n + 1}: ${lines[n].slice(0, 300)}`); if (out.length >= max) break; }
        }
        if (out.length >= max) break;
      }
      return out.length ? clip(out.join('\n')) + (out.length >= max ? `\n(stopped at ${max} results)` : '') : 'No matches.';
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file inside the workspace. Parent folders are created. Prefer edit_file or multi_edit for changes to existing files.',
    schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    approval: true, readOnly: false,
    primary: i => i.path,
    preview(i, ctx) {
      const root = ctx.getSettings().workspace;
      const f = resolveInside(root, i.path);
      const rel = path.relative(root, f);
      const old = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
      return (old === null ? `new file ${rel}\n` : '') + diffText(rel, old ?? '', String(i.content ?? ''));
    },
    run(i, ctx) {
      const root = ctx.getSettings().workspace;
      const f = resolveInside(root, i.path);
      const cp = ctx.checkpoints.begin('write_file ' + i.path);
      ctx.checkpoints.snapshot(cp, f);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, String(i.content ?? ''), 'utf8');
      return `Wrote ${Buffer.byteLength(String(i.content ?? ''))} bytes to ${path.relative(root, f)}`;
    },
  },
  {
    name: 'edit_file',
    description: 'Replace one exact occurrence of old_text with new_text in a file. old_text must appear exactly once (include surrounding lines to make it unique).',
    schema: editItem,
    approval: true, readOnly: false,
    primary: i => i.path,
    preview: (i, ctx) => previewPlan(ctx.getSettings().workspace, planEdits(ctx.getSettings().workspace, [i])),
    run(i, ctx) {
      const root = ctx.getSettings().workspace;
      return 'Edited ' + applyPlan(root, planEdits(root, [i]), ctx, 'edit_file ' + i.path);
    },
  },
  {
    name: 'multi_edit',
    description: 'Apply several exact-text replacements, possibly across several files, as one all-or-nothing change. Edits apply in order, so later edits see earlier ones. Each old_text must match exactly once at that point.',
    schema: { type: 'object', properties: { edits: { type: 'array', items: editItem } }, required: ['edits'] },
    approval: true, readOnly: false,
    primary: i => (i.edits || []).map(e => e.path).join(','),
    preview: (i, ctx) => previewPlan(ctx.getSettings().workspace, planEdits(ctx.getSettings().workspace, i.edits)),
    run(i, ctx) {
      const root = ctx.getSettings().workspace;
      return 'Edited ' + applyPlan(root, planEdits(root, i.edits), ctx, `multi_edit (${i.edits.length} edits)`);
    },
  },
];
