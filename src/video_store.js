import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as log from "./log.js";

export const VIDEOS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "videos.json");

const _HOSTS = new Set(["tiktok.com", "www.tiktok.com", "m.tiktok.com"]);
const _PATH_RE = /^\/@[^/]+\/video\/(\d{5,25})\/?$/;

export function parseVideoUrl(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > 500) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== "https:") return null;
  if (!_HOSTS.has(url.hostname.toLowerCase())) return null;
  const m = url.pathname.match(_PATH_RE);
  if (!m) return null;
  return { url: `https://www.tiktok.com/@${url.pathname.split("/")[1].slice(1)}/video/${m[1]}`, id: m[1] };
}

export function parseVideos(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.videos) ? data.videos : null);
  if (!list) return { videos: [], invalid: 0 };
  const videos = [];
  const seen = new Set();
  let invalid = 0;
  for (const entry of list) {
    const parsed = parseVideoUrl(entry);
    if (!parsed) { invalid++; continue; }
    if (seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    videos.push(parsed);
  }
  return { videos, invalid };
}

export function loadVideos(file = VIDEOS_FILE) {
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (e) {
    if (e?.code !== "ENOENT") log.warn("video", `gagal membaca ${file}: ${e.message}`);
    return { videos: [], invalid: 0 };
  }
  let data;
  try { data = JSON.parse(raw.replace(/^\uFEFF/, "")); }
  catch (e) {
    log.warn("video", `JSON video tidak valid: ${e.message}`);
    return { videos: [], invalid: 0 };
  }
  const result = parseVideos(data);
  if (result.invalid) log.warn("video", `${result.invalid} entri video tidak valid diabaikan`);
  return result;
}

// Pilih video acak dan hindari video terakhir yang sudah terkirim secara berurutan.
export function pickVideo(videos, lastVideoId = "", rng = Math.random) {
  if (!Array.isArray(videos) || !videos.length) return null;
  const fresh = lastVideoId ? videos.filter((v) => v.id !== String(lastVideoId)) : videos;
  const pool = fresh.length ? fresh : videos;
  const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
  return pool[idx];
}
