const crypto = require('crypto');

// PDF text extraction in the main process, used when a provider cannot take
// the PDF file itself (local models, or a PDF that is too large for Bedrock).
// unpdf is a pure-JavaScript build of PDF.js with no native dependencies.
// It is an ES module, so it is loaded with import() on first use.

const cache = new Map();   // sha256 of the file -> Promise of the result
const CACHE_MAX = 16;
let lib = null;

function toBuffer(data) {
  if (typeof data === 'string') return Buffer.from(data, 'base64');
  return Buffer.from(data.buffer ? data.buffer : data, data.byteOffset || 0, data.byteLength);
}

async function extract(buf) {
  try {
    lib = lib || await import('unpdf');
    // PDF.js takes ownership of the array it is given, so hand it a copy.
    const pdf = await lib.getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
    try {
      const r = await lib.extractText(pdf, { mergePages: true });
      const text = String(r.text || '').replace(/[ \t]+\n/g, '\n').trim();
      return { text, pages: r.totalPages || 0, hasText: text.replace(/\s+/g, '').length > 0 };
    } finally {
      try { await pdf.destroy(); } catch {}
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    const error = /password/i.test(msg) ? 'it is password-protected' : 'it is damaged or not a valid PDF';
    return { text: '', pages: 0, hasText: false, error };
  }
}

// data: base64 string, Buffer or Uint8Array.
// Resolves to { text, pages, hasText, error? } and never rejects. hasText is
// false for scanned PDFs, which have page images but no text layer.
function extractPdfText(data) {
  const buf = toBuffer(data);
  const key = crypto.createHash('sha256').update(buf).digest('hex');
  let p = cache.get(key);
  if (!p) {
    p = extract(buf);
    cache.set(key, p);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return p;
}

module.exports = { extractPdfText };
