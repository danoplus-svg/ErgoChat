const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell } = require('electron');
const path = require('path');
const settingsStore = require('./src/settings');
const { Agent } = require('./src/agent');
const { makeClient, ConverseStreamCommand } = require('./src/client');
const { ChatStore, pushLog } = require('./src/chats');
const { Checkpoints } = require('./src/checkpoints');
const { McpManager } = require('./src/mcp');
const { TaskManager } = require('./src/tasks');
const { ruleFor } = require('./src/permissions');
const { listModels } = require('./src/providers/openai');
const { listClaudeModels } = require('./src/providers/anthropic');
const { normalizeAttachments, attachmentTitle } = require('./src/attachments');
const { heicToJpeg } = require('./src/heic');

let win, settings, agent, store;
let abort = null;
let chat = null;                 // { id, title, created, log, todos, messages, totals }
const approvals = new Map();
const asks = new Map();
let seq = 0;
const mcp = new McpManager();
const tasks = new TaskManager();
const LOG_TYPES = new Set(['text', 'reasoning', 'turn_end', 'tool_call', 'tool_result', 'sub_step', 'notice', 'turn_stats', 'todos']);

function dir() { return app.getPath('userData'); }
function secret(field) {
  if (!settings[field]) return '';
  try { return safeStorage.decryptString(Buffer.from(settings[field], 'base64')); } catch { return ''; }
}
function send(type, data) { if (win && !win.isDestroyed()) win.webContents.send('chat:event', { type, data }); }

// Every event goes to the window and, for replayable ones, into the chat's saved log.
function emit(type, data) {
  if (chat && LOG_TYPES.has(type)) pushLog(chat.log, type, data);
  send(type, data);
}

function publicSettings() {
  const { apiKeyEnc, braveKeyEnc, localChatKeyEnc, claudeApiKeyEnc, ...rest } = settings;
  return { ...rest, hasLocalKey: !!localChatKeyEnc, hasApiKey: !!apiKeyEnc, hasBraveKey: !!braveKeyEnc, hasClaudeKey: !!claudeApiKeyEnc, keyStorageOk: safeStorage.isEncryptionAvailable(), mcpSummary: mcp.summary };
}

function blankChat() { return { id: store.newId(), title: 'New chat', created: Date.now(), log: [], todos: [], messages: [], totals: { input: 0, output: 0 } }; }

function persist() {
  if (!chat || !chat.log.length) return;
  chat.messages = agent.messages;
  chat.totals = agent.totals;
  store.save(chat);
  send('chats', store.index());
}

