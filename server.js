'use strict';

const express = require('express');
const ModbusRTU = require('modbus-serial');
const admin = require('firebase-admin');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cameras = require('./cameras');

const app = express();

// ─── Auth ─────────────────────────────────────────────────────────────────────
// Every route except /health needs the header  X-API-Key: <ALARM_API_KEY>.
// Without a valid key configured the HTTP API stays locked (503); Modbus polling
// and push notifications keep running.
const API_KEY = process.env.ALARM_API_KEY || '';
const API_KEY_MIN_LENGTH = 32;
const apiKeyConfigured = API_KEY.length >= API_KEY_MIN_LENGTH;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const apiKeyDigest = sha256(API_KEY);

function requireApiKey(req, res, next) {
  if (req.path === '/health') return next();
  if (!apiKeyConfigured)
    return res.status(503).json({ ok: false, error: 'server auth not configured' });
  // Compare fixed-length digests so the comparison is constant-time.
  const supplied = sha256(req.get('x-api-key') || '');
  if (!crypto.timingSafeEqual(supplied, apiKeyDigest))
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
}

app.use(requireApiKey);
app.use(express.json());

// ─── Config ───────────────────────────────────────────────────────────────────
const PLC_HOST            = '192.168.1.50';
const PLC_PORT            = 502;
const PLC_ID              = 1;
const PORT                = 3000;
const TOKENS_FILE         = path.join(__dirname, 'fcm-tokens.json');
const HISTORY_FILE        = path.join(__dirname, 'history.json');
const HISTORY_MAX         = 1000;
const SERVICE_ACCOUNT_FILE = path.join(__dirname, 'firebase-service-account.json');

// ─── Bypass map: sensor app-key → bypass coil (M50–M75) ──────────────────────
const BYPASS_MAP = {
  182: 50, 201: 51, 202: 52, 203: 53, 204: 54,
  205: 55, 206: 56, 207: 57, 208: 58, 209: 59,
  210: 60, 211: 61, 212: 62, 213: 63, 214: 64,
  215: 65, 216: 66, 217: 67, 218: 68, 219: 69,
  222: 75,
};

// ─── Real-time sensor coil map: app-key → actual PLC coil (M183 / M301-M322) ─
// PLC stores LDN %Ix.x → %Mxxx (1 = sensor OPEN/triggered, real-time, non-latching)
const SENSOR_COIL_MAP = {
  182: 183,                                                    // M183 = NOT I0.1 (entry door)
  201: 301, 202: 302, 203: 303, 204: 304, 205: 305,           // M301-M305
  206: 306, 207: 307, 208: 308, 209: 309, 210: 310,           // M306-M310
  211: 311, 212: 312, 213: 313, 214: 314, 215: 315,           // M311-M315
  216: 316, 217: 317, 218: 318, 219: 319, 222: 322,           // M316-M322
};

// ─── Sensor map: Modbus coil address → display name ───────────────────────────
const SENSOR_MAP = {
  182: 'דלת כניסה',
  201: 'חלון מטבח',
  202: 'דלת מטבח',
  203: 'ויטרינה סלון',
  204: 'הגנת צופר',
  205: 'חלון הורים מזרחי ימין',
  206: 'חלון הורים מזרחי שמאלי',
  207: 'חלון הורים צפוני חזית',
  208: 'סלון',
  209: 'פרגולה',
  210: 'חלון רחצה הורים',
  211: 'חדר הורים',
  212: 'ממ"ד',
  213: "רחבת חדרים קומה א'",
  214: "דלת מרפסת קומה א'",
  215: 'חדר נוף חלון מערבי',
  216: 'חדר נוף ויטרינה',
  217: 'חדר נוף חלון מזרחי',
  218: 'חלון חדר כביסה',
  219: "מרפסת קומה א'",
  222: 'חלון סלון',
};

