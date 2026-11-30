import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth } from './auth.js';
import { isDirectLocalRequest } from './local-only.js';

// Muat file .env bila ada (Node 20.12+), tanpa dependensi tambahan
try { process.loadEnvFile(); } catch { /* .env tidak wajib */ }

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// DATA_DIR bisa diarahkan ke disk permanen milik hosting (mis. /var/data)
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const AREAS_FILE = path.join(DATA_DIR, 'areas.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');

const DEFAULT_AREAS = [
  {
    id: 'Bogor',
    nama: 'Kota & Kab. Bogor',
    status: 'ready',
    badge: 'Ready',
    desc: 'Layanan penuh ready: basmi rayap, cuci motor/mobil, kuras toren, bersih rumah, stepin, ojek langganan & pendamping RS.',
    wilayahList: ['Kota Bogor', 'Kabupaten Bogor'],
  },
  {
    id: 'Jakarta',
    nama: 'Jakarta',
    status: 'soon',
    badge: 'Segera Hadir',
    desc: 'Belum tersedia saat ini. Fokus operasional masih di Kota & Kabupaten Bogor.',
    wilayahList: ['Jakarta'],
  },
  {
    id: 'Depok',
    nama: 'Depok',
    status: 'soon',
    badge: 'Segera Hadir',
    desc: 'Dalam rencana ekspansi wilayah setelah layanan Bogor matang.',
    wilayahList: ['Depok'],
  },
  {
    id: 'Tangerang',
    nama: 'Tangerang & Tangsel',
    status: 'soon',
    badge: 'Segera Hadir',
    desc: 'Belum tersedia saat ini. Menunggu jadwal pembukaan area baru.',
    wilayahList: ['Tangerang', 'Tangerang Selatan'],
  },
  {
    id: 'Bekasi',
    nama: 'Kota & Kab. Bekasi',
    status: 'soon',
    badge: 'Segera Hadir',
    desc: 'Belum tersedia saat ini. Menunggu jadwal pembukaan area baru.',
    wilayahList: ['Kota Bekasi', 'Kabupaten Bekasi'],
  },
  {
    id: 'Bandung',
    nama: 'Bandung & Sekitarnya',
    status: 'soon',
    badge: 'Segera Hadir',
    desc: 'Dalam rencana ekspansi cabang berikutnya.',
    wilayahList: ['Bandung'],
  },
];

const SOON_DEFAULT_DESCS = new Set(
  DEFAULT_AREAS.filter((a) => a.status === 'soon').map((a) => a.desc)
);
const READY_DEFAULT_DESCS = new Set(
  DEFAULT_AREAS.filter((a) => a.status === 'ready').map((a) => a.desc)
);

let areasCache = null;
let authCache = null;
const sessions = new Map();
const loginAttempts = new Map();

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const RATE_LIMIT_WINDOW_MS = 1000 * 60 * 5; // 5 minutes
const MAX_LOGIN_ATTEMPTS = 10;

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

function normalizeArea(raw) {
  const status = raw?.status === 'ready' ? 'ready' : 'soon';
  const id = String(raw?.id || '').trim();
  const nama = String(raw?.nama || id).trim();
  const badge = status === 'ready' ? 'Ready' : 'Segera Hadir';
  const desc = String(raw?.desc || '').trim();
  const wilayahList = Array.isArray(raw?.wilayahList)
    ? raw.wilayahList.map((w) => String(w).trim()).filter(Boolean)
    : [nama];

  return {
    id,
    nama,
    status,
    badge,
    desc,
    wilayahList: wilayahList.length ? wilayahList : [nama],
  };
}

async function loadAreas() {
  if (areasCache) return areasCache;
  try {
    const raw = await fs.readFile(AREAS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      areasCache = parsed.map(normalizeArea).filter((a) => a.id && a.nama);
      return areasCache;
    }
  } catch {
    // Initialize with default areas if missing or unreadable
  }
  areasCache = DEFAULT_AREAS.map(normalizeArea);
  await saveAreas(areasCache);
  return areasCache;
}

