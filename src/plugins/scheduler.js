import { getPendingStrangers } from "../core/api.js";
import { readSettings } from "../settings.js";
import { loadVideos, pickVideo, parseVideos } from "../video_store.js";
import { loadStreakTargets } from "../streak_targets.js";
import * as log from "../log.js";

let MESSAGE = ["STRIK", "STREAK", "API"];
let FALLBACK = ["API", "STREAK"];
let VIDEOS_OVERRIDE = null;

let RECIPIENTS = [];

const WIB = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Jakarta",
  hour: "2-digit", minute: "2-digit", hour12: false,
  hourCycle: "h23",
});

const TIMES = ["22:00"];

const QUOTES_URL = "https://quotes.liupurnomo.com/api/quotes?category=motivasi&page=1";
let QUOTES = [];

const _cfg = (bot) => readSettings(bot?._activeSession || "");
const _times = (bot) => {
  const t = _cfg(bot).times;
  return Array.isArray(t) ? t.slice(0, 1) : TIMES;
};

let CONFIRM_WAIT = 8000;
const SEND_TIMEOUT = 15000;
const CONFIRM_POLL_INTERVAL = 50;
let SEND_DELAY = 3000;

const STATE = Symbol.for("autostreak.scheduler.state");

export async function onStart(bot) {
  const state = bot[STATE] || (bot[STATE] = { started: false, sent: new Set(), usernames: null });
  if (state.started) return;
  state.started = true;
  await _sync(bot).catch((e) => log.error("scheduler", `sinkronisasi gagal: ${e.message || e}`));
  bot._schedulerTask = _loop(bot, state).catch(e => {
    log.error("scheduler", `loop berhenti: ${e}`);
    state.started = false;
  });
}

export function __setRecipientsForTest(recipients, messages) {
  RECIPIENTS = recipients.slice();
  if (messages) MESSAGE = Array.isArray(messages) ? messages : [messages];
}

export function __setConfirmWaitForTest(ms) {
  CONFIRM_WAIT = ms;
}

export function __setQuotesForTest(quotes) {
  QUOTES = Array.isArray(quotes) ? quotes : [];
}

export function __setVideosForTest(videos) {
  if (videos === null || videos === undefined) { VIDEOS_OVERRIDE = null; return; }
  VIDEOS_OVERRIDE = Array.isArray(videos) ? parseVideos(videos).videos : [];
}

export function __setSendDelayForTest(ms) {
  SEND_DELAY = Math.max(0, Number(ms) || 0);
}

export async function __sendForTest(bot) {
  const state = bot[STATE] || (bot[STATE] = { started: false, sent: new Set(), usernames: null });
  return await _send(bot, state);
}

const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function _withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function _waitForEcho(bot, clientId) {
  const deadline = Date.now() + CONFIRM_WAIT;
  while (true) {
    const echo = bot._sentEcho?.[clientId];
    if (echo && echo.msg_id) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await _sleep(Math.min(CONFIRM_POLL_INTERVAL, remaining));
  }
}

function _db(bot) {
  const db = bot._msgDb;
  if (!db) return null;
  db.exec("CREATE TABLE IF NOT EXISTS recipients(uid TEXT PRIMARY KEY, username TEXT)");
  db.exec("CREATE TABLE IF NOT EXISTS optout(uid TEXT PRIMARY KEY)");
  db.exec("CREATE TABLE IF NOT EXISTS consent(uid TEXT PRIMARY KEY, ts INTEGER)");
  db.exec("CREATE TABLE IF NOT EXISTS sent(uid TEXT, ts INTEGER)");
  db.exec("CREATE TABLE IF NOT EXISTS scheduler_meta(key TEXT PRIMARY KEY, value TEXT)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_sent ON sent(uid, ts)");
  return db;
}

function _getMeta(db, key) {
  try { return db.prepare("SELECT value FROM scheduler_meta WHERE key = ?").get(key)?.value || ""; }
  catch { return ""; }
}

