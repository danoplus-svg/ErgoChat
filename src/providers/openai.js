// Adapter for OpenAI-compatible servers (LM Studio, Unsloth Studio, llama.cpp, Ollama, vLLM...).
// It accepts the same command input as Bedrock ConverseStream and yields the same stream events,
// so the agent loop does not care which one it is talking to.

const { pdfTextBlock } = require('../attachments');
const { extractPdfText } = require('../pdf');

const IMAGE_HINT = 'This local model may not support images. Use a vision-capable model.';
const looksImageRelated = s => /image|vision|multimodal|multi-modal|mmproj|content.{0,40}(must be|should be|expected).{0,20}string|invalid type for.{0,20}content/i.test(String(s || ''));

// Local servers cannot take PDF files, so each PDF is replaced by its extracted
// text. Returns a Map from the document block's base64 data to that text.
async function documentTexts(messages) {
  const out = new Map();
  for (const m of messages || []) {
    for (const b of m.content || []) {
      const data = b.document && b.document.source && b.document.source.bytes;
      if (typeof data !== 'string' || out.has(data)) continue;
      out.set(data, pdfTextBlock(b.document.name, await extractPdfText(data)));
    }
  }
  return out;
}

// opts.docTexts: Map from documentTexts(). Without it a PDF becomes a short placeholder.
function toOpenAIMessages(system, messages, opts = {}) {
  const out = [];
  const sys = (system || []).map(s => s.text).filter(Boolean).join('\n');
  if (sys) out.push({ role: 'system', content: sys });
  for (const m of messages) {
    if (m.role === 'assistant') {
      const text = m.content.filter(b => b.text).map(b => b.text).join('\n');
      const calls = m.content.filter(b => b.toolUse).map(b => ({
        id: b.toolUse.toolUseId, type: 'function',
        function: { name: b.toolUse.name, arguments: JSON.stringify(b.toolUse.input || {}) },
      }));
      const msg = { role: 'assistant', content: text || (calls.length ? null : '') };
      if (calls.length) msg.tool_calls = calls;
      out.push(msg);
    } else {
      for (const b of m.content) {
        if (b.toolResult) out.push({ role: 'tool', tool_call_id: b.toolResult.toolUseId, content: b.toolResult.content.map(c => c.text || '').join('\n') });
      }
      const texts = [], images = [];
      for (const b of m.content) {
        if (b.image && b.image.source && typeof b.image.source.bytes === 'string') {
          images.push({ type: 'image_url', image_url: { url: `data:image/${b.image.format};base64,${b.image.source.bytes}` } });
        } else if (b.document && b.document.source) {
          const t = opts.docTexts && opts.docTexts.get(b.document.source.bytes);
          texts.push(t || `[PDF attachment "${b.document.name}": its text is not available.]`);
        } else if (b.text) {
          texts.push(b.text);
        }
      }
      const text = texts.join('\n');
      // Plain string content unless there are images (many local servers only accept strings).
      if (images.length) out.push({ role: 'user', content: [...(text ? [{ type: 'text', text }] : []), ...images] });
      else if (text) out.push({ role: 'user', content: text });
    }
  }
  return out;
}

function toOpenAITools(toolConfig) {
  const tools = (toolConfig && toolConfig.tools) || [];
  return tools.map(t => ({ type: 'function', function: { name: t.toolSpec.name, description: t.toolSpec.description, parameters: t.toolSpec.inputSchema.json } }));
}

