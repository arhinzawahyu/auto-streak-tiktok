import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import * as log from "./log.js";
import { listSessions, readCookies, writeCookies, sessionDbPath, SESSION_DIR } from "./sessions.js";
import { lookupMany } from "./profile_lookup.js";
import { StreakTiktokClient } from "./client.js";
import { browserLogin } from "./browser_login.js";
import { DEFAULTS, readSettings, writeSettings } from "./settings.js";
import { _sendStreak, _checkStreak } from "./plugins/scheduler.js";

process.on("unhandledRejection", (e) => {
  log.warn("auto-streak-tiktok", `error tidak tertangani: ${e?.message || e}`);
});

console.clear();

function _input(hooks = {}) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const buffered = [];
  let waiting = null;
  rl.on("line", (line) => {
    if (waiting) { const done = waiting; waiting = null; done(line); }
    else buffered.push(line);
  });
  rl.on("close", () => { if (waiting) { const done = waiting; waiting = null; done(null); } });
  const next = async () => {
    if (buffered.length) return buffered.shift();
    return await new Promise((r) => { waiting = r; });
  };
  return { rl, next, ask: async (q) => { if (q) process.stdout.write(q); return next(); } };
}

const _parseTimes = (v) => String(v || "").split(",").map((t) => {
  const m = t.trim().replace(".", ":").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return "";
  const hh = Number(m[1]), mm = Number(m[2]);
  if (hh > 23 || mm > 59) return "";
  return `${String(hh).padStart(2, "0")}:${m[2]}`;
}).filter(Boolean);
const _wibClock = () => new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(new Date());
const _verifyHours = (s) => {
  const v = Number(Object.assign({ ...DEFAULTS }, readSettings(s)).verifyHours ?? 3);
  return v > 0 ? v : 0;
};
const _settingsText = (s) => {
  const v = { ...DEFAULTS, ...readSettings(s) };
  const vh = _verifyHours(s);
  return `${v.times.join(", ") || "-"} WIB | verifikasi ${vh > 0 ? `tiap ${vh} jam` : "nonaktif"}`;
};
const HELP_SECTIONS = [
  ["SESI", [
    ["login [nama]", "login QR"],
    ["list", "lihat daftar sesi"],
    ["start [username]", "jalankan sesi"],
    ["close [username]", "tutup sesi"],
    ["remove <username>", "hapus sesi"],
  ]],
  ["JADWAL & VERIFIKASI", [
    ["jam [HH:MM]", "atur jam kirim (WIB)"],
    ["set [HH:MM]", "alias jam"],
    ["settings [user] [HH:MM]", "atur jadwal sesi"],
    ["verifikasi [jam]", "cek otomatis tiap N jam"],
    ["cek", "lihat jam sekarang & jadwal"],
  ]],
  ["TARGET & LAINNYA", [
    ["streak", "kirim manual ke semua target"],
    ["cekstreak", "cek streak hari ini & kirim yang belum"],
    ["cari @nama1 @nama2 ...", "cek profil secara massal"],
    ["help", "tampilkan bantuan"],
    ["stop", "hentikan bot"],
  ]],
];
const _showHelp = () => {
  const s = log.style;
  const width = 58;
  log.line("");
  log.line(`  ${s.bold}${s.cyan}AUTO STREAK TIKTOK${s.reset} ${s.dim}konsol${s.reset}`);
  log.line(`  ${s.dim}${"─".repeat(width)}${s.reset}`);
  for (const [title, items] of HELP_SECTIONS) {
    log.line(`  ${s.bold}${s.yellow}${title}${s.reset}`);
    for (const [cmd, desc] of items) {
      log.line(`    ${s.green}${cmd.padEnd(26)}${s.reset} ${desc}`);
    }
    log.line("");
  }
  log.line(`  ${s.dim}${"─".repeat(width)}${s.reset}`);
  log.line("");
};