async function saveAreas(areas) {
  areasCache = areas.map(normalizeArea);
  try {
    await ensureDataDir();
    await fs.writeFile(AREAS_FILE, JSON.stringify(areasCache, null, 2), 'utf8');
  } catch (err) {
    console.warn('Gagal menulis data/areas.json, memakai memori sementara:', err.message);
  }
  return areasCache;
}

async function loadAuthRecord() {
  if (authCache) return authCache;
  try {
    const raw = await fs.readFile(AUTH_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.salt === 'string' && typeof parsed.hash === 'string') {
      authCache = parsed;
      return authCache;
    }
  } catch {
    // No stored auth yet
  }
  return null;
}

async function saveAuthPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
  authCache = { salt, hash, updatedAt: new Date().toISOString() };
  await ensureDataDir();
  await fs.writeFile(AUTH_FILE, JSON.stringify(authCache, null, 2), 'utf8');
  return authCache;
}

function getEnvPin() {
  const val = process.env.ADMIN_PIN;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

async function isPinConfigured() {
  if (getEnvPin()) return true;
  const rec = await loadAuthRecord();
  return Boolean(rec);
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function verifyPin(pin) {
  const envPin = getEnvPin();
  if (envPin) {
    return safeEqualText(pin, envPin);
  }
  const rec = await loadAuthRecord();
  if (!rec) return false;
  const derived = crypto.scryptSync(String(pin), rec.salt, 64).toString('hex');
  return safeEqualText(derived, rec.hash);
}

function createSession() {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

function extractBearerToken(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

function isTokenValid(token) {
  if (!token) return false;
  const sess = sessions.get(token);
  if (!sess) return false;
  if (Date.now() > sess.expiresAt) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function requireAdmin(req, res, next) {
  const token = extractBearerToken(req);
  if (!isTokenValid(token)) {
    return res.status(401).json({ error: 'Sesi admin tidak valid atau sudah berakhir.' });
  }
  req.adminToken = token;
  next();
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

function recordFailedAttempt(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailedAttempts(ip) {
  loginAttempts.delete(ip);
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp);
}

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.use(express.json({ limit: '64kb' }));

// Akun customer: daftar, login, logout, verifikasi email
const auth = createAuth();
auth.mount(app);

// Admin: daftar customer yang sudah mendaftar (tanpa hash kata sandi)
app.get('/api/admin/customers', requireAdmin, async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ customers: await auth.listCustomers() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Gagal memuat daftar customer.' });
  }
});

// Block direct static access to server internals & data files
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (
    p === '/server.js' ||
    p === '/auth.js' ||
    p.startsWith('/node_modules') ||
    p === '/package.json' ||
    p === '/package-lock.json' ||
    p.startsWith('/python') ||
    p.startsWith('/php') ||
    p.startsWith('/wordpress') ||
    p.startsWith('/data') ||
    p.startsWith('/.env') ||
    p.startsWith('/.git')
  ) {
    return res.status(404).end();
  }
  next();
});

// Public endpoint: read-only list of service areas
app.get('/api/areas', async (_req, res) => {
  try {
    const areas = await loadAreas();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ areas });
  } catch (err) {
    res.status(500).json({ error: 'Gagal memuat daftar wilayah.' });
  }
});

// Admin auth status
app.get('/api/admin/status', async (req, res) => {
  const configured = await isPinConfigured();
  const authenticated = isTokenValid(extractBearerToken(req));
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    configured,
    authenticated,
    envManaged: Boolean(getEnvPin()),
  });
});

