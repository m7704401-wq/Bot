'use strict';

// ─── Load .env ───────────────────────────────────────────────────────────────
const _fs0  = require('fs');
const _path0 = require('path');
const _envPath = _path0.resolve(__dirname, '.env');
if (_fs0.existsSync(_envPath)) {
  _fs0.readFileSync(_envPath, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^\s*([^#=\s][^=\s]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  });
}

const fs    = require('fs');
const path  = require('path');
const https = require('https');
const http  = require('http');
const TelegramBot = require('node-telegram-bot-api');
const qrcode = require('qrcode');
const {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');

// ─── Config ───────────────────────────────────────────────────────────────────
const BOT_TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
if (!BOT_TOKEN) { console.error('❌  BOT_TOKEN مفقود في .env'); process.exit(1); }

const _adminRaw = process.env.ADMIN_ID || process.env.ADMIN_USER_ID;
if (!_adminRaw) { console.error('❌  ADMIN_ID مفقود في .env'); process.exit(1); }
const ADMIN_ID = Number(_adminRaw);
if (Number.isNaN(ADMIN_ID)) { console.error('❌  ADMIN_ID ليس رقماً صالحاً.'); process.exit(1); }

const CHECK_CONCURRENCY = Math.max(1, Number(process.env.CHECK_CONCURRENCY || 20));
const CHECK_DELAY_MS    = Math.max(0, Number(process.env.CHECK_DELAY_MS    || 0));
const SESSIONS_DIR      = path.resolve(process.env.SESSIONS_DIR || path.join(__dirname, 'sessions'));
const BATCH_SIZE        = 100;
const MAX_COPY_BUTTONS  = 90;

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

function isAdmin(id) { return Number(id) === ADMIN_ID; }

// ✅ تهيئة البوت مع دعم IPv4
const bot = new TelegramBot(BOT_TOKEN, {
  polling: true,
  request: {
    agentOptions: { keepAlive: true, family: 4 },
    url: "https://api.telegram.org",
  },
});

// ─── State ───────────────────────────────────────────────────────────────────
const userStates      = new Map();
const userFilePending = new Map();

// ─── Known Users ─────────────────────────────────────────────────────────────
const USERS_FILE = path.join(__dirname, 'users.json');
let knownUsers = fs.existsSync(USERS_FILE)
  ? JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'))
  : {};
function saveKnownUsers() { fs.writeFileSync(USERS_FILE, JSON.stringify(knownUsers, null, 2)); }
function trackUser(userId, chatId, username) {
  const key = String(userId);
  if (!knownUsers[key]) {
    knownUsers[key] = { chatId, username: username || null, firstSeen: Date.now(), lastSeen: Date.now() };
  } else {
    knownUsers[key].chatId = chatId;
    if (username) knownUsers[key].username = username;
    knownUsers[key].lastSeen = Date.now();
  }
  saveKnownUsers();
}

// ─── Banned Users ─────────────────────────────────────────────────────────────
const BANNED_FILE = path.join(__dirname, 'banned.json');
const bannedUsers = new Set(
  fs.existsSync(BANNED_FILE) ? JSON.parse(fs.readFileSync(BANNED_FILE, 'utf8')) : []
);
function saveBanned() { fs.writeFileSync(BANNED_FILE, JSON.stringify([...bannedUsers])); }
function banUser(id)   { bannedUsers.add(Number(id));    saveBanned(); }
function unbanUser(id) { bannedUsers.delete(Number(id)); saveBanned(); }
function isBanned(id)  { return bannedUsers.has(Number(id)); }

// ─── Invite Codes ─────────────────────────────────────────────────────────────
const CODES_FILE = path.join(__dirname, 'codes.json');
const AUTH_FILE  = path.join(__dirname, 'auth.json');
let inviteCodes    = fs.existsSync(CODES_FILE) ? JSON.parse(fs.readFileSync(CODES_FILE, 'utf8')) : {};
const authorizedUsers = new Set(
  fs.existsSync(AUTH_FILE) ? JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) : []
);
function saveCodes() { fs.writeFileSync(CODES_FILE, JSON.stringify(inviteCodes, null, 2)); }
function saveAuth()  { fs.writeFileSync(AUTH_FILE,  JSON.stringify([...authorizedUsers])); }

// ─── Protection Toggle ────────────────────────────────────────────────────────
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
let settings = fs.existsSync(SETTINGS_FILE)
  ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  : { protectionEnabled: true };
function saveSettings() { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); }
function isProtected()  { return settings.protectionEnabled; }
function toggleProtection() { settings.protectionEnabled = !settings.protectionEnabled; saveSettings(); return settings.protectionEnabled; }

function isAuthorized(id) { return isAdmin(id) || !isProtected() || authorizedUsers.has(Number(id)); }
function authorizeUser(id) { authorizedUsers.add(Number(id)); saveAuth(); }
function revokeUser(id)    { authorizedUsers.delete(Number(id)); saveAuth(); }
function generateCode(maxUses = 1, note = '') {
  const code = Math.random().toString(36).slice(2, 8).toUpperCase();
  inviteCodes[code] = { maxUses, uses: 0, note, createdAt: Date.now() };
  saveCodes();
  return code;
}
function useCode(code, userId) {
  const c = inviteCodes[code?.toUpperCase()];
  if (!c) return 'invalid';
  if (c.maxUses > 0 && c.uses >= c.maxUses) return 'expired';
  c.uses++;
  if (c.maxUses > 0 && c.uses >= c.maxUses) { delete inviteCodes[code.toUpperCase()]; }
  saveCodes();
  authorizeUser(userId);
  return 'ok';
}
function deleteCode(code) { delete inviteCodes[code?.toUpperCase()]; saveCodes(); }

// ─── Share Keys ───────────────────────────────────────────────────────────────
const SHARE_FILE = path.join(__dirname, 'share_keys.json');
let shareKeys = fs.existsSync(SHARE_FILE) ? JSON.parse(fs.readFileSync(SHARE_FILE, 'utf8')) : {};
function saveShareKeys() { fs.writeFileSync(SHARE_FILE, JSON.stringify(shareKeys, null, 2)); }
function generateShareKey(ownerUserId, maxUses = 0, note = '') {
  const code = 'S-' + Math.random().toString(36).slice(2, 8).toUpperCase();
  shareKeys[code] = { ownerUserId: Number(ownerUserId), maxUses, uses: 0, note, createdAt: Date.now() };
  saveShareKeys();
  return code;
}
function getShareKey(code) { return shareKeys[code?.toUpperCase()] || null; }
function useShareKey(code) {
  const k = shareKeys[code?.toUpperCase()];
  if (!k) return false;
  if (k.maxUses > 0 && k.uses >= k.maxUses) return false;
  k.uses++;
  saveShareKeys();
  return true;
}
function deleteShareKey(code) { delete shareKeys[code?.toUpperCase()]; saveShareKeys(); }

const USER_SHARE_MAP_FILE = path.join(__dirname, 'user_share_map.json');
let userShareMap = fs.existsSync(USER_SHARE_MAP_FILE)
  ? JSON.parse(fs.readFileSync(USER_SHARE_MAP_FILE, 'utf8'))
  : {};
function saveUserShareMap() { fs.writeFileSync(USER_SHARE_MAP_FILE, JSON.stringify(userShareMap, null, 2)); }
function setUserShareOwner(userId, ownerUserId) { userShareMap[String(userId)] = Number(ownerUserId); saveUserShareMap(); }
function getUserShareOwner(userId) { return userShareMap[String(userId)] || null; }
function getUserSharedSock(userId) {
  const ownerId = getUserShareOwner(userId);
  if (!ownerId) return null;
  const ownerState = userStates.get(Number(ownerId));
  if (!ownerState || ownerState.status !== 'ready' || !ownerState.sock) return null;
  return ownerState;
}

function getState(userId) {
  if (!userStates.has(userId)) {
    userStates.set(userId, {
      sock: null, status: 'disconnected', method: null, screen: 'main',
      pairingRequested: false, pairingCode: null,
      chatId: null, info: null, connectedAt: null, authenticatedAt: null,
      lastDisconnectReason: null, lastError: null, userId,
      username: null, lastPremiumUnused: [], lastConcatList: [],
      checks: { totalChecked: 0, registered: 0, unregistered: 0, errors: 0 },
    });
  }
  return userStates.get(userId);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function cleanNumber(raw) { return String(raw || '').replace(/\D+/g, ''); }
function escapeHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}
function hasSavedSession(userId) {
  return fs.existsSync(path.join(SESSIONS_DIR, `session-${userId}`, 'creds.json'));
}
function statusLabel(st) {
  switch (st.status) {
    case 'ready':           return '✅ مربوط وجاهز';
    case 'connecting':      return '⏳ جاري الاتصال...';
    case 'qr_pending':      return '📷 بانتظار مسح QR';
    case 'pairing_pending': return '📱 بانتظار رمز الربط';
    default:                return '❌ غير مربوط';
  }
}
function formatDuration(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const p = [];
  if (d) p.push(`${d}ي`); if (h) p.push(`${h}س`);
  if (m) p.push(`${m}د`); if (!d && !h) p.push(`${s % 60}ث`);
  return p.join(' ');
}
function formatDateTime(ts) {
  if (!ts) return '—';
  try { return new Date(ts).toLocaleString('ar-EG', { timeZone: 'Asia/Riyadh' }); }
  catch (_) { return new Date(ts).toISOString(); }
}
function chunkLines(lines, maxLen = 3800) {
  const chunks = []; let buf = '';
  for (const line of lines) {
    const next = buf ? buf + '\n' + line : line;
    if (next.length > maxLen) { if (buf) chunks.push(buf); buf = line; } else buf = next;
  }
  if (buf) chunks.push(buf);
  return chunks;
}
function downloadUrl(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, res => {
      const ch = []; let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > 6 * 1024 * 1024) { res.destroy(); reject(new Error('الملف كبير')); return; }
        ch.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(ch).toString('utf-8')));
      res.on('error', reject);
    }).on('error', reject);
  });
}
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─── Country Codes & Grouping ─────────────────────────────────────────────────
const COUNTRY_CODES = new Set([
  '1','7','20','27','30','31','32','33','34','36','39',
  '40','41','43','44','45','46','47','48','49',
  '51','52','53','54','55','56','57','58',
  '60','61','62','63','64','65','66',
  '81','82','84','86','90','91','92','93','94','95','98',
  '211','212','213','216','218','220','221','222','223','224','225','226','227','228','229',
  '230','231','232','233','234','235','236','237','238','239',
  '240','241','242','243','244','245','246','247','248','249',
  '250','251','252','253','254','255','256','257','258',
  '260','261','262','263','264','265','266','267','268','269',
  '290','291','297','298','299',
  '350','351','352','353','354','355','356','357','358','359',
 370','371','372','373','374','375','376','377','378','379',
  '380','381','382','383','385','386','387','389',
  '420','421','423','500','501','502','503','504','505','506','507','508','509',
  '590','591','592','593','594','595','596','597','598','599',
  '670','672','673','674','675','676','677','678','679',
  '680','681','682','683','685','686','687','688','689','690','691','692',
  '850','852','853','855','856','870','880','886',
  '960','961','962','963','964','965','966','967','968',
  '970','971','972','973','974','975','976','977',
  '992','993','994','995','996','998',
]);
function stripCountryCode(n) {
  for (let l = 3; l >= 1; l--) {
    if (COUNTRY_CODES.has(n.slice(0, l))) return n.slice(l);
  }
  return n;
}
function groupByPrefix(numbers) {
  const groups = {};
  for (const n of numbers) {
    const p = stripCountryCode(n).slice(0, 2);
    if (!groups[p]) groups[p] = [];
    groups[p].push(n);
  }
  return groups;
}
function groupBySubPrefix(numbers) {
  const groups = {};
  for (const n of numbers) {
    const p = stripCountryCode(n).slice(0, 3);
    if (!groups[p]) groups[p] = [];
    groups[p].push(n);
  }
  return groups;
}

