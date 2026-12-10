import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const AREAS_FILE = path.join(DATA_DIR, 'areas.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const COUNTER_FILE = path.join(DATA_DIR, 'counter.json');

interface AreaRecord {
  id: string;
  nama: string;
  status: 'ready' | 'soon';
  badge: string;
  desc: string;
  wilayahList: string[];
}

interface AuthRecord {
  salt: string;
  hash: string;
  updatedAt: string;
}

type OrderStatus = 'menunggu_dp' | 'dp_diklaim' | 'dp_terverifikasi' | 'selesai' | 'dibatalkan';

interface OrderRecord {
  kode: string;
  dibuat: string;
  layanan: string;
  jadwal: string;
  nama: string;
  hp: string;
  email: string;
  wilayah: string;
  alamat: string;
  catatan: string;
  total: number;
  dp: number;
  sisa: number;
  metode_bayar?: 'dp' | 'full';
  status: OrderStatus;
  bayar_at?: string;
  nomor_customer?: number;
}

interface CounterRecord {
  terakhir: number;
  customers: Record<string, number>;
}

const DEFAULT_AREAS: AreaRecord[] = [
  {
    id: 'Bogor',
    nama: 'Kota & Kab. Bogor',
    status: 'ready',
    badge: 'Ready',
    desc: 'Layanan penuh ready: basmi rayap, cuci motor/mobil, kuras toren, bersih rumah, bantu pindahan, stepin, ojek langganan & pendamping RS.',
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

const VALID_ORDER_STATUSES = new Set<OrderStatus>([
  'menunggu_dp',
  'dp_diklaim',
  'dp_terverifikasi',
  'selesai',
  'dibatalkan',
]);

let areasCache: AreaRecord[] | null = null;
let authCache: AuthRecord | null = null;
const sessions = new Map<string, { expiresAt: number }>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const RATE_LIMIT_WINDOW_MS = 1000 * 60 * 5;
const MAX_LOGIN_ATTEMPTS = 10;

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await ensureDataDir();
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, filePath);
}

function normalizeArea(raw: Partial<AreaRecord>): AreaRecord {
  const status: 'ready' | 'soon' = raw?.status === 'ready' ? 'ready' : 'soon';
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

async function loadAreas(): Promise<AreaRecord[]> {
  if (areasCache) return areasCache;
  try {
    const raw = await fs.readFile(AREAS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      areasCache = parsed.map(normalizeArea).filter((a) => a.id && a.nama);
      return areasCache;
    }
  } catch {
    // Initialize with defaults
  }
  areasCache = DEFAULT_AREAS.map(normalizeArea);
  await saveAreas(areasCache);
  return areasCache;
}

async function saveAreas(areas: AreaRecord[]): Promise<AreaRecord[]> {
  areasCache = areas.map(normalizeArea);
  try {
    await atomicWriteJson(AREAS_FILE, areasCache);
  } catch (err) {
    console.warn('Gagal menulis data/areas.json:', err instanceof Error ? err.message : err);
  }
  return areasCache;
}

async function loadAuthRecord(): Promise<AuthRecord | null> {
  if (authCache) return authCache;
  try {
    const raw = await fs.readFile(AUTH_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.salt === 'string' && typeof parsed.hash === 'string') {
      authCache = parsed;
      return authCache;
    }
  } catch {
    // Not configured yet
  }
  return null;
}

async function saveAuthPin(pin: string): Promise<AuthRecord> {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
  authCache = { salt, hash, updatedAt: new Date().toISOString() };
  await atomicWriteJson(AUTH_FILE, authCache);
  return authCache;
}

function getEnvPin(): string | null {
  const val = process.env.ADMIN_PIN;
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

async function isPinConfigured(): Promise<boolean> {
  if (getEnvPin()) return true;
  const rec = await loadAuthRecord();
  return Boolean(rec);
}

function safeEqualText(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function verifyPin(pin: string): Promise<boolean> {
  const envPin = getEnvPin();
  if (envPin) {
    return safeEqualText(pin, envPin);
  }
  const rec = await loadAuthRecord();
  if (!rec) return false;
  const derived = crypto.scryptSync(String(pin), rec.salt, 64).toString('hex');
  return safeEqualText(derived, rec.hash);
}

function createSession(): string {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

function isTokenValid(token: string | null): boolean {
  if (!token) return false;
  const sess = sessions.get(token);
  if (!sess) return false;
  if (Date.now() > sess.expiresAt) {
    sessions.delete(token);
    return false;
  }
  return true;
}

interface AdminRequest extends Request {
  adminToken?: string;
}

function requireAdmin(req: AdminRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!isTokenValid(token)) {
    res.status(401).json({ error: 'Sesi admin tidak valid atau sudah berakhir.' });
    return;
  }
  req.adminToken = token ?? undefined;
  next();
}

function checkRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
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

function recordFailedAttempt(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearFailedAttempts(ip: string): void {
  loginAttempts.delete(ip);
}

// ===== Customer DP counter & order store =====
function kunciHp(hp: string): string {
  return String(hp || '').replace(/\D/g, '').replace(/^0/, '62').replace(/^8/, '628');
}

function tambahCounter(counter: CounterRecord, hp: string): number {
  const key = kunciHp(hp) || 'unknown';
  if (!counter.customers[key]) {
    counter.terakhir += 1;
    counter.customers[key] = counter.terakhir;
  }
  return counter.customers[key];
}

function isFullPaidOrder(order: OrderRecord): boolean {
  if (order.status === 'dibatalkan' || order.status === 'menunggu_dp') return false;
  if (order.status === 'selesai') return true;
  if (order.metode_bayar === 'full') {
    return order.status === 'dp_diklaim' || order.status === 'dp_terverifikasi';
  }
  return false;
}

function formatPublicName(nama: string): string {
  const parts = String(nama || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return 'Customer';
  if (parts.length === 1) {
    const first = parts[0];
    return first.length <= 2 ? first : first.slice(0, 1).toUpperCase() + first.slice(1);
  }
  const first = parts[0];
  const lastInitial = parts[parts.length - 1][0]?.toUpperCase() || '';
  return `${first} ${lastInitial}.`;
}

async function loadOrders(): Promise<OrderRecord[]> {
  try {
    const raw = await fs.readFile(ORDERS_FILE, 'utf8');
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function saveOrders(orders: OrderRecord[]): Promise<void> {
  await atomicWriteJson(ORDERS_FILE, orders);
}

async function loadCounter(orders: OrderRecord[]): Promise<CounterRecord> {
  try {
    const parsed = JSON.parse(await fs.readFile(COUNTER_FILE, 'utf8'));
    if (parsed && typeof parsed.terakhir === 'number' && parsed.customers && typeof parsed.customers === 'object') {
      return parsed;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT') throw err;
  }
  const counter: CounterRecord = { terakhir: 0, customers: {} };
  orders
    .filter((o) => isFullPaidOrder(o))
    .sort((a, b) => String(a.bayar_at || a.dibuat).localeCompare(String(b.bayar_at || b.dibuat)))
    .forEach((o) => {
      o.nomor_customer = tambahCounter(counter, o.hp);
    });
  return counter;
}

let antrean: Promise<unknown> = Promise.resolve();
function bergiliran<T>(tugas: () => Promise<T>): Promise<T> {
  const hasil = antrean.then(tugas);
  antrean = hasil.catch(() => {});
  return hasil;
}

async function startServer(): Promise<void> {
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
    next();
  });

  app.use(express.json({ limit: '64kb' }));

  // Block direct static access to internals & data files
  app.use((req, res, next) => {
    const p = req.path.toLowerCase();
    if (
      p === '/server.ts' ||
      p.startsWith('/data') ||
      p.startsWith('/.env') ||
      p.startsWith('/.git')
    ) {
      res.status(404).end();
      return;
    }
    next();
  });

  // Public areas
  app.get('/api/areas', async (_req, res) => {
    try {
      const areas = await loadAreas();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ areas });
    } catch {
      res.status(500).json({ error: 'Gagal memuat daftar wilayah.' });
    }
  });

  // Public counter (total DP customers)
  app.get('/api/counter', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const orders = await loadOrders();
      const counter = await loadCounter(orders);
      res.json({ total: counter.terakhir });
    } catch {
      res.status(500).json({ error: 'Gagal membaca counter.' });
    }
  });

  // Public ordered customer list: Customer ke-1, Customer ke-2, dst (privacy-safe, no phone/email/street address)
  app.get('/api/customers-dp', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const orders = await loadOrders();
      const counter = await loadCounter(orders);

      const byNomor = new Map<number, OrderRecord[]>();
      for (const order of orders) {
        if (!isFullPaidOrder(order)) continue;
        const num = order.nomor_customer || counter.customers[kunciHp(order.hp)];
        if (!num) continue;
        const list = byNomor.get(num) ?? [];
        list.push(order);
        byNomor.set(num, list);
      }

      const customers = Array.from(byNomor.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([nomor, list]) => {
          const sorted = [...list].sort((a, b) =>
            String(b.bayar_at || b.dibuat).localeCompare(String(a.bayar_at || a.dibuat))
          );
          const latest = sorted[0];
          return {
            nomor,
            label: `Customer ke-${nomor}`,
            nama: formatPublicName(latest.nama),
            layanan: latest.layanan,
            wilayah: latest.wilayah,
            status: latest.status,
            bayarAt: latest.bayar_at || latest.dibuat,
            jumlahPesanan: list.length,
          };
        });

      res.json({
        total: counter.terakhir,
        customers,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Gagal memuat daftar customer.' });
    }
  });

  // Create or update booking order & assign Customer ke-N on DP claim
  app.post('/api/orders', async (req, res) => {
    const b = req.body || {};
    const kode = String(b.kode || '').trim().slice(0, 32);
    if (!kode) {
      res.status(400).json({ error: 'Kode pesanan wajib diisi.' });
      return;
    }

    const nama = String(b.nama || '').trim().slice(0, 80);
    const hp = String(b.hp || '').trim().slice(0, 30);
    const email = String(b.email || '').trim().slice(0, 100);
    if (!nama || hp.replace(/\D/g, '').length < 9) {
      res.status(400).json({ error: 'Nama dan nomor WhatsApp aktif wajib diisi.' });
      return;
    }

    const requestedStatus: OrderStatus =
      b.status === 'dp_diklaim' ? 'dp_diklaim' : 'menunggu_dp';

    try {
      const saved = await bergiliran(async () => {
        const orders = await loadOrders();
        const idx = orders.findIndex((o) => o.kode === kode);
        const existing = idx >= 0 ? orders[idx] : null;

        // Prevent client from overwriting admin-verified or completed status
        const nextStatus: OrderStatus =
          existing && (existing.status === 'dp_terverifikasi' || existing.status === 'selesai')
            ? existing.status
            : requestedStatus;

        const metodeBayar: 'dp' | 'full' =
          b.metode_bayar === 'full'
            ? 'full'
            : b.metode_bayar === 'dp'
            ? 'dp'
            : existing?.metode_bayar === 'full'
            ? 'full'
            : 'dp';

        const record: OrderRecord = {
          kode,
          dibuat: existing?.dibuat || String(b.dibuat || new Date().toISOString()),
          layanan: String(b.layanan || '').slice(0, 120),
          jadwal: String(b.jadwal || '').slice(0, 120),
          nama,
          hp,
          email,
          wilayah: String(b.wilayah || '').slice(0, 60),
          alamat: String(b.alamat || '').slice(0, 280),
          catatan: String(b.catatan || '').slice(0, 280),
          total: Math.max(0, Number(b.total) || 0),
          dp: Math.max(0, Number(b.dp) || 0),
          sisa: Math.max(0, Number(b.sisa) || 0),
          metode_bayar: metodeBayar,
          status: nextStatus,
          bayar_at: existing?.bayar_at || (b.bayar_at ? String(b.bayar_at) : undefined),
          nomor_customer: existing?.nomor_customer,
        };

        if (record.status !== 'menunggu_dp' && !record.bayar_at) {
          record.bayar_at = new Date().toISOString();
        }
        if (isFullPaidOrder(record)) {
          const counter = await loadCounter(orders);
          record.nomor_customer = tambahCounter(counter, record.hp);
          await atomicWriteJson(COUNTER_FILE, counter);
        }

        if (idx >= 0) orders[idx] = record;
        else orders.unshift(record);

        await saveOrders(orders.slice(0, 500));
        return record;
      });

      res.json({ ok: true, order: saved });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Gagal menyimpan pesanan.' });
    }
  });

  // Admin auth endpoints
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

  // First-run atomic PIN setup when neither ADMIN_PIN env nor auth.json is configured
  app.post('/api/admin/setup', async (req, res) => {
    if (await isPinConfigured()) {
      res.status(409).json({ error: 'PIN admin sudah diatur. Silakan masuk dengan PIN.' });
      return;
    }
    const pin = String(req.body?.pin || '').trim();
    if (pin.length < 4 || pin.length > 64) {
      res.status(400).json({ error: 'PIN harus terdiri dari 4 sampai 64 karakter.' });
      return;
    }
    await saveAuthPin(pin);
    const token = createSession();
    res.json({ token });
  });

  app.post('/api/admin/login', async (req, res) => {
    const ip = req.ip || 'unknown';
    const rl = checkRateLimit(ip);
    if (!rl.allowed) {
      res.status(429).json({
        error: `Terlalu banyak percobaan masuk. Coba lagi dalam ${rl.retryAfterSec} detik.`,
      });
      return;
    }

    if (!(await isPinConfigured())) {
      res.status(400).json({ error: 'PIN admin belum diatur.' });
      return;
    }

    const pin = String(req.body?.pin || '').trim();
    if (!pin || !(await verifyPin(pin))) {
      recordFailedAttempt(ip);
      res.status(401).json({ error: 'PIN admin salah.' });
      return;
    }

    clearFailedAttempts(ip);
    const token = createSession();
    res.json({ token });
  });

  app.post('/api/admin/logout', requireAdmin, (req: AdminRequest, res) => {
    if (req.adminToken) sessions.delete(req.adminToken);
    res.json({ ok: true });
  });

  app.post('/api/admin/change-pin', requireAdmin, async (req, res) => {
    if (getEnvPin()) {
      res.status(400).json({
        error: 'PIN diatur melalui environment variable ADMIN_PIN dan tidak bisa diubah dari sini.',
      });
      return;
    }
    const currentPin = String(req.body?.currentPin || '').trim();
    const newPin = String(req.body?.newPin || '').trim();
    if (!(await verifyPin(currentPin))) {
      res.status(401).json({ error: 'PIN lama tidak cocok.' });
      return;
    }
    if (newPin.length < 4 || newPin.length > 64) {
      res.status(400).json({ error: 'PIN baru harus terdiri dari 4 sampai 64 karakter.' });
      return;
    }
    await saveAuthPin(newPin);
    res.json({ ok: true });
  });

  // Admin: list & manage orders
  app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ orders: await loadOrders() });
  });

  app.patch('/api/admin/orders/:kode', requireAdmin, async (req, res) => {
    const targetKode = String(req.params.kode || '').trim();
    const nextStatus = String(req.body?.status || '').trim() as OrderStatus;
    if (!VALID_ORDER_STATUSES.has(nextStatus)) {
      res.status(400).json({ error: 'Status pesanan tidak valid.' });
      return;
    }

    try {
      const updated = await bergiliran(async () => {
        const orders = await loadOrders();
        const idx = orders.findIndex((o) => o.kode === targetKode);
        if (idx === -1) return null;

        const order = { ...orders[idx], status: nextStatus };
        if (nextStatus !== 'menunggu_dp' && nextStatus !== 'dibatalkan' && !order.bayar_at) {
          order.bayar_at = new Date().toISOString();
        }
        if (isFullPaidOrder(order)) {
          const counter = await loadCounter(orders);
          order.nomor_customer = tambahCounter(counter, order.hp);
          await atomicWriteJson(COUNTER_FILE, counter);
        }

        orders[idx] = order;
        await saveOrders(orders);
        return order;
      });

      if (!updated) {
        res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
        return;
      }
      res.json({ ok: true, order: updated });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Gagal memperbarui status pesanan.' });
    }
  });

  // Admin: manage areas
  app.put('/api/admin/areas/:id', requireAdmin, async (req, res) => {
    const targetId = String(req.params.id || '').trim();
    const areas = await loadAreas();
    const idx = areas.findIndex((a) => a.id.toLowerCase() === targetId.toLowerCase());
    if (idx === -1) {
      res.status(404).json({ error: 'Wilayah tidak ditemukan.' });
      return;
    }

    const current = areas[idx];
    const nextStatus: 'ready' | 'soon' =
      req.body?.status === 'ready' || req.body?.status === 'soon'
        ? req.body.status
        : current.status;

    let nextDesc =
      typeof req.body?.desc === 'string' ? req.body.desc.trim() : current.desc;

    if (typeof req.body?.desc !== 'string' && nextStatus !== current.status) {
      if (
        nextStatus === 'ready' &&
        (SOON_DEFAULT_DESCS.has(current.desc) || /belum tersedia|ekspansi|menyusul/i.test(current.desc))
      ) {
        nextDesc = `Layanan Temanberes ready untuk area ${current.nama}. Siap dipesan sesuai jadwal.`;
      } else if (
        nextStatus === 'soon' &&
        (READY_DEFAULT_DESCS.has(current.desc) || /siap dipesan|layanan temanberes ready/i.test(current.desc))
      ) {
        const def = DEFAULT_AREAS.find((d) => d.id === current.id);
        nextDesc =
          def && def.status === 'soon'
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
        .map((w: unknown) => String(w).trim().slice(0, 60))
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

  app.post('/api/admin/areas', requireAdmin, async (req, res) => {
    const nama = String(req.body?.nama || '').trim().slice(0, 60);
    if (nama.length < 2) {
      res.status(400).json({ error: 'Nama wilayah minimal 2 karakter.' });
      return;
    }

    const areas = await loadAreas();
    const baseId =
      nama
        .replace(/[^a-zA-Z0-9\s-]/g, '')
        .trim()
        .split(/\s+/)[0] || 'Area';
    let id = baseId;
    let n = 2;
    while (areas.some((a) => a.id.toLowerCase() === id.toLowerCase())) {
      id = `${baseId}${n++}`;
    }

    const status: 'ready' | 'soon' = req.body?.status === 'ready' ? 'ready' : 'soon';
    const desc =
      String(req.body?.desc || '').trim().slice(0, 280) ||
      (status === 'ready'
        ? `Layanan Temanberes ready untuk area ${nama}. Siap dipesan sesuai jadwal.`
        : 'Belum tersedia saat ini. Menunggu jadwal pembukaan area baru.');

    const wilayahList = Array.isArray(req.body?.wilayahList)
      ? req.body.wilayahList.map((w: unknown) => String(w).trim().slice(0, 60)).filter(Boolean)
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

  app.delete('/api/admin/areas/:id', requireAdmin, async (req, res) => {
    const targetId = String(req.params.id || '').trim();
    const areas = await loadAreas();
    if (areas.length <= 1) {
      res.status(400).json({ error: 'Minimal harus ada 1 wilayah layanan.' });
      return;
    }
    const nextAreas = areas.filter((a) => a.id.toLowerCase() !== targetId.toLowerCase());
    if (nextAreas.length === areas.length) {
      res.status(404).json({ error: 'Wilayah tidak ditemukan.' });
      return;
    }
    await saveAreas(nextAreas);
    res.json({ areas: nextAreas });
  });

  // Download clean project source ZIP (excludes secrets, data/, node_modules/)
  app.get('/temanberes-app.zip', async (_req, res) => {
    const candidates = [
      path.join(__dirname, 'public', 'temanberes-app.zip'),
      path.join(__dirname, 'dist', 'temanberes-app.zip'),
    ];
    for (const filePath of candidates) {
      try {
        await fs.access(filePath);
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Cache-Control', 'no-store');
        res.download(filePath, 'temanberes-app.zip');
        return;
      } catch {
        // try next path
      }
    }
    res.status(404).json({ error: 'Arsip ZIP belum tersedia.' });
  });

  // Vite dev middleware or static production build
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const typedErr = err as { type?: string };
    if (typedErr?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Format data tidak valid.' });
      return;
    }
    if (typedErr?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Data terlalu besar.' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Terjadi kesalahan di server.' });
  });

  await loadAreas();
  app.listen(PORT, HOST, () => {
    console.log(`Temanberes server running at http://${HOST}:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Temanberes server:', err);
  process.exit(1);
});