// Splits streamed text containing <think>...</think> into reasoning and answer parts.
class ThinkSplitter {
  constructor() { this.inThink = false; this.buf = ''; }
  push(s) {
    this.buf += s;
    const out = [];
    for (;;) {
      const tag = this.inThink ? '</think>' : '<think>';
      const kind = this.inThink ? 'reasoning' : 'text';
      const i = this.buf.indexOf(tag);
      if (i >= 0) {
        if (i > 0) out.push([kind, this.buf.slice(0, i)]);
        this.buf = this.buf.slice(i + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      let keep = 0;
      for (let k = Math.min(tag.length - 1, this.buf.length); k > 0; k--) {
        if (tag.startsWith(this.buf.slice(-k))) { keep = k; break; }
      }
      const emit = this.buf.slice(0, this.buf.length - keep);
      if (emit) out.push([kind, emit]);
      this.buf = this.buf.slice(this.buf.length - keep);
      return out;
    }
  }
  flush() { const out = this.buf ? [[this.inThink ? 'reasoning' : 'text', this.buf]] : []; this.buf = ''; return out; }
}

class OpenAICompatClient {
  constructor({ baseUrl, apiKey }) { this.baseUrl = String(baseUrl || '').replace(/\/+$/, ''); this.apiKey = apiKey || ''; }

  async send(cmd, { abortSignal } = {}) {
    const input = cmd.input;
    const body = {
      model: input.modelId || 'local-model',
      messages: toOpenAIMessages(input.system, input.messages, { docTexts: await documentTexts(input.messages) }),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: (input.inferenceConfig && input.inferenceConfig.maxTokens) || 4096,
    };
    const tools = toOpenAITools(input.toolConfig);
    if (tools.length) body.tools = tools;

    let res;
    try {
      res = await fetch(this.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { Authorization: 'Bearer ' + this.apiKey } : {}) },
        body: JSON.stringify(body),
        signal: abortSignal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new Error(`Can't reach the local model server at ${this.baseUrl}. Is it running, with its server turned on? (${e.cause && e.cause.code || e.message})`);
    }
    const withImages = body.messages.some(m => Array.isArray(m.content));
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 400);
      if (withImages && looksImageRelated(detail)) throw new Error(`${IMAGE_HINT} (Server said HTTP ${res.status}: ${detail})`);
      throw new Error(`Local model server error HTTP ${res.status}: ${detail}`);
    }
    return { stream: this._events(res, abortSignal, withImages) };
  }

  async *_events(res, abortSignal, withImages) {
    const splitter = new ThinkSplitter();
    const calls = new Map();       // index -> {id, name, started, pending}
    let finish = '', usage = null, chars = 0;
    const decoder = new TextDecoder();
    let buf = '';

    const text = t => ({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: t } } });
    const think = t => ({ contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: t } } } });
    const emitParts = parts => parts.map(([k, t]) => { chars += t.length; return k === 'text' ? text(t) : think(t); });

    function* handle(chunk) {
      if (chunk.usage) usage = chunk.usage;
      const ch = chunk.choices && chunk.choices[0];
      if (!ch) return;
      const d = ch.delta || {};
      const r = d.reasoning_content || d.reasoning;
      if (r) { chars += r.length; yield think(r); }
      if (d.content) yield* emitParts(splitter.push(d.content));
      for (const tc of d.tool_calls || []) {
        const i = tc.index ?? 0;
        let c = calls.get(i);
        if (!c) { c = { id: tc.id || `call_${i}_${Date.now()}`, name: '', started: false, pending: '' }; calls.set(i, c); }
        if (tc.id) c.id = tc.id;
        if (tc.function && tc.function.name) c.name += tc.function.name;
        if (tc.function && tc.function.arguments) c.pending += tc.function.arguments;
        if (!c.started && c.name) {
          c.started = true;
          yield { contentBlockStart: { contentBlockIndex: 1 + i, start: { toolUse: { toolUseId: c.id, name: c.name } } } };
        }
        if (c.started && c.pending) {
          yield { contentBlockDelta: { contentBlockIndex: 1 + i, delta: { toolUse: { input: c.pending } } } };
          c.pending = '';
        }
      }
      if (ch.finish_reason) finish = ch.finish_reason;
    }

    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let chunk; try { chunk = JSON.parse(data); } catch { continue; }
          if (chunk.error) {
            const detail = String(chunk.error.message || JSON.stringify(chunk.error));
            if (withImages && looksImageRelated(detail)) throw new Error(`${IMAGE_HINT} (Server said: ${detail.slice(0, 400)})`);
            throw new Error('Local model error: ' + detail);
          }
          yield* handle(chunk);
        }
      }
    } finally { try { reader.releaseLock(); } catch {} }

    for (const e of emitParts(splitter.flush())) yield e;
    const usedTools = [...calls.values()].some(c => c.started);
    yield { messageStop: { stopReason: usedTools || finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn' } };
    yield { metadata: { usage: { inputTokens: usage ? usage.prompt_tokens || 0 : 0, outputTokens: usage ? usage.completion_tokens || 0 : Math.round(chars / 4) } } };
  }
}

async function listModels(baseUrl, apiKey) {
  const res = await fetch(String(baseUrl).replace(/\/+$/, '') + '/models', { headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {}, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  return (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean);
}

module.exports = { OpenAICompatClient, toOpenAIMessages, toOpenAITools, documentTexts, ThinkSplitter, listModels, IMAGE_HINT };
