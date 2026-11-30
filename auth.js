import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const COOKIE_NAME = 'tb_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 hari
const VERIFY_TTL_MS = 1000 * 60 * 60 * 24; // 24 jam
const MAX_SESSIONS_PER_USER = 10;

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
  'qwertyui', 'qwerty123', 'iloveyou', 'admin123', '11111111', 'abcd1234', 'katasandi',
]);

export class AuthError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const escHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Password ----------
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, {
    N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM,
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('hex'), key.toString('hex')].join('$');
}

async function verifyPassword(password, stored) {
  try {
    const [algo, n, r, p, saltHex, hashHex] = String(stored).split('$');
    if (algo !== 'scrypt') return false;
    const expected = Buffer.from(hashHex, 'hex');
    const key = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT_MAXMEM,
    });
    return crypto.timingSafeEqual(key, expected);
  } catch {
    return false;
  }
}

// ---------- Rate limiter sederhana (in-memory) ----------
function makeLimiter(windowMs, max) {
  const map = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of map) if (now > v.reset) map.delete(k);
  }, 60_000);
  timer.unref?.();
  return {
    check(key) {
      const e = map.get(key);
      const now = Date.now();
      if (!e || now > e.reset) return { ok: true };
      if (e.count >= max) return { ok: false, retry: Math.ceil((e.reset - now) / 1000) };
      return { ok: true };
    },
    hit(key) {
      const now = Date.now();
      const e = map.get(key);
      if (!e || now > e.reset) map.set(key, { count: 1, reset: now + windowMs });
      else e.count += 1;
    },
    clear(key) { map.delete(key); },
  };
}

// ---------- Penyimpanan JSON (atomic write) ----------
function makeStore(file, emptyValue) {
  let cache = null;
  let loading = null;
  let queue = Promise.resolve();
  return {
    get() {
      if (cache) return Promise.resolve(cache);
      // Satu proses load saja, agar permintaan serentak berbagi objek cache yang sama
      loading ||= (async () => {
        try {
          cache = JSON.parse(await fs.readFile(file, 'utf8'));
        } catch (err) {
          if (err.code !== 'ENOENT') { loading = null; throw err; } // file rusak: jangan ditimpa diam-diam
          cache = structuredClone(emptyValue);
        }
        return cache;
      })();
      return loading;
    },
    save() {
      queue = queue.catch(() => {}).then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
        await fs.rename(tmp, file);
      });
      return queue;
    },
  };
}

// ---------- Validasi input ----------
function cleanEmail(raw) {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new AuthError(400, 'Format email belum benar.', { field: 'email' });
  }
  return email;
}

function cleanPassword(raw) {
  const pw = typeof raw === 'string' ? raw : '';
  if (pw.length < 8) throw new AuthError(400, 'Kata sandi minimal 8 karakter.', { field: 'password' });
  if (pw.length > 128) throw new AuthError(400, 'Kata sandi maksimal 128 karakter.', { field: 'password' });
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) {
    throw new AuthError(400, 'Kata sandi terlalu umum. Pakai kombinasi yang lebih unik.', { field: 'password' });
  }
  return pw;
}

function cleanNama(raw) {
  const nama = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (nama.length < 2 || nama.length > 60) {
    throw new AuthError(400, 'Nama harus 2 sampai 60 karakter.', { field: 'nama' });
  }
  return nama;
}

function cleanHp(raw) {
  const hp = String(raw ?? '').replace(/[^\d+]/g, '');
  if (!hp) return '';
  const digits = hp.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) {
    throw new AuthError(400, 'Nomor WhatsApp harus 9 sampai 15 digit.', { field: 'hp' });
  }
  return hp;
}

const publicUser = (u) => ({ id: u.id, nama: u.nama, email: u.email, hp: u.hp || '', emailVerified: !!u.emailVerified });

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

