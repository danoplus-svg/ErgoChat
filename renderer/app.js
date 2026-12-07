const $ = id => document.getElementById(id);
const log = $('log'), input = $('input'), sendBtn = $('btn-send'), stopBtn = $('btn-stop');
let settings = {}, busy = false, activeId = null, chatList = [];
let curBot = null, curThink = null, toolEls = {}, askEls = {};
const queue = new MessageQueue();
let queuePaused = false;
let editingQueueId = null;
const A = window.Attachments;
let pending = [];        // attachments waiting to go out with the next message
let pastedImages = 0;
let converting = [];     // HEIC files being converted to JPEG: shown as "Converting…" chips
let waitingToSend = false;
const meter = { liveStart: 0, liveChars: 0, last: 0, sumTok: 0, sumMs: 0, ttft: 0 };
let usage = { input: 0, output: 0 };

// ---------- helpers
function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function md(s) {
  let h = esc(s);
  h = h.replace(/```[^\n]*\n([\s\S]*?)(```|$)/g, (_m, c) => '<pre><code>' + c + '</code></pre>');
  h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  h = h.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  return h;
}
function scroll() { log.scrollTop = log.scrollHeight; }
function add(cls, html) { const d = document.createElement('div'); d.className = cls; d.innerHTML = html; log.appendChild(d); scroll(); return d; }
function setBusy(b) {
  busy = b;
  if (b) runStart = Date.now(); else runningTools.clear();
  renderStatus();
  sendBtn.textContent = b ? 'Queue' : 'Send';
  sendBtn.title = b ? 'Queue this message to send when the current run finishes' : 'Send message';
  stopBtn.hidden = !b;
  document.body.classList.toggle('busy', b);
}
function ago(t) {
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return 'just now'; if (m < 60) return m + ' min ago';
  const h = Math.floor(m / 60); if (h < 24) return h + ' h ago';
  return new Date(t).toLocaleDateString();
}
function renderDiff(text) {
  const pre = document.createElement('div'); pre.className = 'diff';
  for (const line of String(text).split('\n')) {
    const s = document.createElement('span');
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) s.className = 'hunk';
    else if (line.startsWith('+')) s.className = 'add';
    else if (line.startsWith('-')) s.className = 'del';
    else s.style.display = 'block';
    s.textContent = line || ' ';
    pre.appendChild(s);
  }
  return pre;
}

// ---------- header bits
function renderBar() {
  $('ws-label').textContent = settings.workspace ? settings.workspace.split(/[\\/]/).filter(Boolean).pop() : 'No workspace';
  $('btn-workspace').title = settings.workspace || 'Choose the folder Ergo may work in';
  $('auto').checked = !!settings.autoApprove;
  $('provider').value = settings.provider || 'bedrock';
  renderPlaceholder();
}
function renderPlaceholder() {
  const hint = '  (Enter to send, Shift+Enter for a new line; drop, paste or 📎 to attach files)';
  const p = settings.provider;
  const name = p === 'claude' ? 'Claude'
    : p === 'local' ? (settings.localChatModel ? `local model (${settings.localChatModel})` : 'local model')
    : 'Ergo';
  input.placeholder = `Message ${name}…${hint}`;
}
function renderUsage() {
  if (settings.provider === 'local') { $('usage').textContent = `${usage.input.toLocaleString()} in · ${usage.output.toLocaleString()} out · local (no cost)`; return; }
  const claude = settings.provider === 'claude';
  const pin = claude ? settings.claudePriceIn : settings.priceIn;
  const pout = claude ? settings.claudePriceOut : settings.priceOut;
  const cost = (usage.input * (pin || 0) + usage.output * (pout || 0)) / 1e6;
  $('usage').textContent = `${usage.input.toLocaleString()} in · ${usage.output.toLocaleString()} out · $${cost.toFixed(4)}` +
    (settings.spendCap > 0 ? ` / $${Number(settings.spendCap).toFixed(2)} cap` : '');
}
const fmt = n => (n ? n.toFixed(1) : '—');
function renderMeter(liveTps) {
  $('m-live').textContent = fmt(liveTps);
  $('m-last').textContent = fmt(meter.last);
  $('m-avg').textContent = meter.sumMs ? fmt(meter.sumTok / (meter.sumMs / 1000)) : '—';
  $('m-ttft').textContent = meter.ttft ? (meter.ttft / 1000).toFixed(1) + ' s' : '—';
  $('meter').classList.toggle('live', !!liveTps);
}
function resetMeter() { Object.assign(meter, { liveStart: 0, liveChars: 0, last: 0, sumTok: 0, sumMs: 0, ttft: 0 }); renderMeter(0); }
setInterval(() => {
  if (!busy || !meter.liveStart) return;
  const secs = (Date.now() - meter.liveStart) / 1000;
  renderMeter(secs > 0.4 ? meter.liveChars / 4 / secs : 0);  // about 4 characters per token
}, 250);
function touchLive(len) { if (!meter.liveStart) { meter.liveStart = Date.now(); meter.liveChars = 0; } meter.liveChars += len; }