// ─── Premium Number Detection (3+ أرقام متكررة) ──────────────────────────────
function isPremiumNumber(num) {
  const s = stripCountryCode(num);
  if (s.length < 4) return false;
  if (/(.)\1{2,}/.test(s)) return true;
  if (/^(.{2,3})\1+$/.test(s)) return true;
  let asc = true, desc = true;
  for (let i = 1; i < s.length; i++) {
    if (+s[i] - +s[i - 1] !== 1) asc = false;
    if (+s[i - 1] - +s[i] !== 1) desc = false;
  }
  if (asc || desc) return true;
  if (s === s.split('').reverse().join('')) return true;
  return false;
}

// ─── Concat Plus Numbers Detection ──────────────────────────────────────────
function isConcatPlusNumbers(text) {
  const trimmed = text.trim();
  const plusCount = (trimmed.match(/\+/g) || []).length;
  if (plusCount < 2) return false;
  if (/\n/.test(trimmed)) return false;
  const parts = trimmed.split('+').map(p => p.trim()).filter(p => p);
  if (parts.length < 2) return false;
  return parts.every(p => /^\d{7,15}$/.test(p));
}

function extractConcatPlusNumbers(text) {
  const parts = text.trim().split('+').map(p => p.trim()).filter(p => p);
  return parts.map(p => '+' + p);
}

