// Bedrock Converse adapter for attachments.
// Chats keep image and PDF bytes as base64 strings. The Converse API wants raw
// bytes, so this wrapper converts a COPY of the messages right before the
// request is sent and leaves the chat history untouched. Requests without
// attachments pass through unchanged.

const { BedrockRuntimeClient, ConverseStreamCommand } = require('@aws-sdk/client-bedrock-runtime');
const { sanitizeDocName, pdfTextBlock, hasAttachments, base64Size, formatSize } = require('../attachments');
const { extractPdfText } = require('../pdf');

// Converse limits (conservative): PDFs above this size, and PDFs beyond the
// newest five in a request, are sent as extracted text instead of as files.
const DOC_MAX_BYTES = 4.5 * 1024 * 1024;
const DOC_MAX_COUNT = 5;
const DOC_PROMPT = 'See the attached document.';

// Decide which document blocks must fall back to extracted text.
// Returns a Map from the block's base64 data to the replacement text.
async function documentFallbacks(messages) {
  const docs = [];
  for (const m of messages || []) for (const b of m.content || []) {
    if (b.document && b.document.source && typeof b.document.source.bytes === 'string') docs.push(b.document);
  }
  const out = new Map();
  const native = new Set();
  for (const d of docs.slice().reverse()) {             // newest first
    const data = d.source.bytes;
    if (out.has(data) || native.has(data)) continue;
    const size = base64Size(data);
    if (size <= DOC_MAX_BYTES && native.size < DOC_MAX_COUNT) { native.add(data); continue; }
    const r = await extractPdfText(data);
    if (size > DOC_MAX_BYTES && (r.error || !r.hasText)) {
      throw new Error(`The PDF "${d.name}" is ${formatSize(size)}, above the ${formatSize(DOC_MAX_BYTES)} that Bedrock accepts per document, and it has no text layer to send instead (it looks scanned). Use Claude (Anthropic) for this file, or attach a smaller PDF.`);
    }
    out.set(data, pdfTextBlock(d.name, r));
  }
  return out;
}

// Convert internal messages to what ConverseStream expects.
// opts.docTexts: Map from documentFallbacks().
function toConverseMessages(messages, opts = {}) {
  const used = new Set();
  const unique = name => {
    let n = sanitizeDocName(name), i = 2;
    while (used.has(n)) n = `${sanitizeDocName(name).slice(0, 90)} (${i++})`;
    used.add(n);
    return n;
  };
  return (messages || []).map(m => {
    if (!(m.content || []).some(b => b && (b.image || b.document))) return m;
    const content = [];
    let hasDoc = false;
    for (const b of m.content) {
      if (b.image) {
        const bytes = b.image.source && b.image.source.bytes;
        content.push({ image: { format: b.image.format, source: { bytes: typeof bytes === 'string' ? Buffer.from(bytes, 'base64') : bytes } } });
      } else if (b.document) {
        const bytes = b.document.source && b.document.source.bytes;
        const text = typeof bytes === 'string' && opts.docTexts && opts.docTexts.get(bytes);
        if (text) { content.push({ text }); continue; }
        hasDoc = true;
        content.push({ document: { format: b.document.format || 'pdf', name: unique(b.document.name), source: { bytes: typeof bytes === 'string' ? Buffer.from(bytes, 'base64') : bytes } } });
      } else {
        content.push(b);
      }
    }
    // Converse requires a text block next to a document.
    if (hasDoc && !content.some(b => b.text && b.text.trim())) content.push({ text: DOC_PROMPT });
    return { ...m, content };
  });
}

// Turn "this model can't take that" validation errors into a clear message.
function friendlyError(e, kinds) {
  const msg = String((e && e.message) || e || '');
  const isValidation = (e && e.name === 'ValidationException') || /ValidationException/.test(msg);
  if (!isValidation) return e;
  const aboutDocs = /document|pdf/i.test(msg), aboutImages = /image/i.test(msg);
  let what = '';
  if (kinds.documents && aboutDocs) what = 'PDFs';
  else if (kinds.images && aboutImages) what = 'images';
  else if (/modalit|content block|content type/i.test(msg)) what = kinds.images && kinds.documents ? 'these attachments' : kinds.documents ? 'PDFs' : 'images';
  if (!what) return e;
  const err = new Error(`This model doesn't accept ${what}. Choose a different model or remove the attachment. (Bedrock said: ${msg.slice(0, 300)})`);
  err.name = 'ValidationException';
  err.cause = e;
  return err;
}

class BedrockClient {
  // `inner` is only passed by tests.
  constructor(cfg, inner) { this.inner = inner || new BedrockRuntimeClient(cfg); }
  get config() { return this.inner.config; }

  async send(cmd, opts) {
    const input = cmd && cmd.input;
    if (!input || !hasAttachments(input.messages)) return this.inner.send(cmd, opts);
    const kinds = {
      images: input.messages.some(m => (m.content || []).some(b => b && b.image)),
      documents: input.messages.some(m => (m.content || []).some(b => b && b.document)),
    };
    const messages = toConverseMessages(input.messages, { docTexts: await documentFallbacks(input.messages) });
    let res;
    try { res = await this.inner.send(new cmd.constructor({ ...input, messages }), opts); }
    catch (e) { throw friendlyError(e, kinds); }
    const stream = res.stream;
    return { ...res, stream: (async function* () {
      try { for await (const ev of stream) yield ev; }
      catch (e) { throw friendlyError(e, kinds); }
    })() };
  }
}

module.exports = { BedrockClient, toConverseMessages, documentFallbacks, friendlyError, ConverseStreamCommand, DOC_MAX_BYTES, DOC_MAX_COUNT };
