// Rule lines:  allow|deny|ask  <tool-or-*>  [pattern with * wildcards]
// Precedence: deny > ask > allow. Allow rules never match shell commands that chain or redirect
// (; & | ` $( > < or newlines): those always fall back to asking.
const SHELLISH = new Set(['run_command', 'run_tests', 'start_task', 'get_diagnostics']);

function globToRe(g) {
  return new RegExp('^' + String(g).split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 's');
}

function parseRules(text) {
  const rules = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(allow|deny|ask)\s+(\S+)(?:\s+(.+))?$/i);
    if (!m) continue;
    rules.push({ action: m[1].toLowerCase(), tool: globToRe(m[2]), pattern: m[3] ? globToRe(m[3].trim()) : null });
  }
  return rules;
}

function chained(s) { return /[;&|`<>\n]|\$\(/.test(s); }

// -> 'deny' | 'ask' | 'allow' | 'default'
function decide(rules, tool, primary) {
  primary = String(primary || '');
  let allow = false, ask = false;
  for (const r of rules) {
    if (!r.tool.test(tool)) continue;
    const hit = !r.pattern || r.pattern.test(primary);
    if (!hit) continue;
    if (r.action === 'deny') return 'deny';
    if (r.action === 'ask') ask = true;
    if (r.action === 'allow' && !(SHELLISH.has(tool) && chained(primary))) allow = true;
  }
  if (ask) return 'ask';
  if (allow) return 'allow';
  return 'default';
}

function ruleFor(tool, primary) {
  if (SHELLISH.has(tool)) return `allow ${tool} ${String(primary).replace(/\n/g, ' ')}`;
  return `allow ${tool}`;
}

module.exports = { parseRules, decide, ruleFor };
