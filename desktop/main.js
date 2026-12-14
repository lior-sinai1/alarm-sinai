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

const crypto = require('crypto');

const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');

// config.auth = { user, salt, check } once a login is set up. Then config.keyEnc is
// DPAPI( AES-GCM(apiKey, scrypt(password)) ) and keyV = 2: the key is only usable after
// logging in. Before that (keyV missing) keyEnc is plain DPAPI(apiKey) from older versions.
let config = { serverUrl: '', keyEnc: '', saveDir: '' };
let apiKey = '';
let legacyKey = '';      // key from a version without login, re-wrapped at setup
let derivedKey = null;   // from the password, kept only while unlocked
let unlocked = false;
let win = null;

// ─── Config ──────────────────────────────────────────────────────────────────
function loadConfig() {
  try {
    config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) };
  } catch (_) { /* first run */ }
  apiKey = '';
  if (config.keyEnc && !config.auth && config.keyV !== 2 && safeStorage.isEncryptionAvailable()) {
    try { legacyKey = safeStorage.decryptString(Buffer.from(config.keyEnc, 'base64')); }
    catch (e) { console.error('stored key unreadable:', e.message); }
  }
}

// ─── Login (username + password) ─────────────────────────────────────────────
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const derive = (password, salt) => new Promise((resolve, reject) =>
  crypto.scrypt(String(password), Buffer.from(salt, 'base64'), 32, SCRYPT, (e, k) => (e ? reject(e) : resolve(k))));

function seal(key, text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function unseal(key, blob) {            // throws when the key (password) is wrong
  const b = Buffer.from(blob, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// Stores the API key under the current login (and DPAPI on top).
function storeKey(key) {
  config.keyEnc = safeStorage.encryptString(seal(derivedKey, key)).toString('base64');
  config.keyV = 2;
}

const normUser = (u) => String(u || '').trim().toLowerCase();
let failures = 0, lockedUntil = 0;

async function setCredentials(user, password) {
  user = String(user || '').trim();
  if (!user || user.length > 40) return { ok: false, error: 'שם משתמש: 1-40 תווים' };
  if (String(password || '').length < 6) return { ok: false, error: 'סיסמה: לפחות 6 תווים' };
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'הצפנת Windows לא זמינה' };
  const salt = crypto.randomBytes(16).toString('base64');
  derivedKey = await derive(password, salt);
  config.auth = { user, salt, check: seal(derivedKey, 'alarm-sinai') };
  const key = apiKey || legacyKey;
  if (key) storeKey(key); else { config.keyEnc = ''; delete config.keyV; }
  apiKey = key; legacyKey = '';
  unlocked = true;
  saveConfig();
  return { ok: true };
}

async function checkPassword(user, password) {
  const a = config.auth;
  if (!a) return false;
  try {
    const k = await derive(password, a.salt);
    if (unseal(k, a.check) !== 'alarm-sinai' || normUser(user) !== normUser(a.user)) return false;
    return k;
  } catch { return false; }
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
  // Everything except the login calls needs an unlocked app.
  const OPEN = new Set(['auth:state', 'auth:setup', 'auth:login', 'auth:reset']);
  const LOCKED = { ok: false, status: 401, locked: true, error: 'נעול — צריך להתחבר', data: { error: 'נעול — צריך להתחבר' } };
  const handle = (ch, fn) => ipcMain.handle(ch, (e, ...a) => (OPEN.has(ch) || unlocked ? fn(e, ...a) : LOCKED));

  handle('auth:state', () => ({ authSet: !!config.auth, unlocked, version: app.getVersion() }));

  // First time (or after a reset): create the login. Keeps an existing API key.
  handle('auth:setup', async (_e, { user, password }) => {
    if (config.auth) return { ok: false, error: 'כבר הוגדר משתמש' };
    return setCredentials(user, password);
  });

  handle('auth:login', async (_e, { user, password }) => {
    if (!config.auth) return { ok: false, error: 'לא הוגדר משתמש' };
    if (Date.now() < lockedUntil) return { ok: false, error: `יותר מדי ניסיונות — נסה שוב בעוד ${Math.ceil((lockedUntil - Date.now()) / 1000)} שניות` };
    const k = await checkPassword(user, password);
    if (!k) {
      failures++;
      if (failures >= 5) { lockedUntil = Date.now() + 30000 * 2 ** Math.min(failures - 5, 5); }
      return { ok: false, error: 'שם משתמש או סיסמה שגויים' };
    }
    failures = 0;
    derivedKey = k;
    apiKey = '';
    if (config.keyEnc && config.keyV === 2) {
      try { apiKey = unseal(k, safeStorage.decryptString(Buffer.from(config.keyEnc, 'base64'))); }
      catch (e) { console.error('stored key unreadable:', e.message); }
    }
    unlocked = true;
    return { ok: true };
  });

  handle('auth:logout', () => { apiKey = ''; derivedKey = null; unlocked = false; return { ok: true }; });

  // Forgotten password: removes the login and the stored API key (it can't be read without it).
  handle('auth:reset', () => {
    delete config.auth; delete config.keyV;
    config.keyEnc = '';
    apiKey = ''; legacyKey = ''; derivedKey = null; unlocked = false;
    saveConfig();
    return { ok: true };
  });

  handle('auth:change', async (_e, { oldPassword, user, password }) => {
    if (!await checkPassword(config.auth?.user, oldPassword)) return { ok: false, error: 'הסיסמה הנוכחית שגויה' };
    delete config.auth;
    return setCredentials(user, password);
  });

  handle('config:get', () => ({
    serverUrl: config.serverUrl,
    hasKey: !!apiKey,
    user: config.auth?.user || '',
    encryption: safeStorage.isEncryptionAvailable(),
    version: app.getVersion(),
  }));

  handle('config:set', async (_e, { serverUrl, apiKey: newKey }) => {
    let url;
    try { url = normalizeUrl(serverUrl); } catch { return { ok: false, error: 'כתובת לא תקינה' }; }
    if (!url) return { ok: false, error: 'צריך כתובת שרת' };
    config.serverUrl = url;
    if (newKey) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'הצפנת Windows לא זמינה — לא ניתן לשמור את המפתח' };
      apiKey = String(newKey).trim();
      storeKey(apiKey);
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

  handle('api', async (_e, { method = 'GET', path: p, body }) => {
    if (typeof p !== 'string' || !p.startsWith('/') || p.includes('..')) return { ok: false, status: 0, data: { error: 'bad path' } };
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) return { ok: false, status: 0, data: { error: 'bad method' } };
    try { return await call(method, p, body); }
    catch (e) { return { ok: false, status: 0, data: { error: friendlyError(e) } }; }
  });

  // Picks an image and registers it as a face of `name`.
  handle('faces:add', async (_e, { name }) => {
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
  handle('download:clips', async (_e, { items }) => {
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
  handle('download:range', async (_e, { cameraId, start, end, fileName }) => {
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
  handle('download:snapshot', async (_e, { cameraId, fileName }) => {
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

  handle('shell:show', (_e, p) => {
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