// ─── Firebase init ────────────────────────────────────────────────────────────
let fcmEnabled = false;
if (fs.existsSync(SERVICE_ACCOUNT_FILE)) {
  try {
    const serviceAccount = require(SERVICE_ACCOUNT_FILE);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    fcmEnabled = true;
    console.log('Firebase initialized');
  } catch (e) {
    console.warn('Firebase init failed:', e.message);
  }
} else {
  console.warn('firebase-service-account.json not found — push notifications disabled');
}

// ─── FCM token persistence ────────────────────────────────────────────────────
function loadTokens() {
  try {
    if (fs.existsSync(TOKENS_FILE))
      return JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
  } catch (_) {}
  return [];
}

function saveTokens(tokens) {
  fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens), 'utf8');
}

let fcmTokens = loadTokens();

// ─── Event history (shown by the desktop app) ─────────────────────────────────
// Every push notification is also kept here, newest first, so clients other than
// the phone (which keeps its own list) can show what happened.
function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE))
      return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  } catch (e) {
    console.error('history.json unreadable, starting empty:', e.message);
  }
  return [];
}

let history = loadHistory();

function addHistory(type, title, body, extra = {}) {
  history.unshift({ ts: Date.now(), type, title, body, ...extra });
  if (history.length > HISTORY_MAX) history.length = HISTORY_MAX;
  try {
    const tmp = HISTORY_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(history), { mode: 0o600 });
    fs.renameSync(tmp, HISTORY_FILE);
  } catch (e) {
    console.error('history save failed:', e.message);
  }
}

// ─── Modbus client ────────────────────────────────────────────────────────────
const client = new ModbusRTU();
let connected = false;
let reconnecting = false;

// Prevents simultaneous poll + write on the same TCP connection
let modbusBusy = false;
async function withModbus(fn) {
  while (modbusBusy) await new Promise(r => setTimeout(r, 20));
  modbusBusy = true;
  try { return await fn(); } finally { modbusBusy = false; }
}

async function connectModbus() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    if (client.isOpen) client.close();
    await client.connectTCP(PLC_HOST, { port: PLC_PORT });
    client.setID(PLC_ID);
    connected = true;
    console.log('Modbus connected to', PLC_HOST);
  } catch (err) {
    connected = false;
    console.error('Modbus connect failed:', err.message, '— retry in 5s');
    setTimeout(connectModbus, 5000);
  } finally {
    reconnecting = false;
  }
}

client.on('close', () => {
  if (connected) {
    connected = false;
    cachedStatus = { ...cachedStatus, connected: false };
    console.warn('Modbus disconnected — reconnecting...');
    setTimeout(connectModbus, 2000);
  }
});

// ─── Generator status coils: M355-M363 (raw mirrors in PLC) + M352 (fault) ────
// M355=לחץ_שמן M356=חום_מנוע M357=סטרטר M358=דימום M359=מתח_רשת
// M360=מצב_מושבט M361=מצב_ידני M362=מצב_טיפול M363=מצב_אוטו
// M369=מערכת_פועלת_במצב_ידני, MW6=מונה ספירה במצב ידני
// M351 = run gate of the engine hour-meter timer %TM12: the meter only counts while
// it is on (%Q0.3 and not maintenance mode, after the %TM7 pre-start delay).
// M352 (fault) sits right after it, so both are read as one 2-coil block.
const ENGINE_COUNTING_COIL = 351;
const GENERATOR_COIL_BASE = 355;
const MANUAL_RUNNING_COIL = 369;
const MANUAL_COUNTER_REG  = 6;

// ─── Status cache & polling ───────────────────────────────────────────────────
let cachedStatus = { ok: false, connected: false, m175: 0, m19: 0, m20: 0, mw1: 0, sensors: {}, bypasses: {}, generator: {} };
let prevM175 = null;
let prevM19  = null;

