# auto-streak-tiktok

Bot DM dan pengingat streak harian TikTok untuk Node.js 24. Proyek ini berjalan langsung lewat WebSocket dan REST TikTok dengan protobuf buatan sendiri serta penanda tangan `X-Gnarly`, `X-Dynosaur`, dan `X-Bogus`. Saat bot berjalan, tidak ada browser yang dijalankan.

> Proyek ini memakai API internal TikTok dan tidak berafiliasi dengan TikTok. Gunakan dengan risiko sendiri.

## Fitur

- Kirim dan terima DM, reaksi, hapus pesan, dan tanda baca lewat WebSocket protobuf dengan dekompresi LZ4.
- Banyak akun dalam satu proses. Setiap sesi punya file cookie di `session/` dan database SQLite sendiri di `db/`.
- Login QR langsung dari terminal, atau impor cookie dari JSON, Netscape, dan header `Cookie:`.
- Scheduler harian dengan jadwal WIB, sinkronisasi chat 1-on-1, batas catch-up 60 menit, dan konfirmasi echo sebelum delivery dicatat.
- Video streak acak dari `db/videos.json`, rotasi `last_video_id` di SQLite, dan fallback teks `API` atau `STREAK`.
- Penerima otomatis wajib memberi persetujuan lewat `/autostreak on` dan bisa keluar lewat `/autostreak off`.
- Plugin di `src/plugins/` dimuat ulang otomatis saat file berubah.

## Kebutuhan

- Node.js 24 (diuji dengan `node:sqlite` bawaan).
- Chrome atau Brave hanya jika memakai login QR lewat terminal.
- Di server tanpa browser, taruh Chrome portabel di `bin/chrome-linux64/chrome` atau atur `AUTOSTREAK_CHROME`.
- Atur `AUTOSTREAK_BROWSER_WINDOW=1` jika ingin jendela browser login terlihat.

## Instalasi

```bash
npm install
```

## Mulai cepat

### 1. Login

Login QR:

```bash
npm run login
node src/main.js login namaakun
```

Impor cookie:

```bash
node src/main.js cookies cookies.json
```

File harus berisi `sessionid`. Hasil impor disimpan ke `session/_temp.json`, lalu ganti namanya menjadi `session/<username>.json`.

### 2. Jalankan bot

```bash
npm start
node index.js
```

Semua file di `session/*.json` akan dimuat. Bot tetap berjalan meskipun terminal tidak menerima perintah.

### 3. Isi daftar video

Salin `db/videos.example.json` menjadi `db/videos.json`, lalu ganti URL placeholder dengan URL video TikTok yang valid. Contoh format yang diterima:

```json
[
  "https://www.tiktok.com/@akun/video/7123456789012345678"
]
```

Jika file tidak ada, JSON rusak, atau daftar kosong, bot memakai fallback teks tanpa berhenti.

### 4. Video dan target `/streak`

- `db/videos.json` menyimpan daftar video. File ini tidak ikut di-commit.
- `db/streak_targets.json` menyimpan target manual `/streak`. Salin dari `db/streak_targets.example.json` dan isi UID yang valid. File ini juga tidak ikut di-commit.

## Perintah konsol

| Perintah | Fungsi |
| :--- | :--- |
| `login [nama]` | Login QR lalu langsung menjalankan sesi |
| `list` | Lihat sesi dan statusnya |
| `start [username]` | Jalankan satu atau semua sesi |
| `close [username]` | Logout dan tutup sesi aktif |
| `remove <username>` | Hapus sesi dan database sesi tersebut |
| `settings` | Lihat jadwal semua sesi |
| `settings 10:00` | Set jadwal jika hanya ada satu sesi |
| `settings <username> 10:00` | Set jadwal sesi tertentu dalam WIB |
| `jam 10:00` | Alias cepat untuk mengatur jam |
| `stop` | Hentikan semua sesi dan keluar |

## Perintah DM

| Perintah | Fungsi |
| :--- | :--- |
| `/autostreak on` | Setuju menerima streak harian dan masuk daftar penerima |
| `/autostreak off` | Keluar dari daftar penerima |
| `/autostreak` | Kirim satu streak acak ke chat pengirim saat itu juga |
| `/liststreak` | Lihat daftar penerima dan jumlah hari streak |
| `/blast` | Kirim streak ke semua penerima terdaftar sekarang juga |
| `/streak` | Kirim manual ke target di `db/streak_targets.json` |

## Cara kerja scheduler

1. Saat mulai dan setiap 10 menit, bot membaca percakapan 1-on-1 untuk memperbarui nama penerima yang sudah memberi persetujuan.
2. Pada jam WIB yang diset (default `22:00`, hanya jam pertama yang dipakai), bot mengirim ke penerima yang berstatus setuju dan belum menerima hari itu.
3. Jika bot menyala paling lambat 60 menit setelah jadwal dan belum mengirim hari itu, pengiriman tetap dilakukan.
4. Video dicoba paling banyak dua kali. Jika metadata gagal atau pengiriman gagal, bot mengirim teks `API` atau `STREAK`.
5. Delivery baru dicatat setelah echo WebSocket diterima. Pengiriman ganda di hari yang sama dilewati berdasarkan data SQLite.

## Login di panel

Jika panel tidak menyediakan terminal interaktif, lakukan login dari terminal lokal dan unggah file sesi, atau arahkan cookie ke proses. Jangan menaruh kredensial di repositori. Folder `session/`, `db/*.db`, `db/settings.json`, `db/videos.json`, dan `db/streak_targets.json` sudah masuk `.gitignore`.

## Struktur proyek

```text
index.js
src/
  main.js
  client.js
  browser_login.js
  login.js
  sessions.js
  settings.js
  config.js
  log.js
  video_store.js
  streak_targets.js
  core/
    api.js
    proto.js
    signer_client.js
  signers/
    xgnarly.js
    xdynosaur.js
    bogus.js
  plugins/
    scheduler.js
db/
  videos.example.json
  streak_targets.example.json
session/
```

## Lisensi

MIT. Lihat `LICENCE`.
