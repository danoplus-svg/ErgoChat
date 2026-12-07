const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Attachment bytes are kept as base64 strings. If raw bytes ever reach a chat
// (a Buffer or typed array), write them as base64 too instead of as huge
// number arrays.
function jsonSafe(key, value) {
  const raw = this[key];
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64');
  return value;
}

// Chat history on disk: <dir>/chats/<id>.json plus index.json (id, title, updated).
class ChatStore {
  constructor(dir) { this.dir = path.join(dir, 'chats'); fs.mkdirSync(this.dir, { recursive: true }); }
  _f(id) { return path.join(this.dir, id + '.json'); }
  _idx() { return path.join(this.dir, 'index.json'); }

  index() {
    try { return JSON.parse(fs.readFileSync(this._idx(), 'utf8')).sort((a, b) => b.updated - a.updated); } catch { return []; }
  }
  _writeIndex(list) { fs.writeFileSync(this._idx(), JSON.stringify(list)); }

  newId() { return crypto.randomUUID(); }

  save(chat) {
    chat.updated = Date.now();
    fs.writeFileSync(this._f(chat.id), JSON.stringify(chat, jsonSafe), { mode: 0o600 });
    const list = this.index().filter(c => c.id !== chat.id);
    list.push({ id: chat.id, title: chat.title, updated: chat.updated });
    this._writeIndex(list);
  }

  load(id) {
    if (!/^[0-9a-f-]{36}$/.test(String(id))) return null;
    try { return JSON.parse(fs.readFileSync(this._f(id), 'utf8')); } catch { return null; }
  }

  remove(id) {
    if (!/^[0-9a-f-]{36}$/.test(String(id))) return;
    try { fs.rmSync(this._f(id), { force: true }); } catch {}
    this._writeIndex(this.index().filter(c => c.id !== id));
  }

  rename(id, title) {
    const c = this.load(id); if (!c) return;
    c.title = String(title || '').slice(0, 80) || c.title;
    const keep = c.updated; this.save(c);
    this._writeIndex(this.index().map(x => (x.id === id ? { ...x, updated: keep } : x)));
  }
}

// Append UI events to a chat log, merging consecutive text/reasoning chunks.
function pushLog(log, type, data) {
  const last = log[log.length - 1];
  if ((type === 'text' || type === 'reasoning') && last && last.type === type) { last.data += data; return; }
  log.push({ type, data });
}

module.exports = { ChatStore, pushLog };