// First-time admin PIN setup (only when not configured yet)
app.post('/api/admin/setup', async (req, res) => {
  // PIN pertama hanya boleh dibuat langsung dari komputer ini, supaya orang lain
  // tidak bisa merebut admin lewat alamat publik (tunnel/hosting) sebelum Anda.
  if (!isDirectLocalRequest(req)) {
    return res.status(403).json({
      error: 'PIN pertama hanya bisa dibuat dari komputer server di http://localhost:3000/admin, atau isi ADMIN_PIN di file .env.',
    });
  }
  if (await isPinConfigured()) {
    return res.status(409).json({ error: 'PIN admin sudah diatur. Silakan login.' });
  }
  const pin = String(req.body?.pin || '').trim();
  if (pin.length < 4 || pin.length > 64) {
    return res.status(400).json({ error: 'PIN harus terdiri dari 4 sampai 64 karakter.' });
  }
  await saveAuthPin(pin);
  const token = createSession();
  res.json({ token });
});

// Admin login
app.post('/api/admin/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  const rl = checkRateLimit(ip);
  if (!rl.allowed) {
    return res.status(429).json({
      error: `Terlalu banyak percobaan login. Coba lagi dalam ${rl.retryAfterSec} detik.`,
    });
  }

  if (!(await isPinConfigured())) {
    return res.status(400).json({ error: 'PIN admin belum diatur.' });
  }

  const pin = String(req.body?.pin || '').trim();
  if (!pin || !(await verifyPin(pin))) {
    recordFailedAttempt(ip);
    return res.status(401).json({ error: 'PIN admin salah.' });
  }

  clearFailedAttempts(ip);
  const token = createSession();
  res.json({ token });
});

// Admin logout
app.post('/api/admin/logout', requireAdmin, (req, res) => {
  sessions.delete(req.adminToken);
  res.json({ ok: true });
});

// Change admin PIN
app.post('/api/admin/change-pin', requireAdmin, async (req, res) => {
  if (getEnvPin()) {
    return res.status(400).json({
      error: 'PIN sedang diatur melalui environment variable ADMIN_PIN dan tidak bisa diubah dari UI.',
    });
  }
  const currentPin = String(req.body?.currentPin || '').trim();
  const newPin = String(req.body?.newPin || '').trim();
  if (!(await verifyPin(currentPin))) {
    return res.status(401).json({ error: 'PIN lama tidak cocok.' });
  }
  if (newPin.length < 4 || newPin.length > 64) {
    return res.status(400).json({ error: 'PIN baru harus terdiri dari 4 sampai 64 karakter.' });
  }
  await saveAuthPin(newPin);
  res.json({ ok: true });
});

// Admin: update an existing area (activate/deactivate, edit desc, edit booking options)
app.put('/api/admin/areas/:id', requireAdmin, async (req, res) => {
  const targetId = String(req.params.id || '').trim();
  const areas = await loadAreas();
  const idx = areas.findIndex((a) => a.id.toLowerCase() === targetId.toLowerCase());
  if (idx === -1) {
    return res.status(404).json({ error: 'Wilayah tidak ditemukan.' });
  }

  const current = areas[idx];
  const nextStatus =
    req.body?.status === 'ready' || req.body?.status === 'soon'
      ? req.body.status
      : current.status;

  let nextDesc =
    typeof req.body?.desc === 'string' ? req.body.desc.trim() : current.desc;

  // Auto-refresh generic description when toggling status without custom desc edit
  if (typeof req.body?.desc !== 'string' && nextStatus !== current.status) {
    if (nextStatus === 'ready' && (SOON_DEFAULT_DESCS.has(current.desc) || /belum tersedia|ekspansi|menyusul/i.test(current.desc))) {
      nextDesc = `Layanan Temanberes ready untuk area ${current.nama}. Siap dipesan sesuai jadwal.`;
    } else if (nextStatus === 'soon' && (READY_DEFAULT_DESCS.has(current.desc) || /siap dipesan|layanan temanberes ready/i.test(current.desc))) {
      const def = DEFAULT_AREAS.find((d) => d.id === current.id);
      nextDesc = def && def.status === 'soon'
        ? def.desc
        : 'Belum tersedia saat ini. Menunggu jadwal pembukaan area kembali.';
    }
  }

  const nextNama =
    typeof req.body?.nama === 'string' && req.body.nama.trim()
      ? req.body.nama.trim().slice(0, 60)
      : current.nama;

  let nextWilayahList = current.wilayahList;
  if (Array.isArray(req.body?.wilayahList)) {
    const cleaned = req.body.wilayahList
      .map((w) => String(w).trim().slice(0, 60))
      .filter(Boolean);
    if (cleaned.length > 0) nextWilayahList = cleaned;
  }

  const updated = normalizeArea({
    ...current,
    nama: nextNama,
    status: nextStatus,
    desc: nextDesc.slice(0, 280),
    wilayahList: nextWilayahList,
  });

  const nextAreas = [...areas];
  nextAreas[idx] = updated;
  await saveAreas(nextAreas);

  res.json({ area: updated, areas: nextAreas });
});