function _setMeta(db, key, value) {
  try { db.prepare("INSERT OR REPLACE INTO scheduler_meta(key, value) VALUES (?,?)").run(key, String(value)); }
  catch (e) { log.warn("scheduler", `gagal menyimpan ${key}: ${e.message}`); }
}

function _sentToday(db, uid, day = _wibDay()) {
  try {
    return !!db.prepare(
      "SELECT 1 FROM sent WHERE uid = ? AND date(ts / 1000, 'unixepoch', '+7 hours') = ? LIMIT 1"
    ).get(uid, day);
  } catch { return false; }
}

function _markDelivered(bot, uid) {
  try { _db(bot).prepare("INSERT INTO sent(uid, ts) VALUES (?,?)").run(uid, Date.now()); }
  catch (e) { log.warn("scheduler", `gagal mencatat delivery ${uid}: ${e.message}`); }
}

// Hanya memperbarui username untuk penerima yang sudah memberi persetujuan eksplisit.
export function syncRecipients(bot, conversations) {
  const db = _db(bot);
  if (!db || !bot._ownUserId) return 0;
  const consented = new Set(db.prepare("SELECT uid FROM consent").all().map((r) => r.uid));
  const upsert = db.prepare("INSERT OR REPLACE INTO recipients(uid, username) VALUES (?,?)");
  const skip = new Set(db.prepare("SELECT uid FROM optout").all().map((r) => r.uid));
  let n = 0;
  for (const c of conversations || []) {
    const uid = _uidFromConv(c.conv_id || "", bot._ownUserId);
    if (!uid || uid === bot._ownUserId || skip.has(uid) || !consented.has(uid)) continue;
    upsert.run(uid, c.name || "");
    n++;
  }
  return n;
}

function _targets(bot) {
  if (RECIPIENTS.length) return RECIPIENTS.map(uid => ({ uid, username: "" }));
  const db = _db(bot);
  if (!db) return [];
  return db.prepare(
    `SELECT r.uid, r.username FROM recipients r
     JOIN consent c ON c.uid = r.uid
     WHERE r.uid NOT IN (SELECT uid FROM optout)
     ORDER BY r.username, r.uid`
  ).all().map(r => ({ uid: r.uid, username: r.username || "" }));
}