// ---------- sidebar
function renderChats() {
  const box = $('chats'); box.innerHTML = '';
  if (!chatList.length) { box.innerHTML = '<div class="empty">No saved chats yet.</div>'; return; }
  for (const c of chatList) {
    const el = document.createElement('div'); el.className = 'chatitem' + (c.id === activeId ? ' active' : '');
    el.innerHTML = '<div class="t"><b></b><small></small></div><button class="x" title="Delete chat">✕</button>';
    el.querySelector('b').textContent = c.title; el.querySelector('small').textContent = ago(c.updated);
    el.onclick = () => openChat(c.id);
    el.querySelector('.x').onclick = async e => {
      e.stopPropagation();
      if (!confirm('Delete "' + c.title + '"?')) return;
      chatList = await window.api.deleteChat(c.id);
      if (c.id === activeId) await newChat(); else renderChats();
    };
    box.appendChild(el);
  }
}
function clearView() { log.innerHTML = ''; toolEls = {}; askEls = {}; curBot = curThink = null; $('todos').hidden = true; resetMeter(); }
async function newChat() {
  if (busy) return;
  const r = await window.api.newChat(); if (!r) return;
  activeId = r.id; clearView(); usage = { input: 0, output: 0 }; renderUsage(); chatList = await window.api.listChats(); renderChats(); renderQueue(); input.focus();
  if (!queuePaused) await drainQueue();
}
async function openChat(id) {
  if (busy || id === activeId) return;
  const c = await window.api.openChat(id); if (!c) return;
  activeId = c.id; clearView();
  for (const ev of c.log) handle(ev.type, ev.data, true);
  curBot = curThink = null;
  usage = c.totals || { input: 0, output: 0 }; renderUsage(); renderChats(); renderQueue(); scroll();
  if (!queuePaused) await drainQueue();
}

// ---------- events
const runningTools = new Set();
let runStart = 0;
function fmtSecs(ms) { const s = ms / 1000; return s < 60 ? s.toFixed(s < 10 ? 1 : 0) + 's' : Math.floor(s / 60) + 'm ' + String(Math.floor(s % 60)).padStart(2, '0') + 's'; }
function renderStatus() {
  const box = $('status');
  if (!busy) { box.hidden = true; return; }
  box.hidden = false;
  const now = Date.now();
  let label = 'Working…';
  for (const el of runningTools) label = `Running ${el._name}…`;
  box.textContent = `${label} ${fmtSecs(now - runStart)}`;
  for (const el of runningTools) el.querySelector('.head').textContent = `🔧 ${el._name} · running ${fmtSecs(now - el._t0)}`;
}
setInterval(renderStatus, 250);
function handle(type, data, replay) {
  if (type === 'user') {
    // data is the typed text, or { text, attachments } when files were attached
    const d = typeof data === 'string' ? { text: data } : (data || {});
    const text = String(d.text || '');
    const el = add('msg user', '');
    if (Array.isArray(d.attachments) && d.attachments.length) el.appendChild(attachmentRow(d.attachments));
    if (text) { const t = document.createElement('span'); t.className = 'msg-text'; t.textContent = text; el.appendChild(t); }
    scroll();
  }
  else if (type === 'text') {
    if (!curBot) { curBot = add('msg bot', ''); curBot._raw = ''; }
    curBot._raw += data; curBot.innerHTML = md(curBot._raw); if (!replay) { touchLive(data.length); scroll(); }
  } else if (type === 'reasoning') {
    if (!curThink) {
      const d = document.createElement('details'); d.className = 'think';
      d.innerHTML = '<summary>Thinking…</summary><pre></pre>'; log.appendChild(d); curThink = d; curThink._raw = '';
    }
    curThink._raw += data; curThink.querySelector('pre').textContent = curThink._raw; if (!replay) { touchLive(data.length); scroll(); }
  } else if (type === 'turn_end') { curBot = null; curThink = null; }
  else if (type === 'turn_stats') {
    if (data.outputTokens && data.genMs > 50) {
      meter.last = data.outputTokens / (data.genMs / 1000); meter.sumTok += data.outputTokens; meter.sumMs += data.genMs;
    }
    meter.ttft = data.ttftMs; meter.liveStart = 0; renderMeter(0);
  } else if (type === 'usage') { usage = data; renderUsage(); }
  else if (type === 'tool_call') {
    const el = add('tool', '<div class="head"></div><pre></pre><div class="out"></div>');
    el.querySelector('.head').textContent = '🔧 ' + data.name;
    el.querySelector('pre').textContent = JSON.stringify(data.input, null, 2).slice(0, 3000);
    toolEls[data.id] = el;
    if (!replay) { el._t0 = Date.now(); el._name = data.name; runningTools.add(el); }
  } else if (type === 'tool_result') {
    const el = toolEls[data.id];
    if (el && el._t0) { el.querySelector('.head').textContent = `${data.status === 'error' ? '✗' : '✓'} ${el._name} · ${fmtSecs(Date.now() - el._t0)}`; runningTools.delete(el); el._t0 = 0; }
    if (el) {
      const o = el.querySelector('.out'); o.innerHTML = '<pre></pre>';
      o.firstChild.textContent = (data.status === 'error' ? '✗ ' : '✓ ') + data.text;
      const b = el.querySelector('.btns'); if (b) b.remove();
      const p = el.querySelector('.diff'); if (p && replay) p.remove();
    }
    if (!replay) scroll();
  } else if (type === 'sub_step') { add('sub', '↳ helper: ' + esc(String(data))); }
  else if (type === 'approval') showApproval(data);
  else if (type === 'ask') showAsk(data);
  else if (type === 'notice') { add('msg err', esc(String(data))); }
  else if (type === 'todos') renderTodos(data);
  else if (type === 'checkpoints') { $('btn-undo').textContent = `↶ Undo (${data})`; $('btn-undo').disabled = !data; }
  else if (type === 'chats') { chatList = data; renderChats(); }
}
window.api.onEvent(ev => handle(ev.type, ev.data, false));

