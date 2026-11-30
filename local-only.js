// Memastikan sebuah request benar-benar datang langsung dari komputer ini,
// bukan lewat tunnel/proxy publik (yang selalu menambahkan header penerusan).
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'cf-connecting-ip', 'cf-ray'];

export function isDirectLocalRequest(req) {
  const addr = req.socket?.remoteAddress || '';
  if (!LOOPBACK.has(addr)) return false;
  return !PROXY_HEADERS.some((h) => req.headers?.[h] !== undefined);
}
