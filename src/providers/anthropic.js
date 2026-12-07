// Anthropic Claude Messages API adapter.
// Accepts the same command input as Bedrock ConverseStream and yields the same
// stream event shapes, so the agent loop can use Claude without provider-specific
// branching. Supports streaming text, extended thinking, tool use and token usage.

const API_VERSION = '2023-06-01';
const DEFAULT_BASE = 'https://api.anthropic.com';

function endpoint(baseUrl) {
  const base = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  return /\/v1$/.test(base) ? base + '/messages' : base + '/v1/messages';
}

function toAnthropicTools(toolConfig) {
  const tools = (toolConfig && toolConfig.tools) || [];
  return tools.map(t => ({
    name: t.toolSpec.name,
    description: t.toolSpec.description || '',
    input_schema: t.toolSpec.inputSchema && t.toolSpec.inputSchema.json
      ? t.toolSpec.inputSchema.json
      : { type: 'object', properties: {} },
  }));
}

// Convert Bedrock-shaped history to Anthropic messages.
// opts.includeThinking: preserve signed thinking blocks (required for tool use
// with extended thinking). Tool results are placed before user text, as required.
function toAnthropicMessages(system, messages, opts = {}) {
  const includeThinking = opts.includeThinking !== false;
  const sys = (system || []).map(s => s.text).filter(Boolean).join('\n');
  const out = [];
  for (const m of messages || []) {
    const blocks = [];
    if (m.role === 'assistant') {
      for (const b of m.content || []) {
        if (b.reasoningContent && includeThinking) {
          const rt = b.reasoningContent.reasoningText;
          // Anthropic rejects thinking blocks without a signature (e.g. reasoning
          // produced by another provider earlier in the chat), so drop those.
          if (rt && rt.signature) {
            blocks.push({ type: 'thinking', thinking: rt.text || '', signature: rt.signature });
          }
        } else if (b.text) {
          blocks.push({ type: 'text', text: b.text });
        } else if (b.toolUse) {
          blocks.push({ type: 'tool_use', id: b.toolUse.toolUseId, name: b.toolUse.name, input: b.toolUse.input || {} });
        }
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    } else {
      for (const b of m.content || []) {
        if (!b.toolResult) continue;
        const text = (b.toolResult.content || []).map(c => c.text || '').join('\n');
        blocks.push({
          type: 'tool_result',
          tool_use_id: b.toolResult.toolUseId,
          content: text,
          ...(b.toolResult.status === 'error' ? { is_error: true } : {}),
        });
      }
      // Attachments go before the text, as Anthropic recommends for images and documents.
      for (const b of m.content || []) {
        if (b.image && b.image.source && typeof b.image.source.bytes === 'string') {
          blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/' + b.image.format, data: b.image.source.bytes } });
        } else if (b.document && b.document.source && typeof b.document.source.bytes === 'string') {
          blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: b.document.source.bytes } });
        }
      }
      const text = (m.content || []).filter(b => b.text).map(b => b.text).join('\n');
      if (text) blocks.push({ type: 'text', text });
      if (blocks.length) out.push({ role: 'user', content: blocks });
    }
  }
  return { system: sys, messages: out };
}

// Anthropic requires every assistant turn in a thinking-enabled conversation to
// carry a signed thinking block. If thinking was enabled mid-chat, older turns
// may not have one. Detect that so the request can fall back to normal mode.
function thinkingCompatible(messages) {
  const assistantTurns = (messages || []).filter(m => m.role === 'assistant');
  return assistantTurns.every(m => (m.content || []).some(b =>
    b.reasoningContent && b.reasoningContent.reasoningText && b.reasoningContent.reasoningText.signature));
}

function stopReason(r) {
  if (r === 'tool_use') return 'tool_use';
  if (r === 'max_tokens') return 'max_tokens';
  return 'end_turn';
}

class ClaudeClient {
  constructor({ apiKey, baseUrl, thinking, thinkingBudget } = {}) {
    this.apiKey = apiKey || '';
    this.baseUrl = baseUrl || DEFAULT_BASE;
    this.thinking = !!thinking;
    this.thinkingBudget = Number(thinkingBudget) || 4096;
  }