function showApproval(d) {
  const el = toolEls[d.toolUseId] || add('tool', '');
  if (d.preview) el.appendChild(renderDiff(d.preview));
  const b = document.createElement('div'); b.className = 'btns';
  b.innerHTML = '<button data-d="allow">Allow</button><button data-d="always" title="Remember: add an allow rule">Always allow</button><button data-d="deny">Deny</button>';
  b.onclick = e => {
    const dec = e.target.dataset && e.target.dataset.d; if (!dec) return;
    window.api.respondApproval(d.id, dec); b.remove();
    const p = el.querySelector('.diff'); if (p && dec === 'deny') p.remove();
  };
  el.appendChild(b); scroll();
}
function showAsk(d) {
  const el = add('ask', '<div class="q"></div><div class="opts"></div><input placeholder="Type an answer and press Enter">');
  el.querySelector('.q').textContent = '❓ ' + d.question;
  const done = ans => { window.api.respondAsk(d.id, ans); el.innerHTML = ''; el.textContent = '❓ ' + d.question + '  →  ' + ans; };
  for (const o of d.options || []) { const bt = document.createElement('button'); bt.textContent = o; bt.onclick = () => done(o); el.querySelector('.opts').appendChild(bt); }
  const inp = el.querySelector('input');
  inp.addEventListener('keydown', e => { if (e.key === 'Enter' && inp.value.trim()) done(inp.value.trim()); });
  inp.focus();
}
function renderTodos(list) {
  const box = $('todos'); box.innerHTML = '';
  box.hidden = !list || !list.length;
  for (const t of list || []) {
    const row = document.createElement('div'); row.className = t.status;
    row.textContent = (t.status === 'done' ? '☑ ' : t.status === 'in_progress' ? '▶ ' : '☐ ') + t.content;
    box.appendChild(row);
  }
}

// ---------- queued messages
function queueButton(label, title, fn) {
  const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.title = title;
  b.onclick = () => { fn(); renderQueue(); };
  return b;
}
function renderQueue() {
  const box = $('queue'), list = $('queue-list');
  const items = queue.list().filter(x => x.chatId === activeId);
  box.hidden = !items.length;
  list.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.dataset.id = item.id;
    li.draggable = editingQueueId !== item.id;
    if (item.paused) li.classList.add('paused');
    if (item.id === editingQueueId) {
      const editor = document.createElement('textarea');
      editor.className = 'qedit';
      editor.value = item.text;
      editor.rows = Math.min(8, Math.max(2, item.text.split('\n').length));
      const save = () => { queue.update(item.id, editor.value); editingQueueId = null; renderQueue(); };
      const cancel = () => { editingQueueId = null; renderQueue(); };
      editor.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save(); }
        else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      });
      const controls = document.createElement('span'); controls.className = 'qcontrols';
      controls.append(queueButton('Save', 'Save edit (Enter)', save), queueButton('Cancel', 'Cancel edit (Esc)', cancel));
      li.append(editor, controls);
      setTimeout(() => { editor.focus(); editor.setSelectionRange(editor.value.length, editor.value.length); }, 0);
      list.appendChild(li);
      continue;
    }
    const grip = document.createElement('span'); grip.className = 'qgrip'; grip.textContent = '⠿'; grip.title = 'Drag to reorder';
    const text = document.createElement('span'); text.className = 'qtext'; text.textContent = item.text || '(attachments only)'; text.title = 'Double-click to edit';
    text.ondblclick = () => { editingQueueId = item.id; renderQueue(); };
    if (item.attachments && item.attachments.length) {
      const note = document.createElement('span'); note.className = 'qatt';
      note.textContent = '📎 ' + A.describeAttachments(item.attachments);
      note.title = item.attachments.map(a => `${a.name} (${A.formatSize(a.size)})`).join('\n');
      text.appendChild(note);
    }
    const controls = document.createElement('span'); controls.className = 'qcontrols';
    controls.append(
      queueButton('↑', 'Move up', () => queue.move(item.id, -1)),
      queueButton('↓', 'Move down', () => queue.move(item.id, 1)),
      queueButton('Edit', 'Edit this message', () => { editingQueueId = item.id; renderQueue(); }),
      queueButton(item.paused ? 'Resume' : 'Pause', item.paused ? 'Resume this queued message' : 'Pause this queued message', () => queue.pause(item.id)),
      queueButton('✕', 'Remove from queue', () => queue.remove(item.id)),
    );
    li.append(grip, text, controls);
    list.appendChild(li);
  }
  $('queue-status').textContent = items.length ? `${items.length} queued${queuePaused ? ' · paused' : ''}` : '';
  $('queue-clear').textContent = queuePaused ? 'Resume queue' : 'Clear';
  setupQueueDrag(list);
}