// Admin: add a new area
app.post('/api/admin/areas', requireAdmin, async (req, res) => {
  const nama = String(req.body?.nama || '').trim().slice(0, 60);
  if (nama.length < 2) {
    return res.status(400).json({ error: 'Nama wilayah minimal 2 karakter.' });
  }

  const areas = await loadAreas();
  const baseId = nama
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .trim()
    .split(/\s+/)[0] || 'Area';
  let id = baseId;
  let n = 2;
  while (areas.some((a) => a.id.toLowerCase() === id.toLowerCase())) {
    id = `${baseId}${n++}`;
  }

  const status = req.body?.status === 'ready' ? 'ready' : 'soon';
  const desc =
    String(req.body?.desc || '').trim().slice(0, 280) ||
    (status === 'ready'
      ? `Layanan Temanberes ready untuk area ${nama}. Siap dipesan sesuai jadwal.`
      : 'Belum tersedia saat ini. Menunggu jadwal pembukaan area baru.');

  const wilayahList = Array.isArray(req.body?.wilayahList)
    ? req.body.wilayahList.map((w) => String(w).trim().slice(0, 60)).filter(Boolean)
    : [nama];

  const created = normalizeArea({
    id,
    nama,
    status,
    desc,
    wilayahList: wilayahList.length ? wilayahList : [nama],
  });

  const nextAreas = [...areas, created];
  await saveAreas(nextAreas);
  res.status(201).json({ area: created, areas: nextAreas });
});

// Admin: delete an area
app.delete('/api/admin/areas/:id', requireAdmin, async (req, res) => {
  const targetId = String(req.params.id || '').trim();
  const areas = await loadAreas();
  if (areas.length <= 1) {
    return res.status(400).json({ error: 'Minimal harus ada 1 wilayah layanan.' });
  }
  const nextAreas = areas.filter((a) => a.id.toLowerCase() !== targetId.toLowerCase());
  if (nextAreas.length === areas.length) {
    return res.status(404).json({ error: 'Wilayah tidak ditemukan.' });
  }
  await saveAreas(nextAreas);
  res.json({ areas: nextAreas });
});


// ===== Python Engine Bridge & Orders Storage =====
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');