// ─── Session Destroy ──────────────────────────────────────────────────────────
async function destroyClient(state) {
  const sock = state.sock;
  state.sock = null; state.status = 'disconnected'; state.pairingRequested = false;
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch (_) {}
    try { await Promise.race([sock.end(new Error('destroy')), new Promise(r => setTimeout(r, 2000))]); } catch (_) {}
  }
}

// ─── Keyboards ────────────────────────────────────────────────────────────────
function mainMenuKeyboard(userId) {
  const rows = [
    [
      { text: '🔗 ربط الحساب',    callback_data: 'menu_link' },
      { text: '♻️ استعادة الجلسة', callback_data: 'menu_restore' },
    ],
    [
      { text: '🔢 فحص الأرقام', callback_data: 'menu_check' },
      { text: '📊 الحالة',       callback_data: 'menu_status' },
    ],
    [{ text: '❓ مساعدة', callback_data: 'menu_help' }],
  ];
  if (isAdmin(userId)) {
    rows.push([{ text: '📢 رسالة جماعية لجميع المستخدمين', callback_data: 'menu_broadcast' }]);
    rows.push([
      { text: '👥 المستخدمون', callback_data: 'menu_users' },
      { text: '🎟️ أكواد الدعوة', callback_data: 'menu_codes' },
    ]);
    rows.push([
      { text: isProtected() ? '🔓 تعطيل الحماية' : '🔒 تفعيل الحماية', callback_data: 'admin_toggle_protect' },
      { text: '🚪 تسجيل خروج', callback_data: 'menu_logout' },
    ]);
  }
  return { inline_keyboard: rows };
}
function linkMenuKeyboard() {
  return { inline_keyboard: [
    [{ text: '📷 QR كود', callback_data: 'link_qr' }, { text: '📱 رقم الهاتف', callback_data: 'link_phone' }],
    [{ text: '🔙 رجوع', callback_data: 'back_main' }],
  ]};
}
function backKeyboard() {
  return { inline_keyboard: [[{ text: '🔙 رجوع', callback_data: 'back_main' }]] };
}
function statusKeyboard(state) {
  const row1 = [{ text: '🔄 تحديث', callback_data: 'menu_status' }];
  if (state.status === 'ready') row1.push({ text: '🔢 فحص', callback_data: 'menu_check' });
  else row1.push({ text: '🔗 ربط', callback_data: 'menu_link' });
  const rows = [row1];
  if (isAdmin(state.userId)) rows.push([
    { text: '👥 المستخدمون', callback_data: 'menu_users' },
    { text: '🚪 خروج', callback_data: 'menu_logout' },
  ]);
  rows.push([{ text: '🔙 رجوع', callback_data: 'back_main' }]);
  return { inline_keyboard: rows };
}

