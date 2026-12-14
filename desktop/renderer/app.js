'use strict';

// Alarm Sinai desktop — window logic. Mirrors the Android app's screens.
// All JSON calls go through window.alarm.api (main process adds the key);
// <img>/<video> load straight from the server (main process adds the key header).

const $ = (id) => document.getElementById(id);

// ─── Constants (same as the app / server.js) ─────────────────────────────────
const SENSOR_NAMES = {
  182: 'דלת כניסה', 201: 'חלון מטבח', 202: 'דלת מטבח', 203: 'ויטרינה סלון', 204: 'הגנת צופר',
  205: 'חלון הורים מזרחי ימין', 206: 'חלון הורים מזרחי שמאלי', 207: 'חלון הורים צפוני חזית',
  208: 'סלון', 209: 'פרגולה', 210: 'חלון רחצה הורים', 211: 'חדר הורים', 212: 'ממ"ד',
  213: "רחבת חדרים קומה א'", 214: "דלת מרפסת קומה א'", 215: 'חדר נוף חלון מערבי',
  216: 'חדר נוף ויטרינה', 217: 'חדר נוף חלון מזרחי', 218: 'חלון חדר כביסה',
  219: "מרפסת קומה א'", 222: 'חלון סלון',
};
const SENSOR_BYPASS_MAP = {
  182: 50, 201: 51, 202: 52, 203: 53, 204: 54, 205: 55, 206: 56, 207: 57, 208: 58, 209: 59,
  210: 60, 211: 61, 212: 62, 213: 63, 214: 64, 215: 65, 216: 66, 217: 67, 218: 68, 219: 69, 222: 75,
};
const ZONES = [[9, 'היקפית'], [10, 'נפח'], [11, "קומה א'"], [12, 'מלעה']];
const LABELS = { person: 'אדם', car: 'רכב', dog: 'כלב', cat: 'חתול' };
const DAY_NAMES = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'];
const EXPORT_MAX_SEC = 2 * 3600;

