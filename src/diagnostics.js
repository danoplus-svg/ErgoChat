function normalizeSeverity(s) {
  s = String(s || '').toLowerCase();
  if (s === 'warning' || s === 'warn') return 'warning';
  if (s === 'note' || s === 'info' || s === 'help') return 'info';
  return 'error';
}

function diagnostic(file, line, column, severity, code, message) {
  return {
    file: String(file || ''),
    line: Number(line) || 0,
    column: Number(column) || 0,
    severity: normalizeSeverity(severity),
    code: String(code || ''),
    message: String(message || '').trim(),
  };
}

function splitSeverity(rest) {
  let m = String(rest || '').match(/^(error|warning|warn|note|info|fatal)\b\s*([A-Za-z]+\d+)?\s*:?\s*(.*)$/i);
  if (m) return { severity: normalizeSeverity(m[1]), code: m[2] || '', message: m[3] };
  m = String(rest || '').match(/^([A-Za-z]+\d+)\s*:\s*(.*)$/);
  if (m) return { severity: 'error', code: m[1], message: m[2] };
  return { severity: 'error', code: '', message: String(rest || '').trim() };
}

function parseEslintJson(j) {
  if (!Array.isArray(j) || !j.length || !j.every(x => x && typeof x.filePath === 'string' && Array.isArray(x.messages))) return null;
  const out = [];
  for (const f of j) {
    for (const m of f.messages) {
      out.push(diagnostic(f.filePath, m.line || 0, m.column || 0,
        m.severity === 1 ? 'warning' : 'error', m.ruleId || (m.fatal ? 'fatal' : ''), m.message));
    }
  }
  return out;
}

function parseCargoJson(lines) {
  const out = [];
  let sawCargo = false;
  for (const line of lines) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.reason === 'compiler-message') sawCargo = true;
    if (j.reason !== 'compiler-message' || !j.message) continue;
    const m = j.message;
    const span = (m.spans || []).find(s => s.is_primary) || (m.spans || [])[0];
    if (!span) continue;
    out.push(diagnostic(span.file_name, span.line_start, span.column_start,
      m.level, (m.code && m.code.code) || '', m.message));
  }
  return sawCargo ? out : null;
}

function parsePythonTracebacks(text) {
  const out = [];
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i].match(/^\s*File "([^"]+)", line (\d+)/);
    if (!first) continue;
    let frame = { file: first[1], line: first[2] };
    for (let j = i + 1; j < lines.length; j++) {
      const f = lines[j].match(/^\s*File "([^"]+)", line (\d+)/);
      if (f) { frame = { file: f[1], line: f[2] }; i = j; continue; }
      const e = lines[j].match(/^([A-Za-z_]\w*(?:Error|Exception|Warning)):\s*(.+)$/);
      if (e) {
        out.push(diagnostic(frame.file, frame.line, 0, /Warning/.test(e[1]) ? 'warning' : 'error', e[1], e[2]));
        i = j;
        break;
      }
      if (j > i + 12 && !/^\s/.test(lines[j])) break;
    }
  }
  return out;
}

function parseEslintStylish(lines) {
  const out = [];
  let currentFile = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const next = (lines[i + 1] || '').replace(/\r$/, '');
    if (line.trim() && !/^\s/.test(line) && /^\s*\d+:\d+\s+(?:error|warning)\b/.test(next)) {
      currentFile = line.trim();
      continue;
    }
    const m = line.trim().match(/^(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}([\w@/-]+))?$/);
    if (m && currentFile) out.push(diagnostic(currentFile, m[1], m[2], m[3], m[5] || '', m[4]));
  }
  return out;
}

function parseText(output) {
  const out = [];
  let pending = null;

  for (const raw of String(output || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const t = line.trim();
    if (!t) continue;

    // Rust/cargo text format: message on one line, primary location on the next.
    let m = t.match(/^(error|warning|note|help)(?:\[([^\]]+)\])?:\s*(.*)$/i);
    if (m) {
      pending = { severity: m[1], code: m[2] || '', message: m[3] };
      continue;
    }
    m = t.match(/^-->\s+(.+?):(\d+):(\d+)\s*$/);
    if (m && pending) {
      out.push(diagnostic(m[1], m[2], m[3], pending.severity, pending.code, pending.message));
      pending = null;
      continue;
    }

    // TypeScript/MSVC: path(line,column): error TS1234: message
    m = line.match(/^(.*?)\((\d+),(\d+)\):\s*(.*)$/);
    if (m) {
      const d = splitSeverity(m[4]);
      out.push(diagnostic(m[1], m[2], m[3], d.severity, d.code, d.message));
      continue;
    }

    // GCC, Go, TypeScript --pretty false and many others:
    // path:line:column: message or path:line: message.
    m = line.match(/^(.*?):(\d+):(\d+):\s*(.*)$/);
    let file, lineNo, colNo, rest;
    if (m) {
      [, file, lineNo, colNo, rest] = m;
    } else {
      m = line.match(/^(.*?):(\d+):\s*(.*)$/);
      if (m) [, file, lineNo, rest] = m, colNo = 0;
    }
    if (m && file && !/^\d+$/.test(file)) {
      const d = splitSeverity(rest);
      out.push(diagnostic(file, lineNo, colNo, d.severity, d.code, d.message));
    }
  }
  return out;
}

function parse(output) {
  const text = String(output || '').trim();
  if (!text) return [];
  let diags = null;
  try { diags = parseEslintJson(JSON.parse(text)); } catch {}
  if (!diags) diags = parseCargoJson(text.split('\n'));
  if (!diags) {
    const stylish = parseEslintStylish(text.split('\n'));
    if (stylish.length) diags = stylish;
    else {
      const py = parsePythonTracebacks(text);
      diags = py.length ? py : parseText(text);
    }
  }
  return diags || [];
}

module.exports = { parse, parseText, parseEslintJson, parseCargoJson, parseEslintStylish, parsePythonTracebacks };
