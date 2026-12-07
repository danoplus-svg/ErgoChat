// FIFO of messages typed while a run is active. Browser and Node compatible.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MessageQueue = factory().MessageQueue;
}(typeof self !== 'undefined' ? self : this, function () {
  class MessageQueue {
    constructor() { this.items = []; }
    // attachments (optional): files that travel with the message.
    enqueue(text, chatId, attachments) {
      const item = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        text: String(text),
        chatId: chatId || null,
        paused: false,
      };
      if (attachments && attachments.length) item.attachments = attachments.slice();
      this.items.push(item);
      return item;
    }
    dequeue() { return this.items.shift(); }
    prepend(item) { this.items.unshift(item); return item; }
    peek() { return this.items[0]; }
    remove(id) {
      const i = this.items.findIndex(x => x.id === id);
      if (i < 0) return false;
      this.items.splice(i, 1);
      return true;
    }
    update(id, text) {
      const item = this.items.find(x => x.id === id);
      if (!item) return false;
      const t = String(text).trim();
      if (!t) return false; // empty edits are ignored, not deleted
      item.text = t;
      return true;
    }
    pause(id) {
      const item = this.items.find(x => x.id === id);
      if (!item) return false;
      item.paused = !item.paused;
      return true;
    }
    move(id, delta) {
      const i = this.items.findIndex(x => x.id === id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= this.items.length) return false;
      [this.items[i], this.items[j]] = [this.items[j], this.items[i]];
      return true;
    }
    moveTo(id, index) {
      const i = this.items.findIndex(x => x.id === id);
      if (i < 0) return false;
      const clamped = Math.max(0, Math.min(Number(index) || 0, this.items.length - 1));
      const [item] = this.items.splice(i, 1);
      this.items.splice(clamped, 0, item);
      return true;
    }
    clear() { this.items = []; }
    adopt(fromChatId, toChatId) {
      for (const x of this.items) if (x.chatId === fromChatId) x.chatId = toChatId;
    }
    next(chatId) {
      return this.items.find(x => !x.paused && (chatId === undefined || x.chatId === chatId));
    }
    list() { return this.items.map(x => ({ ...x })); }
    get length() { return this.items.length; }
  }
  return { MessageQueue };
}));
