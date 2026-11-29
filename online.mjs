// Menyalakan Temanberes di komputer ini DAN memberi alamat publik gratis lewat Cloudflare Quick Tunnel.
// Jalankan lewat jalankan-online.bat (Windows) atau: node online.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.chdir(__dirname);

const PORT = Number(process.env.PORT) || 3000;
const IS_WIN = process.platform === 'win32';
const LOCAL_BIN = path.join(__dirname, 'tools', IS_WIN ? 'cloudflared.exe' : 'cloudflared');
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const DOWNLOAD_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';

const say = (msg = '') => console.log(msg);
const die = (msg) => { console.error('\n' + msg + '\n'); process.exit(1); };

function works(bin) {
  const r = spawnSync(bin, ['--version'], { stdio: 'ignore', windowsHide: true });
  return !r.error && r.status === 0;
}

async function findCloudflared() {
  if (process.env.TB_CLOUDFLARED) {
    if (works(process.env.TB_CLOUDFLARED)) return process.env.TB_CLOUDFLARED;
    die(`TB_CLOUDFLARED menunjuk ke file yang tidak bisa dijalankan: ${process.env.TB_CLOUDFLARED}`);
  }
  if (works('cloudflared')) return 'cloudflared';
  if (fs.existsSync(LOCAL_BIN) && works(LOCAL_BIN)) return LOCAL_BIN;

  if (IS_WIN && process.arch === 'x64') {
    say('Mengunduh cloudflared (hanya sekali, mohon tunggu)...');
    try {
      const res = await fetch(DOWNLOAD_URL, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 5_000_000) throw new Error('unduhan tidak lengkap');
      await fsp.mkdir(path.dirname(LOCAL_BIN), { recursive: true });
      const tmp = LOCAL_BIN + '.part';
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, LOCAL_BIN);
    } catch (err) {
      die(
        `Gagal mengunduh cloudflared otomatis (${err.message}).\n` +
        'Pasang manual: buka cmd lalu ketik  winget install --id Cloudflare.cloudflared\n' +
        'lalu tutup jendela ini dan jalankan lagi. Kalau antivirus memblokir, izinkan file tools\\cloudflared.exe.',
      );
    }
    if (works(LOCAL_BIN)) return LOCAL_BIN;
    die('cloudflared terunduh tetapi tidak bisa dijalankan. Coba pasang manual lewat winget (lihat README).');
  }

  die(
    'cloudflared belum terpasang.\n' +
    'Pasang dari https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/ lalu jalankan lagi.',
  );
}

function readEnvFile() {
  try { return fs.readFileSync(path.join(__dirname, '.env'), 'utf8'); } catch { return ''; }
}
function envValue(text, key) {
  const m = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
}

function printChecks() {
  const envText = readEnvFile();
  const get = (k) => process.env[k] || envValue(envText, k);
  const dataDir = get('DATA_DIR') || path.join(__dirname, 'data');
  const pinOk = Boolean(get('ADMIN_PIN')) || fs.existsSync(path.join(dataDir, 'auth.json'));
  const mailOk = Boolean(get('SMTP_HOST') && get('SMTP_PASS'));

  say(mailOk
    ? 'Email   : SMTP terisi (email verifikasi dan notifikasi aktif)'
    : 'Email   : BELUM diatur. Isi SMTP_* di file .env agar email terkirim.');
  if (!pinOk) {
    say('PIN admin: BELUM dibuat. Buat dulu di http://localhost:' + PORT + '/admin (hanya bisa dari komputer ini).');
  }
}

function startTunnel(bin) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['tunnel', '--url', `http://localhost:${PORT}`, '--no-autoupdate'], { windowsHide: true });
    const tail = [];
    let found = false;
    const timer = setTimeout(() => {
      if (!found) { child.kill(); reject(new Error('Waktu habis menunggu alamat publik dari Cloudflare.\n' + tail.join('\n'))); }
    }, 60_000);

    const onData = (chunk) => {
      const text = String(chunk);
      text.split(/\r?\n/).filter(Boolean).forEach((l) => { tail.push(l); if (tail.length > 12) tail.shift(); });
      const m = text.match(URL_RE);
      if (m && !found) { found = true; clearTimeout(timer); resolve({ child, url: m[0] }); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => {
      if (!found) { clearTimeout(timer); reject(new Error(`cloudflared berhenti (kode ${code}).\n` + tail.join('\n'))); }
    });
  });
}

function copyToClipboard(text) {
  if (!IS_WIN) return;
  try {
    const p = spawn('clip', { windowsHide: true });
    p.on('error', () => {});
    p.stdin.on('error', () => {});
    p.stdin.end(text);
  } catch { /* abaikan */ }
}

function openBrowser(url) {
  const [cmd, args] = IS_WIN ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => {});
    p.unref();
  } catch { /* abaikan */ }
}

async function main() {
  say('==========================================');
  say('  Temanberes ONLINE (Cloudflare Tunnel)');
  say('==========================================\n');

  const bin = await findCloudflared();
  say('Membuat alamat publik, mohon tunggu beberapa detik...');

  let tunnel;
  try {
    tunnel = await startTunnel(bin);
  } catch (err) {
    die(
      'Gagal membuat alamat publik.\n' + err.message +
      '\n\nTips: pastikan internet aktif. Kalau ada file config.yaml di folder .cloudflared milikmu, ganti namanya sementara.',
    );
  }
  const publicUrl = tunnel.url;

  const server = spawn(process.execPath, ['server.js'], {
    stdio: 'inherit',
    env: { ...process.env, PUBLIC_URL: publicUrl, TRUST_PROXY: '1', PORT: String(PORT) },
  });

  let closing = false;
  const shutdown = (code = 0) => {
    if (closing) return;
    closing = true;
    for (const p of [server, tunnel.child]) { try { p.kill(); } catch { /* sudah mati */ } }
    setTimeout(() => process.exit(code), 400);
  };
  process.on('SIGINT', () => { say('\nMenghentikan...'); shutdown(0); });
  process.on('SIGTERM', () => shutdown(0));
  server.on('exit', (code) => { if (!closing) { say('Server berhenti.'); shutdown(code || 0); } });
  tunnel.child.on('exit', () => { if (!closing) { say('Koneksi tunnel terputus. Jalankan ulang untuk alamat baru.'); shutdown(1); } });

  say('');
  say('==========================================');
  say('  SITUS SUDAH ONLINE');
  say('  Alamat publik : ' + publicUrl);
  say('  Halaman admin : ' + publicUrl + '/admin');
  say('  Di komputer ini: http://localhost:' + PORT);
  say('==========================================');
  printChecks();
  say('');
  say('Alamat publik ini berganti setiap dijalankan ulang dan hanya aktif selama jendela ini terbuka.');
  say('Untuk berhenti: tekan Ctrl + C atau tutup jendela ini.');
  if (IS_WIN) say('(Alamat publik sudah disalin ke clipboard.)');
  say('');

  copyToClipboard(publicUrl);
  setTimeout(() => openBrowser(publicUrl), 6000);
}

main().catch((err) => die('Terjadi kesalahan: ' + err.message));
