const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const s = new McpServer({ name: 'echo', version: '1.0.0' });
s.tool('echo', 'Echo the text back', { text: z.string() }, async ({ text }) => ({ content: [{ type: 'text', text: 'echo:' + text }] }));
s.connect(new StdioServerTransport());