function buildResultKeyboard(userId, prefix) {
  let row1 = [];
  if (prefix === 'premium') {
    row1.push({ text: `🔁 جولة جديدة (مميزة)`, callback_data: 'check_all_premium' });
  } else if (prefix) {
    row1.push({ text: `🔁 جولة جديدة (${prefix})`, callback_data: `subpfx:${prefix}` });
  } else {
    row1.push({ text: `🔢 فحص أخرى`, callback_data: 'menu_check' });
  }
  row1.push({ text: `📋 قائمة البادئات`, callback_data: 'menu_file_list' });
  
  const row2 = [
    { text: `⭐ استخراج المميزة`, callback_data: `extract_premium:${userId}` },
    { text: '🏠 الرئيسية', callback_data: 'back_main' }
  ];
  return { inline_keyboard: [row1, row2] };
}

function buildPrefixMarkup(parentGroups, checked) {
  const btns = Object.keys(parentGroups).sort().map(p => {
    const total = parentGroups[p].length;
    const done  = Object.entries(checked).filter(([k]) => k.startsWith(p)).reduce((s, [,v]) => s + v.size, 0);
    const icon  = done >= total ? '✅' : done > 0 ? '🔄' : '📞';
    return { text: `${icon} ${p} (${total})`, callback_data: `pfx:${p}` };
  });
  const rows = [];
  for (let i = 0; i < btns.length; i += 4) rows.push(btns.slice(i, i + 4));
  
  rows.push([{ text: '⭐ استخراج وفحص الأرقام المميزة بالكامل', callback_data: 'check_all_premium' }]);
  rows.push([{ text: '🔙 رجوع', callback_data: 'back_main' }]);
  return { inline_keyboard: rows };
}
function buildSubPrefixMarkup(parentPrefix, subGroups, checked) {
  const btns = Object.keys(subGroups).filter(p => p.startsWith(parentPrefix)).sort().map(p => {
    const done = checked[p] ? checked[p].size : 0;
    const rem  = subGroups[p].length - done;
    const icon = rem === 0 ? '✅' : done > 0 ? '🔄' : '🔢';
    return { text: `${icon} ${p} (${rem})`, callback_data: `subpfx:${p}` };
  });
  const rows = [];
  for (let i = 0; i < btns.length; i += 4) rows.push(btns.slice(i, i + 4));
  rows.push([{ text: '↩️ رجوع للبادئات', callback_data: 'menu_file_list' }]);
  return { inline_keyboard: rows };
}

