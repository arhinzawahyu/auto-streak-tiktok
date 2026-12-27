import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as log from "./log.js";

export const STREAK_TARGETS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "streak_targets.json");

export function loadStreakTargets(file = STREAK_TARGETS_FILE) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (e) {
    if (e?.code !== "ENOENT") log.warn("streak", `gagal membaca ${file}: ${e.message}`);
    return [];
  }
  const list = Array.isArray(data) ? data : (Array.isArray(data?.targets) ? data.targets : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.uid === "string" && /^\d{5,25}$/.test(item.uid)) {
      if (seen.has(item.uid)) continue;
      seen.add(item.uid);
      out.push({ uid: item.uid, group: false, label: item.username || item.uid });
    } else if (typeof item.conv_id === "string" && /^\d{5,25}$/.test(item.conv_id)) {
      if (seen.has(item.conv_id)) continue;
      seen.add(item.conv_id);
      out.push({ conv_id: item.conv_id, group: true, label: item.name || item.conv_id });
    }
  }
  return out;
}