function runPythonCli(args, stdinJson = null) {
  return new Promise((resolve, reject) => {
    const pyBin = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
    const scriptPath = path.join(__dirname, 'python', 'cli.py');
    const child = spawn(pyBin, [scriptPath, ...args], { windowsHide: true });

    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => reject(new Error(`Python tidak ditemukan (${e.message})`)));
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `Python keluar dengan kode ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error('Output Python tidak valid.'));
      }
    });

    if (stdinJson !== null) {
      child.stdin.write(JSON.stringify(stdinJson));
    }
    child.stdin.end();
  });
}


const ANGKA_ID = {
  1: 'pertama',
  2: 'kedua',
  3: 'ketiga',
  4: 'keempat',
  5: 'kelima',
  6: 'keenam',
  7: 'ketujuh',
  8: 'kedelapan',
  9: 'kesembilan',
  10: 'kesepuluh',
};

function labelPelanggan(urutan) {
  const n = Math.max(1, Number(urutan) || 1);
  return `pelanggan ${ANGKA_ID[n] || `ke-${n}`}`;
}

function attachCustomerOrderNumbers(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return [];
  const sorted = [...orders].sort((a, b) => {
    const da = String(a?.dibuat || '');
    const db = String(b?.dibuat || '');
    if (da !== db) return da.localeCompare(db);
    return String(a?.kode || '').localeCompare(String(b?.kode || ''));
  });
  const rankByCode = new Map();
  sorted.forEach((item, idx) => {
    rankByCode.set(String(item?.kode || idx), idx + 1);
  });
  return orders.map((item, idx) => {
    const rank = rankByCode.get(String(item?.kode || idx)) || (idx + 1);
    return {
      ...item,
      urutan_pelanggan: rank,
      label_pelanggan: labelPelanggan(rank),
    };
  });
}

async function loadOrders() {
  try {
    const raw = await fs.readFile(ORDERS_FILE, 'utf8');
    const list = JSON.parse(raw);
    return attachCustomerOrderNumbers(Array.isArray(list) ? list : []);
  } catch {
    return [];
  }
}

async function saveOrders(orders) {
  await ensureDataDir();
  await fs.writeFile(ORDERS_FILE, JSON.stringify(orders, null, 2), 'utf8');
}

app.post('/api/orders', async (req, res) => {
  const b = req.body || {};
  const kode = String(b.kode || '').trim().slice(0, 32);
  if (!kode) return res.status(400).json({ error: 'Kode pesanan wajib diisi.' });

  const orders = await loadOrders();
  const idx = orders.findIndex((o) => o.kode === kode);
  const record = {
    kode,
    dibuat: String(b.dibuat || new Date().toISOString()),
    layanan: String(b.layanan || '').slice(0, 120),
    jadwal: String(b.jadwal || '').slice(0, 120),
    nama: String(b.nama || '').slice(0, 80),
    hp: String(b.hp || '').slice(0, 30),
    email: String(b.email || '').slice(0, 100),
    wilayah: String(b.wilayah || '').slice(0, 60),
    alamat: String(b.alamat || '').slice(0, 280),
    catatan: String(b.catatan || '').slice(0, 280),
    total: Number(b.total) || 0,
    dp: Number(b.dp) || 0,
    sisa: Number(b.sisa) || 0,
    status: String(b.status || 'menunggu_dp').slice(0, 32),
    bayar_at: b.bayar_at ? String(b.bayar_at) : undefined,
  };

  if (idx >= 0) orders[idx] = { ...orders[idx], ...record };
  else orders.unshift(record);

  await saveOrders(orders.slice(0, 500));
  const enriched = attachCustomerOrderNumbers(await loadOrders());
  const savedOrder = enriched.find((o) => o.kode === kode) || record;
  res.json({ ok: true, order: savedOrder });
});

app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ orders: await loadOrders() });
});

app.get('/api/admin/python/rekap', requireAdmin, async (req, res) => {
  try {
    const args = req.query.csv === '1' ? ['rekap', '--csv'] : ['rekap'];
    const data = await runPythonCli(args);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/python/jadwal', requireAdmin, async (req, res) => {
  try {
    const data = await runPythonCli(['jadwal', '--json-stdin'], req.body || {});
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Private admin page (not linked on public website)
app.get(['/admin', '/admin/'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'admin.html'));
});

app.use(express.static(__dirname, { index: 'index.html' }));

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Penangan error (mis. JSON rusak) agar tidak membocorkan stack trace
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Format data tidak valid.' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Data terlalu besar.' });
  console.error(err);
  res.status(500).json({ error: 'Terjadi kesalahan di server.' });
});

loadAreas().then(() => {
  app.listen(PORT, HOST, () => {
    console.log(`Temanberes server running at http://${HOST}:${PORT}`);
  });
});