async function _quotes(total) {
  if (QUOTES.length) return QUOTES;
  try {
    const res = await fetch(`${QUOTES_URL}&limit=${total}`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    return (Array.isArray(body.data) ? body.data : [])
      .map((q) => String(q.text || "").trim())
      .filter(Boolean);
  } catch (e) {
    log.error("scheduler", `gagal mengambil kutipan: ${e}`);
    return [];
  }
}

const _wibDay = (ms = Date.now()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

const _wibClock = (ms = Date.now()) =>
  new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date(ms));

const _labelOf = (target, opts = {}) => {
  const name = opts.label || target?.username || "";
  return name ? `@${String(name).replace(/^@/, "")}` : String(target?.uid || "");
};

// consecutive days with at least one send, ending today (or yesterday while today has not sent yet)
export function streakDays(db, uid) {
  let days;
  try { days = db.prepare("SELECT DISTINCT date(ts / 1000, 'unixepoch', '+7 hours') d FROM sent WHERE uid = ?").all(uid).map((r) => r.d); }
  catch { return 0; }
  const set = new Set(days);
  let at = Date.parse(_wibDay() + "T00:00:00Z");
  if (!set.has(_wibDay(at))) at -= 86400000;
  let n = 0;
  while (set.has(_wibDay(at))) { n++; at -= 86400000; }
  return n;
}

export function totalStreak(db, uids) {
  return uids.reduce((sum, uid) => sum + streakDays(db, uid), 0);
}

const _streakText = (quote) => quote ? `streak for today\n\n${quote}` : MESSAGE[Math.floor(Math.random() * MESSAGE.length)];
const _fallbackText = () => FALLBACK[Math.floor(Math.random() * FALLBACK.length)];

export async function onMessage(bot, msg) {
  const text = msg.text.trim();
  if (text.toLowerCase() === "/blast") await _send(bot, bot[STATE]);
  if (/^\/streak$/i.test(text)) { await _sendStreak(bot); return; }

  if (/^\/liststreak$/i.test(text) && msg.sender_id && msg.conv_id?.startsWith("0:1:")) {
    const db = _db(bot);
    if (!db) return;
    try {
      const rows = db.prepare("SELECT uid, username FROM recipients ORDER BY username, uid").all();
      const body = rows.map((r, i) => `${i + 1}. ${r.username ? "@" + r.username : r.uid} - ${streakDays(db, r.uid)} hari`).join("\n");
      const total = totalStreak(db, rows.map((r) => r.uid));
      await bot.sendMessage({
        convId: msg.conv_id,
        text: `Autostreak list (${rows.length}) - total ${total} hari streak - kirim ${_times(bot).join(" and ")} WIB\n${body || "(kosong)"}`,
      });
    } catch (e) {
      log.error("scheduler", `liststreak: ${e}`);
    }
    return;
  }

  const cmd = text.match(/^\/autostreak(?:\s+(on|off))?$/i);
  if (!cmd || !msg.sender_id || !msg.conv_id || !msg.conv_id.startsWith("0:1:")) return;

  const db = _db(bot);
  if (!db) return;
  const action = (cmd[1] || "").toLowerCase();
  try {
    if (!action) {
      log.info("scheduler", `permintaan kirim manual dari ${msg.sender_id} di ${msg.conv_id}`);
      await _deliver(bot, { uid: msg.sender_id }, msg.conv_id, _videos(), { manual: true });
      return;
    }
    if (action === "on" || action === "off") {
      const profile = typeof bot.getUser === "function" ? await bot.getUser(msg.sender_id) : null;
      if (action === "on") {
        db.prepare("DELETE FROM optout WHERE uid = ?").run(msg.sender_id);
        db.prepare("INSERT OR REPLACE INTO consent(uid, ts) VALUES (?,?)").run(msg.sender_id, Date.now());
        db.prepare("INSERT OR REPLACE INTO recipients(uid, username) VALUES (?,?)")
          .run(msg.sender_id, profile?.unique_id || "");
      } else {
        db.prepare("INSERT OR REPLACE INTO optout(uid) VALUES (?)").run(msg.sender_id);
        db.prepare("DELETE FROM consent WHERE uid = ?").run(msg.sender_id);
        db.prepare("DELETE FROM recipients WHERE uid = ?").run(msg.sender_id);
      }
    }
    const reply = action === "on"
      ? `Autostreak enabled. You're on the list - streaks go out at ${_times(bot).join(" and ")} WIB.`
      : action === "off"
        ? "Autostreak disabled. You've been removed from the list."
        : "usage: /autostreak on | /autostreak off";
    await bot.sendMessage({ convId: msg.conv_id, text: reply });
  } catch (e) {
    log.error("scheduler", `autostreak: ${e}`);
  }
}

const _lastSyncLog = new Map();
async function _sync(bot) {
  if (typeof bot.getConversations !== "function") return;
  const conversations = await bot.getConversations();
  const n = syncRecipients(bot, conversations);
  const key = bot?._activeSession || "";
  if (_lastSyncLog.get(key) !== n) {
    _lastSyncLog.set(key, n);
    log.info("scheduler", `sinkronisasi: ${n} chat 1-on-1 dengan persetujuan`);
  }
}

export async function _checkStreak(bot, state = bot?.[STATE], opts = {}) {
  const { force = false, tag = "verifikasi" } = opts;
  if (!bot) return { error: "sesi tidak tersedia" };
  state ||= (bot[STATE] = { started: false, sent: new Set(), usernames: null });
  try {
    const convs = typeof bot.getConversations === "function" ? await bot.getConversations() : [];
    const expected = new Map();
    for (const t of _targets(bot)) expected.set(t.uid, t.username || t.uid);
    for (const t of loadStreakTargets()) if (!t.group) expected.set(t.uid, t.label || t.uid);
    const db = _db(bot);
    const sentRows = db
      ? db.prepare("SELECT DISTINCT uid FROM sent WHERE date(ts / 1000, 'unixepoch', '+7 hours') = ?").all(_wibDay())
      : [];
    const sentSet = new Set(sentRows.map((r) => r.uid));
    const missing = [...expected.keys()].filter((uid) => !sentSet.has(uid));
    if (!missing.length) {
      log.ok(tag, `sesi aktif, streak hari ini terkirim ke ${expected.size}/${expected.size} target`);
      return { total: expected.size, sent: expected.size, missing: [] };
    }
    const names = missing.map((uid) => `@${String(expected.get(uid)).replace(/^@/, "") || uid}`).join(", ");
    log.warn(tag, `sesi aktif, streak hari ini ${expected.size - missing.length}/${expected.size} target, belum: ${names}`);
    const now = new Date();
    const vparts = WIB.format(now).split(/[:\s]/);
    const nowMin = (parseInt(vparts[0]) || 0) * 60 + (parseInt(vparts[1]) || 0);
    const due = force || _times(bot).some((t) => {
      const [th, tm] = t.split(":").map(Number);
      return nowMin >= th * 60 + tm;
    });
    if (!due) {
      log.info(tag, "jadwal hari ini belum tiba, tidak mengirim ulang");
      return { total: expected.size, sent: expected.size - missing.length, missing };
    }
    log.info(tag, `mengirim ulang ke ${missing.length} target yang belum terkirim`);
    const videos = _videos();
    let first = true;
    let resent = 0;
    for (const uid of missing) {
      if (!first && SEND_DELAY > 0) await _sleep(SEND_DELAY);
      first = false;
      const label = expected.get(uid) || uid;
      try {
        const convId = await _resolveConvId(bot, uid, undefined, state);
        if (!convId) throw new Error("conversation id tidak ditemukan");
        const result = await _deliver(bot, { uid, username: label }, convId, videos, { label });
        if (result.ok) { resent++; log.ok(tag, `kirim ulang ke @${String(label).replace(/^@/, "")} berhasil`); }
        else if (result.unconfirmed) log.warn(tag, `kirim ulang ke @${String(label).replace(/^@/, "")} belum terkonfirmasi`);
        else if (result.skipped) log.info(tag, `@${String(label).replace(/^@/, "")} sudah tercatat hari ini`);
        else log.warn(tag, `kirim ulang ke @${String(label).replace(/^@/, "")} gagal`);
      } catch (e) {
        log.error(tag, `kirim ulang ke @${String(label).replace(/^@/, "")} gagal: ${e.message || e}`);
      }
    }
    return { total: expected.size, sent: expected.size - missing.length + resent, missing, resent };
  } catch (e) {
    log.warn(tag, `sesi bermasalah: ${e.message || e}`);
    return { error: e.message || String(e) };
  }
}

async function _loop(bot, state) {
  let lastSync = Date.now();
  let lastVerify = Date.now();
  while (true) {
    const now = new Date();
    if (Date.now() - lastSync > 10 * 60 * 1000) {
      lastSync = Date.now();
      await _sync(bot).catch((e) => log.error("scheduler", `sinkronisasi: ${e.message || e}`));
    }
    const verifyHours = Number(_cfg(bot).verifyHours ?? 3);
    if (verifyHours > 0 && Date.now() - lastVerify > verifyHours * 60 * 60 * 1000) {
      lastVerify = Date.now();
      await _checkStreak(bot, state);
    }
    const parts = WIB.format(now).split(/[:\s]/);
    const hh = parseInt(parts[0]) || 0;
    const mm = parseInt(parts[1]) || 0;

    for (const t of _times(bot)) {
      const [th, tm] = t.split(":").map(Number);
      const diffMin = (hh - th) * 60 + (mm - tm);
      if (diffMin >= 0 && diffMin < 60) {
        const key = `${_wibDay(now.getTime())} ${t}`;
        if (!state.sent.has(key)) {
          state.sent.add(key);
          log.info("scheduler", `jadwal ${t} WIB (susulan ${diffMin} menit), mulai kirim otomatis`);
          try { await _send(bot, state, { includeStreakTargets: true }); } catch (e) { log.error("scheduler", `pengiriman gagal: ${e}`); }
        }
      }
    }
    await _sleep(30000);
  }
}

function _convIdFor(bot, id) {
  if (id.includes(":")) return id;
  const [a, b] = BigInt(bot._ownUserId) < BigInt(id) ? [bot._ownUserId, id] : [id, bot._ownUserId];
  return `0:1:${a}:${b}`;
}

function _uidFromConv(convId, ownUserId) {
  const parts = convId.split(":");
  if (parts.length !== 4 || !convId.startsWith("0:1:")) return "";
  if (parts[2] === ownUserId) return parts[3];
  if (parts[3] === ownUserId) return parts[2];
  return "";
}

async function _usernameMap(bot, state) {
  if (state.usernames) return state.usernames;
  const ids = new Set(Object.keys(bot._userCache || {}));
  let conversations;
  try { conversations = await bot.getConversations(); } catch {}
  for (const c of conversations || []) {
    const uid = _uidFromConv(c.conv_id, bot._ownUserId);
    if (uid && uid !== bot._ownUserId) ids.add(uid);
  }
  if (bot._cookies) {
    try {
      for (const e of await getPendingStrangers(bot._cookies, bot._ownUserId)) {
        if (e.uid && e.uid !== bot._ownUserId) ids.add(e.uid);
      }
    } catch {}
  }

  const map = {};
  for (const uid of ids) {
    const profile = typeof bot.getUser === "function" ? await bot.getUser(uid) : null;
    if (profile?.unique_id) map[profile.unique_id.toLowerCase()] = uid;
  }
  state.usernames = map;
  return map;
}

async function _resolveConvId(bot, id, conversations, state) {
  if (!/^\d+$/.test(id) && !id.includes(":")) {
    const map = await _usernameMap(bot, state);
    const uid = map[id.replace(/^@/, "").toLowerCase()];
    if (!uid) {
      log.error("scheduler", `username "${id}" tidak ditemukan (belum ada chat/percakapan)`);
      return "";
    }
    return _convIdFor(bot, uid);
  }

  if (id.includes(":") || typeof bot.getConversations !== "function") {
    return _convIdFor(bot, id);
  }

  try {
    const list = conversations || await bot.getConversations();
    const conversation = list.find((entry) => {
      if (!entry.conv_id || !entry.conv_id.startsWith("0:1:")) return false;
      const parts = entry.conv_id.split(":");
      return parts.length === 4 &&
        (parts[2] === id || parts[3] === id) &&
        (parts[2] === bot._ownUserId || parts[3] === bot._ownUserId);
    });
    return conversation?.conv_id || _convIdFor(bot, id);
  } catch (e) {
    log.error("scheduler", `gagal memuat percakapan: ${e}`);
    return _convIdFor(bot, id);
  }
}

function _videos() {
  if (VIDEOS_OVERRIDE !== null) return VIDEOS_OVERRIDE;
  return loadVideos().videos;
}

async function _validDetail(bot, itemId) {
  if (typeof bot.getItem !== "function") throw new Error("getItem tidak tersedia");
  const detail = await bot.getItem(itemId);
  const item = detail?.itemInfo?.itemStruct;
  if (!item || !item.id) throw new Error("metadata item kosong");
  if (String(item.id) !== String(itemId)) throw new Error("id metadata tidak cocok");
  return detail;
}

async function _deliver(bot, target, convId, videos, opts = {}) {
  const db = _db(bot);
  if (!db) return { failed: true, reason: "database tidak tersedia" };
  const day = _wibDay();
  if (!opts.manual && _sentToday(db, target.uid, day)) {
    log.info("scheduler", `lewati ${target.uid}: sudah terkirim hari ini`);
    return { skipped: true };
  }
  if (bot.connected === false) return { failed: true, reason: "WebSocket belum terhubung" };
  if ((bot._sendRestrictedUntil || 0) > Date.now()) {
    return { failed: true, reason: "pengiriman sedang dibatasi TikTok" };
  }

  const label = _labelOf(target, opts);
  const lastVideoId = _getMeta(db, "last_video_id");
  const video = opts.forceText ? null : pickVideo(videos, lastVideoId);
  if (video) {
    let detail = null;
    let lastErr = null;
    for (let m = 1; m <= 2; m++) {
      try {
        detail = await _validDetail(bot, video.id);
        break;
      } catch (e) {
        lastErr = e;
        if (m < 2) await _sleep(1500);
      }
    }
    if (detail) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const result = await _withTimeout(
            Promise.resolve(bot.sendVideo(convId, video.id, 1, detail)),
            SEND_TIMEOUT, "sendVideo"
          );
          if (!Array.isArray(result) || result.length < 2 || !result[1]) {
            throw new Error("sendVideo mengembalikan hasil tidak valid");
          }
          if (await _waitForEcho(bot, result[1])) {
            _setMeta(db, "last_video_id", video.id);
            if (!opts.manual) _markDelivered(bot, target.uid);
            log.ok("scheduler", `terkirim ke ${label} pukul ${_wibClock()} WIB (video ${video.id})`);
            return { ok: true, type: "video", videoId: video.id };
          }
          log.warn("scheduler", `UNCONFIRMED video ke ${label} pukul ${_wibClock()} WIB (echo belum diterima)`);
          return { unconfirmed: true, type: "video", id: target.uid };
        } catch (e) {
          lastErr = e;
          log.warn("scheduler", `video ${video.id} gagal ke ${label} pukul ${_wibClock()} WIB (percobaan ${attempt}/2): ${e.message || e}`);
          if (attempt < 2) await _sleep(500);
        }
      }
    }
    log.warn("scheduler", `video ${video.id} batal, memakai teks fallback: ${lastErr?.message || "metadata gagal"}`);
  } else {
    log.info("scheduler", "daftar video kosong, memakai teks fallback");
  }

  const text = _fallbackText();
  try {
    const result = await _withTimeout(
      Promise.resolve(bot.sendMessage({ convId, text, isGroup: !!opts.isGroup })),
      SEND_TIMEOUT, "sendMessage"
    );
    if (!Array.isArray(result) || result.length < 2 || !result[1]) {
      throw new Error("sendMessage mengembalikan hasil tidak valid");
    }
    if (await _waitForEcho(bot, result[1])) {
      if (!opts.manual) _markDelivered(bot, target.uid);
      log.ok("scheduler", `terkirim ke ${label} pukul ${_wibClock()} WIB (teks ${text})`);
      return { ok: true, type: "text", text };
    }
    log.warn("scheduler", `UNCONFIRMED ke ${label} pukul ${_wibClock()} WIB (echo belum diterima)`);
    return { unconfirmed: true, type: "text", id: target.uid };
  } catch (e) {
    log.error("scheduler", `gagal ke ${label} pukul ${_wibClock()} WIB: ${e.message || e}`);
    return { failed: true, reason: e.message || String(e) };
  }
}