// Drag-and-drop reorder. Uses DOM order to compute the target index.
function setupQueueDrag(list) {
  let dragging = null;
  list.ondragstart = e => {
    const li = e.target.closest('li');
    if (!li || !li.draggable) return;
    dragging = li.dataset.id;
    li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragging);
  };
  list.ondragend = () => {
    dragging = null;
    for (const el of list.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
    for (const el of list.querySelectorAll('.dragging')) el.classList.remove('dragging');
  };
  list.ondragover = e => {
    if (!dragging) return;
    e.preventDefault();
    const li = e.target.closest('li');
    for (const el of list.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
    if (li && li.dataset.id !== dragging) li.classList.add('drag-over');
  };
  list.ondrop = e => {
    if (!dragging) return;
    e.preventDefault();
    const target = e.target.closest('li');
    if (!target) return;
    const ids = [...list.children].map(el => el.dataset.id);
    const targetIndex = ids.indexOf(target.dataset.id);
    if (targetIndex >= 0) queue.moveTo(dragging, targetIndex);
    dragging = null;
    renderQueue();
  };
}

// ---------- attachments
const KIND_ICON = { text: '📄', pdf: '📕', image: '🖼️' };
const THUMB_OK = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const SUPPORTED = 'Supported: text and code files, images (PNG, JPEG, GIF, WebP; HEIC is converted to JPEG) and PDFs.';

// Small dismissible messages above the input (limits, unsupported files, truncation).
function notify(msg) {
  const box = $('notices');
  const row = document.createElement('div'); row.className = 'notice';
  const span = document.createElement('span'); span.textContent = msg;
  const x = document.createElement('button'); x.type = 'button'; x.textContent = '✕'; x.title = 'Dismiss';
  x.onclick = () => { row.remove(); box.hidden = !box.children.length; };
  row.append(span, x); box.appendChild(row);
  while (box.children.length > 12) box.firstChild.remove();
  box.hidden = false;
}
function clearNotices() { const box = $('notices'); box.innerHTML = ''; box.hidden = true; }

// One chip: thumbnail or icon, name, size. onRemove adds the ✕ button.
function attachmentChip(a, onRemove) {
  const el = document.createElement('span'); el.className = 'att ' + a.kind;
  const fromHeic = a.convertedFrom === 'heic';
  el.title = a.converting ? `${a.name} · converting HEIC to JPEG…`
    : `${a.name} · ${A.formatSize(a.size)}${a.truncated ? ' · only the first ' + A.formatSize(A.LIMITS.textBytes) + ' is sent' : ''}${fromHeic ? ' · converted from HEIC to JPEG' : ''}`;
  if (a.kind === 'image' && typeof a.thumb === 'string' && THUMB_OK.test(a.thumb)) {
    const img = document.createElement('img'); img.src = a.thumb; img.alt = ''; img.draggable = false; el.appendChild(img);
  } else {
    const icon = document.createElement('span'); icon.className = 'att-icon'; icon.textContent = KIND_ICON[a.kind] || '📎'; el.appendChild(icon);
  }
  const name = document.createElement('span'); name.className = 'att-name'; name.textContent = a.name; el.appendChild(name);
  const size = document.createElement('small'); size.textContent = A.formatSize(a.size) + (fromHeic ? ' · from HEIC' : ''); el.appendChild(size);
  if (a.converting) { const w = document.createElement('span'); w.className = 'att-warn'; w.textContent = 'Converting…'; el.appendChild(w); }
  if (a.truncated) { const w = document.createElement('span'); w.className = 'att-warn'; w.textContent = 'truncated'; el.appendChild(w); }
  if (onRemove) {
    const x = document.createElement('button'); x.type = 'button'; x.className = 'att-x'; x.textContent = '✕'; x.title = 'Remove ' + a.name;
    x.onclick = onRemove; el.appendChild(x);
  }
  return el;
}
function attachmentRow(list) {
  const row = document.createElement('div'); row.className = 'atts';
  for (const a of list) if (a && typeof a === 'object') row.appendChild(attachmentChip({ ...a, name: String(a.name || 'file') }));
  return row;
}
function renderAttachments() {
  const box = $('attachments'); box.innerHTML = '';
  for (const a of pending) box.appendChild(attachmentChip(a, () => { pending = pending.filter(x => x !== a); renderAttachments(); }));
  for (const c of converting) box.appendChild(attachmentChip(c));
  box.hidden = !pending.length && !converting.length;
}
// What the transcript shows, and what goes to the main process.
function attachmentMeta(a) { return { kind: a.kind, name: a.name, size: a.size, truncated: a.truncated, thumb: a.thumb, convertedFrom: a.convertedFrom }; }
function attachmentPayload(a) {
  if (a.kind === 'text') return { kind: 'text', name: a.name, text: a.text, size: a.size, truncated: !!a.truncated };
  if (a.kind === 'image') return { kind: 'image', name: a.name, data: a.data, thumb: a.thumb, convertedFrom: a.convertedFrom };
  return { kind: a.kind, name: a.name, data: a.data };
}
const attachmentWeight = a => (a.kind === 'text' ? Math.min(a.size, A.LIMITS.textBytes) : a.size);

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function drawImage(bitmap, w, h, opaque) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  if (opaque) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }   // JPEG has no transparency
  ctx.drawImage(bitmap, 0, 0, w, h);
  return c;
}
async function encodeImage(bitmap, w, h, format) {
  const mime = 'image/' + format;
  const blob = await new Promise(res => drawImage(bitmap, w, h, format === 'jpeg').toBlob(res, mime, 0.85));
  if (!blob || blob.type !== mime) return null;   // the browser could not write this format
  return new Uint8Array(await blob.arrayBuffer());
}
// Scale an image down until it fits in `target` bytes. Keeps the format when
// possible (a canvas cannot write GIF, so GIF becomes PNG); JPEG is the last resort.
async function shrinkImage(bitmap, format, target) {
  const keep = format === 'gif' ? 'png' : format;
  const longest = Math.max(bitmap.width, bitmap.height);
  for (const fmt of keep === 'jpeg' ? ['jpeg'] : [keep, 'jpeg']) {
    let lastW = 0;
    for (const edge of [4096, 3072, 2048, 1568, 1024]) {
      const scale = Math.min(1, edge / longest);
      const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
      if (w === lastW) continue;
      lastW = w;
      const bytes = await encodeImage(bitmap, w, h, fmt);
      if (bytes && bytes.length <= target) return { bytes, format: fmt, width: w, height: h };
    }
  }
  return null;
}
function makeThumb(bitmap, format) {
  const scale = Math.min(1, 192 / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
  let url = format === 'jpeg' ? '' : drawImage(bitmap, w, h, false).toDataURL('image/png');
  if (!url || url.length > 60000) url = drawImage(bitmap, w, h, true).toDataURL('image/jpeg', 0.8);
  return THUMB_OK.test(url) && url.length <= A.LIMITS.thumbChars ? url : '';
}

// An Error whose message is written for the user and shown as it is.
const userError = msg => Object.assign(new Error(msg), { user: true });

// Turn image bytes (PNG, JPEG, GIF or WebP) into an attachment: checks, downscaling, thumbnail.
async function prepareImage(bytes, name) {
  const L = A.LIMITS;
  let format = A.sniffImageFormat(bytes);
  if (!format) throw new Error(`"${name}" is not a PNG, JPEG, GIF or WebP image.`);
  let bitmap;
  try { bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/' + format })); }
  catch { throw new Error(`"${name}" could not be opened as an image. The file may be damaged.`); }
  try {
    let out = bytes;
    if (bytes.length > L.imageTargetBytes || Math.max(bitmap.width, bitmap.height) > L.imageMaxEdge) {
      const small = await shrinkImage(bitmap, format, L.imageTargetBytes);
      if (small) {
        out = small.bytes; format = small.format;
        notify(`"${name}" (${A.formatSize(bytes.length)}, ${bitmap.width}×${bitmap.height}) was scaled down to ${small.width}×${small.height} (${A.formatSize(out.length)}) to fit the image size limit.`);
      }
    }
    if (out.length > L.imageBytes) throw new Error(`"${name}" is ${A.formatSize(out.length)} and could not be reduced. Images can be up to ${A.formatSize(L.imageBytes)} each.`);
    return { kind: 'image', name, size: out.length, format, data: bytesToBase64(out), thumb: makeThumb(bitmap, format) };
  } finally { bitmap.close(); }
}

// HEIC/HEIF: the main process converts the picture to JPEG (Chromium cannot
// decode HEIC), then it is handled like any other JPEG. `name` is the original name.
async function prepareHeic(file, name) {
  const L = A.LIMITS;
  if (file.size > L.heicBytes) throw new Error(`"${name}" is ${A.formatSize(file.size)}. HEIC images can be up to ${A.formatSize(L.heicBytes)}; try exporting it as JPEG from Photos.`);
  const failed = `Couldn't convert ${name}. Try exporting it as JPEG from Photos.`;
  const chip = { kind: 'image', name, size: file.size, converting: true };
  converting.push(chip); renderAttachments();
  let r;
  try {
    r = await window.api.convertHeic(new Uint8Array(await file.arrayBuffer()));
  } catch { r = null; }
  finally { converting = converting.filter(c => c !== chip); renderAttachments(); }
  if (!r || !r.ok || !r.jpeg) throw userError(failed);
  let a;
  try { a = await prepareImage(new Uint8Array(r.jpeg), A.heicJpegName(name)); }
  catch (e) { throw /could not be reduced/.test((e && e.message) || '') ? e : userError(failed); }
  a.convertedFrom = 'heic';
  return a;
}

// Read one File into an attachment. Throws an Error whose message is shown to the user.
async function prepareAttachment(file, name) {
  const L = A.LIMITS;
  if (!file.size) throw new Error(`"${name}" is empty.`);
  let kind = A.classify(name, file.type);
  // Look at the first bytes: HEIC is recognized by content, whatever the name or MIME type says.
  const start = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  if (A.isHeic(start)) return prepareHeic(file, name);
  if (kind === 'heic') {
    // Named .heic but not HEIC inside: accept it if it is really a supported image.
    if (!A.sniffImageFormat(start)) throw userError(`Couldn't convert ${name}. Try exporting it as JPEG from Photos.`);
    kind = 'image';
  }
  const unsupported = `"${name}" is not a supported file type. ${SUPPORTED}`;
  if (kind === 'unsupported') throw new Error(unsupported);

  if (kind === 'image') {
    if (file.size > 20 * L.imageBytes) throw new Error(`"${name}" is ${A.formatSize(file.size)}, which is too large to attach. Images can be up to ${A.formatSize(L.imageBytes)} each.`);
    return prepareImage(new Uint8Array(await file.arrayBuffer()), name);
  }

  if (kind === 'pdf') {
    if (file.size > L.pdfBytes) throw new Error(`"${name}" is ${A.formatSize(file.size)}. PDFs can be up to ${A.formatSize(L.pdfBytes)} each (Claude accepts at most 32 MB per request).`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!A.isPdf(bytes)) throw new Error(`"${name}" does not look like a valid PDF.`);
    return { kind: 'pdf', name, size: bytes.length, data: bytesToBase64(bytes) };
  }

  // Text and code. Only the first 100 KB is ever read, so huge logs are safe to drop.
  const head = new Uint8Array(await file.slice(0, L.textBytes).arrayBuffer());
  if (A.hasNul(head)) throw new Error(kind === 'unknown' ? unsupported : `"${name}" looks like a binary file (it contains NUL bytes), so it cannot be attached as text.`);
  if (kind === 'unknown' && !A.isValidUtf8(head)) throw new Error(unsupported);
  const d = A.decodeText(head, file.size);
  if (!d.text.trim()) throw new Error(`"${name}" is empty.`);
  if (d.truncated) notify(`"${name}" is ${A.formatSize(file.size)}. Text files are limited to ${A.formatSize(L.textBytes)}, so only the first ${A.formatSize(L.textBytes)} will be sent, marked [truncated].`);
  return { kind: 'text', name, size: file.size, text: d.text, truncated: d.truncated };
}

// Add dropped, picked or pasted files to the pending attachments. Never throws.
let addingFiles = Promise.resolve();
function addFiles(fileList, opts = {}) {
  const files = [...(fileList || [])];
  addingFiles = addingFiles.then(async () => {
    const L = A.LIMITS;
    let skipped = 0;
    for (const file of files) {
      let name = 'file';
      try {
        name = A.safeName(file.name);
        if (opts.pasted && isGenericImage(file)) name = `pasted-image-${++pastedImages}.${(A.imageFormat('', file.type) || 'png').replace('jpeg', 'jpg')}`;
        if (pending.length >= L.maxFiles) { skipped++; continue; }
        const a = await prepareAttachment(file, name);
        if (pending.length >= L.maxFiles) { skipped++; continue; }
        const total = pending.reduce((n, x) => n + attachmentWeight(x), 0) + attachmentWeight(a);
        if (total > L.totalBytes) { notify(`"${name}" was not added: attachments are limited to ${A.formatSize(L.totalBytes)} in total per message.`); continue; }
        pending.push(a); renderAttachments();
      } catch (e) {
        const msg = (e && e.message) || '';
        notify((e && e.user) || /^"/.test(msg) ? msg : `"${name}" could not be read. If it is a folder, attach the files inside it instead.`);
      }
    }
    if (skipped) notify(`You can attach up to ${L.maxFiles} files per message. ${skipped} file${skipped === 1 ? ' was' : 's were'} not added.`);
    renderAttachments();
  }).catch(() => {});
  return addingFiles;
}
const isGenericImage = f => /^image\//.test(f.type) && (!f.name || /^image\.\w+$/i.test(f.name));

// Paperclip button and file picker.
$('btn-attach').onclick = () => $('file-input').click();
$('file-input').onchange = e => { addFiles(e.target.files); e.target.value = ''; input.focus(); };

// Paste: screenshots and copied files become attachments; plain text pastes as usual.
input.addEventListener('paste', e => {
  const cd = e.clipboardData;
  const files = cd ? [...(cd.files || [])] : [];
  if (!files.length) return;
  // Apps like spreadsheets copy text together with a picture of it: keep the text.
  if (files.every(isGenericImage) && cd.getData('text/plain')) return;
  e.preventDefault();
  addFiles(files, { pasted: true });
});

// Whole-window drop zone. Only drags that carry files are handled here, so the
// queue's drag-and-drop reorder (which carries text) is left alone.
{
  const overlay = $('drop-overlay');
  let depth = 0;
  const hasFiles = e => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); depth++; overlay.hidden = false; });
  window.addEventListener('dragover', e => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) overlay.hidden = true; });
  // preventDefault also stops the window from navigating to the dropped file.
  window.addEventListener('drop', e => { if (!hasFiles(e)) return; e.preventDefault(); depth = 0; overlay.hidden = true; addFiles(e.dataTransfer.files); input.focus(); });
}

