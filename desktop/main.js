'use strict';

// Alarm Sinai — Windows control panel.
//
// The window talks to the alarm server (server.js, port 3000) over Tailscale or the
// home LAN. The API key never reaches the page: JSON calls go through IPC and are
// made here, and media requests (<img>/<video> for live view, snapshots, clips) get
// the X-API-Key header added by onBeforeSendHeaders. The key is stored encrypted
// with Windows DPAPI (safeStorage), outside the install folder.

const { app, BrowserWindow, ipcMain, safeStorage, dialog, session, shell } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { once } = require('events');

const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');

let config = { serverUrl: '', keyEnc: '', saveDir: '' };
let apiKey = '';
let win = null;

// ─── Config ──────────────────────────────────────────────────────────────────
function loadConfig() {
  try {
    config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) };
  } catch (_) { /* first run */ }
  apiKey = '';
  if (config.keyEnc && safeStorage.isEncryptionAvailable()) {
    try { apiKey = safeStorage.decryptString(Buffer.from(config.keyEnc, 'base64')); }
    catch (e) { console.error('stored key unreadable:', e.message); }
  }
}

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), JSON.stringify(config, null, 2), 'utf8');
}

function normalizeUrl(u) {
  // Copying from Hebrew (RTL) text can drag in invisible direction marks, sometimes as
  // literal "u200E" text — strip both, plus any whitespace.
  u = String(u || '')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/\\?u20(0[b-f]|2[a-e]|6[6-9])/gi, '')
    .replace(/\s+/g, '')
    .replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  const parsed = new URL(u);                       // throws on garbage
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

const base = () => config.serverUrl;

// ─── HTTP to the alarm server ────────────────────────────────────────────────
function timeoutFor(method, p) {
  if (p.startsWith('/cameras/scan')) return 30000;
  if (p.startsWith('/cameras') && method !== 'GET') return 150000;  // Frigate restart
  return 15000;
}

async function call(method, p, body, { headers = {}, timeout } = {}) {
  if (!base()) throw new Error('לא הוגדרה כתובת שרת');
  const init = {
    method,
    headers: { 'X-API-Key': apiKey, ...headers },
    signal: AbortSignal.timeout(timeout || timeoutFor(method, p)),
  };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) init.body = body;
    else { init.body = JSON.stringify(body); init.headers['Content-Type'] = 'application/json'; }
  }
  const res = await fetch(base() + p, init);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 300) }; }
  return { ok: res.ok, status: res.status, data };
}

function friendlyError(e) {
  if (e?.name === 'TimeoutError') return 'השרת לא ענה בזמן';
  const code = e?.cause?.code || e?.code;
  if (code === 'ECONNREFUSED') return 'השרת דחה את החיבור (האם הוא פועל?)';
  if (code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'UND_ERR_CONNECT_TIMEOUT')
    return 'אין חיבור לשרת — בדוק ש-Tailscale מחובר או שאתה ברשת הביתית';
  return e?.message || String(e);
}

// ─── Downloads ───────────────────────────────────────────────────────────────
const safeName = (s) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150) || 'clip';

// A path in `dir` that neither exists nor is in `taken` (names chosen earlier in the same batch).
function uniquePath(dir, name, taken) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const used = (p) => fs.existsSync(p) || taken.has(p.toLowerCase());
  let p = path.join(dir, name);
  for (let i = 2; used(p); i++) p = path.join(dir, `${stem} (${i})${ext}`);
  taken.add(p.toLowerCase());
  return p;
}