async function _runAll() {
  const bots = {};
  const botInstances = {};
  const _done = new Set();

  const _start = (username) => {
    if (bots[username] && !_done.has(username)) return;
    let bot;
    try {
      bot = new StreakTiktokClient({ username, managed: true });
    } catch (e) {
      log.error("auto-streak-tiktok", `can't start ${username}: ${e.message}`);
      return;
    }
    log.info("auto-streak-tiktok", `starting session: ${username}`);
    botInstances[username] = bot;
    _done.delete(username);
    bots[username] = bot.run().finally(() => _done.add(username));
  };

  const _closeSession = async (username) => {
    const bot = botInstances[username];
    if (bot) {
      try { await bot.closeSession(); }
      catch (e) { log.warn("auto-streak-tiktok", `error closing session ${username}: ${e}`); }
    }
    log.ok("auto-streak-tiktok", `session ${username} closed`);
  };

  const _stopSession = async (username) => {
    const bot = botInstances[username];
    if (bot) bot.stop();
    await bots[username];
    log.ok("auto-streak-tiktok", `session ${username} stopped`);
  };

  const _removeSession = async (username) => {
    if (!listSessions().includes(username)) throw new Error(`unknown session: ${username}`);
    await _stopSession(username);
    await _closeSession(username);
    fs.rmSync(path.join(SESSION_DIR, `${username}.json`), { force: true });
    fs.rmSync(sessionDbPath(username), { force: true });
    delete bots[username];
    delete botInstances[username];
    _done.delete(username);
    log.ok("auto-streak-tiktok", `session ${username} deleted`);
  };

  const _pick = async (ask, candidates, what) => {
    if (candidates.length === 1) return candidates[0];
    log.info("auto-streak-tiktok", `choose a session to ${what}:`);
    for (const [i, name] of candidates.entries()) log.info("auto-streak-tiktok", `  ${i + 1}. ${name}`);
    const choice = String((await ask("")) || "").trim();
    if (/^\d+$/.test(choice)) {
      const name = candidates[parseInt(choice) - 1];
      if (name) return name;
      log.warn("auto-streak-tiktok", "invalid number");
    }
    return candidates.includes(choice) ? choice : null;
  };

  const sessions = listSessions();
  if (!sessions.length) {
    log.warn("auto-streak-tiktok", "no session found. Type `login` to scan a QR (or drop cookies in session/<name>.json)");
  } else {
    for (const s of sessions) _start(s);
  }

  const { rl, next, ask } = _input();
  _showHelp();

  let stopping = false;
  while (true) {
      const line = await next();
    if (line === null) break;
    const [cmd, ...rest] = line.trim().split(/\s+/);
    const c = (cmd || "").toLowerCase();

    if (c === "login") {
      const saved = await browserLogin(rest[0] || null, ask)
        .catch((e) => { log.error("login", String(e)); return null; });
      if (saved) _start(saved.username);
    } else if (c === "list") {
      if (!listSessions().length) log.info("auto-streak-tiktok", "no sessions");
      for (const name of Object.keys(bots)) {
        log.info("auto-streak-tiktok", `  ${name}: ${_done.has(name) ? "stopped" : "active"}`);
      }
    } else if (c === "start") {
      const targets = rest[0] ? [rest[0]] : listSessions();
      for (const name of targets) {
        if (!listSessions().includes(name)) { log.warn("auto-streak-tiktok", `session not found: ${name}`); continue; }
        _start(name);
      }
    } else if (c === "close") {
      const active = Object.keys(bots).filter((n) => !_done.has(n));
      if (!active.length) { log.info("auto-streak-tiktok", "no active sessions to close"); continue; }
      const target = rest[0] || await _pick(ask, active, "close");
      if (!target) continue;
      if (!(target in bots)) { log.warn("auto-streak-tiktok", `session not found: ${target}`); continue; }
      await _closeSession(target);
    } else if (c === "remove") {
      if (!rest[0]) { log.warn("auto-streak-tiktok", "usage: remove <username>"); continue; }
      await _removeSession(rest[0]).catch((e) => log.error("auto-streak-tiktok", e.message));
    } else if (c === "cek" || c === "status") {
      const sessionsNow = listSessions();
      log.info("auto-streak-tiktok", `jam sekarang: ${_wibClock()} WIB`);
      if (!sessionsNow.length) log.warn("auto-streak-tiktok", "belum ada sesi");
      for (const s of sessionsNow) log.info("auto-streak-tiktok", `  ${s}: ${_settingsText(s)}`);
    } else if (c === "verifikasi" || (c === "settings" && String(rest[0] || "").toLowerCase() === "verifikasi")) {
      const args = c === "verifikasi" ? rest : rest.slice(1);
      let [target, jam] = args;
      const sessionsNow = listSessions();
      if (target && jam === undefined && sessionsNow.length === 1) { jam = target; target = sessionsNow[0]; }
      if (!target) target = sessionsNow[0];
      if (!target || !sessionsNow.includes(target)) { log.warn("auto-streak-tiktok", "sesi tidak ditemukan"); continue; }
      if (jam === undefined) {
        const vh = _verifyHours(target);
        log.info("auto-streak-tiktok", `verifikasi ${target}: ${vh > 0 ? `tiap ${vh} jam` : "nonaktif"}`);
        continue;
      }
      const hours = Number(String(jam).replace(",", "."));
      if (!Number.isFinite(hours) || hours < 0) { log.warn("auto-streak-tiktok", "contoh: verifikasi 2 (tiap 2 jam) atau verifikasi 0 (mati)"); continue; }
      writeSettings(target, { ...readSettings(target), verifyHours: hours });
      log.ok("auto-streak-tiktok", hours > 0 ? `verifikasi ${target} diset tiap ${hours} jam` : `verifikasi ${target} dinonaktifkan`);
    } else if (c === "settings" || c === "jam" || c === "set") {
      let [target, times] = rest;
      // dukung `settings 10:00` jika hanya ada satu sesi
      if (target && !listSessions().includes(target) && /^\d{1,2}[:.]\d{2}/.test(target) && !times) {
        const sessionsNow = listSessions();
        if (sessionsNow.length === 1) { times = target; target = sessionsNow[0]; }
      }
      if (!target) {
        const sessionsNow = listSessions();
        log.info("auto-streak-tiktok", `jam sekarang: ${_wibClock()} WIB`);
        if (!sessionsNow.length) log.warn("auto-streak-tiktok", "belum ada sesi");
        for (const s of sessionsNow) log.info("auto-streak-tiktok", `  ${s}: ${_settingsText(s)}`);
        log.info("auto-streak-tiktok", "contoh: settings 10:00   atau   settings <username> 10:00");
        continue;
      }
      if (!listSessions().includes(target)) { log.warn("auto-streak-tiktok", `session not found: ${target}`); continue; }
      if (!times) { log.info("auto-streak-tiktok", `${target}: ${_settingsText(target)}`); continue; }
      const t = _parseTimes(times);
      if (!t.length) { log.warn("auto-streak-tiktok", "format jam salah, gunakan HH:MM misal 10:00"); continue; }
      writeSettings(target, { ...readSettings(target), times: t });
      log.ok("auto-streak-tiktok", `jadwal ${target} diset ke ${t[0]} WIB`);
    } else if (c === "streak" || c === "/streak") {
      const activeName = Object.keys(botInstances).find((n) => !_done.has(n));
      if (!activeName) { log.warn("auto-streak-tiktok", "tidak ada sesi aktif"); continue; }
      try { await _sendStreak(botInstances[activeName]); }
      catch (e) { log.error("auto-streak-tiktok", `streak gagal: ${e.message || e}`); }
    } else if (c === "cekstreak") {
      const activeName = Object.keys(botInstances).find((n) => !_done.has(n));
      if (!activeName) { log.warn("auto-streak-tiktok", "tidak ada sesi aktif"); continue; }
      log.info("auto-streak-tiktok", "mengecek streak hari ini...");
      try { await _checkStreak(botInstances[activeName], undefined, { force: true, tag: "cekstreak" }); }
      catch (e) { log.error("auto-streak-tiktok", `cekstreak gagal: ${e.message || e}`); }
    } else if (c === "cari" || c === "lookup") {
      const names = rest.flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
      if (!names.length) { log.warn("auto-streak-tiktok", "usage: cari @nama1 @nama2 ..."); continue; }
      const activeSession = Object.keys(botInstances).find((n) => !_done.has(n)) || listSessions()[0] || null;
      log.info("auto-streak-tiktok", `mencari ${names.length} profil...`);
      const results = await lookupMany(names, activeSession);
      let found = 0;
      for (const r of results) {
        if (r.found) {
          found++;
          log.ok("auto-streak-tiktok", `  @${r.username} | ${r.nickname || "-"} | UID ${r.uid}`);
        } else {
          log.warn("auto-streak-tiktok", `  @${r.username} | tidak ditemukan (${r.reason})`);
        }
      }
      log.info("auto-streak-tiktok", `selesai: ${found} ditemukan, ${results.length - found} tidak ditemukan`);
    } else if (c === "help") {
      _showHelp();
    } else if (c === "stop") {
      stopping = true;
      for (const name of Object.keys(bots)) botInstances[name]?.stop();
      break;
    } else if (c) {
      log.warn("auto-streak-tiktok", `perintah tidak dikenal: ${c}`);
    }
  }
  rl.close();
  if (stopping) process.exit(0);
}

function _importCookies(filePath) {
  try {
    const p = writeCookies(readCookies(filePath));
    log.ok("cookies", `imported to ${p}, restart the bot to apply`);
  } catch (e) {
    log.error("cookies", String(e));
    process.exit(1);
  }
}

const args = process.argv.slice(2);

if (args[0] === "cookies") {
  _importCookies(args[1] || "cookies.json");
} else if (args[0] === "login") {
  const { rl, ask } = _input();
  browserLogin(args[1] || null, ask)
    .then(() => { rl.close(); process.exit(0); })
    .catch((e) => { log.error("login", String(e)); process.exit(1); });
} else if (args[0] === "session") {
  for (const s of listSessions()) log.info("auto-streak-tiktok", `session: ${s}`);
} else {
  void _runAll().catch((e) => log.error("auto-streak-tiktok", String(e)));
}