async function _send(bot, state, opts = {}) {
  const consent = _targets(bot);
  const extra = opts.includeStreakTargets ? loadStreakTargets().filter((t) => !t.group) : [];
  const seen = new Set(consent.map((t) => t.uid));
  const targets = [...consent];
  for (const t of extra) {
    if (!seen.has(t.uid)) { seen.add(t.uid); targets.push({ uid: t.uid, username: t.label }); }
  }
  log.info("scheduler", `mulai kirim ke ${targets.length} penerima (${consent.length} consent, ${targets.length - consent.length} target streak)`);
  const videos = _videos();
  let conversations;
  if (typeof bot.getConversations === "function" && targets.some(t => !t.uid.includes(":"))) {
    try { conversations = await bot.getConversations(); }
    catch (e) { log.error("scheduler", `gagal memuat percakapan: ${e}`); }
  }

  const summary = { delivered: 0, unconfirmed: [], failed: [], skipped: [] };
  let processed = 0;
  for (const target of targets) {
    if (processed > 0 && SEND_DELAY > 0) await _sleep(SEND_DELAY);
    processed++;
    const id = target.uid;
    let convId = "";
    try {
      convId = await _resolveConvId(bot, id, conversations, state);
      if (!convId) throw new Error("conversation id tidak ditemukan");
      const result = await _deliver(bot, target, convId, videos, { label: target.username || id });
      if (result.ok) summary.delivered++;
      else if (result.unconfirmed) summary.unconfirmed.push(target.username || id);
      else if (result.skipped) summary.skipped.push(target.username || id);
      else summary.failed.push(target.username || id);
    } catch (e) {
      summary.failed.push(target.username || id);
      log.error("scheduler", `gagal ${target.username || convId || id}: ${e.message || e}`);
    }
  }

  log.info("scheduler", `selesai: ${summary.delivered} terkirim, ${summary.unconfirmed.length} belum terkonfirmasi, ${summary.failed.length} gagal, ${summary.skipped.length} dilewati`);
  if (summary.unconfirmed.length) log.info("scheduler", `belum terkonfirmasi: ${summary.unconfirmed.join(", ")}`);
  if (summary.failed.length) log.info("scheduler", `gagal: ${summary.failed.join(", ")}`);
  return summary;
}