// Streams base()+urlPath to `dest`, reporting bytes through onBytes.
async function downloadTo(urlPath, dest, onBytes) {
  const res = await fetch(base() + urlPath, {
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(15 * 60 * 1000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    let msg = t;
    try { msg = JSON.parse(t).error || t; } catch {}
    if (res.status === 404 && urlPath.includes('/export')) msg = 'אין הקלטה בטווח הזה (או שהשרת לא עודכן)';
    throw new Error(`HTTP ${res.status}: ${String(msg).slice(0, 200)}`);
  }
  const tmp = dest + '.part';
  const ws = fs.createWriteStream(tmp);
  let bytes = 0;
  try {
    for await (const chunk of res.body) {
      bytes += chunk.length;
      onBytes?.(bytes);
      if (!ws.write(chunk)) await once(ws, 'drain');
    }
    ws.end();
    await once(ws, 'finish');
  } catch (e) {
    ws.destroy();
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  if (bytes === 0) {
    await fsp.rm(tmp, { force: true });
    throw new Error('הקובץ שהתקבל ריק');
  }
  await fsp.rename(tmp, dest);
  return bytes;
}

const progress = (data) => win?.webContents.send('download:progress', data);

// ─── IPC ─────────────────────────────────────────────────────────────────────
function registerIpc() {
  ipcMain.handle('config:get', () => ({
    serverUrl: config.serverUrl,
    hasKey: !!apiKey,
    encryption: safeStorage.isEncryptionAvailable(),
    version: app.getVersion(),
  }));

  ipcMain.handle('config:set', async (_e, { serverUrl, apiKey: newKey }) => {
    let url;
    try { url = normalizeUrl(serverUrl); } catch { return { ok: false, error: 'כתובת לא תקינה' }; }
    if (!url) return { ok: false, error: 'צריך כתובת שרת' };
    config.serverUrl = url;
    if (newKey) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'הצפנת Windows לא זמינה — לא ניתן לשמור את המפתח' };
      apiKey = String(newKey).trim();
      config.keyEnc = safeStorage.encryptString(apiKey).toString('base64');
    }
    saveConfig();
    // Test: /health needs no key, /status does.
    try {
      const h = await call('GET', '/health', undefined, { timeout: 8000 });
      // /health is the one route without a key, so 401/404 here means a wrong path in the URL.
      if (h.status === 401 || h.status === 404) return { ok: false, error: `הכתובת לא נכונה — צריך רק http://כתובת:3000 בלי שום דבר אחריה (השרת ענה ${h.status})` };
      if (!h.ok) return { ok: false, error: `השרת ענה ${h.status}` };
      const s = await call('GET', '/status', undefined, { timeout: 8000 });
      if (s.status === 401) return { ok: false, error: 'מפתח ה-API שגוי' };
      if (s.status === 503) return { ok: false, error: 'המפתח לא מוגדר בשרת (ALARM_API_KEY)' };
      if (!s.ok) return { ok: false, error: `השרת ענה ${s.status}` };
      return { ok: true, plc: !!h.data.connected };
    } catch (e) {
      return { ok: false, error: friendlyError(e) };
    }
  });

  ipcMain.handle('api', async (_e, { method = 'GET', path: p, body }) => {
    if (typeof p !== 'string' || !p.startsWith('/') || p.includes('..')) return { ok: false, status: 0, data: { error: 'bad path' } };
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) return { ok: false, status: 0, data: { error: 'bad method' } };
    try { return await call(method, p, body); }
    catch (e) { return { ok: false, status: 0, data: { error: friendlyError(e) } }; }
  });

  // Picks an image and registers it as a face of `name`.
  ipcMain.handle('faces:add', async (_e, { name }) => {
    const r = await dialog.showOpenDialog(win, {
      title: `תמונת פנים — ${name}`,
      filters: [{ name: 'תמונות', extensions: ['jpg', 'jpeg', 'png'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    const buf = await fsp.readFile(file);
    if (buf.length > 10 * 1024 * 1024) return { ok: false, data: { error: 'התמונה גדולה מ-10MB' } };
    const type = /\.png$/i.test(file) ? 'image/png' : 'image/jpeg';
    try {
      return await call('POST', `/cameras/faces/${encodeURIComponent(name)}`, buf, { headers: { 'Content-Type': type }, timeout: 90000 });
    } catch (e) { return { ok: false, data: { error: friendlyError(e) } }; }
  });

  // items: [{ eventId, fileName }]. One item → "save as"; several → pick a folder.
  ipcMain.handle('download:clips', async (_e, { items }) => {
    if (!Array.isArray(items) || !items.length) return { ok: false, error: 'לא נבחרו הקלטות' };
    for (const it of items) if (!/^[\w.-]{1,64}$/.test(String(it.eventId))) return { ok: false, error: 'bad id' };

    let targets;
    if (items.length === 1) {
      const r = await dialog.showSaveDialog(win, {
        title: 'שמירת הקלטה',
        defaultPath: path.join(config.saveDir || app.getPath('videos'), safeName(items[0].fileName)),
        filters: [{ name: 'וידאו MP4', extensions: ['mp4'] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      config.saveDir = path.dirname(r.filePath); saveConfig();
      targets = [r.filePath];
    } else {
      const r = await dialog.showOpenDialog(win, {
        title: `בחר תיקייה לשמירת ${items.length} הקלטות`,
        defaultPath: config.saveDir || app.getPath('videos'),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
      config.saveDir = r.filePaths[0]; saveConfig();
      const taken = new Set();
      targets = items.map((it) => uniquePath(config.saveDir, safeName(it.fileName), taken));
    }

    const failed = [];
    let saved = 0;
    for (let i = 0; i < items.length; i++) {
      progress({ done: i, total: items.length, bytes: 0, name: path.basename(targets[i]) });
      try {
        await downloadTo(`/cameras/events/${items[i].eventId}/clip`, targets[i],
          (bytes) => progress({ done: i, total: items.length, bytes, name: path.basename(targets[i]) }));
        saved++;
      } catch (e) {
        failed.push({ name: path.basename(targets[i]), error: friendlyError(e) });
      }
    }
    progress({ done: items.length, total: items.length, finished: true });
    return { ok: failed.length === 0, saved, failed, folder: path.dirname(targets[0]), file: items.length === 1 ? targets[0] : null };
  });

  // A stretch of recording by time (needs the /cameras/:id/export route on the server).
  ipcMain.handle('download:range', async (_e, { cameraId, start, end, fileName }) => {
    if (!/^[\w-]{1,64}$/.test(String(cameraId))) return { ok: false, error: 'bad camera' };
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return { ok: false, error: 'טווח שעות לא תקין' };
    const r = await dialog.showSaveDialog(win, {
      title: 'שמירת קטע',
      defaultPath: path.join(config.saveDir || app.getPath('videos'), safeName(fileName)),
      filters: [{ name: 'וידאו MP4', extensions: ['mp4'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    config.saveDir = path.dirname(r.filePath); saveConfig();
    progress({ done: 0, total: 1, bytes: 0, name: path.basename(r.filePath) });
    try {
      await downloadTo(`/cameras/${cameraId}/export?start=${start}&end=${end}`, r.filePath,
        (bytes) => progress({ done: 0, total: 1, bytes, name: path.basename(r.filePath) }));
      progress({ done: 1, total: 1, finished: true });
      return { ok: true, file: r.filePath };
    } catch (e) {
      progress({ done: 1, total: 1, finished: true });
      return { ok: false, error: friendlyError(e) };
    }
  });

  // Current full-resolution picture of a camera.
  ipcMain.handle('download:snapshot', async (_e, { cameraId, fileName }) => {
    if (!/^[\w-]{1,64}$/.test(String(cameraId))) return { ok: false, error: 'bad camera' };
    const r = await dialog.showSaveDialog(win, {
      title: 'שמירת תמונה',
      defaultPath: path.join(config.saveDir || app.getPath('pictures'), safeName(fileName)),
      filters: [{ name: 'תמונה JPG', extensions: ['jpg'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    config.saveDir = path.dirname(r.filePath); saveConfig();
    try {
      await downloadTo(`/cameras/${cameraId}/snapshot?h=1440`, r.filePath);
      return { ok: true, file: r.filePath };
    } catch (e) {
      return { ok: false, error: friendlyError(e) };
    }
  });

  ipcMain.handle('shell:show', (_e, p) => {
    if (typeof p === 'string' && fs.existsSync(p)) shell.showItemInFolder(p);
  });
}

// ─── Window ──────────────────────────────────────────────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'אזעקה סיני',
    backgroundColor: '#121212',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // The page is local; it never navigates or opens windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // F12 opens developer tools (for troubleshooting).
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(() => {
    loadConfig();

    // Media elements (<img>/<video>) to our server get the key in a header.
    session.defaultSession.webRequest.onBeforeSendHeaders(
      { urls: ['http://*/*', 'https://*/*'] },
      (details, cb) => {
        if (apiKey && base() && details.url.startsWith(base() + '/'))
          details.requestHeaders['X-API-Key'] = apiKey;
        cb({ requestHeaders: details.requestHeaders });
      },
    );
    // Only full screen (camera view); no camera / microphone / notifications etc.
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'fullscreen'));

    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
}
