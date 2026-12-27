import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseVideos, loadVideos, pickVideo, parseVideoUrl, VIDEOS_FILE } from "./src/video_store.js";
import { buildVideoSharePacket } from "./src/core/proto.js";
import {
  __setRecipientsForTest, __setConfirmWaitForTest, __setVideosForTest, __setSendDelayForTest, __sendForTest,
} from "./src/plugins/scheduler.js";

let failed = 0;
function check(name, fn) {
  try {
    const detail = fn();
    console.log(`PASS ${name}${detail ? ` - ${detail}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} - ${e.message || e}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const V1 = "https://www.tiktok.com/@kreator/video/7111222233334444555";
const V2 = "https://www.tiktok.com/@kreator/video/7222333344445555666";

function makeDetail(id) {
  return {
    itemInfo: {
      itemStruct: {
        id,
        desc: "video bertema api",
        author: { id: "999", secUid: "MS4wLjABAAAA", avatarThumb: "https://p16-sign.tiktokcdn.com/avatar.jpeg" },
        video: {
          cover: "https://p16-sign.tiktokcdn.com/cover.jpeg",
          originCover: "https://p16-sign.tiktokcdn.com/origin.jpeg",
          width: 720, height: 1280,
        },
      },
    },
  };
}

function makeBot(mode = "ok") {
  const calls = { video: 0, text: 0, texts: [] };
  const bot = {
    _msgDb: new DatabaseSync(":memory:"),
    _ownUserId: "100",
    _activeSession: "dryrun",
    _cookies: {},
    connected: true,
    _sentEcho: {},
    _userCache: {},
    async getUser() { return { unique_id: "target" }; },
    async getConversations() { return []; },
    async getItem(id) {
      if (mode === "metadata-fail") return null;
      return makeDetail(id);
    },
    async sendVideo(convId, id) {
      calls.video++;
      if (mode === "video-fail") throw new Error("simulasi gagal kirim video");
      const packet = buildVideoSharePacket({
        convId, itemDetail: makeDetail(id), deviceId: "", sdkMsToken: "", shortId: 1,
      });
      const clientId = packet[2];
      if (mode !== "no-echo") bot._sentEcho[clientId] = { conv_id: convId, msg_id: 9001, client_id: clientId };
      return [800, clientId];
    },
    async sendMessage({ convId, text }) {
      calls.text++;
      calls.texts.push(text);
      const clientId = crypto.randomUUID();
      if (mode !== "no-echo") bot._sentEcho[clientId] = { conv_id: convId, msg_id: 9002, client_id: clientId };
      return [7305620471088775430, clientId];
    },
  };
  return { bot, calls };
}

console.log("=== DRY RUN VIDEO SCHEDULER (tanpa jaringan/DM) ===");

check("validasi URL video valid", () => {
  const v = parseVideoUrl(V1);
  assert(v && v.id === "7111222233334444555", "URL valid ditolak");
  return v.id;
});

check("validasi URL invalid diabaikan", () => {
  const r = parseVideos([
    V1, "http://www.tiktok.com/@a/video/7111222233334444555",
    "https://evil.example/@a/video/7111222233334444555",
    "https://www.tiktok.com/t/ZTshort/", 123, null, "bukan url",
    "https://www.tiktok.com/@a/video/7111222233334444555?x=1",
  ]);
  assert(r.videos.length === 1, `harus 1 valid, dapat ${r.videos.length}`);
  assert(r.invalid === 6, `harus 6 invalid, dapat ${r.invalid}`);
  return `valid=${r.videos.length} invalid=${r.invalid}`;
});

check("file contoh hanya placeholder (0 valid, 2 invalid)", () => {
  const example = loadVideos(new URL("./db/videos.example.json", import.meta.url));
  assert(example.videos.length === 0, "placeholder tidak boleh lolos validasi");
  return `valid=${example.videos.length} invalid=${example.invalid}`;
});

check("db/videos.json terbaca tanpa crash", () => {
  const r = loadVideos(VIDEOS_FILE);
  assert(Array.isArray(r.videos), "hasil harus array");
  return `valid=${r.videos.length} invalid=${r.invalid}`;
});

check("JSON rusak tidak cause crash", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videos-dry-"));
  const file = path.join(dir, "videos.json");
  fs.writeFileSync(file, "{rusak");
  const r = loadVideos(file);
  fs.rmSync(dir, { recursive: true, force: true });
  assert(r.videos.length === 0, "harus kosong");
  return "fallback kosong";
});

check("anti-pengulangan berurutan", () => {
  const videos = parseVideos([V1, V2]).videos;
  let last = "";
  for (let i = 0; i < 20; i++) {
    const picked = pickVideo(videos, last, () => 0);
    assert(picked.id !== last, `video berulang ${picked.id}`);
    last = picked.id;
  }
  const single = pickVideo([videos[0]], videos[0].id);
  assert(single && single.id === videos[0].id, "satu video harus tetap terpilih");
  return "20 iterasi tanpa berulang";
});

check("pembentukan payload berdasarkan buildVideoSharePacket asli", () => {
  const detail = makeDetail("7111222233334444555");
  const packet = buildVideoSharePacket({
    convId: "0:1:100:200", itemDetail: detail, deviceId: "device-test",
    sdkMsToken: "token-test", ttPublicKey: "", ttClientData: "", shortId: 1,
  });
  const [buf, msgType, clientId] = packet;
  assert(Buffer.isBuffer(buf) && buf.length > 100, "paket tidak valid");
  assert(String(msgType) === "7524577932753895688", "msg_type video salah");
  assert(/^[0-9a-f-]{36}$/.test(clientId), "clientId tidak valid");
  const text = buf.toString("utf8");
  assert(text.includes("7111222233334444555"), "itemId tidak ada di payload");
  assert(text.includes(clientId), "clientId tidak ada di payload");
  assert(text.includes("0:1:100:200"), "convId tidak ada di payload");
  return `bytes=${buf.length} msgType=${msgType} clientId=${clientId.slice(0, 8)}...`;
});

async function scenario(name, mode, videos, expected) {
  __setRecipientsForTest(["200"]);
  __setSendDelayForTest(0);
  __setConfirmWaitForTest(mode === "no-echo" ? 40 : 300);
  __setVideosForTest(videos);
  const { bot, calls } = makeBot(mode);
  const res = await __sendForTest(bot);
  const last = bot._msgDb.prepare("SELECT value FROM scheduler_meta WHERE key='last_video_id'").get()?.value || "";
  const sent = bot._msgDb.prepare("SELECT COUNT(*) c FROM sent").get().c;
  expected({ res, calls, last, sent });
  return `delivered=${res.delivered} unconfirmed=${res.unconfirmed.length} failed=${res.failed.length} videoCalls=${calls.video} textCalls=${calls.text} last=${last || "-"} sentRows=${sent}`;
}

const results = [];
for (const [name, fn] of [
  ["video sukses + simpan last_video_id", () => scenario("ok", "ok", [V1, V2], ({ res, calls, last, sent }) => {
    assert(res.delivered === 1 && calls.video === 1 && calls.text === 0, "harus kirim video saja");
    assert(last && sent === 1, "last_video_id/sent tidak tercatat");
  })],
  ["video gagal 2x -> fallback teks API/STREAK", () => scenario("vf", "video-fail", [V1], ({ res, calls, last, sent }) => {
    assert(calls.video === 2, `video harus dicoba 2x, dapat ${calls.video}`);
    assert(calls.text === 1 && ["API", "STREAK"].includes(calls.texts[0]), "fallback teks salah");
    assert(res.delivered === 1 && last === "" && sent === 1, "status fallback salah");
  })],
  ["metadata gagal -> fallback teks", () => scenario("mf", "metadata-fail", [V1], ({ res, calls, sent }) => {
    assert(calls.video === 0 && calls.text === 1 && res.delivered === 1 && sent === 1, "fallback metadata salah");
  })],
  ["daftar video kosong -> fallback teks", () => scenario("empty", "ok", [], ({ res, calls, sent }) => {
    assert(calls.video === 0 && calls.text === 1 && res.delivered === 1 && sent === 1, "fallback kosong salah");
  })],
  ["echo tidak datang -> UNCONFIRMED tanpa fallback", () => scenario("noecho", "no-echo", [V1], ({ res, calls, last, sent }) => {
    assert(calls.video === 1 && calls.text === 0, "tidak boleh fallback saat echo belum datang");
    assert(res.unconfirmed.length === 1 && last === "" && sent === 0, "tidak boleh catat delivery");
  })],
]) {
  try {
    const detail = await fn();
    console.log(`PASS ${name} - ${detail}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name} - ${e.message || e}`);
  }
}

// Uji tidak dobel di hari yang sama
try {
  __setRecipientsForTest(["200"]);
  __setSendDelayForTest(0);
  __setConfirmWaitForTest(300);
  __setVideosForTest([]);
  const { bot, calls } = makeBot("ok");
  await __sendForTest(bot);
  const second = await __sendForTest(bot);
  assert(second.skipped.length === 1 && calls.text === 1, "pengiriman ganda hari yang sama");
  console.log(`PASS hindari pengiriman ganda sehari - skipped=${second.skipped.length} textCalls=${calls.text}`);
} catch (e) {
  failed++;
  console.log(`FAIL hindari pengiriman ganda sehari - ${e.message || e}`);
}

console.log(`=== SELESAI: ${failed === 0 ? "SEMUA LULUS" : failed + " GAGAL"} ===`);
process.exit(failed ? 1 : 0);