// ---------- sending / queue draining
async function submit(text, queuedItem, attachments = []) {
  handle('user', attachments.length ? { text, attachments: attachments.map(attachmentMeta) } : text, false); setBusy(true);
  meter.liveStart = 0;
  let r;
  try { r = await window.api.send(text, attachments.map(attachmentPayload)); }
  catch (e) { r = { ok: false, error: 'The message could not be sent: ' + ((e && e.message) || e) }; }
  setBusy(false); curBot = curThink = null; meter.liveStart = 0; renderMeter(0);
  chatList = await window.api.listChats();
  if (!activeId && chatList[0]) {
    activeId = chatList[0].id;
    queue.adopt(null, activeId); // first message created the chat
  }
  renderChats();
  if (!r.ok) {
    if (queuedItem) queue.prepend({ ...queuedItem, chatId: activeId, paused: !!r.cancelled });
    add('msg err', esc(r.error || 'Request failed'));
    // A failed direct send puts its files back above the input so they are not lost.
    if (!queuedItem && !r.cancelled && attachments.length && !pending.length) { pending = attachments; renderAttachments(); }
    if (!r.cancelled) {
      queuePaused = true;
      if (queue.length) add('msg err', 'Queue paused after an error. Fix the issue, then resume from the queue panel.');
    }
  } else {
    queuePaused = false;
  }
  renderQueue();
  if (!queuePaused) await drainQueue();
}
async function drainQueue() {
  if (busy || queuePaused || editingQueueId) return;
  const item = queue.next(activeId);
  if (!item) { renderQueue(); return; }
  queue.remove(item.id);
  renderQueue();
  await submit(item.text, item, item.attachments || []);
}
async function send() {
  // Files that are still being read or converted (HEIC) go out with this message: wait for them.
  if (converting.length) {
    if (waitingToSend) return;
    waitingToSend = true;
    try { await addingFiles; } finally { waitingToSend = false; }
  }
  const text = input.value.trim();
  const attachments = pending;
  if (!text && !attachments.length) return;   // attachments alone are enough to send
  input.value = '';
  pending = []; renderAttachments(); clearNotices();
  if (busy) {
    queue.enqueue(text, activeId, attachments);   // queued messages keep their attachments
    renderQueue();
    return;
  }
  queuePaused = false; // an explicit send resumes the queue
  await submit(text, null, attachments);
}
sendBtn.onclick = send;
stopBtn.onclick = async () => {
  if (!busy) return;
  queuePaused = true;
  await window.api.cancel();
  renderQueue();
};
$('queue-clear').onclick = () => {
  if (queuePaused) { queuePaused = false; renderQueue(); drainQueue(); }
  else {
    for (const item of queue.list()) if (item.chatId === activeId) queue.remove(item.id);
    renderQueue();
  }
};
input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
$('btn-new').onclick = newChat;
$('btn-workspace').onclick = async () => { settings = await window.api.chooseWorkspace(); renderBar(); };
$('provider').onchange = async e => { settings = await window.api.saveSettings({ provider: e.target.value }); renderPlaceholder(); renderUsage(); };
$('auto').onchange = async e => { settings = await window.api.saveSettings({ autoApprove: e.target.checked }); };
$('btn-undo').onclick = async () => {
  const r = await window.api.undo();
  add('msg err', esc(r.error || (r.label ? 'Undid: ' + r.label : 'Nothing to undo.')));
};

