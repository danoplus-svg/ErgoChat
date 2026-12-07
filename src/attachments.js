// Attachment helpers: file classification, limits, text inlining, name
// sanitizing and validation. Browser and Node compatible (the renderer loads
// this file with a <script> tag; the main process and tests require it).
//
// Inside the app, attachments travel as Bedrock Converse-shaped blocks whose
// bytes are base64 STRINGS (never Buffers), so chats stay JSON-serializable:
//   { image:    { format: 'png'|'jpeg'|'gif'|'webp', source: { bytes: '<base64>' } } }
//   { document: { format: 'pdf', name: '<safe name>', source: { bytes: '<base64>' } } }
// Text and code files are inlined as plain { text } blocks.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Attachments = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const KB = 1024, MB = 1024 * 1024;

  const LIMITS = {
    maxFiles: 10,                 // attachments per message
    textBytes: 100 * KB,          // per text/code file (longer files are truncated)
    imageBytes: 5 * MB,           // per image, hard limit (Claude's per-image limit)
    imageTargetBytes: 3.75 * MB,  // images above this are downscaled: 3.75 MB of bytes is 5 MB of base64
    imageMaxEdge: 8000,           // pixels; larger images are downscaled
    pdfBytes: 20 * MB,            // per PDF
    totalBytes: 20 * MB,          // all attachments of one message (keeps a Claude request under 32 MB)
    heicBytes: 25 * MB,           // per HEIC/HEIF file before it is converted to JPEG
    thumbChars: 150000,           // max length of a transcript thumbnail data URL
    nameChars: 120,
  };

  const IMAGE_FORMATS = ['png', 'jpeg', 'gif', 'webp'];
  const IMAGE_EXT = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp' };
  const IMAGE_MIME = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };

  const TEXT_EXT = new Set(('txt text md markdown mdx rst adoc tex json jsonl ndjson json5 csv tsv log yml yaml xml html htm xhtml css scss sass less ' +
    'js mjs cjs jsx ts mts cts tsx vue svelte py pyi rb php pl pm lua r jl java kt kts scala groovy gradle c h cc cpp cxx hpp hh hxx cs fs vb ' +
    'go rs swift m mm dart ex exs erl hs clj lisp el ml sh bash zsh fish ps1 psm1 bat cmd sql ini toml cfg conf config properties env ' +
    'gitignore gitattributes editorconfig dockerfile makefile mk cmake proto graphql gql diff patch srt vtt svg plist asm s v sv vhd ' +
    'ino tf hcl nix lock xaml csproj sln resx gcode nc').split(' '));
  const TEXT_MIME = new Set(['application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/typescript',
    'application/x-sh', 'application/x-shellscript', 'application/x-yaml', 'application/yaml', 'application/toml', 'application/sql',
    'application/x-httpd-php', 'application/xhtml+xml', 'application/x-ndjson', 'application/csv', 'image/svg+xml']);
  // Well-known binary formats: rejected by name without reading the file.
  const BINARY_EXT = new Set(('doc docx xls xlsx ppt pptx odt ods odp rtf pages numbers key zip gz tgz bz2 xz 7z rar tar jar war iso dmg pkg deb rpm ' +
    'exe dll so dylib bin dat o a lib class pyc wasm msi app apk ipa mp3 wav flac ogg m4a aac mp4 mov avi mkv webm wmv ' +
    'bmp tif tiff ico psd ai eps raw avif jxl ttf otf woff woff2 sqlite db mdb f3d step stp stl dwg dxf').split(' '));

  function extOf(name) {
    const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
    const i = base.lastIndexOf('.');
    if (i < 0) return TEXT_EXT.has(base) ? base : '';   // Makefile, Dockerfile
    return base.slice(i + 1);                            // ".gitignore" -> "gitignore"
  }

  const HEIC_EXT = new Set(['heic', 'heif']);
  const HEIC_MIME = new Set(['image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence']);
  const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif']);

  // HEIC/HEIF by content: an ISO-BMFF "ftyp" box at bytes 4-8 whose major or
  // compatible brands name a HEIF image. The name and MIME type are not
  // needed (macOS and browsers often report no MIME type for HEIC).
  function isHeic(bytes) {
    const b = bytes || [];
    if (b.length < 12) return false;
    if (b[4] !== 0x66 || b[5] !== 0x74 || b[6] !== 0x79 || b[7] !== 0x70) return false;   // "ftyp"
    const brand = i => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    const major = brand(8);
    if (major === 'avif' || major === 'avis') return false;   // AVIF lists mif1 as compatible but is not HEIC
    if (HEIC_BRANDS.has(major)) return true;
    const size = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    const end = Math.min(size, b.length, 256);
    for (let i = 16; i + 4 <= end; i += 4) if (HEIC_BRANDS.has(brand(i))) return true;
    return false;
  }

  // "photo.heic" -> "photo.jpg"
  function heicJpegName(name) {
    const n = safeName(name);
    return /\.(heic|heif)$/i.test(n) ? n.replace(/\.(heic|heif)$/i, '.jpg') : n + '.jpg';
  }

  // 'image' | 'heic' | 'pdf' | 'text' | 'unsupported' | 'unknown' (unknown = decide by looking at the bytes).
  // 'heic' images are converted to JPEG before they are attached.
  function classify(name, mime) {
    const ext = extOf(name);
    const type = String(mime || '').toLowerCase().split(';')[0].trim();
    if (HEIC_EXT.has(ext) || HEIC_MIME.has(type)) return 'heic';
    if (IMAGE_EXT[ext] || IMAGE_MIME[type]) return 'image';
    if (ext === 'pdf' || type === 'application/pdf') return 'pdf';
    if (TEXT_EXT.has(ext) || type.startsWith('text/') || TEXT_MIME.has(type)) return 'text';
    if (BINARY_EXT.has(ext) || /^(image|audio|video|font)\//.test(type)) return 'unsupported';
    return 'unknown';
  }

  function imageFormat(name, mime) {
    const type = String(mime || '').toLowerCase().split(';')[0].trim();
    return IMAGE_MIME[type] || IMAGE_EXT[extOf(name)] || null;
  }

  // Detect the real image format from the first bytes (the name and MIME type are only hints).
  function sniffImageFormat(bytes) {
    const b = bytes || [];
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif';
    if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
    return null;
  }

  // A PDF starts with "%PDF-" (readers tolerate a little junk before it).
  function isPdf(bytes) {
    const b = bytes || [];
    const end = Math.min(b.length - 4, 1024);
    for (let i = 0; i < end; i++) {
      if (b[i] === 0x25 && b[i + 1] === 0x50 && b[i + 2] === 0x44 && b[i + 3] === 0x46 && b[i + 4] === 0x2d) return true;
    }
    return false;
  }

  function hasNul(bytes) {
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0) return true;
    return false;
  }

  // Drop an incomplete UTF-8 sequence at the end of a truncated buffer.
  function trimUtf8Tail(bytes) {
    let end = bytes.length;
    let i = end - 1, back = 0;
    while (i >= 0 && back < 3 && (bytes[i] & 0xc0) === 0x80) { i--; back++; }
    if (i >= 0) {
      const lead = bytes[i];
      const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (need > 1 && end - i < need) end = i;
    }
    return end === bytes.length ? bytes : bytes.subarray(0, end);
  }

  function isValidUtf8(bytes) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(trimUtf8Tail(bytes)); return true; } catch { return false; }
  }

  // Text content check for files of unknown type: no NUL bytes and valid UTF-8.
  function looksLikeText(bytes) { return !hasNul(bytes) && isValidUtf8(bytes); }

  function utf8Length(text) { return new TextEncoder().encode(String(text)).length; }

  // Cut a string to at most maxBytes of UTF-8 without splitting a character.
  function truncateUtf8(text, maxBytes) {
    const s = String(text);
    if (s.length <= maxBytes / 4) return { text: s, truncated: false };   // cannot exceed the cap
    const bytes = new TextEncoder().encode(s);
    if (bytes.length <= maxBytes) return { text: s, truncated: false };
    return { text: new TextDecoder('utf-8').decode(trimUtf8Tail(bytes.subarray(0, maxBytes))), truncated: true };
  }

  // Decode the first bytes of a file as UTF-8 text. `bytes` may hold only the
  // start of the file; `totalSize` is the size of the whole file.
  function decodeText(bytes, totalSize) {
    const cap = LIMITS.textBytes;
    const total = Number.isFinite(totalSize) ? totalSize : bytes.length;
    const truncated = total > cap || bytes.length > cap;
    const part = truncated ? trimUtf8Tail(bytes.subarray(0, Math.min(bytes.length, cap))) : bytes;
    let text = new TextDecoder('utf-8').decode(part);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);   // byte order mark
    return { text, truncated };
  }

  function formatSize(n) {
    n = Number(n) || 0;
    if (n < KB) return n + ' B';
    if (n < MB) return (n / KB).toFixed(n < 10 * KB ? 1 : 0) + ' KB';
    return (n / MB).toFixed(n < 10 * MB ? 1 : 0) + ' MB';
  }

  // File name that is safe to show and to put on a label line in a prompt.
  function safeName(name) {
    let s = String(name || '').split(/[\\/]/).pop();
    s = s.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
    if (s.length > LIMITS.nameChars) {
      const dot = s.lastIndexOf('.');
      const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
      s = s.slice(0, LIMITS.nameChars - ext.length) + ext;
    }
    return s || 'file';
  }

  // Bedrock Converse document names: letters, digits, single spaces, hyphens,
  // parentheses and square brackets only.
  function sanitizeDocName(name) {
    const s = String(name || '').split(/[\\/]/).pop()
      .replace(/[^A-Za-z0-9\-()[\] ]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100)
      .trim();
    return s || 'document';
  }

  function fenceFor(text) {
    let longest = 0;
    for (const run of String(text).match(/`+/g) || []) longest = Math.max(longest, run.length);
    return '`'.repeat(Math.max(3, longest + 1));
  }

  function langOf(name) {
    const ext = extOf(name);
    return /^[a-z0-9+#-]{1,12}$/.test(ext) && ext !== 'txt' && ext !== 'text' && ext !== 'log' ? ext : '';
  }

  // The fenced block that carries a text file inside the outgoing message.
  // opts: truncated, size (original size in bytes), label (replaces "Attached file").
  function textFileBlock(name, text, opts = {}) {
    const n = safeName(name);
    const body = String(text).replace(/\r\n/g, '\n');
    const fence = fenceFor(body);
    let out = `${opts.label || 'Attached file'}: ${n}\n${fence}${opts.lang === undefined ? langOf(n) : opts.lang}\n${body}${body.endsWith('\n') ? '' : '\n'}${fence}`;
    if (opts.truncated) {
      const of = opts.size ? ` of ${formatSize(opts.size)}` : '';
      out += `\n[truncated] Only the first ${formatSize(LIMITS.textBytes)}${of} of ${n} is included.`;
    }
    return out;
  }

  // The text that stands in for a PDF when a provider cannot take the file
  // itself. `r` is the result of extractPdfText: { text, pages, hasText, error }.
  function pdfTextBlock(name, r) {
    const n = safeName(name);
    if (!r || r.error) return `[The PDF "${n}" could not be read${r && r.error ? ': ' + r.error : ''}. Its content is not included.]`;
    if (!r.hasText) return `[The PDF "${n}" has no text layer (it looks like a scanned document), so its text could not be extracted and is not included.]`;
    const cut = truncateUtf8(r.text, LIMITS.textBytes);
    return textFileBlock(n, cut.text, {
      label: `Text extracted from PDF (${r.pages} page${r.pages === 1 ? '' : 's'})`,
      lang: '', truncated: cut.truncated, size: cut.truncated ? utf8Length(r.text) : 0,
    });
  }

  // ---- base64
  function isBase64(s) { return typeof s === 'string' && s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s); }
  function base64Size(s) {
    const len = s.length;
    if (!len) return 0;
    return len / 4 * 3 - (s[len - 1] === '=' ? (s[len - 2] === '=' ? 2 : 1) : 0);
  }
  // Decode only the first `count` bytes of a base64 string (for format sniffing).
  function base64Head(s, count) {
    const chunk = s.slice(0, Math.ceil(count / 3) * 4);
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(chunk, 'base64'));
    const bin = atob(chunk);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  const THUMB_RE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

  // Validate what the renderer sent with a message and turn it into content
  // blocks. The main process calls this, so every limit is enforced there too.
  //   in:  [{ kind: 'text',  name, text, size?, truncated? }
  //         { kind: 'image', name, data: '<base64>', thumb? }
  //         { kind: 'pdf',   name, data: '<base64>' }]
  //   out: { blocks, meta } or { error }
  // `meta` is what the transcript keeps: names, sizes and small thumbnails only.
  function normalizeAttachments(list) {
    if (list === undefined || list === null) return { blocks: [], meta: [] };
    if (!Array.isArray(list)) return { error: 'The attachments could not be read.' };
    if (list.length > LIMITS.maxFiles) return { error: `Too many attachments (${list.length}). The limit is ${LIMITS.maxFiles} per message.` };
    const images = [], docs = [], texts = [], meta = [];
    let total = 0;
    for (const a of list) {
      if (!a || typeof a !== 'object') return { error: 'The attachments could not be read.' };
      const name = safeName(a.name);
      if (a.kind === 'text') {
        if (typeof a.text !== 'string') return { error: `"${name}" could not be read as text.` };
        if (a.text.indexOf('\u0000') >= 0) return { error: `"${name}" looks like a binary file (it contains NUL bytes) and cannot be attached as text.` };
        if (!a.text.length) return { error: `"${name}" is empty.` };
        const cut = truncateUtf8(a.text, LIMITS.textBytes);
        const used = utf8Length(cut.text);
        const size = Number.isFinite(a.size) && a.size >= used ? a.size : utf8Length(a.text);
        const truncated = cut.truncated || !!a.truncated;
        total += used;
        texts.push({ text: textFileBlock(name, cut.text, { truncated, size }) });
        meta.push({ kind: 'text', name, size, ...(truncated ? { truncated: true } : {}) });
      } else if (a.kind === 'image' || a.kind === 'pdf') {
        if (!isBase64(a.data)) return { error: `"${name}" could not be read.` };
        const size = base64Size(a.data);
        if (!size) return { error: `"${name}" is empty.` };
        total += size;
        if (a.kind === 'image') {
          if (size > LIMITS.imageBytes) return { error: `"${name}" is ${formatSize(size)}. Images can be up to ${formatSize(LIMITS.imageBytes)} each.` };
          const head = base64Head(a.data, 256);
          const format = sniffImageFormat(head);
          if (!format && isHeic(head)) return { error: `"${name}" is a HEIC image that was not converted to JPEG, so it cannot be sent.` };
          if (!format) return { error: `"${name}" is not a PNG, JPEG, GIF or WebP image.` };
          images.push({ image: { format, source: { bytes: a.data } } });
          const thumb = typeof a.thumb === 'string' && a.thumb.length <= LIMITS.thumbChars && THUMB_RE.test(a.thumb) ? a.thumb : '';
          meta.push({ kind: 'image', name, size, format, ...(thumb ? { thumb } : {}), ...(a.convertedFrom === 'heic' ? { convertedFrom: 'heic' } : {}) });
        } else {
          if (size > LIMITS.pdfBytes) return { error: `"${name}" is ${formatSize(size)}. PDFs can be up to ${formatSize(LIMITS.pdfBytes)} each.` };
          if (!isPdf(base64Head(a.data, 1032))) return { error: `"${name}" does not look like a valid PDF.` };
          docs.push({ document: { format: 'pdf', name: sanitizeDocName(name.replace(/\.pdf$/i, '')), source: { bytes: a.data } } });
          meta.push({ kind: 'pdf', name, size });
        }
      } else {
        return { error: `"${name}" is not a supported attachment type.` };
      }
    }
    if (total > LIMITS.totalBytes) return { error: `The attachments add up to ${formatSize(total)}. The limit is ${formatSize(LIMITS.totalBytes)} per message.` };
    return { blocks: [...images, ...docs, ...texts], meta };
  }

  // Content of a user message: attachments first, then what the user typed.
  function buildUserContent(text, blocks) {
    const content = [...(blocks || [])];
    if (text || !content.length) content.push({ text: String(text || '') });
    return content;
  }

  const isAttachment = b => !!(b && (b.image || b.document));
  function hasAttachments(messages) {
    return (messages || []).some(m => (m.content || []).some(isAttachment));
  }

  function bytesLabel(bytes) {
    if (typeof bytes === 'string') return `[${formatSize(base64Size(bytes))} of data omitted]`;
    if (bytes && typeof bytes.length === 'number') return `[${formatSize(bytes.length)} of data omitted]`;
    return '[data omitted]';
  }

  // Copy of a message list that is safe to print: attachment bytes are
  // replaced by a size note. Use this for any log or diagnostic output.
  function redactMessages(messages) {
    return (messages || []).map(m => ({
      ...m,
      content: (m.content || []).map(b => {
        if (b && b.image) return { image: { format: b.image.format, source: { bytes: bytesLabel(b.image.source && b.image.source.bytes) } } };
        if (b && b.document) return { document: { format: b.document.format, name: b.document.name, source: { bytes: bytesLabel(b.document.source && b.document.source.bytes) } } };
        return b;
      }),
    }));
  }

  // One-line description of an attachment list, for titles and the queue panel.
  function describeAttachments(meta) {
    const list = meta || [];
    if (!list.length) return '';
    const names = list.slice(0, 3).map(a => safeName(a.name)).join(', ');
    return `${list.length} attachment${list.length === 1 ? '' : 's'}: ${names}${list.length > 3 ? ', …' : ''}`;
  }

  // Short chat title for a first message that has attachments but no text.
  function attachmentTitle(meta) {
    const list = meta || [];
    if (!list.length) return '';
    const more = list.length > 1 ? ` +${list.length - 1} more` : '';
    return safeName(list[0].name).slice(0, 48 - more.length) + more;
  }

  return {
    LIMITS, IMAGE_FORMATS, extOf, classify, imageFormat, sniffImageFormat, isHeic, heicJpegName, isPdf, hasNul, trimUtf8Tail, isValidUtf8, looksLikeText,
    utf8Length, truncateUtf8, decodeText, formatSize, safeName, sanitizeDocName, fenceFor, textFileBlock, pdfTextBlock,
    isBase64, base64Size, base64Head, normalizeAttachments, buildUserContent, isAttachment, hasAttachments, redactMessages,
    describeAttachments, attachmentTitle,
  };
}));