function startChat(c) {
  chat = c || blankChat();
  agent.load(chat.messages, chat.totals);
  agent.checkpoints.clear();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 700, minHeight: 440, title: `Highpower ErgoChat ${app.getVersion()}`, icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (process.platform === 'darwin' && app.dock) { try { app.dock.setIcon(path.join(__dirname, 'build', 'icon.png')); } catch {} }
  win.setMenuBarVisibility(false);
  // keep the version in the title bar (the page <title> would otherwise replace it)
  win.on('page-title-updated', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', e => e.preventDefault());
}

app.whenReady().then(() => {
  settings = settingsStore.load(dir());
  store = new ChatStore(dir());
  agent = new Agent({
    getSettings: () => settings,
    getSecret: field => secret(field + 'Enc'),
    makeClient: s => makeClient(s || settings, secret('apiKeyEnc'), secret('localChatKeyEnc'), secret('claudeApiKeyEnc')),
    emit,
    approve: req => new Promise(resolve => {
      const id = ++seq;
      approvals.set(id, { resolve, req });
      send('approval', { id, toolUseId: req.id, tool: req.tool, preview: req.preview });
    }),
    askUser: (question, options) => new Promise(resolve => {
      const id = ++seq;
      asks.set(id, resolve);
      send('ask', { id, question, options });
    }),
    Command: ConverseStreamCommand,
    checkpoints: new Checkpoints(n => send('checkpoints', n)),
    mcp,
    tasks,
  });
  startChat();
  createWindow();
  mcp.configure(settings.mcpServers).then(s => { if (s) send('notice', s); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

let shutdownPromise = null;
let allowQuit = false;
function shutdown() {
  if (!shutdownPromise) shutdownPromise = Promise.allSettled([mcp.closeAll(), tasks.stopAll()]);
  return shutdownPromise;
}
app.on('window-all-closed', () => {
  if (process.platform === 'darwin') { mcp.closeAll(); return; }
  shutdown().finally(() => { allowQuit = true; app.quit(); });
});
app.on('before-quit', e => {
  if (allowQuit) return;
  e.preventDefault();
  shutdown().finally(() => { allowQuit = true; app.quit(); });
});

// ---- settings
ipcMain.handle('settings:get', () => publicSettings());
ipcMain.handle('settings:save', async (_e, patch) => {
  const { apiKey, clearApiKey, braveKey, clearBraveKey, localChatKey, clearLocalChatKey, claudeApiKey, clearClaudeApiKey, ...rest } = patch || {};
  const mcpChanged = rest.mcpServers !== undefined && rest.mcpServers !== settings.mcpServers;
  settings = { ...settings, ...rest };
  if (clearApiKey) settings.apiKeyEnc = '';
  if (clearBraveKey) settings.braveKeyEnc = '';
  if (clearLocalChatKey) settings.localChatKeyEnc = '';
  if (clearClaudeApiKey) settings.claudeApiKeyEnc = '';
  if (safeStorage.isEncryptionAvailable()) {
    if (apiKey) settings.apiKeyEnc = safeStorage.encryptString(apiKey).toString('base64');
    if (braveKey) settings.braveKeyEnc = safeStorage.encryptString(braveKey).toString('base64');
    if (localChatKey) settings.localChatKeyEnc = safeStorage.encryptString(localChatKey).toString('base64');
    if (claudeApiKey) settings.claudeApiKeyEnc = safeStorage.encryptString(claudeApiKey).toString('base64');
  }
  settingsStore.save(dir(), settings);
  if (mcpChanged) mcp.configure(settings.mcpServers).then(s => { if (s) send('notice', s); });
  return publicSettings();
});
ipcMain.handle('workspace:choose', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose workspace folder' });
  if (r.canceled || !r.filePaths[0]) return publicSettings();
  settings.workspace = r.filePaths[0];
  settingsStore.save(dir(), settings);
  return publicSettings();
});

// ---- chats
ipcMain.handle('chats:list', () => store.index());
ipcMain.handle('chats:new', () => { if (abort) return null; persist(); startChat(); return { id: chat.id }; });
ipcMain.handle('chats:open', (_e, id) => {
  if (abort) return null;
  persist();
  const c = store.load(id);
  if (!c) return null;
  startChat(c);
  return { id: c.id, title: c.title, log: c.log, totals: c.totals, todos: c.todos || [] };
});
ipcMain.handle('chats:delete', (_e, id) => {
  if (abort) return store.index();
  store.remove(id);
  if (chat && chat.id === id) startChat();
  return store.index();
});
ipcMain.handle('chats:rename', (_e, id, title) => { store.rename(id, title); if (chat && chat.id === id) chat.title = String(title).slice(0, 80); return store.index(); });

// ---- running
ipcMain.handle('chat:send', async (_e, text, attachments) => {
  if (abort) return { ok: false, error: 'A request is already running.' };
  text = String(text || '');
  // Attachments are validated here as well as in the window: type, size and count limits.
  let att;
  try { att = normalizeAttachments(attachments); } catch { att = { error: 'The attachments could not be read.' }; }
  if (att.error) return { ok: false, rejected: true, error: att.error };
  if (chat.title === 'New chat' && !chat.log.length) chat.title = (text.replace(/\s+/g, ' ') || attachmentTitle(att.meta)).slice(0, 48) || 'New chat';
  // The saved transcript keeps names, sizes and small thumbnails, never the file data.
  pushLog(chat.log, 'user', att.meta.length ? { text, attachments: att.meta } : text);
  abort = new AbortController();
  try {
    await agent.run(text, abort.signal, att.blocks);
    return { ok: true };
  } catch (e) {
    const cancelled = e && (e.name === 'AbortError' || /abort/i.test(e.message || ''));
    if (!cancelled) pushLog(chat.log, 'notice', 'Error: ' + ((e && e.message) || String(e)));
    return { ok: false, cancelled, error: cancelled ? 'Cancelled.' : (e && e.message) || String(e) };
  } finally {
    for (const [, a] of approvals) a.resolve(false);
    approvals.clear();
    for (const [, r] of asks) r('');
    asks.clear();
    abort = null;
    persist();
  }
});

// ---- HEIC/HEIF pictures are converted to JPEG here, because Chromium cannot decode them.
// The window sends the bytes of a file the user dropped, picked or pasted
// (never a path). Type and size are checked in heicToJpeg, not trusted from
// the window. Conversions run one at a time to bound memory use.
let heicQueue = Promise.resolve();
ipcMain.handle('image:convert-heic', (_e, data) => {
  const job = heicQueue.then(async () => {
    try {
      const r = await heicToJpeg(data);
      return { ok: true, jpeg: new Uint8Array(r.jpeg), width: r.width, height: r.height, images: r.images };
    } catch (e) {
      return { ok: false, code: (e && e.code) || 'decode', error: e && e.code ? e.message : 'The image could not be converted.' };
    }
  });
  heicQueue = job.catch(() => {});
  return job;
});

ipcMain.handle('chat:cancel', () => {
  if (abort) abort.abort();
  for (const [, a] of approvals) a.resolve(false);
  approvals.clear();
  for (const [, r] of asks) r('');
  asks.clear();
});

ipcMain.on('approval:response', (_e, { id, decision }) => {
  const a = approvals.get(id);
  if (!a) return;
  approvals.delete(id);
  if (decision === 'always') {
    const line = ruleFor(a.req.tool, a.req.primary);
    settings.rules = (settings.rules || '').replace(/\n*$/, '\n') + line + '\n';
    settingsStore.save(dir(), settings);
    send('notice', 'Added rule: ' + line);
  }
  a.resolve(decision === 'allow' || decision === 'always');
});
ipcMain.on('ask:response', (_e, { id, answer }) => {
  const r = asks.get(id);
  if (r) { asks.delete(id); r(String(answer || '')); }
});
ipcMain.handle('checkpoint:undo', () => {
  if (abort) return { error: 'Wait for the current request to finish.' };
  const label = agent.checkpoints.undo();
  return { label };
});
ipcMain.handle('mcp:status', () => mcp.summary);
ipcMain.handle('claude:models', async (_e, typedKey) => {
  try { return { models: await listClaudeModels(typedKey || secret('claudeApiKeyEnc'), settings.claudeBaseUrl) }; }
  catch (e) { return { error: `Could not list Claude models: ${e.message}` }; }
});
ipcMain.handle('models:list', async (_e, url) => {
  try { return { models: await listModels(url || settings.localChatUrl, secret('localChatKeyEnc')) }; }
  catch (e) { return { error: `Could not list models at ${url || settings.localChatUrl}: ${e.cause && e.cause.code || e.message}` }; }
});