// ─── Screens ─────────────────────────────────────────────────────────────────
async function showMain(chatId, state) {
  if (!isAuthorized(state.userId)) { await promptInviteCode(chatId, state); return; }
  state.screen = 'main';
  await bot.sendMessage(chatId, `👋 <b>القائمة الرئيسية</b>\n\nالحالة: ${statusLabel(state)}`,
    { parse_mode: 'HTML', reply_markup: mainMenuKeyboard(state.userId) });
}
async function showLinkMenu(chatId, state) {
  state.screen = 'link';
  await bot.sendMessage(chatId, '🔗 اختر طريقة الربط:', { reply_markup: linkMenuKeyboard() });
}
async function showStatus(chatId, state) {
  state.screen = 'status';
  const lines = [`📊 <b>حالة الجلسة</b>`, '', `• الحالة: ${statusLabel(state)}`];
  lines.push(`• طريقة الربط: ${
    state.method === 'qr' ? 'QR كود' :
    state.method === 'phone' ? 'رقم الهاتف' :
    state.method === 'restore' ? 'استعادة محفوظة' :
    state.method === 'borrowed' ? '🔌 مستعارة' : '—'
  }`);
  if (state.info) {
    lines.push('', `👤 <b>معلومات الحساب</b>`);
    lines.push(`• الاسم: ${escapeHtml(state.info.name || '—')}`);
    lines.push(`• الرقم: <code>${escapeHtml(state.info.phone || '—')}</code>`);
  }
  if (state.connectedAt) {
    lines.push('', `⏱ <b>التوقيت</b>`);
    lines.push(`• الجاهزية: ${escapeHtml(formatDateTime(state.connectedAt))}`);
    lines.push(`• مدة الاتصال: ${escapeHtml(formatDuration(Date.now() - state.connectedAt))}`);
  }
  const c = state.checks;
  if (c?.totalChecked > 0) {
    lines.push('', `📈 <b>إحصائيات الفحص</b>`);
    lines.push(`• إجمالي: ${c.totalChecked} | ⭐ ${c.registered} | ❌ ${c.unregistered} | ⚠️ ${c.errors}`);
  }
  if (state.status === 'pairing_pending' && state.pairingCode)
    lines.push('', `🔑 رمز الربط: <code>${escapeHtml(state.pairingCode)}</code>`);
  if (state.lastError) lines.push(`⚠️ آخر خطأ: ${escapeHtml(String(state.lastError))}`);
  await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: statusKeyboard(state) });
}
async function showHelp(chatId, state) {
  state.screen = 'help';
  await bot.sendMessage(chatId,
    '📖 <b>طريقة الاستخدام</b>\n\n' +
    '1) اضغط «🔗 ربط الحساب» واختر QR أو رقم الهاتف.\n' +
    '2) بعد الربط أرسل ملف .txt/.csv مباشرة.\n' +
    '3) كل ضغطة = حتى 100 رقم عشوائي من البادئة المختارة.\n' +
    '4) النتائج: ✅ مستخدمة — ⭐ مميزة غير مستخدمة — ❌ عادية غير مستخدمة.\n\n' +
    '💡 <b>ميزة فصل الأرقام:</b>\n' +
    'أرسل أرقاماً متلاصقة بصيغة: <code>+9677XXXXXXX+9677XXXXXXX</code>\n' +
    'وسيتم إرجاعها كقائمة منظمة مع زر للفحص.\n\n' +
    '• «♻️ استعادة الجلسة» تُعيد الاتصال بجلسة محفوظة.' +
    (isAdmin(state.userId) ? '\n• 👥 «المستخدمون» — إدارة الجلسات.\n• 📢 «رسالة جماعية» — إرسال لجميع المستخدمين المسجلين.' : ''),
    { parse_mode: 'HTML', reply_markup: backKeyboard() });
}
async function promptCheck(chatId, state) {
  if (isBanned(state.userId)) {
    await bot.sendMessage(chatId, '🚫 أنت محظور من استخدام الفحص. تواصل مع الأدمن.');
    return;
  }
  if (state.status !== 'ready') {
    await bot.sendMessage(chatId, `⚠️ يجب الربط أولًا.\nالحالة: ${statusLabel(state)}`,
      { reply_markup: mainMenuKeyboard(state.userId) });
    return;
  }
  state.screen = 'awaiting_numbers';
  const total = state.checks.totalChecked;
  await bot.sendMessage(chatId,
    `📥 أرسل قائمة الأرقام أو ملف .txt/.csv الآن.\n(حتى ${BATCH_SIZE} رقم/رسالة)` +
    (total > 0 ? `\n📊 تم فحص <b>${total}</b> رقم في هذه الجلسة.` : ''),
    { parse_mode: 'HTML', reply_markup: backKeyboard() });
}
async function promptPhone(chatId, state) {
  state.screen = 'awaiting_phone';
  await bot.sendMessage(chatId,
    '📱 أرسل رقم هاتفك مع رمز الدولة بدون + (مثال: 9677xxxxxxxx)',
    { reply_markup: backKeyboard() });
}

