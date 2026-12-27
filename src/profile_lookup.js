import { loadSession } from "./sessions.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

function _cookieHeader(cookies) {
  if (!cookies) return "";
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
}

export function parseProfileHtml(username, html) {
  const uname = String(username).replace(/^@/, "").toLowerCase();
  const idx = html.toLowerCase().indexOf(`"uniqueid":"${uname}"`);
  if (idx < 0) return null;
  const start = Math.max(0, idx - 600);
  const around = html.slice(start, idx + 600);
  const idm = around.match(/"id":"(\d{10,25})"/);
  if (!idm) return null;
  const nick = around.match(/"nickname":"([^"]*)"/);
  return { uid: idm[1], username: uname, nickname: nick ? nick[1] : "" };
}

export async function lookupUsername(username, cookies) {
  const clean = String(username).trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9._]{1,32}$/.test(clean)) return { username: clean, found: false, reason: "format tidak valid" };
  try {
    const r = await fetch(`https://www.tiktok.com/@${encodeURIComponent(clean)}`, {
      headers: {
        "User-Agent": UA,
        "Cookie": _cookieHeader(cookies),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(15000),
    });
    const html = await r.text();
    if (r.status !== 200) return { username: clean, found: false, reason: `HTTP ${r.status}` };
    const p = parseProfileHtml(clean, html);
    if (!p) return { username: clean, found: false, reason: "profil tidak ditemukan" };
    return { ...p, found: true };
  } catch (e) {
    return { username: clean, found: false, reason: e.message || String(e) };
  }
}

export async function lookupMany(usernames, sessionName = null) {
  let cookies = null;
  try { cookies = sessionName ? loadSession(sessionName) : null; } catch {}
  const out = [];
  for (const u of usernames) {
    out.push(await lookupUsername(u, cookies));
  }
  return out;
}