  async send(cmd, { abortSignal } = {}) {
    if (!this.apiKey) throw new Error('No Anthropic API key is set. Add one in Settings → Claude (Anthropic).');
    const input = cmd.input;
    // Always replay prior thinking blocks: they are part of the actual
    // conversation and Claude verifies their signatures when thinking is on.
    // The claudeThinking option only controls whether this request asks for
    // new thinking.
    const { system, messages } = toAnthropicMessages(input.system, input.messages, { includeThinking: true });
    const maxTokens = (input.inferenceConfig && input.inferenceConfig.maxTokens) || 4096;
    const body = {
      model: input.modelId || 'claude-sonnet-4-5',
      max_tokens: maxTokens,
      stream: true,
      messages,
    };
    if (system) body.system = system;
    const tools = toAnthropicTools(input.toolConfig);
    if (tools.length) body.tools = tools;
    const thinkingActive = this.thinking && thinkingCompatible(input.messages);
    if (thinkingActive) {
      const budget = Math.min(this.thinkingBudget, maxTokens - 1);
      if (budget < 1024) throw new Error('Extended thinking needs max output tokens above 1024. Raise Max output tokens in Settings or turn Claude thinking off.');
      body.thinking = { type: 'enabled', budget_tokens: budget };
    }

    let res;
    try {
      res = await fetch(endpoint(this.baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': API_VERSION,
        },
        body: JSON.stringify(body),
        signal: abortSignal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new Error(`Can't reach Anthropic at ${this.baseUrl}: ${e.cause && e.cause.code || e.message}`);
    }
    if (!res.ok) {
      const text = await res.text();
      let detail = text.slice(0, 500);
      try { const j = JSON.parse(text); detail = (j.error && (j.error.message || j.error.type)) || detail; } catch {}
      if (res.status === 413 || /request_too_large|exceeds? the maximum|too large/i.test(detail)) {
        throw new Error(`Claude rejected the request as too large (HTTP ${res.status}): ${detail} Claude accepts up to 32 MB per request, including earlier attachments in this chat, and up to 5 MB per image. Remove an attachment or start a new chat.`);
      }
      throw new Error(`Claude API error HTTP ${res.status}: ${detail}`);
    }
    return { stream: this._events(res, abortSignal), thinkingActive };
  }

  async *_events(res) {
    let buf = '', inputTokens = 0, outputTokens = 0, stop = '', sawTool = false;
    const decoder = new TextDecoder();

    function* handle(ev) {
      if (ev.type === 'error') {
        throw new Error('Claude API error: ' + ((ev.error && (ev.error.message || ev.error.type)) || JSON.stringify(ev)));
      }
      if (ev.type === 'message_start') {
        const u = ev.message && ev.message.usage;
        inputTokens = (u && u.input_tokens) || 0;
        outputTokens = (u && u.output_tokens) || 0;
        return;
      }
      if (ev.type === 'content_block_start') {
        const b = ev.content_block || {};
        if (b.type === 'tool_use') {
          sawTool = true;
          yield { contentBlockStart: { contentBlockIndex: ev.index, start: { toolUse: { toolUseId: b.id, name: b.name } } } };
        } else if (b.type === 'text' && b.text) {
          yield { contentBlockDelta: { contentBlockIndex: ev.index, delta: { text: b.text } } };
        } else if (b.type === 'thinking' && b.thinking) {
          yield { contentBlockDelta: { contentBlockIndex: ev.index, delta: { reasoningContent: { text: b.thinking } } } };
        }
        return;
      }
      if (ev.type === 'content_block_delta') {
        const d = ev.delta || {};
        if (d.type === 'text_delta' && d.text) {
          yield { contentBlockDelta: { contentBlockIndex: ev.index, delta: { text: d.text } } };
        } else if (d.type === 'thinking_delta' && d.thinking) {
          yield { contentBlockDelta: { contentBlockIndex: ev.index, delta: { reasoningContent: { text: d.thinking } } } };
        } else if (d.type === 'signature_delta' && d.signature) {
          yield { contentBlockDelta: { contentBlockIndex: ev.index, delta: { reasoningContent: { signature: d.signature } } } };
        } else if (d.type === 'input_json_delta' && d.partial_json !== undefined) {
          yield { contentBlockDelta: { contentBlockIndex: ev.index, delta: { toolUse: { input: d.partial_json } } } };
        }
        return;
      }
      if (ev.type === 'message_delta') {
        if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
        if (ev.usage && ev.usage.output_tokens !== undefined) outputTokens = ev.usage.output_tokens;
      }
    }

    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          let ev;
          try { ev = JSON.parse(data); } catch { continue; }
          yield* handle(ev);
        }
      }
    } finally { try { reader.releaseLock(); } catch {} }

    yield { messageStop: { stopReason: sawTool || stop === 'tool_use' ? 'tool_use' : stopReason(stop) } };
    yield { metadata: { usage: { inputTokens, outputTokens } } };
  }
}

async function listClaudeModels(apiKey, baseUrl) {
  if (!apiKey) throw new Error('No Anthropic API key is set.');
  const base = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const res = await fetch(`${base}/v1/models?limit=100`, { headers: { 'x-api-key': apiKey, 'anthropic-version': API_VERSION } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  return (j.data || []).map(m => ({ id: m.id, name: m.display_name || m.id })).filter(m => m.id);
}

module.exports = { listClaudeModels, ClaudeClient, toAnthropicMessages, toAnthropicTools, thinkingCompatible, API_VERSION, DEFAULT_BASE };
