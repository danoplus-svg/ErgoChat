const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

function parseConfig(text) {
  if (!String(text || '').trim()) return {};
  const j = JSON.parse(text);
  return j.mcpServers || j;
}

function safe(s) { return String(s).replace(/[^a-zA-Z0-9_-]/g, '_'); }

class McpManager {
  constructor() { this.servers = new Map(); this.summary = ''; }

  async closeAll() {
    for (const s of this.servers.values()) { try { await s.client.close(); } catch {} }
    this.servers.clear();
  }

  // Connects every stdio server in the config. Returns a one-line summary.
  async configure(text) {
    await this.closeAll();
    let cfg;
    try { cfg = parseConfig(text); } catch (e) { return (this.summary = 'MCP config is not valid JSON: ' + e.message); }
    const parts = [];
    await Promise.all(Object.entries(cfg).map(async ([name, c]) => {
      try {
        if (!c || !c.command) throw new Error('missing "command"');
        const client = new Client({ name: 'highpower-ergochat', version: '0.1.0' }, { capabilities: {} });
        const transport = new StdioClientTransport({ command: c.command, args: c.args || [], env: c.env, cwd: c.cwd, stderr: 'ignore' });
        await Promise.race([client.connect(transport), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out connecting')), 25000))]);
        const { tools } = await client.listTools();
        this.servers.set(name, { client, tools });
        parts.push(`${name}: ${tools.length} tools`);
      } catch (e) {
        parts.push(`${name}: FAILED (${e.message})`);
      }
    }));
    return (this.summary = parts.length ? 'MCP servers: ' + parts.join('; ') : '');
  }

  // Tool definitions in the same shape as the built-in tools.
  defs() {
    const out = [];
    const used = new Set();
    for (const [server, s] of this.servers) {
      for (const t of s.tools) {
        let name = (safe(server) + '__' + safe(t.name)).slice(0, 64);
        while (used.has(name)) name = name.slice(0, 60) + Math.floor(Math.random() * 1000);
        used.add(name);
        const ro = !!(t.annotations && t.annotations.readOnlyHint);
        out.push({
          name, mcp: true,
          description: `[MCP ${server}] ${t.description || t.name}`.slice(0, 1000),
          schema: t.inputSchema && t.inputSchema.type ? t.inputSchema : { type: 'object', properties: {} },
          approval: !ro, readOnly: false,
          primary: i => JSON.stringify(i),
          preview: i => `${server} → ${t.name}\n${JSON.stringify(i, null, 2)}`,
          run: async (i, ctx) => {
            const r = await s.client.callTool({ name: t.name, arguments: i || {} }, undefined, { signal: ctx.signal, timeout: 300000 });
            const text = (r.content || []).map(c => (c.type === 'text' ? c.text : `[${c.type} content omitted]`)).join('\n');
            if (r.isError) throw new Error(text || 'MCP tool error');
            return text || '(empty)';
          },
        });
      }
    }
    return out;
  }
}

module.exports = { McpManager };