// ---------- settings dialog
const dlg = $('dlg'), form = $('form');
function keyStates() {
  $('keystate').textContent = settings.hasApiKey ? 'An API key is saved (encrypted).' : (settings.keyStorageOk ? 'No API key saved; the AWS profile is used.' : 'Secure key storage is unavailable on this system.');
  $('bravestate').textContent = settings.hasBraveKey ? 'A Brave key is saved (encrypted).' : 'No Brave key saved; web_search is off.';
  $('localkeystate').textContent = settings.hasLocalKey ? 'A key is saved (encrypted).' : '';
  $('claudekeystate').textContent = settings.hasClaudeKey ? 'An Anthropic API key is saved (encrypted).' : (settings.keyStorageOk ? 'No Anthropic API key saved.' : 'Secure key storage is unavailable on this system.');
  $('mcpstate').textContent = settings.mcpSummary || 'No MCP servers connected.';
}
const CLAUDE_FALLBACK = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-sonnet-4-5'];
function fillClaudeModels(models, current) {
  const sel = $('claudemodel'); sel.innerHTML = '';
  const list = models.map(m => (typeof m === 'string' ? { id: m, name: m } : m));
  if (current && !list.some(m => m.id === current)) list.unshift({ id: current, name: current });
  for (const m of list) { const o = document.createElement('option'); o.value = m.id; o.textContent = m.name === m.id ? m.id : `${m.name} (${m.id})`; sel.appendChild(o); }
  sel.value = current || (list[0] && list[0].id) || '';
}
async function refreshClaudeModels() {
  const st = $('claudemodelstate'); st.textContent = 'Looking…';
  const r = await window.api.listClaudeModels($('claudekey').value);
  if (r.error) { st.textContent = r.error; return; }
  fillClaudeModels(r.models, $('claudemodel').value);
  st.textContent = `Found ${r.models.length} model(s).`;
}
$('refreshclaude').onclick = refreshClaudeModels;
// Refresh automatically once a full-looking key is typed or pasted.
let claudeKeyTimer;
$('claudekey').addEventListener('input', () => {
  clearTimeout(claudeKeyTimer);
  if ($('claudekey').value.trim().length >= 20) claudeKeyTimer = setTimeout(refreshClaudeModels, 600);
});
$('btn-settings').onclick = async () => {
  settings = await window.api.getSettings();
  fillClaudeModels(CLAUDE_FALLBACK, settings.claudeModel); $('claudemodelstate').textContent = settings.hasClaudeKey ? 'Loading your models…' : 'Using the built-in list. Enter your key to load yours.';
  if (settings.hasClaudeKey) setTimeout(refreshClaudeModels, 0);
  for (const el of form.elements) {
    if (!el.name || el.type === 'password') continue;
    if (el.type === 'checkbox') el.checked = !!settings[el.name];
    else el.value = settings[el.name] ?? '';
  }
  $('apikey').value = ''; $('bravekey').value = ''; $('localkey').value = ''; $('claudekey').value = ''; $('detectstate').textContent = ''; keyStates(); dlg.showModal();
};
$('cancel').onclick = () => dlg.close();
$('clearkey').onclick = async () => { settings = await window.api.saveSettings({ clearApiKey: true }); keyStates(); };
$('clearlocalkey').onclick = async () => { settings = await window.api.saveSettings({ clearLocalChatKey: true }); keyStates(); };
$('clearclaudekey').onclick = async () => { settings = await window.api.saveSettings({ clearClaudeApiKey: true }); keyStates(); };
$('detect').onclick = async () => {
  const st = $('detectstate'); st.textContent = 'Looking…';
  const r = await window.api.listModels(form.elements.localChatUrl.value);
  if (r.error) { st.textContent = r.error; return; }
  const dl = $('localmodels'); dl.innerHTML = '';
  for (const m of r.models) { const o = document.createElement('option'); o.value = m; dl.appendChild(o); }
  if (r.models.length && !form.elements.localChatModel.value) form.elements.localChatModel.value = r.models[0];
  st.textContent = r.models.length ? `Found ${r.models.length} model(s); pick one in the Model box.` : 'Server answered but lists no models (load one first).';
};
$('clearbrave').onclick = async () => { settings = await window.api.saveSettings({ clearBraveKey: true }); keyStates(); };
$('ok').onclick = async e => {
  e.preventDefault();
  const p = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    p[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) || 0 : el.value;
  }
  if (!p.apiKey) delete p.apiKey;
  if (!p.braveKey) delete p.braveKey;
  if (!p.localChatKey) delete p.localChatKey;
  if (!p.claudeApiKey) delete p.claudeApiKey;
  settings = await window.api.saveSettings(p); renderBar(); renderUsage(); dlg.close();
};

// ---------- start
(async () => {
  settings = await window.api.getSettings(); renderBar(); renderUsage(); renderMeter(0); renderQueue();
  chatList = await window.api.listChats(); renderChats();
  if (settings.mcpSummary) add('msg err', esc(settings.mcpSummary));
  input.focus();
})();