// ---------- Factory ----------
export function createAuth(opts = {}) {
  const env = opts.env || process.env;
  const dataDir = opts.dataDir || (env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(__dirname, 'data'));
  const log = opts.log || console;

  const users = makeStore(path.join(dataDir, 'users.json'), { users: [] });
  const sessions = makeStore(path.join(dataDir, 'sessions.json'), { sessions: {} });

  // Konfigurasi email. Verifikasi aktif hanya jika email benar-benar bisa terkirim.
  const publicUrl = String(opts.publicUrl ?? env.PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const smtp = {
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT) || 587,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM || env.SMTP_USER,
  };
  let sendMail = opts.sendMail || null;
  if (!sendMail && smtp.host && smtp.from) {
    let transport = null;
    sendMail = async (msg) => {
      if (!transport) {
        const { default: nodemailer } = await import('nodemailer');
        transport = nodemailer.createTransport({
          host: smtp.host,
          port: smtp.port,
          secure: smtp.port === 465,
          auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
        });
      }
      await transport.sendMail({ from: smtp.from, ...msg });
    };
  }
  // Notifikasi admin hanya butuh SMTP, tidak butuh PUBLIC_URL
  const mailer = sendMail;
  const notifyRaw = String(opts.adminNotifyEmail ?? env.ADMIN_NOTIFY_EMAIL ?? '');
  const notifyList = notifyRaw.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const invalidNotify = notifyList.filter((e) => !EMAIL_RE.test(e));
  if (invalidNotify.length) log.warn(`[auth] ADMIN_NOTIFY_EMAIL tidak valid, diabaikan: ${invalidNotify.join(', ')}`);
  const adminRecipients = notifyList.filter((e) => EMAIL_RE.test(e));
  if (sendMail && !publicUrl) {
    log.warn('[auth] SMTP terisi tetapi PUBLIC_URL kosong. Verifikasi email dinonaktifkan agar tautan tidak bisa dipalsukan.');
    sendMail = null;
  }
  const requireVerification = Boolean(sendMail) && env.REQUIRE_EMAIL_VERIFICATION !== 'false';
  if (!requireVerification) {
    log.warn('[auth] Verifikasi email NONAKTIF. Isi SMTP_* dan PUBLIC_URL di .env untuk mengaktifkannya.');
  }

  if (adminRecipients.length && !mailer) {
    log.warn('[auth] ADMIN_NOTIFY_EMAIL terisi tetapi SMTP belum diatur, notifikasi pendaftar baru tidak dikirim.');
  }

  const loginIpLimiter = makeLimiter(10 * 60_000, 20);
  const loginEmailLimiter = makeLimiter(10 * 60_000, 8);
  const registerLimiter = makeLimiter(60 * 60_000, 10);
  const resendLimiter = makeLimiter(60 * 60_000, 3);

  let dummyHash = null;

  // ----- Email -----
  async function sendVerificationEmail(user, token) {
    const link = `${publicUrl}/api/auth/verify?token=${encodeURIComponent(token)}`;
    await sendMail({
      to: user.email,
      subject: 'Verifikasi email akun Temanberes',
      text:
        `Halo ${user.nama},\n\n` +
        `Terima kasih sudah mendaftar di Temanberes. Buka tautan berikut untuk memverifikasi email kamu (berlaku 24 jam):\n\n${link}\n\n` +
        'Kalau kamu tidak merasa mendaftar, abaikan saja email ini.',
      html:
        `<p>Halo ${escHtml(user.nama)},</p>` +
        '<p>Terima kasih sudah mendaftar di Temanberes. Klik tombol di bawah untuk memverifikasi email kamu (berlaku 24 jam).</p>' +
        `<p><a href="${escHtml(link)}" style="display:inline-block;background:#0b7285;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:600">Verifikasi email</a></p>` +
        `<p style="color:#555;font-size:13px">Atau salin tautan ini ke browser:<br>${escHtml(link)}</p>` +
        '<p style="color:#555;font-size:13px">Kalau kamu tidak merasa mendaftar, abaikan saja email ini.</p>',
    });
  }

  async function notifyAdminNewUser(user) {
    if (!mailer || !adminRecipients.length) return;
    const waktu = new Date(user.createdAt).toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta', dateStyle: 'full', timeStyle: 'short',
    });
    const status = requireVerification ? 'Belum verifikasi email (menunggu klik tautan)' : 'Aktif (tanpa verifikasi email)';
    const rows = [
      ['Nama', user.nama],
      ['Email', user.email],
      ['WhatsApp', user.hp || '-'],
      ['Waktu daftar', `${waktu} WIB`],
      ['Status', status],
    ];
    await mailer({
      to: adminRecipients.join(', '),
      subject: `Pendaftar baru Temanberes: ${user.nama}`,
      text: 'Ada customer baru mendaftar di Temanberes.\n\n' + rows.map(([k, v]) => `${k}: ${v}`).join('\n'),
      html:
        '<p>Ada customer baru mendaftar di Temanberes.</p>' +
        '<table cellpadding="6" style="border-collapse:collapse;font-size:14px">' +
        rows.map(([k, v]) =>
          `<tr><td style="color:#555;border-bottom:1px solid #eee">${escHtml(k)}</td>` +
          `<td style="border-bottom:1px solid #eee"><b>${escHtml(v)}</b></td></tr>`).join('') +
        '</table>',
    });
  }

  async function sendAlreadyRegisteredEmail(email) {
    await sendMail({
      to: email,
      subject: 'Email ini sudah terdaftar di Temanberes',
      text:
        'Ada permintaan pendaftaran memakai email ini, padahal akunnya sudah ada.\n\n' +
        `Kalau itu kamu, silakan langsung masuk di ${publicUrl}. Kalau bukan, abaikan saja email ini.`,
    });
  }

  function issueVerifyToken(user) {
    const token = newToken();
    user.verify = { hash: sha256(token), expiresAt: Date.now() + VERIFY_TTL_MS };
    return token;
  }

  // ----- Sesi -----
  async function createSession(userId, ua) {
    const store = await sessions.get();
    const now = Date.now();
    for (const [k, v] of Object.entries(store.sessions)) if (v.expiresAt < now) delete store.sessions[k];

    const mine = Object.entries(store.sessions)
      .filter(([, v]) => v.userId === userId)
      .sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (mine.length >= MAX_SESSIONS_PER_USER) delete store.sessions[mine.shift()[0]];

    const token = newToken();
    store.sessions[sha256(token)] = {
      userId,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      ua: String(ua || '').slice(0, 200),
    };
    await sessions.save();
    return token;
  }

  async function userFromRequest(req) {
    const token = parseCookies(req.headers?.cookie)[COOKIE_NAME];
    if (!token) return null;
    const store = await sessions.get();
    const key = sha256(token);
    const sess = store.sessions[key];
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      delete store.sessions[key];
      await sessions.save();
      return null;
    }
    const { users: list } = await users.get();
    return list.find((u) => u.id === sess.userId) || null;
  }

  async function destroySession(req) {
    const token = parseCookies(req.headers?.cookie)[COOKIE_NAME];
    if (!token) return;
    const store = await sessions.get();
    if (store.sessions[sha256(token)]) {
      delete store.sessions[sha256(token)];
      await sessions.save();
    }
  }

  // ----- Operasi inti -----
  async function register(body, ip, ua) {
    const rl = registerLimiter.check(ip);
    if (!rl.ok) throw new AuthError(429, `Terlalu banyak percobaan daftar. Coba lagi dalam ${rl.retry} detik.`);
    registerLimiter.hit(ip);

    const nama = cleanNama(body.nama);
    const email = cleanEmail(body.email);
    const hp = cleanHp(body.hp);
    const password = cleanPassword(body.password);

    const data = await users.get();
    if (data.users.some((u) => u.email === email)) {
      if (!requireVerification) throw new AuthError(409, 'Email ini sudah terdaftar. Silakan masuk.', { field: 'email' });
      sendAlreadyRegisteredEmail(email).catch((e) => log.error('[auth] gagal kirim email:', e.message));
      return { needsVerification: true, mailSent: true };
    }

    const passwordHash = await hashPassword(password);
    // Cek ulang secara sinkron setelah hashing agar tidak ada pendaftaran ganda
    if (data.users.some((u) => u.email === email)) {
      throw new AuthError(409, 'Email ini sudah terdaftar. Silakan masuk.', { field: 'email' });
    }

    const user = {
      id: crypto.randomUUID(),
      nama,
      email,
      hp,
      passwordHash,
      emailVerified: false,
      verify: null,
      createdAt: new Date().toISOString(),
    };
    const token = requireVerification ? issueVerifyToken(user) : null;
    data.users.push(user);
    await users.save();
    notifyAdminNewUser(user).catch((e) => log.error('[auth] gagal kirim notifikasi admin:', e.message));

    if (requireVerification) {
      let mailSent = true;
      try {
        await sendVerificationEmail(user, token);
      } catch (e) {
        mailSent = false;
        log.error('[auth] gagal kirim email verifikasi:', e.message);
      }
      return { needsVerification: true, mailSent };
    }

    const sessionToken = await createSession(user.id, ua);
    return { user: publicUser(user), sessionToken };
  }

  async function login(body, ip, ua) {
    const email = String(body.email ?? '').trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!email || !password || password.length > 128) {
      throw new AuthError(400, 'Isi email dan kata sandi.');
    }

    for (const [lim, key] of [[loginIpLimiter, ip], [loginEmailLimiter, email]]) {
      const rl = lim.check(key);
      if (!rl.ok) throw new AuthError(429, `Terlalu banyak percobaan masuk. Coba lagi dalam ${rl.retry} detik.`);
    }

    const { users: list } = await users.get();
    const user = list.find((u) => u.email === email);

    let passOk;
    if (user) {
      passOk = await verifyPassword(password, user.passwordHash);
    } else {
      dummyHash ||= await hashPassword('dummy-password-for-timing');
      await verifyPassword(password, dummyHash); // samakan waktu respons
      passOk = false;
    }

    if (!passOk) {
      loginIpLimiter.hit(ip);
      loginEmailLimiter.hit(email);
      throw new AuthError(401, 'Email atau kata sandi salah.');
    }

    if (requireVerification && !user.emailVerified) {
      throw new AuthError(403, 'Email kamu belum diverifikasi. Cek kotak masuk atau folder spam.', {
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    loginEmailLimiter.clear(email);
    const sessionToken = await createSession(user.id, ua);
    return { user: publicUser(user), sessionToken };
  }

  async function verifyEmail(token) {
    if (!token || typeof token !== 'string' || token.length > 200) return false;
    const hash = sha256(token);
    const data = await users.get();
    const user = data.users.find((u) => u.verify && u.verify.hash === hash);
    if (!user || Date.now() > user.verify.expiresAt) return false;
    user.emailVerified = true;
    user.verify = null;
    await users.save();
    return true;
  }

  async function resendVerification(emailRaw, ip) {
    const email = String(emailRaw ?? '').trim().toLowerCase();
    if (!requireVerification || !EMAIL_RE.test(email)) return;
    for (const key of [`ip:${ip}`, `em:${email}`]) {
      if (!resendLimiter.check(key).ok) throw new AuthError(429, 'Terlalu sering meminta kirim ulang. Coba lagi nanti.');
    }
    resendLimiter.hit(`ip:${ip}`);
    resendLimiter.hit(`em:${email}`);

    const data = await users.get();
    const user = data.users.find((u) => u.email === email);
    if (!user || user.emailVerified) return; // respons tetap generik
    const token = issueVerifyToken(user);
    await users.save();
    try {
      await sendVerificationEmail(user, token);
    } catch (e) {
      log.error('[auth] gagal kirim ulang email verifikasi:', e.message);
    }
  }

  async function listCustomers() {
    const { users: list } = await users.get();
    return list
      .map((u) => ({ id: u.id, nama: u.nama, email: u.email, hp: u.hp || '', emailVerified: !!u.emailVerified, createdAt: u.createdAt }))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  // ----- HTTP -----
  function sameOrigin(req) {
    const origin = req.headers?.origin;
    if (!origin) return true;
    try {
      const host = new URL(origin).host;
      if (host === req.headers.host) return true;
      return publicUrl ? host === new URL(publicUrl).host : false;
    } catch {
      return false;
    }
  }

  function setSessionCookie(req, res, token) {
    const secure = req.secure || env.COOKIE_SECURE === 'true';
    res.setHeader('Set-Cookie',
      `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}${secure ? '; Secure' : ''}`);
  }
  function clearSessionCookie(req, res) {
    const secure = req.secure || env.COOKIE_SECURE === 'true';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
  }

  const handler = (fn, { post = false } = {}) => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (post) {
        if (!sameOrigin(req)) throw new AuthError(403, 'Permintaan ditolak.');
        if (!String(req.headers['content-type'] || '').includes('application/json')) {
          throw new AuthError(415, 'Content-Type harus application/json.');
        }
      }
      await fn(req, res);
    } catch (err) {
      if (err instanceof AuthError) {
        return res.status(err.status).json({ error: err.message, ...err.extra });
      }
      log.error('[auth] error tak terduga:', err);
      res.status(500).json({ error: 'Terjadi kesalahan di server. Coba lagi sebentar.' });
    }
  };

  const userAgent = (req) => req.headers?.['user-agent'] || '';
  const clientIp = (req) => req.ip || 'unknown';

  function mount(app) {
    app.post('/api/auth/register', handler(async (req, res) => {
      const result = await register(req.body || {}, clientIp(req), userAgent(req));
      if (result.sessionToken) {
        setSessionCookie(req, res, result.sessionToken);
        return res.status(201).json({ user: result.user });
      }
      res.status(201).json({ needsVerification: true, mailSent: result.mailSent });
    }, { post: true }));

    app.post('/api/auth/login', handler(async (req, res) => {
      const result = await login(req.body || {}, clientIp(req), userAgent(req));
      setSessionCookie(req, res, result.sessionToken);
      res.json({ user: result.user });
    }, { post: true }));

    app.post('/api/auth/logout', handler(async (req, res) => {
      await destroySession(req);
      clearSessionCookie(req, res);
      res.json({ ok: true });
    }, { post: true }));

    app.post('/api/auth/resend-verification', handler(async (req, res) => {
      await resendVerification(req.body?.email, clientIp(req));
      res.json({ ok: true });
    }, { post: true }));

    app.get('/api/auth/me', handler(async (req, res) => {
      const user = await userFromRequest(req);
      res.json({ user: user ? publicUser(user) : null, verificationRequired: requireVerification });
    }));

    app.get('/api/auth/verify', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      try {
        const ok = await verifyEmail(String(req.query?.token || ''));
        res.redirect(ok ? '/?verified=1' : '/?verify_error=1');
      } catch (err) {
        log.error('[auth] gagal verifikasi:', err);
        res.redirect('/?verify_error=1');
      }
    });
  }

  return {
    mount,
    listCustomers,
    // diekspos untuk pengujian
    service: { register, login, verifyEmail, resendVerification, userFromRequest, destroySession },
    requireVerification,
  };
}