async function readStatus() {
  const armed    = await client.readCoils(175, 1);
  // M19 = alarm, M20 = camera siren request (set by cameras.js) — adjacent, one read.
  const alarm    = await client.readCoils(19, 2);
  const timerReg = await client.readHoldingRegisters(1, 2);
  // Engine hour-meter: %C0 (0-9, resets every 6 min) mirrored to MW3,
  // pulses %C1 (full hours) mirrored to MW4
  const hourMeterReg = await client.readHoldingRegisters(3, 2);
  // Real-time sensor state: M183 (entry door) and M301-M322
  const entryDoor   = await client.readCoils(183, 1);
  const sensorBlock = await client.readCoils(301, 22);

  const sensors = {};
  for (const addr of Object.keys(SENSOR_MAP)) {
    const plcCoil = SENSOR_COIL_MAP[Number(addr)];
    if (plcCoil === 183) {
      sensors[addr] = entryDoor.data[0] ? 1 : 0;
    } else {
      sensors[addr] = sensorBlock.data[plcCoil - 301] ? 1 : 0;
    }
  }

  // Bypass coils M50–M75 (read 26 coils; M70–M74 unused)
  const bypassBlock = await client.readCoils(50, 26);
  const bypasses = {};
  for (const [sensorAddr, bypassCoil] of Object.entries(BYPASS_MAP)) {
    bypasses[sensorAddr] = bypassBlock.data[bypassCoil - 50] ? 1 : 0;
  }

  // Generator mode/status coils M355-M363, plus M351 (hour-meter run gate) and
  // M352 (fault), which are adjacent and read in a single request
  const generatorBlock = await client.readCoils(GENERATOR_COIL_BASE, 9);
  const engineBlock = await client.readCoils(ENGINE_COUNTING_COIL, 2);
  // M369 = system running in manual mode; MW6 = manual-mode counter
  const manualRunningCoil = await client.readCoils(MANUAL_RUNNING_COIL, 1);
  const manualCounterReg  = await client.readHoldingRegisters(MANUAL_COUNTER_REG, 1);
  const [
    oilPressure, engineTemp, , , mains,
    disabled, manual, maintenance, automatic,
  ] = generatorBlock.data;
  const generator = {
    disabled,
    manual,
    maintenance,
    automatic,
    mains,
    oilPressure,
    engineTemp,
    fault: !!engineBlock.data[1],
    engineCounting: !!engineBlock.data[0],
    manualRunning: !!manualRunningCoil.data[0],
    manualCounter: manualCounterReg.data[0],
    engineHoursTenths: hourMeterReg.data[0],
    engineHoursWhole:  hourMeterReg.data[1],
  };

  return {
    ok: true,
    connected: true,
    m175: armed.data[0] ? 1 : 0,
    m19:  alarm.data[0] ? 1 : 0,
    m20:  alarm.data[1] ? 1 : 0,
    mw1:  timerReg.data[0],
    mw2:  timerReg.data[1],
    sensors,
    bypasses,
    generator,
  };
}

async function pollOnce() {
  if (!connected) return;
  try {
    const status = await withModbus(() => readStatus());
    const prev = cachedStatus.connected ? cachedStatus : null;
    await detectChanges(status);
    cachedStatus = status;
    await cameras.onStatus(status, prev);
  } catch (err) {
    console.error('Poll error:', err.message);
    connected = false;
    cachedStatus = { ...cachedStatus, connected: false };
    setTimeout(connectModbus, 2000);
  }
}

function startPolling() {
  setInterval(pollOnce, 1000);
}

// ─── Push notifications ───────────────────────────────────────────────────────
async function detectChanges(status) {
  // If the cameras just raised the siren, they already sent their own push.
  if (prevM19 === 0 && status.m19 === 1 && !cameras.recentlyRaisedSiren())
    await sendPush('אזעקה!', 'פריצה — מערכת האזעקה הופעלה!', 'alarm');

  if (prevM175 === 0 && status.m175 === 1)
    await sendPush('מערכת דרוכה', 'המערכת נדרכה בהצלחה', 'arm');

  if (prevM175 === 1 && status.m175 === 0)
    await sendPush('מערכת מנוטרלת', 'המערכת נוטרלה', 'disarm');

  prevM175 = status.m175;
  prevM19  = status.m19;
}

