const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  send: (t, attachments) => ipcRenderer.invoke('chat:send', t, attachments),
  cancel: () => ipcRenderer.invoke('chat:cancel'),
  convertHeic: bytes => ipcRenderer.invoke('image:convert-heic', bytes),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: s => ipcRenderer.invoke('settings:save', s),
  chooseWorkspace: () => ipcRenderer.invoke('workspace:choose'),
  listChats: () => ipcRenderer.invoke('chats:list'),
  newChat: () => ipcRenderer.invoke('chats:new'),
  openChat: id => ipcRenderer.invoke('chats:open', id),
  deleteChat: id => ipcRenderer.invoke('chats:delete', id),
  renameChat: (id, t) => ipcRenderer.invoke('chats:rename', id, t),
  respondApproval: (id, decision) => ipcRenderer.send('approval:response', { id, decision }),
  respondAsk: (id, answer) => ipcRenderer.send('ask:response', { id, answer }),
  undo: () => ipcRenderer.invoke('checkpoint:undo'),
  listModels: url => ipcRenderer.invoke('models:list', url),
  listClaudeModels: key => ipcRenderer.invoke('claude:models', key),
  mcpStatus: () => ipcRenderer.invoke('mcp:status'),
  onEvent: cb => ipcRenderer.on('chat:event', (_e, ev) => cb(ev)),
});