// ─── Admin ────────────────────────────────────────────────────────────────────
async function showAdminUsers(chatId) {
  const active = [...userStates.entries()].filter(([, s]) => s.sock || s.status === 'ready');
  if (active.length === 0) {
    await bot.sendMessage(chatId, '👥 لا يوجد مستخدمون مرتبطون حاليًا.', { reply_markup: backKeyboard() });
    return;
  }
  const lines = [`👥 <b>المستخدمون المرتبطون (${active.length})</b>\n`];
  const rows = [];
  for (const [uid, s] of active) {
    const banned = isBanned(uid);
    const uname  = s.username ? `@${s.username}` : '—';
    lines.push(`• <code>${uid}</code> (${escapeHtml(uname)}) — ${escapeHtml(s.info?.name || '—')} | 📞 ${s.info?.phone || '—'} | ${statusLabel(s)}${banned ? ' | 🚫 محظور' : ''}`);
    rows.push([
      { text: `👤 ${s.info?.name || uid}`, callback_data: `admin_info_${uid}` },
      { text: '✉️ مراسلة', callback_data: `admin_dm_${uid}` },
      { text: '🔌 استخدام', callback_data: `admin_use_${uid}` },
    ]);
    rows.push([
      { text: '🚪 طرد', callback_data: `admin_kick_${uid}` },
      { text: banned ? '✅ رفع حظر' : '🚫 حظر', callback_data: banned ? `admin_unban_${uid}` : `admin_ban_${uid}` },
      { text: '🔑 كود مشاركة', callback_data: `admin_sharekey_${uid}` },
    ]);
  }
  rows.push([{ text: '🔙 رجوع', callback_data: 'back_main' }]);
  await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
}
async function showAdminCodes(chatId) {
  const codes = Object.entries(inviteCodes);
  const auth  = authorizedUsers.size;
  const lines = [`🎟️ <b>إدارة أكواد الدعوة</b>\n`, `👤 المصرّح لهم: <b>${auth}</b> مستخدم\n`];
  const rows  = [];
  if (codes.length === 0) {
    lines.push('لا توجد أكواد نشطة.');
  } else {
    for (const [code, c] of codes) {
      const usedOf = c.maxUses > 0 ? `${c.uses}/${c.maxUses}` : `${c.uses}/∞`;
      lines.push(`🔑 <code>${code}</code> — استخدم: ${usedOf}${c.note ? ' — ' + escapeHtml(c.note) : ''}`);
      rows.push([
        { text: `🔑 ${code} (${usedOf})`, callback_data: `code_info_${code}` },
        { text: '🗑️ حذف', callback_data: `code_del_${code}` },
      ]);
    }
  }
  rows.push([
    { text: '➕ كود لمرة واحدة', callback_data: 'code_gen_1' },
    { text: '➕ كود غير محدود', callback_data: 'code_gen_0' },
  ]);
  rows.push([{ text: '👥 المصرّح لهم', callback_data: 'code_authlist' }, { text: '🔙 رجوع', callback_data: 'back_main' }]);
  await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
}
async function showAuthList(chatId) {
  if (authorizedUsers.size === 0) {
    await bot.sendMessage(chatId, '👤 لا يوجد مستخدمون مصرّح لهم.', { reply_markup: { inline_keyboard: [[{ text: '🔙 رجوع', callback_data: 'menu_codes' }]] } });
    return;
  }
  const lines = [`👥 <b>المصرّح لهم (${authorizedUsers.size})</b>\n`];
  const rows  = [];
  for (const uid of authorizedUsers) {
    const s = userStates.get(uid);
    lines.push(`• <code>${uid}</code>${s?.info?.name ? ' — ' + escapeHtml(s.info.name) : ''}`);
    rows.push([
      { text: `🆔 ${uid}`, callback_data: `code_info_uid_${uid}` },
      { text: '🚫 سحب الصلاحية', callback_data: `code_revoke_${uid}` },
    ]);
  }
  rows.push([{ text: '🔙 رجوع', callback_data: 'menu_codes' }]);
  await bot.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
}
async function promptInviteCode(chatId, state) {
  state.screen = 'awaiting_invite_code';
  await bot.sendMessage(chatId,
    '🎟️ <b>البوت محمي بكود دعوة</b>\n\nأرسل كود الدعوة الخاص بك للمتابعة:',
    { parse_mode: 'HTML' });
}
async function adminKickUser(chatId, targetUserId) {
  const state = userStates.get(Number(targetUserId));
  if (!state) { await bot.sendMessage(chatId, '⚠️ المستخدم غير موجود.'); return; }
  const name = state.info?.name || targetUserId;
  await destroyClient(state);
  userFilePending.delete(Number(targetUserId));
  if (state.chatId) {
    try { await bot.sendMessage(state.chatId, '⚠️ تم إنهاء جلستك من قِبَل الأدمن.', { reply_markup: mainMenuKeyboard(Number(targetUserId)) }); } catch (_) {}
  }
  await bot.sendMessage(chatId, `✅ تم طرد ${escapeHtml(String(name))}.`, { reply_markup: backKeyboard() });
}

// ─── WhatsApp via Baileys ─────────────────────────────────────────────────────
async function startSession(userId, chatId, method, phoneNumber) {
  const state = getState(userId);
  state.userId = userId;
  await destroyClient(state);

  state.method = method; state.status = 'connecting';
  state.pairingRequested = false; state.pairingCode = null;
  state.chatId = chatId; state.lastError = null;

  try