// `extra` = additional string fields for the app (e.g. eventId / cameraId for camera alerts).
async function sendPush(title, body, type, extra = {}) {
  addHistory(type, title, body, extra);
  if (!fcmEnabled || fcmTokens.length === 0) return;
  const invalidTokens = [];
  for (const token of [...fcmTokens]) {
    try {
      await admin.messaging().send({
        token,
        data: { ...extra, title, body, type },
        android: { priority: 'high' },
      });
    } catch (err) {
      console.error('FCM error [%s]:', token.slice(-8), err.message);
      if (err.code === 'messaging/registration-token-not-registered')
        invalidTokens.push(token);
    }
  }
  if (invalidTokens.length > 0) {
    fcmTokens = fcmTokens.filter(t => !invalidTokens.includes(t));
    saveTokens(fcmTokens);
  }
}

// ─── Modbus pulse (300 ms ON → OFF) ──────────────────────────────────────────
async function pulse(coil) {
  await withModbus(async () => {
    await client.writeCoil(coil, true);
    await new Promise(r => setTimeout(r, 300));
    await client.writeCoil(coil, false);
  });
}

// ─── HTTP routes ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ ok: true, connected });
});

app.get('/status', (_req, res) => {
  res.json(cachedStatus);
});

// POST /arm  { zone: 9 | 10 | 11 | 12 }
app.post('/arm', async (req, res) => {
  const zone = Number(req.body?.zone);
  if (![9, 10, 11, 12].includes(zone))
    return res.status(400).json({ ok: false, error: 'zone must be 9/10/11/12' });
  if (!connected)
    return res.status(503).json({ ok: false, error: 'PLC not connected' });
  try {
    await pulse(zone);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /disarm  — pulse M13
app.post('/disarm', async (_req, res) => {
  if (!connected)
    return res.status(503).json({ ok: false, error: 'PLC not connected' });
  try {
    await pulse(13);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /write-coil  { coil: 50, value: true }
app.post('/write-coil', async (req, res) => {
  const coil  = Number(req.body?.coil);
  const value = Boolean(req.body?.value);
  const validBypassCoils = new Set(Object.values(BYPASS_MAP));
  if (!validBypassCoils.has(coil))
    return res.status(400).json({ ok: false, error: 'coil not in allowed bypass range' });
  if (!connected)
    return res.status(503).json({ ok: false, error: 'PLC not connected' });
  try {
    await withModbus(() => client.writeCoil(coil, value));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// POST /register-token  { token: "..." }
app.post('/register-token', (req, res) => {
  const { token } = req.body ?? {};
  if (!token)
    return res.status(400).json({ ok: false, error: 'Missing token' });
  if (!fcmTokens.includes(token)) {
    fcmTokens.push(token);
    saveTokens(fcmTokens);
  }
  res.json({ ok: true });
});

// GET /history?limit=200  — newest first
app.get('/history', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), HISTORY_MAX);
  res.json({ ok: true, events: history.slice(0, limit) });
});

// DELETE /history  — clears the server-side list (the phone keeps its own)
app.delete('/history', (_req, res) => {
  history = [];
  try { fs.rmSync(HISTORY_FILE, { force: true }); } catch (_) {}
  res.json({ ok: true });
});

// ─── Cameras (/cameras/*) ─────────────────────────────────────────────────────
cameras.setup(app, {
  sendPush,
  addHistory,
  getStatus: () => cachedStatus,
  writeCoil: async (coil, value) => {
    if (!connected) throw new Error('PLC not connected');
    await withModbus(() => client.writeCoil(coil, value));
  },
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Alarm server listening on port ${PORT}`);
  if (!apiKeyConfigured)
    console.error(`ALARM_API_KEY is missing or shorter than ${API_KEY_MIN_LENGTH} chars — HTTP API is locked (503)`);
  connectModbus().then(startPolling);
});