// ─── Small helpers ───────────────────────────────────────────────────────────
// h('div', { class: 'x', onclick: fn, style: { width: '1px' } }, child, 'text', ...)
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const pad = (n) => String(n).padStart(2, '0');
const fmtDateTime = (ms) => { const d = new Date(ms); return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const fmtTime = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fileStamp = (ms) => { const d = new Date(ms); return `${isoDate(d)}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`; };
const fmtBytes = (b) => b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`;

let toastTimer = null;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), kind === 'error' ? 6000 : 3500);
}

class ApiError extends Error {
  constructor(msg, status, data) { super(msg); this.status = status; this.data = data; }
}
async function api(method, path, body) {
  const r = await window.alarm.api(method, path, body);
  if (!r.ok) throw new ApiError(r.data?.error || `HTTP ${r.status}`, r.status, r.data);
  return r.data;
}

function modal(content, { wide = false, onClose } = {}) {
  const box = h('div', { class: 'modal' + (wide ? ' wide' : '') }, content);
  const back = h('div', { class: 'modal-back' }, box);
  const close = () => { back.remove(); document.removeEventListener('keydown', esc); onClose?.(); };
  const esc = (e) => { if (e.key === 'Escape') close(); };
  back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
  document.addEventListener('keydown', esc);
  $('modal-root').append(back);
  return { close, box };
}

function confirmBox(title, text, okLabel = 'אישור') {
  return new Promise((resolve) => {
    let result = false;
    const m = modal([
      h('h2', { text: title }),
      text && h('p', { text }),
      h('div', { class: 'actions' },
        h('button', { class: 'btn danger', text: okLabel, onclick: () => { result = true; m.close(); } }),
        h('button', { class: 'btn', text: 'ביטול', onclick: () => m.close() })),
    ], { onClose: () => resolve(result) });
  });
}

function switchEl(checked, onchange, disabled = false) {
  const input = h('input', { type: 'checkbox', checked, disabled, onchange: () => onchange(input.checked) });
  return h('label', { class: 'switch' }, input, h('span'));
}

// ─── State ───────────────────────────────────────────────────────────────────
const S = {
  cfg: null,
  status: null,
  connError: null,
  view: 'control',
  bypassHoldUntil: 0,
  disabled: new Set(),
  prevMw1: null, prevMw2: null, mw1Running: false, mw2Running: false,
  zoneBusy: false,
  cams: null,          // GET /cameras/ overview
  camSub: 'live',
  faces: [],
};
const base = () => S.cfg?.serverUrl || '';

// ─── Navigation ──────────────────────────────────────────────────────────────
function showView(v) {
  S.view = v;
  for (const b of document.querySelectorAll('#nav button')) b.classList.toggle('active', b.dataset.view === v);
  for (const s of document.querySelectorAll('.view')) s.classList.toggle('active', s.id === 'view-' + v);
  if (v !== 'cameras') stopLive();
  if (v === 'cameras') enterCameras();
  if (v === 'history') loadHistory();
  if (v === 'sensors') renderSensors();
  if (v === 'generator') renderGenerator();
}
for (const b of document.querySelectorAll('#nav button')) b.addEventListener('click', () => showView(b.dataset.view));

// ─── Status polling ──────────────────────────────────────────────────────────
async function pollLoop() {
  for (;;) {
    let delay = 1000;
    if (S.cfg?.serverUrl && S.cfg?.hasKey) {
      try {
        const s = await api('GET', '/status');
        S.status = s;
        S.connError = null;
        detectChanges(s);
      } catch (e) {
        S.connError = e.status ? `HTTP ${e.status}: ${e.message}` : e.message;
        delay = 3000;
      }
    } else {
      S.connError = 'לא הוגדר חיבור — עבור ללשונית "הגדרות"';
      delay = 1500;
    }
    renderConn();
    if (S.view === 'control') renderControl();
    if (S.view === 'sensors') renderSensors();
    if (S.view === 'generator') renderGenerator();
    await new Promise((r) => setTimeout(r, delay));
  }
}

// Same countdown detection as the app: a timer "runs" while the PLC value drops.
function detectChanges(s) {
  if (s.m175 === 0) { S.mw1Running = false; S.mw2Running = false; }
  else {
    if (s.mw1 === 0) S.mw1Running = false; else if (S.prevMw1 !== null && s.mw1 < S.prevMw1) S.mw1Running = true;
    if (s.mw2 === 0) S.mw2Running = false; else if (S.prevMw2 !== null && s.mw2 < S.prevMw2) S.mw2Running = true;
  }
  S.prevMw1 = s.mw1; S.prevMw2 = s.mw2;
  if (Date.now() > S.bypassHoldUntil)
    S.disabled = new Set(Object.entries(s.bypasses || {}).filter(([, v]) => v === 1).map(([k]) => k));
}

function renderConn() {
  const ok = !S.connError && S.status?.connected;
  const dot = $('conn-dot');
  dot.className = 'dot' + (ok ? ' ok' : (!S.connError && S.status ? ' warn' : ''));
  $('conn-text').textContent = ok ? 'מחובר' : (S.connError ? 'אין חיבור' : 'השרת לא מחובר לבקר (PLC)');
  $('conn-detail').textContent = S.connError || '';
  $('conn-detail').title = S.connError || '';
}

// ─── Control ─────────────────────────────────────────────────────────────────
const zoneButtons = ZONES.map(([zone, label]) => {
  const b = h('button', { class: 'zone-btn', text: label, onclick: () => zoneClick(zone) });
  $('zones').append(b);
  return b;
});

async function zoneClick(zone) {
  const s = S.status;
  if (!s || S.connError) return toast('אין חיבור לשרת', 'error');
  const disarm = s.m175 === 1 || s.m19 === 1;
  S.zoneBusy = true; renderControl();
  try {
    if (disarm) await api('POST', '/disarm');
    else await api('POST', '/arm', { zone });
  } catch (e) {
    toast('שגיאה: ' + e.message, 'error');
  } finally {
    S.zoneBusy = false; renderControl();
  }
}

$('siren-stop').addEventListener('click', async () => {
  try { await api('POST', '/cameras/siren/stop'); toast('הסירנה כובתה', 'ok'); }
  catch (e) { toast('שגיאה: ' + e.message, 'error'); }
});

function renderControl() {
  const s = S.connError ? null : S.status;
  const alarm = s?.m19 === 1, armed = s?.m175 === 1;
  const breached = s ? Object.entries(s.sensors || {}).filter(([k, v]) => v === 1 && !S.disabled.has(k)).map(([k]) => SENSOR_NAMES[k]).filter(Boolean) : [];
  const bypassed = [...S.disabled].map((k) => SENSOR_NAMES[k]).filter(Boolean);
  const counting = S.mw1Running && s?.mw1 > 0;

  let text, color;
  if (!s) [text, color] = ['מתחבר...', 'c-gray'];
  else if (alarm) [text, color] = ['אזעקה!', 'c-red'];
  else if (counting) [text, color] = [String(s.mw1), 'c-green'];
  else if (armed) [text, color] = ['מערכת דרוכה', 'c-green'];
  else if (breached.length) [text, color] = [breached.join('\n'), 'c-orange'];
  else [text, color] = ['המערכת מוכנה', 'c-gray'];

  const st = $('status-text');
  st.textContent = text;
  st.className = `status-text ${color}${counting ? ' big' : ''}`;
  $('status-card').classList.toggle('blink', alarm);

  const br = $('status-breached');
  br.textContent = breached.join(' · ');
  br.classList.toggle('hidden', !(alarm && breached.length));

  const bp = $('status-bypassed');
  bp.replaceChildren(...bypassed.map((n) => h('div', { text: '⛔ ' + n })));
  bp.classList.toggle('hidden', !bypassed.length);

  $('timer2').classList.toggle('hidden', !(S.mw2Running && s?.mw2 > 0));
  $('timer2-value').textContent = s?.mw2 ?? '';
  $('siren-card').classList.toggle('hidden', s?.m20 !== 1);

  $('zone-hint').textContent = armed || alarm ? 'לחץ לנטרול' : 'בחר מעגל לדריכה';
  $('zones').classList.toggle('blink', alarm);
  zoneButtons.forEach((b, i) => {
    b.textContent = armed || alarm ? 'נטרל' : ZONES[i][1];
    b.className = 'zone-btn' + (alarm ? ' alarm' : armed ? ' armed' : '');
    b.disabled = S.zoneBusy || !s;
  });
}

// ─── Sensors ─────────────────────────────────────────────────────────────────
const sensorRows = {};
for (const [addr, name] of Object.entries(SENSOR_NAMES)) {
  const coil = SENSOR_BYPASS_MAP[addr];
  const state = h('span', { class: 'state', text: '—' });
  const sw = switchEl(true, (on) => toggleSensor(addr, on), !coil);
  const row = h('div', { class: 'sensor-row' },
    h('div', { class: 'name' }, h('div', { text: name }), h('div', { class: 'muted small', text: coil ? `M${coil}` : 'ללא ביטול' })),
    state, sw);
  sensorRows[addr] = { row, state, input: sw.querySelector('input') };
  $('sensor-list').append(row);
}

async function toggleSensor(addr, enabled) {
  const coil = SENSOR_BYPASS_MAP[addr];
  if (!coil) return;
  // Optimistic, and hold off syncing from the PLC until the server has re-polled.
  if (enabled) S.disabled.delete(addr); else S.disabled.add(addr);
  S.bypassHoldUntil = Date.now() + 60000;
  renderSensors();
  try {
    await api('POST', '/write-coil', { coil, value: !enabled });
    S.bypassHoldUntil = Date.now() + 3000;
  } catch (e) {
    if (enabled) S.disabled.add(addr); else S.disabled.delete(addr);
    S.bypassHoldUntil = 0;
    toast('שגיאה: ' + e.message, 'error');
    renderSensors();
  }
}

function renderSensors() {
  const s = S.connError ? null : S.status;
  for (const [addr, r] of Object.entries(sensorRows)) {
    const on = !S.disabled.has(addr);
    r.row.classList.toggle('off', !on);
    if (r.input.checked !== on) r.input.checked = on;
    r.input.disabled = !SENSOR_BYPASS_MAP[addr] || !s;
    const open = s?.sensors?.[addr] === 1;
    r.state.textContent = !s ? '—' : open ? 'פתוח' : 'סגור';
    r.state.className = 'state' + (open ? ' open' : '');
  }
}

// ─── Generator ───────────────────────────────────────────────────────────────
function renderGenerator() {
  const s = S.connError ? null : S.status;
  const g = s?.connected ? s.generator : null;
  let a, b = '', c;
  if (!g || !Object.keys(g).length) [a, c] = ['מתחבר...', 'c-gray'];
  else if (g.oilPressure) [a, c] = ['לחץ שמן נמוך', 'c-red'];
  else if (g.engineTemp) [a, c] = ['חום מנוע', 'c-red'];
  else if (g.disabled) [a, c] = ['מושבט', 'c-gray'];
  else if (g.maintenance) [a, c] = ['טיפול', 'c-blue'];
  else if (g.manual && g.manualRunning) [a, c] = ['מערכת פועלת במצב ידני', 'c-red'];
  else if (g.manual && g.manualCounter > 0) [a, b, c] = ['מצב ידני', String(g.manualCounter), 'c-red'];
  else if (g.manual) [a, c] = ['מצב ידני', 'c-red'];
  else if (g.automatic && g.mains) [a, b, c] = ['מתח רשת', 'מערכת בהמתנה', 'c-green'];
  else if (g.automatic && !g.mains) [a, b, c] = ['רשת מנותקת', 'גנרטור חירום', 'c-red'];
  else [a, c] = ['לא ידוע', 'c-gray'];
  $('gen-status').textContent = a;
  $('gen-status').className = 'gen-status ' + c;
  $('gen-status2').textContent = b;
  $('gen-status2').className = 'gen-status2 ' + c;
  $('gen-hours').textContent = `${g?.engineHoursWhole ?? 0}.${g?.engineHoursTenths ?? 0}`;
  $('gen-hours').parentElement.classList.toggle('counting', !!g?.engineCounting);
  $('gen-oil').classList.toggle('bad', !!g?.oilPressure);
  $('gen-temp').classList.toggle('bad', !!g?.engineTemp);
  const mode = !g ? null : g.disabled ? 'disabled' : g.automatic ? 'automatic' : g.manual ? 'manual' : g.maintenance ? 'maintenance' : null;
  for (const sp of document.querySelectorAll('#gen-modes span')) sp.classList.toggle('on', sp.dataset.mode === mode);
}

// ─── History ─────────────────────────────────────────────────────────────────
const HIST_ICONS = { alarm: '🚨', arm: '🔒', disarm: '🔓', intruder: '📷' };

async function loadHistory() {
  const list = $('hist-list');
  list.replaceChildren(h('p', { class: 'muted', text: 'טוען...' }));
  try {
    const d = await api('GET', '/history?limit=500');
    if (!d.events.length) return list.replaceChildren(h('p', { class: 'muted', text: 'אין אירועים עדיין.' }));
    list.replaceChildren(...d.events.map((e) => h('div', { class: 'hist-row' },
      h('span', { class: 'icon', text: HIST_ICONS[e.type] || '•' }),
      h('div', { class: 'body' },
        h('div', { class: 'title', text: e.title }),
        h('div', { class: 'muted', text: e.body }),
        e.eventId && h('button', { class: 'btn small', style: { marginTop: '6px' }, text: 'צפייה בהקלטה', onclick: () => openClip({ id: e.eventId, cameraId: e.cameraId, cameraName: e.cameraName || '', startTime: e.ts / 1000 - 10, endTime: null, label: 'person' }) })),
      h('span', { class: 'time', text: fmtDateTime(e.ts) }))));
  } catch (e) {
    list.replaceChildren(h('p', { class: 'c-orange', text: e.status === 404
      ? 'השרת עוד לא מעודכן לגרסה ששומרת היסטוריה (צריך git pull והפעלה מחדש של השרת).'
      : 'שגיאה: ' + e.message }));
  }
}
$('hist-refresh').addEventListener('click', loadHistory);
$('hist-clear').addEventListener('click', async () => {
  if (!await confirmBox('לנקות את ההיסטוריה?', 'הרשימה בשרת תימחק. הרשימה בטלפון לא משתנה.', 'ניקוי')) return;
  try { await api('DELETE', '/history'); loadHistory(); } catch (e) { toast('שגיאה: ' + e.message, 'error'); }
});

// ─── Settings (connection) ───────────────────────────────────────────────────
function renderSettings() {
  $('cfg-url').value = S.cfg.serverUrl || '';
  $('cfg-key').value = '';
  $('cfg-key').placeholder = S.cfg.hasKey ? 'שמור — השאר ריק כדי לא לשנות' : 'הדבק את ALARM_API_KEY';
  $('cfg-key-note').textContent = S.cfg.encryption ? '' : '⚠ הצפנת Windows לא זמינה — לא ניתן לשמור מפתח.';
  $('app-version').textContent = 'גרסה ' + S.cfg.version;
  $('acct-user').textContent = S.cfg.user || '';
}
$('cfg-save').addEventListener('click', async () => {
  const btn = $('cfg-save'), out = $('cfg-result');
  btn.disabled = true; out.textContent = 'בודק...'; out.className = 'small muted';
  const r = await window.alarm.setConfig($('cfg-url').value, $('cfg-key').value);
  S.cfg = await window.alarm.getConfig();
  renderSettings();
  btn.disabled = false;
  if (r.ok) {
    out.textContent = r.plc ? '✔ מחובר לשרת ולבקר' : '✔ מחובר לשרת (הבקר לא מחובר כרגע)';
    out.className = 'small c-green';
    S.cams = null;
  } else {
    out.textContent = '✖ ' + r.error;
    out.className = 'small c-red';
  }
});

// ─── Cameras ─────────────────────────────────────────────────────────────────
for (const b of document.querySelectorAll('#cam-subnav button')) b.addEventListener('click', () => showCamSub(b.dataset.sub));

function showCamSub(sub) {
  S.camSub = sub;
  for (const b of document.querySelectorAll('#cam-subnav button')) b.classList.toggle('active', b.dataset.sub === sub);
  for (const d of document.querySelectorAll('#view-cameras .sub')) d.classList.toggle('active', d.id === 'cam-' + sub);
  if (sub !== 'live') stopLive();
  renderCamSub();
}

let camTimer = null;
async function enterCameras() {
  await loadCams();
  renderCamSub();
  clearInterval(camTimer);
  camTimer = setInterval(() => { if (S.view === 'cameras') loadCams(true); else clearInterval(camTimer); }, 10000);
}

async function loadCams(quiet = false) {
  try {
    const prevIds = JSON.stringify((S.cams?.cameras || []).map((c) => [c.id, c.rotation, c.tilt]));
    S.cams = await api('GET', '/cameras/');
    renderCamState();
    const ids = JSON.stringify(S.cams.cameras.map((c) => [c.id, c.rotation, c.tilt]));
    if (quiet && ids !== prevIds && S.camSub === 'live') renderCamSub();
  } catch (e) {
    if (!quiet) {
      S.cams = null;
      $('cam-' + S.camSub).replaceChildren(h('p', { class: 'c-orange', text: 'לא ניתן לטעון את המצלמות: ' + e.message }));
    }
    $('cam-state').textContent = '';
  }
}

function renderCamState() {
  const c = S.cams;
  if (!c) return;
  const parts = [
    c.frigateOk ? `Frigate ${c.frigateVersion || ''}` : '⚠ Frigate לא זמין',
    c.detectionActive ? 'זיהוי: פעיל' : 'זיהוי: כבוי',
  ];
  if (c.sirenOn) parts.push('🚨 סירנה דולקת');
  $('cam-state').textContent = parts.join(' · ');
}

function renderCamSub() {
  if (!S.cams) return;
  ({ live: renderLive, recordings: renderRecordings, range: renderRange, camsettings: renderCamSettings })[S.camSub]();
}

// Rotates a camera picture to fill its box. For 90°/270° the element gets the box's
// height as width (and the other way round) before turning, so the turned picture
// uses the whole box instead of a fixed shrink. Re-fits when the box resizes.
function fitRotated(box, el, cam) {
  const rot = cam.rotation || 0, deg = rot + (cam.tilt || 0);
  const fit = () => {
    const W = box.clientWidth, H = box.clientHeight;
    if (!W || !H) return;
    const side = rot === 90 || rot === 270;
    el.style.width = (side ? H : W) + 'px';
    el.style.height = (side ? W : H) + 'px';
    el.style.transform = `translate(-50%, -50%) rotate(${deg}deg)`;
  };
  box._ro?.disconnect();
  box._ro = new ResizeObserver(fit);
  box._ro.observe(box);
  fit();
}

// A <video> for the live fMP4 stream; falls back to refreshing snapshots.
function liveMedia(cam, quality) {
  const box = h('div', { class: 'media-box' });
  const fallback = () => {
    if (box._stopped || box._fell) return;
    box._fell = true;
    clearTimeout(box._starter);
    video.pause(); video.removeAttribute('src'); video.load();
    const img = h('img', { alt: cam.name });
    fitRotated(box, img, cam);
    const tick = () => { img.src = `${base()}/cameras/${cam.id}/snapshot?h=${quality === 'sub' ? 480 : 1080}&t=${Date.now()}`; };
    tick();
    box._timer = setInterval(tick, 1500);
    box.replaceChildren(img);
  };
  const video = h('video', { autoplay: true, muted: true, playsInline: true });
  fitRotated(box, video, cam);
  video.muted = true;
  video.addEventListener('error', fallback, { once: true });
  // A stream that never starts (codec not supported) → snapshots.
  box._starter = setTimeout(() => { if (video.readyState < 2) fallback(); }, 12000);
  video.src = `${base()}/cameras/${cam.id}/live${quality === 'sub' ? '?quality=sub' : ''}`;
  box.append(video);
  return box;
}

function stopMedia(root) {
  for (const el of [root, ...root.querySelectorAll('.media-box')]) {
    el._stopped = true;
    clearInterval(el._timer); clearTimeout(el._starter); el._ro?.disconnect();
  }
  for (const v of root.querySelectorAll('video')) { v.pause(); v.removeAttribute('src'); v.load(); }
}

function stopLive() { stopMedia($('cam-live')); $('cam-live').replaceChildren(); }

function renderLive() {
  const root = $('cam-live');
  stopMedia(root);
  if (!S.cams.cameras.length) return root.replaceChildren(h('p', { class: 'muted', text: 'עדיין לא הוגדרו מצלמות — הוסף ב"הגדרות מצלמות".' }));
  root.replaceChildren(h('div', { class: 'live-grid' }, S.cams.cameras.map((c) =>
    h('div', { class: 'live-tile', title: 'לחץ להגדלה', onclick: () => openLiveBig(c) },
      h('div', { class: 'title', text: c.name }),
      liveMedia(c, 'sub')))));
}

// ─── Full screen view: live + playback with a timeline ───────────────────────
// Live by default. The timeline (bottom) shows which stretches have footage; drag the
// red line (or click) to play from there. Playback loads the recording in chunks via
// /cameras/:id/export, each chunk inside one continuous block, so video time maps
// straight to clock time. Esc / "יציאה" closes.
const CHUNK_SEC = 300;
const SPANS = [[3600, 'שעה'], [6 * 3600, '6 שעות'], [24 * 3600, '24 שעות']];

// opts.at: open in playback at this time (unix s) instead of live.
// opts.event: a recording to always be playable (its time span counts as footage even
// when the server has no /recordings route yet).
function openLiveBig(cam, opts = {}) {
  const P = {
    mode: 'live',          // 'live' | 'play'
    pos: Date.now() / 1000,
    chunk: null,           // { start, end }
    blocks: [], events: [],
    span: 24 * 3600,
    to: Date.now() / 1000, // right edge of the timeline; follows "now" while live
    follow: true,
    dragging: false,
    rate: 1,
  };
  const now = () => Date.now() / 1000;

  // ── media ──
  const stage = h('div', { class: 'stage' });
  // Everything that shows the picture lives in zoomLayer, which is scaled/moved for zoom.
  const zoomLayer = h('div', { class: 'zoom-layer' });
  stage.append(zoomLayer);
  let liveBox = null;
  const playVideo = h('video', { playsInline: true });
  playVideo.muted = true;
  const playBox = h('div', { class: 'media-box' }, playVideo);
  fitRotated(playBox, playVideo, cam);
  const loading = h('div', { class: 'stage-msg hidden' });
  // Preview while dragging the red line: a single recorded frame at that moment.
  const previewImg = h('img', { alt: '' });
  const previewBox = h('div', { class: 'media-box preview-box hidden' }, previewImg);
  zoomLayer.append(previewBox);
  stage.append(loading);
  fitRotated(previewBox, previewImg, cam);

  const showLive = () => {
    P.mode = 'live';
    P.chunk = null;
    playVideo.pause(); playVideo.removeAttribute('src'); playVideo.load();
    playBox.remove();
    liveBox = liveMedia(cam, 'main');
    zoomLayer.prepend(liveBox);
    previewBox.classList.add('hidden');
    loading.classList.add('hidden');
    P.follow = true;
    P.to = now();
    drawAll();
  };
  const showPlayback = () => {
    if (liveBox) { stopMedia(liveBox); liveBox.remove(); liveBox = null; }
    if (!playBox.isConnected) zoomLayer.prepend(playBox);
    P.mode = 'play';
  };

  // ── controls ──
  const timeLabel = h('span', { class: 'time-label' });
  const zoomLabel = h('span', { class: 'small c-orange' });
  const playBtn = h('button', { class: 'btn', title: 'הפעלה / השהיה (רווח)', onclick: () => togglePlay() });
  const liveBtn = h('button', { class: 'btn live-btn', text: '● שידור חי', onclick: () => showLive() });
  // Playback speed: one button per rate, the active one highlighted.
  const RATES = [0.5, 1, 2, 4, 8, 16];
  const setRate = (r) => {
    P.rate = r;
    playVideo.playbackRate = r;
    rateBtns.forEach((b, i) => b.classList.toggle('on', RATES[i] === r));
  };
  const rateBtns = RATES.map((r) => h('button', { class: 'rate-btn', text: r === 0.5 ? '½x' : `${r}x`, title: `מהירות ${r}`, onclick: () => setRate(r) }));
  const speed = h('div', { class: 'rates', dir: 'ltr', title: 'מהירות ההקרנה' }, h('span', { class: 'small muted', text: 'מהירות' }), rateBtns);
  setRate(1);
  const status = h('span', { class: 'small' });
  const minutes = h('select', {}, [1, 5, 15, 30, 60].map((m) => h('option', { value: m, text: `${m} דק׳`, selected: m === 5 })));
  const saveLabel = h('span', { class: 'small muted' });
  const step = (sec) => h('button', { class: 'btn small', text: sec < 0 ? `-${fmtStep(-sec)}` : `+${fmtStep(sec)}`, onclick: () => seekTo(P.pos + sec, Math.sign(sec)) });

  // ── timeline (left = older, right = newer) ──
  const track = h('div', { class: 'tl-track', dir: 'ltr' });
  const blocksLayer = h('div', { class: 'tl-layer' });
  const eventsLayer = h('div', { class: 'tl-layer' });
  const ticksLayer = h('div', { class: 'tl-ticks', dir: 'ltr' });
  const head = h('div', { class: 'tl-head' }, h('span', { class: 'tl-head-label' }));
  const hover = h('div', { class: 'tl-hover hidden' });
  track.append(blocksLayer, eventsLayer, head, hover);
  const spanBtns = SPANS.map(([s, label]) => h('button', { class: 'btn small', text: label, onclick: () => { P.span = s; recenter(); loadRange(); } }));
  // Opened from a recording: the strip shows only that recording; this button returns to it.
  const clipBtn = h('button', { class: 'btn small hidden', text: 'ההקלטה', title: 'הסרגל מציג רק את זמן ההקלטה', onclick: () => { clipView(); loadRange(); } });
  const pan = (dir) => { P.follow = false; P.to = Math.min(now(), P.to + dir * P.span / 2); loadRange(); };

  const bar = h('div', { class: 'full-bar' },
    h('div', { class: 'row' },
      h('b', { text: cam.name }), timeLabel,
      h('span', { class: 'sep' }),
      step(-60), step(-10), playBtn, step(10), step(60), speed, liveBtn,
      h('span', { class: 'sep' }),
      h('button', { class: 'btn small', text: '🔍+', title: 'הגדלה (או גלגלת העכבר על התמונה)', onclick: () => zoomCenter(1.5) }),
      h('button', { class: 'btn small', text: '🔍−', title: 'הקטנה', onclick: () => zoomCenter(1 / 1.5) }),
      h('button', { class: 'btn small', text: '⛶', title: 'כל התמונה', onclick: () => zoomReset() }),
      zoomLabel,
      h('span', { class: 'sep' }),
      h('button', { class: 'btn', text: '📷 תמונה', onclick: () => saveSnapshot(cam, status) }),
      h('button', { class: 'btn primary', text: '💾 שמירת וידאו', onclick: () => saveMinutes() }), minutes, saveLabel,
      status,
      h('span', { class: 'grow' }),
      h('button', { class: 'btn', text: '✕ יציאה (Esc)', onclick: () => close() })),
    h('div', { class: 'row tl-row' },
      h('div', { class: 'tl-nav' },
        h('button', { class: 'btn small', text: '‹ אחורה', onclick: () => pan(-1) }),
        h('button', { class: 'btn small', text: 'קדימה ›', onclick: () => pan(1) }),
        clipBtn, ...spanBtns),
      h('div', { class: 'tl-wrap' }, track, ticksLayer)));

  const overlay = h('div', { class: 'fullscreen' }, stage, bar);
  // ── zoom: wheel zooms at the cursor, drag moves around, click (without dragging) exits ──
  const Z = { z: 1, x: 0, y: 0 };
  const applyZoom = () => {
    const W = stage.clientWidth, H = stage.clientHeight;
    // Keep the picture covering the screen: no empty margins when zoomed in.
    Z.x = Math.min(0, Math.max(W - W * Z.z, Z.x));
    Z.y = Math.min(0, Math.max(H - H * Z.z, Z.y));
    zoomLayer.style.transform = `translate(${Z.x}px, ${Z.y}px) scale(${Z.z})`;
    zoomLabel.textContent = Z.z > 1.01 ? `${Z.z.toFixed(1)}x` : '';
    stage.classList.toggle('zoomed', Z.z > 1.01);
  };
  const zoomAt = (factor, cx, cy) => {
    const z2 = Math.min(8, Math.max(1, Z.z * factor));
    Z.x = cx - (cx - Z.x) * (z2 / Z.z);
    Z.y = cy - (cy - Z.y) * (z2 / Z.z);
    Z.z = z2;
    applyZoom();
  };
  const zoomCenter = (f) => zoomAt(f, stage.clientWidth / 2, stage.clientHeight / 2);
  const zoomReset = () => { Z.z = 1; Z.x = 0; Z.y = 0; applyZoom(); };
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    zoomAt(e.deltaY < 0 ? 1.25 : 0.8, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  let drag = null;   // { x, y, zx, zy, moved } while the mouse is down on the picture
  // Pictures must not start the browser's own image drag (it cancels our move).
  stage.addEventListener('dragstart', (e) => e.preventDefault());
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drag = { x: e.clientX, y: e.clientY, zx: Z.x, zy: Z.y, moved: false };
    try { stage.setPointerCapture(e.pointerId); } catch {}
  });
  stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 5) drag.moved = true;
    if (drag.moved && Z.z > 1.01) { Z.x = drag.zx + dx; Z.y = drag.zy + dy; applyZoom(); }
  });
  stage.addEventListener('pointerup', (e) => {
    const p = drag; drag = null;
    try { stage.releasePointerCapture(e.pointerId); } catch {}
    // A plain click on the picture leaves full screen (back to where you were).
    if (p && !p.moved) close();
  });
  stage.addEventListener('pointercancel', () => { drag = null; });
  window.addEventListener('resize', applyZoom);
  stage.title = 'גלגלת — זום · גרירה — הזזה · לחיצה — יציאה ממסך מלא';

  // ── helpers ──
  const from = () => P.to - P.span;
  const xOf = (t) => ((t - from()) / P.span) * 100;
  const tOfX = (clientX) => {
    const r = track.getBoundingClientRect();
    return from() + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * P.span;
  };
  const blockAt = (t) => P.blocks.find(([s, e]) => t >= s && t < e);

  function recenter() {
    // Keep the red line in view when the span changes.
    if (P.mode === 'live' || P.follow) { P.to = now(); return; }
    P.to = Math.min(now(), P.pos + P.span / 2);
  }

  function drawBlocks() {
    blocksLayer.replaceChildren(...P.blocks
      .filter(([s, e]) => e > from() && s < P.to)
      .map(([s, e]) => {
        const l = Math.max(0, xOf(s)), r = Math.min(100, xOf(e));
        return h('div', { class: 'tl-block', title: `${fmtTime(s * 1000)} – ${fmtTime(e * 1000)}`, style: { left: l + '%', width: Math.max(0.15, r - l) + '%' } });
      }));
    eventsLayer.replaceChildren(...P.events
      .filter((e) => e.startTime > from() && e.startTime < P.to)
      .map((e) => h('div', {
        class: 'tl-event', style: { left: xOf(e.startTime) + '%' },
        title: `${fmtTime(e.startTime * 1000)} · ${LABELS[e.label] || e.label}${e.subLabel ? ' · ' + e.subLabel : ''}`,
        onpointerdown: (ev) => { ev.stopPropagation(); seekTo(e.startTime - 3, 1); },
      })));
    // Tick labels
    // About 6-8 labels whatever the span (seconds for a short recording, hours for a day).
    const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];
    const stepSec = STEPS.find((x) => P.span / x <= 8) || 21600;
    const ticks = [];
    const first = Math.ceil(from() / stepSec) * stepSec;
    for (let t = first; t <= P.to; t += stepSec) {
      const d = new Date(t * 1000);
      const label = stepSec < 60 ? fmtTime(t * 1000)
        : d.getHours() === 0 && d.getMinutes() === 0 ? `${pad(d.getDate())}/${pad(d.getMonth() + 1)}`
        : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      ticks.push(h('span', { class: 'tl-tick', style: { left: xOf(t) + '%' }, text: label }));
    }
    ticksLayer.replaceChildren(...ticks);
    spanBtns.forEach((b, i) => b.classList.toggle('primary', !clipActive() && SPANS[i][0] === P.span));
    clipBtn.classList.toggle('primary', clipActive());
  }

  function drawHead() {
    const x = xOf(P.pos);
    head.classList.toggle('hidden', x < 0 || x > 100);
    head.style.left = Math.min(100, Math.max(0, x)) + '%';
    head.firstChild.textContent = fmtTime(P.pos * 1000);
    // Keep the time label inside the strip at its edges.
    head.firstChild.style.transform = `translate(${x < 4 ? '-10%' : x > 96 ? '-90%' : '-50%'}, -6px)`;
    timeLabel.textContent = P.mode === 'live' ? 'שידור חי' : fmtDateTime(P.pos * 1000);
    timeLabel.classList.toggle('c-red', P.mode === 'live');
    playBtn.textContent = P.mode === 'play' && !playVideo.paused ? '⏸' : '▶';
    liveBtn.classList.toggle('on', P.mode === 'live');
    saveLabel.textContent = P.mode === 'live' ? 'אחרונות' : 'מהקו האדום';
  }

  function drawAll() { drawBlocks(); drawHead(); }

  async function loadRange() {
    drawAll();
    const a = Math.floor(from()), b = Math.ceil(P.to);
    try {
      const [rec, ev] = await Promise.all([
        api('GET', `/cameras/${cam.id}/recordings?after=${a}&before=${b}`),
        api('GET', `/cameras/events?camera=${encodeURIComponent(cam.id)}&after=${a}&before=${b}&limit=200`).catch(() => ({ events: [] })),
      ]);
      // Merge with what we have so panning doesn't lose earlier blocks.
      P.blocks = mergeBlocks([...P.blocks.filter(([s, e]) => e < a || s > b), ...rec.blocks, ...extraBlocks]);
      P.events = ev.events;
      drawAll();
    } catch (e) {
      P.blocks = mergeBlocks([...P.blocks, ...extraBlocks]);
      drawAll();
      status.textContent = e.status === 404 ? 'השרת לא מעודכן — אין ציר הקלטות' : 'ציר ההקלטות: ' + e.message;
      status.className = 'small c-orange';
    }
  }
  // The recording's own time (a little before/after the detection), when opened from one.
  const ev = opts.event;
  P.clip = ev ? [ev.startTime - 3, Math.min(now() - 5, (ev.endTime || ev.startTime + 60) + 2)] : null;
  const extraBlocks = P.clip && ev.endTime ? [P.clip.slice()] : [];
  function clipView() {
    P.follow = false;
    P.span = Math.max(5, P.clip[1] - P.clip[0]);
    P.to = P.clip[0] + P.span;
    drawAll();
  }
  function clipActive() {
    return !!P.clip && Math.abs(P.to - P.clip[1]) < 1 && Math.abs(P.span - (P.clip[1] - P.clip[0])) < 1;
  }
  if (P.clip) { clipBtn.classList.remove('hidden'); P.pos = opts.at; clipView(); }
  else if (opts.at) {
    // Open at a time: one hour around it, not following "now".
    P.span = 3600;
    P.follow = false;
    P.pos = opts.at;
    P.to = Math.min(now(), opts.at + P.span / 2);
  }

  // ── playback ──
  async function seekTo(t, dir = 1) {
    t = Math.min(t, now() - 5);
    // While the strip shows only the recording, stay inside it.
    if (clipActive()) t = Math.min(Math.max(t, P.clip[0]), P.clip[1] - 1);
    let blk = blockAt(t);
    if (!blk) {
      // Not recorded here: jump to the nearest footage in the direction of travel.
      const next = P.blocks.find(([s]) => s > t);
      const prev = [...P.blocks].reverse().find(([, e]) => e <= t);
      if (dir < 0 && prev) { blk = prev; t = Math.max(prev[0], prev[1] - 30); }
      else if (next) { blk = next; t = next[0]; }
      else if (prev) { blk = prev; t = Math.max(prev[0], prev[1] - 30); }
      else { toast('אין הקלטות בטווח הזה', 'error'); return; }
    }
    P.pos = t;
    showPlayback();
    if (P.chunk && t >= P.chunk.start && t < P.chunk.end - 0.5 && playVideo.readyState >= 1) {
      playVideo.currentTime = t - P.chunk.start;
      playVideo.play().catch(() => {});
      drawHead();
      return;
    }
    const start = Math.floor(t);
    let end = Math.min(Math.ceil(blk[1]), start + CHUNK_SEC);
    if (clipActive()) end = Math.min(end, Math.ceil(P.clip[1]));
    if (end - start < 2) return seekTo(blk[1] + 1, 1);
    P.chunk = { start, end };
    loading.textContent = 'טוען הקלטה...';
    loading.classList.remove('hidden');
    playVideo.src = `${base()}/cameras/${cam.id}/export?start=${start}&end=${end}`;
    playVideo.playbackRate = P.rate;
    playVideo.play().catch(() => {});
    if (!P.follow && (xOf(t) < 0 || xOf(t) > 100)) { P.to = Math.min(now(), t + P.span / 2); drawBlocks(); }
    drawHead();
  }

  function togglePlay() {
    if (P.mode === 'live') return seekTo(now() - 60, -1);
    if (playVideo.paused) playVideo.play().catch(() => {}); else playVideo.pause();
    drawHead();
  }

  playVideo.addEventListener('playing', () => { if (!P.dragging) previewBox.classList.add('hidden'); loading.classList.add('hidden'); playVideo.playbackRate = P.rate; drawHead(); });
  playVideo.addEventListener('pause', drawHead);
  playVideo.addEventListener('timeupdate', () => {
    if (P.mode !== 'play' || !P.chunk || P.dragging) return;
    P.pos = P.chunk.start + playVideo.currentTime;
    drawHead();
  });
  playVideo.addEventListener('ended', () => {
    if (P.mode !== 'play' || !P.chunk) return;
    // End of the recording: stop there (▶ plays it again).
    if (clipActive() && P.chunk.end >= P.clip[1] - 1) { P.pos = P.clip[1]; drawHead(); return; }
    const nextT = P.chunk.end + 0.5;
    if (nextT >= now() - 15 && !P.blocks.some(([s]) => s > nextT)) { showLive(); return; }   // caught up with now
    seekTo(nextT, 1);
  });
  playVideo.addEventListener('error', () => {
    if (P.mode !== 'play' || !playVideo.getAttribute('src')) return;
    loading.textContent = 'לא ניתן לנגן את ההקלטה בנקודה הזו';
    loading.classList.remove('hidden');
  });

  // ── dragging the red line / clicking the bar ──
  // Scrub: inside the loaded chunk move the video itself; elsewhere on footage show
  // a frame from the server (one request at a time, always the latest position).
  let frameBusy = false, frameWanted = null, wasPlaying = false;
  const loadFrame = () => {
    if (frameBusy || frameWanted === null) return;
    frameBusy = true;
    const t = frameWanted; frameWanted = null;
    previewImg.src = `${base()}/cameras/${cam.id}/frame?t=${t.toFixed(1)}&h=720`;
  };
  const frameDone = () => { frameBusy = false; loadFrame(); };
  previewImg.addEventListener('load', () => { previewBox.classList.remove('hidden'); frameDone(); });
  previewImg.addEventListener('error', frameDone);
  function scrub(t) {
    if (P.mode === 'play' && P.chunk && t >= P.chunk.start && t < P.chunk.end && playVideo.readyState >= 1) {
      previewBox.classList.add('hidden');
      playVideo.currentTime = t - P.chunk.start;
    } else if (blockAt(t)) {
      frameWanted = t;
      loadFrame();
    }
  }

  track.addEventListener('pointerdown', (e) => {
    P.dragging = true;
    wasPlaying = P.mode === 'play' && !playVideo.paused;
    if (wasPlaying) playVideo.pause();
    try { track.setPointerCapture(e.pointerId); } catch {}
    P.pos = tOfX(e.clientX);
    P.follow = false;
    drawHead();
    scrub(P.pos);
  });
  track.addEventListener('pointermove', (e) => {
    const t = tOfX(e.clientX);
    hover.classList.remove('hidden');
    hover.style.left = xOf(t) + '%';
    hover.textContent = fmtTime(t * 1000) + (blockAt(t) ? '' : ' · אין הקלטה');
    if (P.dragging) { P.pos = Math.min(t, now()); drawHead(); scrub(P.pos); }
  });
  track.addEventListener('pointerleave', () => hover.classList.add('hidden'));
  const endDrag = (e) => {
    if (!P.dragging) return;
    P.dragging = false;
    try { track.releasePointerCapture(e.pointerId); } catch {}
    frameWanted = null;
    if (P.pos >= now() - 15) { previewBox.classList.add('hidden'); showLive(); }
    else if (!blockAt(P.pos)) { previewBox.classList.add('hidden'); seekTo(P.pos, -1); }
    else seekTo(P.pos, -1);      // the preview frame stays up until the video plays
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);

  // ── saving ──
  async function saveMinutes() {
    if (downloading) return toast('שמירה אחרת עדיין רצה', 'error');
    const min = Number(minutes.value);
    let start, end;
    if (P.mode === 'live') { end = Math.floor(now()) - 10; start = end - min * 60; }
    else { start = Math.floor(P.pos); end = Math.min(start + min * 60, Math.floor(now()) - 10); }
    downloading = true;
    status.textContent = 'מכין את הקובץ...'; status.className = 'small muted';
    try {
      const r = await window.alarm.downloadRange(cam.id, start, end, `${cam.name}_${fileStamp(start * 1000)}_${min}-דקות.mp4`);
      if (r.canceled) { status.textContent = ''; return; }
      if (!r.ok) { status.textContent = '✖ ' + r.error; status.className = 'small c-red'; return; }
      status.textContent = '✔ הווידאו נשמר'; status.className = 'small c-green';
    } finally { downloading = false; }
  }

  // ── idle hiding, keys, full screen, timers ──
  let idle;
  const wake = () => { overlay.classList.remove('idle'); clearTimeout(idle); idle = setTimeout(() => { if (!P.dragging) overlay.classList.add('idle'); }, 4000); };
  overlay.addEventListener('mousemove', wake);
  bar.addEventListener('mouseenter', () => clearTimeout(idle));

  const tick = setInterval(() => {
    if (P.mode === 'live') P.pos = now();
    if (P.follow) P.to = now();
    drawAll();
  }, 1000);
  const refresh = setInterval(() => { if (P.to >= now() - 60) loadRange(); }, 30000);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(idle); clearInterval(tick); clearInterval(refresh);
    window.removeEventListener('resize', applyZoom);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('fullscreenchange', onFs);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (liveBox) stopMedia(liveBox);
    playVideo.pause(); playVideo.removeAttribute('src'); playVideo.load();
    playBox._ro?.disconnect();
    overlay.remove();
  };
  const onKey = (e) => {
    if (e.target.tagName === 'SELECT') return;
    if (e.key === 'Escape') close();
    else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft') seekTo(P.pos - (e.shiftKey ? 60 : 10), -1);
    else if (e.key === 'ArrowRight' && P.mode === 'play') seekTo(P.pos + (e.shiftKey ? 60 : 10), 1);
  };
  const onFs = () => { if (!document.fullscreenElement) close(); };
  document.addEventListener('keydown', onKey);
  document.body.append(overlay);
  wake();
  if (opts.at) {
    loading.textContent = 'טוען הקלטה...';
    loading.classList.remove('hidden');
    loadRange().then(() => seekTo(opts.at, 1));
  } else {
    showLive();
    loadRange();
  }
  overlay.requestFullscreen()
    .then(() => document.addEventListener('fullscreenchange', onFs))
    .catch(() => {});
}

const fmtStep = (s) => (s >= 60 ? `${s / 60} דק׳` : `${s} שנ׳`);

async function saveSnapshot(cam, status) {
  const r = await window.alarm.downloadSnapshot(cam.id, `${cam.name}_${fileStamp(Date.now())}.jpg`);
  if (r.canceled) return;
  if (!r.ok) return toast('שגיאה: ' + r.error, 'error');
  if (status) { status.textContent = '✔ התמונה נשמרה'; status.className = 'small c-green'; }
  toast('התמונה נשמרה', 'ok');
}

// ── Recordings ──
// Sorted, overlapping/adjacent [start, end] blocks merged.
function mergeBlocks(list) {
  const out = [];
  for (const [s, e] of [...list].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && s - last[1] <= 2) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

// Thumbnail turned like the camera's live view (fitted once it is in the page).
function rotatedImg(src, cameraId) {
  const box = h('div', { class: 'thumb-box' });
  const img = h('img', { loading: 'lazy', src, alt: '' });
  box.append(img);
  const cam = S.cams?.cameras.find((c) => c.id === cameraId);
  if (cam && (cam.rotation || cam.tilt)) requestAnimationFrame(() => fitRotated(box, img, cam));
  else img.classList.add('plain');
  return box;
}
const R = { events: [], selected: new Set(), camera: '', date: isoDate(new Date()) };

function clipFileName(e) {
  return `${e.cameraName}_${fileStamp(e.startTime * 1000)}_${LABELS[e.label] || e.label}${e.subLabel ? '_' + e.subLabel : ''}.mp4`;
}

function renderRecordings() {
  const root = $('cam-recordings');
  const camSel = h('select', { onchange: () => { R.camera = camSel.value; loadEvents(); } },
    h('option', { value: '', text: 'כל המצלמות' }),
    S.cams.cameras.map((c) => h('option', { value: c.id, text: c.name, selected: R.camera === c.id })));
  const dateIn = h('input', { type: 'date', value: R.date, max: isoDate(new Date()), onchange: () => { R.date = dateIn.value; loadEvents(); } });
  const dayShift = (n) => { const d = new Date(R.date + 'T00:00'); d.setDate(d.getDate() + n); if (d <= new Date()) { R.date = isoDate(d); dateIn.value = R.date; loadEvents(); } };

  root.replaceChildren(
    h('div', { class: 'toolbar' },
      camSel,
      h('button', { class: 'btn small', text: '›', title: 'יום קודם', onclick: () => dayShift(-1) }),
      dateIn,
      h('button', { class: 'btn small', text: '‹', title: 'יום הבא', onclick: () => dayShift(1) }),
      h('button', { class: 'btn', text: 'רענון', onclick: loadEvents }),
      h('span', { class: 'grow' }),
      h('button', { id: 'rec-selall', class: 'btn', text: 'בחר הכל', onclick: selectAllToggle }),
      h('button', { id: 'rec-save-sel', class: 'btn primary', text: 'שמור נבחרים', onclick: () => saveClips([...R.selected].map((id) => R.events.find((e) => e.id === id)).filter(Boolean)) }),
      h('button', { id: 'rec-save-day', class: 'btn', text: 'שמור את כל היום', onclick: () => saveClips(R.events.filter((e) => e.endTime)) })),
    h('div', { id: 'rec-list' }));
  loadEvents();
}

async function loadEvents() {
  const list = $('rec-list');
  if (!list) return;
  list.replaceChildren(h('p', { class: 'muted', text: 'טוען...' }));
  R.selected.clear();
  const start = new Date(R.date + 'T00:00');
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const q = new URLSearchParams({ limit: '200', after: String(start.getTime() / 1000), before: String(end.getTime() / 1000) });
  if (R.camera) q.set('camera', R.camera);
  try {
    const d = await api('GET', '/cameras/events?' + q);
    R.events = d.events;
    renderEventGrid();
  } catch (e) {
    list.replaceChildren(h('p', { class: 'c-orange', text: 'שגיאה: ' + e.message }));
  }
}

function updateRecToolbar() {
  const n = R.selected.size;
  const sel = $('rec-save-sel'), day = $('rec-save-day'), all = $('rec-selall');
  if (!sel) return;
  sel.textContent = n ? `שמור נבחרים (${n})` : 'שמור נבחרים';
  sel.disabled = !n;
  const done = R.events.filter((e) => e.endTime).length;
  day.textContent = `שמור את כל היום (${done})`;
  day.disabled = !done;
  all.textContent = n && n === done ? 'נקה בחירה' : 'בחר הכל';
}

function selectAllToggle() {
  const done = R.events.filter((e) => e.endTime);
  if (R.selected.size === done.length) R.selected.clear();
  else done.forEach((e) => R.selected.add(e.id));
  renderEventGrid();
}

function renderEventGrid() {
  const list = $('rec-list');
  if (!R.events.length) { list.replaceChildren(h('p', { class: 'muted', text: 'אין הקלטות ביום הזה.' })); updateRecToolbar(); return; }
  list.replaceChildren(h('div', { class: 'rec-grid' }, R.events.map((e) => {
    const finished = !!e.endTime;
    const cb = h('input', {
      type: 'checkbox', checked: R.selected.has(e.id), disabled: !finished, title: finished ? 'בחירה' : 'עדיין מקליט',
      onclick: (ev) => ev.stopPropagation(),
      onchange: () => { if (cb.checked) R.selected.add(e.id); else R.selected.delete(e.id); card.classList.toggle('selected', cb.checked); updateRecToolbar(); },
    });
    const dur = finished ? Math.round(e.endTime - e.startTime) : null;
    const card = h('div', { class: 'rec-card' + (R.selected.has(e.id) ? ' selected' : '') },
      h('div', { class: 'thumb', onclick: () => openClip(e) },
        rotatedImg(`${base()}/cameras/events/${e.id}/thumbnail`, e.cameraId), cb),
      h('div', { class: 'info' },
        h('div', {}, h('b', { text: fmtTime(e.startTime * 1000) }), ' · ', e.cameraName),
        h('div', { class: 'muted' }, LABELS[e.label] || e.label, e.subLabel ? ` · ${e.subLabel}` : '', dur !== null ? ` · ${dur} שנ׳` : ' · מקליט...'),
        h('div', { class: 'row' },
          h('button', { class: 'btn small', text: 'צפייה', onclick: () => openClip(e) }),
          h('button', { class: 'btn small', text: 'שמור', disabled: !finished, onclick: () => saveClips([e]) }))));
    return card;
  })));
  updateRecToolbar();
}

// A recording opens in the full screen player (timeline, buttons, camera rotation),
// a few seconds before the detection started.
async function openClip(e) {
  if (!S.cams) await loadCams(true);
  const cam = S.cams?.cameras.find((c) => c.id === e.cameraId);
  if (!cam) return toast('המצלמה של ההקלטה לא נמצאה', 'error');
  openLiveBig(cam, { at: e.startTime - 3, event: e });
}

let downloading = false;
async function saveClips(events) {
  if (!events.length) return;
  if (downloading) return toast('שמירה אחרת עדיין רצה', 'error');
  downloading = true;
  try {
    const r = await window.alarm.downloadClips(events.map((e) => ({ eventId: e.id, fileName: clipFileName(e) })));
    afterDownload(r, events.length);
  } finally { downloading = false; }
}

function afterDownload(r, count) {
  if (r.canceled) return;
  if (r.error) return toast('שגיאה: ' + r.error, 'error');
  if (r.failed?.length) {
    modal([
      h('h2', { text: `נשמרו ${r.saved} מתוך ${count}` }),
      h('div', { class: 'list' }, r.failed.map((f) => h('div', { class: 'small' }, h('b', { text: f.name }), ' — ', f.error))),
      h('div', { class: 'actions' }, r.folder && h('button', { class: 'btn', text: 'פתח תיקייה', onclick: () => window.alarm.showInFolder(r.folder) })),
    ]);
    return;
  }
  const where = r.file || r.folder;
  toast(count === 1 ? 'הסרטון נשמר' : `${count} סרטונים נשמרו`, 'ok');
  if (where) window.alarm.showInFolder(where);
}

window.alarm.onDownloadProgress((p) => {
  const bar = $('dl-bar');
  if (p.finished) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  $('dl-text').textContent = `${p.total > 1 ? `${p.done + 1}/${p.total} · ` : ''}${p.name} · ${fmtBytes(p.bytes || 0)}`;
  const fill = $('dl-fill');
  if (p.total > 1) { fill.classList.remove('indeterminate'); fill.style.width = `${(p.done / p.total) * 100}%`; }
  else { fill.classList.add('indeterminate'); fill.style.width = ''; }
});

// ── Time-range export ──
function renderRange() {
  const root = $('cam-range');
  if (!S.cams.cameras.length) return root.replaceChildren(h('p', { class: 'muted', text: 'אין מצלמות.' }));
  const now = new Date();
  const hourAgo = new Date(now.getTime() - 3600000);
  const camSel = h('select', {}, S.cams.cameras.map((c) => h('option', { value: c.id, text: c.name })));
  const date = h('input', { type: 'date', value: isoDate(hourAgo), max: isoDate(now) });
  const from = h('input', { type: 'time', value: `${pad(hourAgo.getHours())}:${pad(hourAgo.getMinutes())}` });
  const to = h('input', { type: 'time', value: `${pad(now.getHours())}:${pad(now.getMinutes())}` });
  const msg = h('p', { class: 'small' });
  const btn = h('button', { class: 'btn primary', text: 'שמירת הקטע למחשב' });

  btn.addEventListener('click', async () => {
    const s = new Date(`${date.value}T${from.value}`), e = new Date(`${date.value}T${to.value}`);
    if (isNaN(s) || isNaN(e)) { msg.textContent = 'בחר תאריך ושעות'; msg.className = 'small c-red'; return; }
    if (e <= s) e.setDate(e.getDate() + 1);              // e.g. 23:30 → 00:30 = across midnight
    const start = Math.floor(s / 1000), end = Math.floor(e / 1000);
    if (end - start > EXPORT_MAX_SEC) { msg.textContent = 'עד שעתיים בקובץ אחד'; msg.className = 'small c-red'; return; }
    if (end * 1000 > Date.now() + 60000) { msg.textContent = 'שעת הסיום עוד לא הגיעה'; msg.className = 'small c-red'; return; }
    const cam = S.cams.cameras.find((c) => c.id === camSel.value);
    if (downloading) return toast('שמירה אחרת עדיין רצה', 'error');
    downloading = true; btn.disabled = true;
    msg.textContent = 'מכין את הקובץ... (קטע ארוך יכול לקחת כמה דקות)'; msg.className = 'small muted';
    try {
      const r = await window.alarm.downloadRange(cam.id, start, end,
        `${cam.name}_${date.value}_${from.value.replace(':', '-')}_עד_${to.value.replace(':', '-')}.mp4`);
      if (r.canceled) { msg.textContent = ''; return; }
      if (!r.ok) { msg.textContent = '✖ ' + r.error; msg.className = 'small c-red'; return; }
      msg.textContent = '✔ נשמר: ' + r.file; msg.className = 'small c-green';
      window.alarm.showInFolder(r.file);
    } finally { downloading = false; btn.disabled = false; }
  });

  root.replaceChildren(h('div', { class: 'narrow' },
    h('h2', { text: 'שמירת קטע לפי שעות' }),
    h('div', { class: 'card form' },
      h('label', {}, 'מצלמה', camSel),
      h('label', {}, 'תאריך', date),
      h('div', { class: 'row' }, h('label', { class: 'grow' }, 'משעה', from), h('label', { class: 'grow' }, 'עד שעה', to)),
      h('div', { class: 'row' }, btn),
      msg),
    h('p', { class: 'muted small', text: 'עד שעתיים בקובץ אחד. המצלמות מקליטות רק כשמזוהה אדם/רכב/תנועה (לפי הגדרות המצלמה), לכן בקטע שבו לא קרה כלום ייתכן שלא תהיה הקלטה, או שהקובץ יכלול רק את החלקים שהוקלטו.' })));
}

// ── Camera settings ──
function analysisText(c) {
  if (c.analysis === 'motion') return 'תנועה בלבד';
  if (c.alertType === 'stranger') return 'זר (זיהוי פנים)';
  if (c.alertType === 'person') return 'כל אדם';
  return 'חכם, ללא התראה';
}

function radioGroup(name, options, selected, onSelect, enabled = () => true) {
  const wrap = h('div');
  const draw = (sel) => {
    wrap.replaceChildren(...options.map(([value, label]) => {
      const en = enabled(value);
      return h('label', { class: 'radio' + (en ? '' : ' disabled') },
        h('input', { type: 'radio', name, checked: sel === value, disabled: !en, onchange: () => onSelect(value) }), label);
    }));
  };
  draw(selected);
  wrap.redraw = draw;
  return wrap;
}

function switchRow(label, sub, checked, onchange, disabled = false) {
  return h('div', { class: 'switch-row' },
    h('div', { class: 'text' }, h('div', { text: label }), sub && h('div', { class: 'muted small', text: sub })),
    switchEl(checked, onchange, disabled));
}

function renderCamSettings() {
  const root = $('cam-camsettings');
  const ov = S.cams;
  root.replaceChildren(h('div', { class: 'narrow' },
    h('h3', { text: 'מצלמות' }),
    h('div', { class: 'list' }, ov.cameras.map((c) => h('div', { class: 'card row', style: { marginBottom: '0' } },
      h('div', { class: 'grow' }, h('b', { text: c.name }), h('div', { class: 'muted small', text: `${c.ip} · ${analysisText(c)} · ${c.retentionDays} ימים` })),
      h('button', { class: 'btn', text: 'עריכה', onclick: () => cameraEditor(c) })))),
    h('div', { class: 'row', style: { margin: '10px 0' } },
      h('button', { class: 'btn primary', text: '🔍 חיפוש ברשת', onclick: scanDialog }),
      h('button', { class: 'btn', text: '+ הוספה ידנית', onclick: () => cameraEditor(null) })),
    detectionSection(ov),
    facesSection(ov)));
}

function detectionSection(ov) {
  const d = structuredClone(ov.detection);
  let response = ov.response;
  const rangesBox = h('div');
  const graceIn = h('input', { type: 'number', min: 0, max: 600, value: d.authorizedGraceSec ?? 60 });

  const drawRanges = () => {
    rangesBox.replaceChildren(...(!d.schedule.enabled ? [] : [
      ...d.schedule.ranges.map((r, i) => h('div', { class: 'range' },
        h('div', { class: 'row' }, DAY_NAMES.map((n, day) => h('span', {
          class: 'chip click' + (r.days.includes(day) ? ' on' : ''), text: n,
          onclick: () => {
            const days = r.days.includes(day) ? r.days.filter((x) => x !== day) : [...r.days, day].sort();
            if (days.length) { r.days = days; drawRanges(); }
          },
        }))),
        h('div', { class: 'row', style: { marginTop: '6px' } },
          'מ-', h('input', { type: 'time', value: r.start, onchange: (e) => { r.start = e.target.value; } }),
          'עד', h('input', { type: 'time', value: r.end, onchange: (e) => { r.end = e.target.value; } }),
          h('button', { class: 'btn small', text: 'מחיקה', onclick: () => { d.schedule.ranges.splice(i, 1); drawRanges(); } })))),
      d.schedule.ranges.length < 10 && h('button', { class: 'btn small', text: '+ טווח שעות', onclick: () => { d.schedule.ranges.push({ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }); drawRanges(); } }),
    ]));
  };
  drawRanges();

  const save = async () => {
    const g = Number(graceIn.value);
    if (!Number.isInteger(g) || g < 0 || g > 600) return toast('שניות: 0-600', 'error');
    d.authorizedGraceSec = g;
    try {
      await api('PUT', '/cameras/settings', { detection: d, response });
      toast('הגדרות הזיהוי נשמרו', 'ok');
      await loadCams(true);
    } catch (e) { toast('שגיאה: ' + e.message, 'error'); }
  };

  return h('div', {},
    h('h3', { text: 'מתי הזיהוי פעיל' }),
    h('div', { class: 'card' },
      switchRow('ידני — פעיל תמיד', null, d.manual, (v) => { d.manual = v; }),
      switchRow('כשהאזעקה דרוכה', 'הזיהוי נדלק יחד עם דריכת האזעקה', d.armLinked, (v) => { d.armLinked = v; }),
      switchRow('לפי שעות קבועות', null, d.schedule.enabled, (v) => { d.schedule.enabled = v; drawRanges(); }),
      rangesBox,
      h('label', { class: 'field' }, h('span', { text: 'שניות שבהן מורשה "מכסה" על זר' }), graceIn),
      h('p', { class: 'muted small', text: 'אם אדם מורשה זוהה באותה מצלמה בזמן הזה — לא תישלח התראת "זר". 0 = כבוי. ההקלטה עצמה פועלת תמיד; ההגדרות כאן קובעות מתי נשלחות התראות.' })),
    h('h3', { text: 'מה קורה בהתראה' }),
    h('div', { class: 'card' },
      radioGroup('response', [['push', 'התראה לטלפון'], ['siren', 'סירנה'], ['both', 'סירנה + התראה לטלפון']], response, (v) => { response = v; }),
      h('p', { class: 'muted small', text: 'הסירנה (M20) נשארת דולקת עד "עצור סירנה" או עד נטרול האזעקה.' })),
    h('button', { class: 'btn primary', text: 'שמירת הגדרות זיהוי', onclick: save }));
}

function facesSection(ov) {
  const box = h('div', { class: 'card' });
  const draw = () => {
    if (!ov.faceSupported) return box.replaceChildren(h('p', { class: 'muted', text: 'זיהוי פנים לא זמין כרגע בשרת (צריך Frigate 0.16 ומעלה).' }));
    box.replaceChildren(
      !S.faces.length && h('p', { class: 'muted small', text: 'עדיין לא הוזנו אנשים. הוסף לכל אדם 2-5 תמונות פנים ברורות.' }),
      ...S.faces.map((f) => h('div', { class: 'row', style: { padding: '4px 0' } },
        h('div', { class: 'grow' }, h('div', { text: f.name }), h('div', { class: 'muted small', text: `${f.images} תמונות` })),
        h('button', { class: 'btn small', text: '+ תמונה', onclick: () => addFacePhoto(f.name) }),
        h('button', { class: 'btn small', text: 'מחיקה', onclick: async () => {
          if (!await confirmBox(`למחוק את ${f.name}?`, 'כל התמונות שלו יימחקו מהשרת.', 'מחיקה')) return;
          try { S.faces = (await api('DELETE', `/cameras/faces/${encodeURIComponent(f.name)}`)).faces; draw(); } catch (e) { toast('שגיאה: ' + e.message, 'error'); }
        } }))),
      h('button', { class: 'btn', style: { marginTop: '8px' }, text: '+ אדם מורשה חדש', onclick: newFace }),
      h('p', { class: 'muted small', text: 'התמונות נשמרות רק במחשב הבית, על הדיסק המוצפן.' }));
  };
  const addFacePhoto = async (name) => {
    const r = await window.alarm.addFace(name);
    if (r.canceled) return;
    if (!r.ok) return toast('שגיאה: ' + (r.data?.error || `HTTP ${r.status}`), 'error');
    S.faces = r.data.faces; draw(); toast('התמונה נוספה', 'ok');
  };
  const newFace = () => {
    const input = h('input', { type: 'text', maxlength: 40 });
    const ok = /^[\p{L}\p{N} _-]{1,40}$/u;
    const m = modal([
      h('h2', { text: 'שם האדם' }),
      h('div', { class: 'form' }, input, h('p', { class: 'muted small', text: 'אותיות, ספרות, רווח, - או _. אחרי האישור תבחר תמונה.' })),
      h('div', { class: 'actions' },
        h('button', { class: 'btn primary', text: 'המשך לבחירת תמונה', onclick: () => {
          const n = input.value.trim();
          if (!ok.test(n)) { input.classList.add('invalid'); return; }
          m.close(); addFacePhoto(n);
        } }),
        h('button', { class: 'btn', text: 'ביטול', onclick: () => m.close() })),
    ]);
    input.focus();
  };
  draw();
  if (ov.faceSupported) api('GET', '/cameras/faces').then((d) => { S.faces = d.faces; draw(); }).catch(() => {});
  return h('div', {}, h('h3', { text: 'אנשים מורשים' }), box);
}

async function scanDialog() {
  const body = h('div', {}, h('p', { class: 'muted', text: 'מחפש... (כ-10 שניות)' }));
  const m = modal([h('h2', { text: 'מצלמות ברשת הביתית' }), body,
    h('div', { class: 'actions' }, h('button', { class: 'btn', text: 'סגירה', onclick: () => m.close() }))]);
  try {
    const d = await api('POST', '/cameras/scan');
    if (!d.devices.length) return body.replaceChildren(h('p', { text: 'לא נמצאו מצלמות' }));
    body.replaceChildren(...d.devices.map((dev) => h('div', { class: 'row', style: { padding: '8px 0', borderBottom: '1px solid #333' } },
      h('div', { class: 'grow' }, h('b', { text: dev.ip }),
        h('div', { class: 'muted small', text: [dev.name, dev.onvif && 'ONVIF', dev.rtsp && 'RTSP'].filter(Boolean).join(' · ') })),
      dev.addedAs
        ? h('span', { class: 'muted', text: 'קיימת: ' + dev.addedAs })
        : h('button', { class: 'btn primary small', text: 'הוספה', onclick: () => { m.close(); cameraEditor(null, { name: dev.name || `מצלמה ${S.cams.cameras.length + 1}`, ip: dev.ip }); } }))));
  } catch (e) {
    body.replaceChildren(h('p', { class: 'c-red', text: 'שגיאה: ' + e.message }));
  }
}

function cameraEditor(cam, preset = {}) {
  const isNew = !cam;
  const c = {
    name: '', ip: '', username: 'admin', analysis: 'smart', alertType: 'person', faceRecognition: false,
    retentionDays: 14, rotation: 0, tilt: 0, zone: null, ...(cam || {}), ...preset,
  };
  const faceSupported = !!S.cams.faceSupported;
  const BAD = /[@#&?%/:,;'"\\ ]/;

  const name = h('input', { type: 'text', maxlength: 40, value: c.name });
  const ip = h('input', { type: 'text', dir: 'ltr', value: c.ip });
  const user = h('input', { type: 'text', dir: 'ltr', value: c.username });
  const pass = h('input', { type: 'password', dir: 'ltr', placeholder: isNew ? '' : 'ריק = ללא שינוי' });
  const days = h('input', { type: 'number', min: 1, max: 365, value: c.retentionDays });
  const rot = h('select', {}, [0, 90, 180, 270].map((r) => h('option', { value: r, text: `${r}°`, selected: c.rotation === r })));
  const tilt = h('input', { type: 'number', min: -45, max: 45, step: 0.5, value: c.tilt });
  const zoneText = h('span', { class: 'grow' });
  const drawZoneText = () => { zoneText.textContent = c.zone?.type === 'polygon' ? `אזור מסומן (${c.zone.points.length} נקודות)` : c.zone?.type === 'line' ? 'קו מסומן' : 'כל התמונה'; };
  drawZoneText();

  let faceSwitch;
  const alertEnabled = (t) => (c.analysis === 'smart' && (t !== 'stranger' || c.faceRecognition)) || t === 'none';
  const alertRadios = radioGroup('alert', [['stranger', 'רק אדם לא מורשה (זר)'], ['person', 'כל אדם'], ['none', 'ללא התראה']],
    c.alertType, (v) => { c.alertType = v; }, alertEnabled);
  const faceBox = h('div');
  const drawFace = () => {
    faceSwitch = switchRow('זיהוי פנים במצלמה הזו', faceSupported ? null : 'לא זמין בשרת הזה', c.faceRecognition, (v) => {
      c.faceRecognition = v;
      if (!v && c.alertType === 'stranger') c.alertType = 'person';
      alertRadios.redraw(c.alertType);
    }, !faceSupported || c.analysis !== 'smart');
    faceBox.replaceChildren(faceSwitch);
  };
  drawFace();
  const analysisRadios = radioGroup('analysis', [['smart', 'חכם — זיהוי אנשים / רכבים / בעלי חיים'], ['motion', 'תנועה בלבד (ללא התראות)']],
    c.analysis, (v) => {
      c.analysis = v;
      if (v === 'motion') { c.alertType = 'none'; c.faceRecognition = false; }
      drawFace(); alertRadios.redraw(c.alertType); zoneBtn.disabled = isNew || v !== 'smart';
    });

  const zoneBtn = h('button', { class: 'btn', text: 'סימון', disabled: isNew || c.analysis !== 'smart', onclick: () => zoneEditor(cam, c.zone, (z) => { c.zone = z; drawZoneText(); }) });
  const err = h('p', { class: 'small c-red' });
  const saveBtn = h('button', { class: 'btn primary', text: 'שמירה' });

  saveBtn.addEventListener('click', async () => {
    const problems = [];
    if (!name.value.trim()) problems.push('שם');
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip.value.trim())) problems.push('כתובת IP');
    if (BAD.test(user.value)) problems.push('שם משתמש (בלי סימנים מיוחדים)');
    if (isNew && !pass.value) problems.push('סיסמה');
    if (BAD.test(pass.value)) problems.push('סיסמה — רק אותיות ומספרים');
    const d = Number(days.value);
    if (!Number.isInteger(d) || d < 1 || d > 365) problems.push('ימים 1-365');
    const t = Number(tilt.value);
    if (!(t >= -45 && t <= 45)) problems.push('הטיה -45..45');
    if (problems.length) { err.textContent = 'לתקן: ' + problems.join(', '); return; }
    const body = {
      name: name.value.trim(), ip: ip.value.trim(), username: user.value,
      analysis: c.analysis, alertType: c.alertType, faceRecognition: c.faceRecognition,
      retentionDays: d, rotation: Number(rot.value), tilt: t, zone: c.zone,
    };
    if (pass.value) body.password = pass.value;
    saveBtn.disabled = true; err.textContent = ''; err.className = 'small muted';
    err.textContent = 'שומר... (שינוי חיבור/ניתוח/אזור מפעיל מחדש את מערכת המצלמות, כדקה)';
    try {
      const r = isNew ? await api('POST', '/cameras/', body) : await api('PUT', `/cameras/${cam.id}`, body);
      if (r.frigateError) toast('נשמר, אבל Frigate החזיר שגיאה: ' + r.frigateError, 'error');
      else toast('המצלמה נשמרה', 'ok');
      m.close();
      await loadCams(); renderCamSub();
    } catch (e) {
      err.className = 'small c-red'; err.textContent = 'שגיאה: ' + e.message;
    } finally { saveBtn.disabled = false; }
  });

  const m = modal([
    h('h2', { text: isNew ? 'מצלמה חדשה' : `עריכת ${cam.name}` }),
    h('div', { class: 'form' },
      h('h3', { text: 'חיבור' }),
      h('label', {}, 'שם', name),
      h('label', {}, 'כתובת IP', ip),
      h('label', {}, 'שם משתמש של המצלמה', user),
      h('label', {}, isNew ? 'סיסמת המצלמה' : 'סיסמה', pass),
      h('p', { class: 'muted small', text: 'בלי הסימנים @ # & ? % / : , ; \' " \\ או רווח. הסיסמה נשמרת רק במחשב הבית, מוצפנת.' }),
      h('h3', { text: 'ניתוח' }), analysisRadios,
      h('h3', { text: 'זיהוי פנים' }), faceBox,
      h('h3', { text: 'התראה' }), alertRadios,
      h('h3', { text: 'אזור או קו' }), h('div', { class: 'row' }, zoneText, zoneBtn),
      isNew && h('p', { class: 'muted small', text: 'אפשר לסמן אזור אחרי שמירת המצלמה.' }),
      h('h3', { text: 'שמירת הקלטות' }), h('label', {}, 'ימים (1-365)', days),
      h('h3', { text: 'סיבוב תצוגה' }), h('div', { class: 'row' }, h('label', { class: 'grow' }, 'סיבוב', rot), h('label', { class: 'grow' }, 'הטיה (מעלות)', tilt))),
    err,
    h('div', { class: 'actions' },
      saveBtn,
      h('button', { class: 'btn', text: 'ביטול', onclick: () => m.close() }),
      !isNew && h('span', { class: 'grow' }),
      !isNew && h('button', { class: 'linkbtn', text: 'הסרת המצלמה', onclick: async () => {
        if (!await confirmBox(`להסיר את ${cam.name}?`, 'המצלמה תוסר מהמערכת. הקלטות קיימות יימחקו לפי זמן השמירה.', 'הסרה')) return;
        try { await api('DELETE', `/cameras/${cam.id}`); toast('המצלמה הוסרה', 'ok'); m.close(); await loadCams(); renderCamSub(); }
        catch (e) { toast('שגיאה: ' + e.message, 'error'); }
      } })),
  ]);
}

// Zone editor on a native-orientation snapshot (points relative 0..1, as Frigate sees them).
function zoneEditor(cam, initial, onDone) {
  let type = initial?.type || 'polygon';
  let points = (initial?.points || []).map((p) => [...p]);
  const img = h('img', { src: `${base()}/cameras/${cam.id}/snapshot?h=720&t=${Date.now()}`, alt: '' });
  const canvas = h('canvas');
  const hint = h('span', { class: 'muted small' });
  const typeChips = h('div', { class: 'row' });

  const draw = () => {
    const w = canvas.width = img.clientWidth, hh = canvas.height = img.clientHeight;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, hh);
    const px = points.map(([x, y]) => [x * w, y * hh]);
    if (type === 'polygon' && px.length >= 3) {
      ctx.beginPath(); px.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath();
      ctx.fillStyle = 'rgba(255,235,59,.25)'; ctx.fill();
    }
    ctx.strokeStyle = '#ffeb3b'; ctx.lineWidth = 3;
    if (px.length >= 2) { ctx.beginPath(); px.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); if (type === 'polygon' && px.length >= 3) ctx.closePath(); ctx.stroke(); }
    px.forEach(([x, y], i) => { ctx.beginPath(); ctx.arc(x, y, i === 0 && type === 'polygon' ? 8 : 5, 0, Math.PI * 2); ctx.fillStyle = '#ffeb3b'; ctx.fill(); });
    hint.textContent = type === 'line' ? `לחץ על שתי נקודות (${points.length}/2)` : `לחץ על פינות האזור, 3 ומעלה (${points.length}/20)`;
    typeChips.replaceChildren(
      h('span', { class: 'chip click' + (type === 'polygon' ? ' on' : ''), text: 'אזור', onclick: () => { type = 'polygon'; points = []; draw(); } }),
      h('span', { class: 'chip click' + (type === 'line' ? ' on' : ''), text: 'קו', onclick: () => { type = 'line'; points = []; draw(); } }),
      hint);
  };
  img.addEventListener('load', draw);
  img.addEventListener('error', () => { hint.textContent = 'לא ניתן לטעון תמונה מהמצלמה'; });
  canvas.addEventListener('click', (e) => {
    const r = canvas.getBoundingClientRect();
    const p = [Math.round(((e.clientX - r.left) / r.width) * 1000) / 1000, Math.round(((e.clientY - r.top) / r.height) * 1000) / 1000];
    const max = type === 'line' ? 2 : 20;
    if (points.length >= max) { if (type === 'line') points = []; else return; }
    points.push(p); draw();
  });
  const valid = () => (type === 'line' ? points.length === 2 : points.length >= 3 && points.length <= 20);
  const onResize = () => draw();
  window.addEventListener('resize', onResize);

  const m = modal([
    h('h2', { text: `סימון אזור — ${cam.name}` }),
    typeChips,
    h('div', { class: 'zone-wrap', style: { marginTop: '8px' } }, img, canvas),
    h('div', { class: 'actions' },
      h('button', { class: 'btn primary', text: 'שמירה', onclick: () => { if (!valid()) return toast(type === 'line' ? 'צריך שתי נקודות' : 'צריך לפחות 3 נקודות', 'error'); onDone({ type, points }); m.close(); } }),
      h('button', { class: 'btn', text: 'בטל נקודה', onclick: () => { points.pop(); draw(); } }),
      h('button', { class: 'btn', text: 'כל התמונה', onclick: () => { onDone(null); m.close(); } }),
      h('button', { class: 'btn', text: 'ביטול', onclick: () => m.close() })),
    h('p', { class: 'muted small', text: 'הזיהוי וההתראות יפעלו רק בתוך האזור (או במעבר הקו). השינוי נשמר בלחיצה על "שמירה" בחלון המצלמה.' }),
  ], { wide: true, onClose: () => window.removeEventListener('resize', onResize) });
}

// ─── Login ───────────────────────────────────────────────────────────────────
let loginMode = 'login';   // 'login' | 'setup'

function showLogin(authSet) {
  loginMode = authSet ? 'login' : 'setup';
  $('login').classList.remove('hidden');
  $('login-intro').textContent = authSet ? '' : 'הגדרה ראשונה: בחר שם משתמש וסיסמה. הם יידרשו בכל כניסה לתוכנה.';
  $('login-btn').textContent = authSet ? 'כניסה' : 'יצירת משתמש';
  $('login-pass2-row').classList.toggle('hidden', authSet);
  $('login-forgot').classList.toggle('hidden', !authSet);
  $('login-error').textContent = '';
  $('login-pass').value = ''; $('login-pass2').value = '';
  ($('login-user').value ? $('login-pass') : $('login-user')).focus();
}

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const user = $('login-user').value.trim(), pass = $('login-pass').value;
  const err = $('login-error');
  if (loginMode === 'setup') {
    if (pass.length < 6) { err.textContent = 'סיסמה: לפחות 6 תווים'; return; }
    if (pass !== $('login-pass2').value) { err.textContent = 'הסיסמאות לא זהות'; return; }
  }
  $('login-btn').disabled = true; err.textContent = '';
  const r = loginMode === 'setup' ? await window.alarm.authSetup(user, pass) : await window.alarm.login(user, pass);
  $('login-btn').disabled = false;
  if (!r.ok) { err.textContent = r.error; $('login-pass').select(); return; }
  $('login').classList.add('hidden');
  $('login-pass').value = ''; $('login-pass2').value = '';
  startApp();
});

$('login-forgot').addEventListener('click', async () => {
  if (!await confirmBox('לאפס את המשתמש?', 'שם המשתמש והסיסמה יימחקו, וגם מפתח ה-API השמור (אי אפשר לקרוא אותו בלי הסיסמה). אחרי האיפוס תיצור משתמש חדש ותזין את מפתח ה-API מחדש בהגדרות.', 'איפוס')) return;
  await window.alarm.authReset();
  $('login-user').value = '';
  showLogin(false);
});

// Lock: forget the key in the main process and cover everything with the login.
// (Polling keeps running and simply fails until the next login.)
$('lock-btn').addEventListener('click', async () => {
  await window.alarm.logout();
  stopLive();
  for (const o of document.querySelectorAll('.fullscreen')) { stopMedia(o); o.remove(); }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('modal-root').replaceChildren();
  $('login-user').value = S.cfg?.user || '';
  showLogin(true);
});

$('acct-save').addEventListener('click', async () => {
  const out = $('acct-result');
  const user = $('acct-user-new').value.trim() || S.cfg.user, pass = $('acct-pass').value;
  if (pass.length < 6) { out.textContent = '✖ סיסמה חדשה: לפחות 6 תווים'; out.className = 'small c-red'; return; }
  if (pass !== $('acct-pass2').value) { out.textContent = '✖ הסיסמאות החדשות לא זהות'; out.className = 'small c-red'; return; }
  const r = await window.alarm.authChange($('acct-old').value, user, pass);
  if (!r.ok) { out.textContent = '✖ ' + r.error; out.className = 'small c-red'; return; }
  for (const id of ['acct-old', 'acct-user-new', 'acct-pass', 'acct-pass2']) $(id).value = '';
  S.cfg = await window.alarm.getConfig();
  renderSettings();
  out.textContent = '✔ נשמר'; out.className = 'small c-green';
});

// ─── Start ───────────────────────────────────────────────────────────────────
let started = false;
async function startApp() {
  if (started) return;
  started = true;
  S.cfg = await window.alarm.getConfig();
  renderSettings();
  renderControl();
  if (!S.cfg.serverUrl || !S.cfg.hasKey) showView('settings');
  pollLoop();
}

(async () => {
  const st = await window.alarm.authState();
  if (st.unlocked) { $('login').classList.add('hidden'); startApp(); }
  else showLogin(st.authSet);
})();