export async function _sendStreak(bot) {
  const targets = loadStreakTargets();
  const videos = _videos();
  const summary = { delivered: 0, unconfirmed: [], failed: [] };
  if (!targets.length) {
    log.warn("streak", "daftar target /streak kosong atau tidak valid");
    return summary;
  }
  log.info("streak", `memulai /streak ke ${targets.length} target`);
  let processed = 0;
  for (const target of targets) {
    if (processed > 0 && SEND_DELAY > 0) await _sleep(SEND_DELAY);
    processed++;
    try {
      if (target.group) {
        const result = await _deliver(bot, { uid: target.conv_id }, target.conv_id, videos, {
          manual: true, forceText: true, isGroup: true,
        });
        if (result.ok) summary.delivered++;
        else if (result.unconfirmed) summary.unconfirmed.push(target.label);
        else summary.failed.push(target.label);
        continue;
      }
      const convId = _convIdFor(bot, target.uid);
      const result = await _deliver(bot, { uid: target.uid, username: target.label }, convId, videos, {
        manual: true, label: target.label,
      });
      if (result.ok) summary.delivered++;
      else if (result.unconfirmed) summary.unconfirmed.push(target.label);
      else summary.failed.push(target.label);
    } catch (e) {
      summary.failed.push(target.label);
      log.error("streak", `gagal ke @${String(target.label).replace(/^@/, "")} pukul ${_wibClock()} WIB: ${e.message || e}`);
    }
  }
  log.info("streak", `selesai: ${summary.delivered} terkirim, ${summary.unconfirmed.length} belum terkonfirmasi, ${summary.failed.length} gagal`);
  return summary;
}
