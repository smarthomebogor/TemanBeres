# TemanBeres
Pelayanan jasa kebersihan, ojek langganan, dan pendamping rumah sakit di Bogor.

## Menjalankan
```
npm install
cp .env.example .env     # lalu isi sesuai kebutuhan
npm start                # http://localhost:3000
```
Butuh Node.js 20.12 atau lebih baru.

## Akun customer (daftar dan login email)
- Daftar dan login memakai email dan kata sandi, lewat dialog "Masuk" di header.
- Kata sandi disimpan sebagai hash scrypt dengan salt acak, tidak pernah plaintext.
- Sesi memakai cookie httpOnly + SameSite=Lax. Token sesi di server disimpan dalam bentuk hash SHA-256.
- Ada pembatasan percobaan login (per IP dan per email), pengecekan Origin, dan pesan error generik agar keberadaan akun tidak bocor.
- Data tersimpan di `data/users.json` dan `data/sessions.json` (jangan di-commit, sudah diblokir dari akses web).

### Verifikasi email (email sungguhan)
Isi di `.env`: `PUBLIC_URL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`.
Jika semuanya terisi, akun wajib diverifikasi lewat tautan di email (berlaku 24 jam) sebelum bisa login.
Jika SMTP dikosongkan, akun langsung aktif tanpa verifikasi (cocok untuk pengembangan lokal saja).

### Notifikasi pendaftar baru dan daftar customer
- Isi `ADMIN_NOTIFY_EMAIL` di `.env` (boleh beberapa, pisahkan koma). Setiap ada customer baru mendaftar, email berisi nama, email, WhatsApp, dan waktu daftar dikirim ke alamat itu. Butuh SMTP terisi.
- Daftar semua customer ada di halaman `/admin` (setelah login PIN), bagian "Customer Terdaftar", lengkap dengan pencarian dan tautan WhatsApp.

### Saat deploy
- Pakai HTTPS. Jika di belakang proxy/hosting, isi `TRUST_PROXY=1`.
- Pastikan folder `data/` ada di penyimpanan yang persisten (bukan disk sementara).
- Simpan `.env` hanya di server, jangan di-commit.

### Endpoint
| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/auth/register` | Buat akun |
| POST | `/api/auth/login` | Masuk |
| POST | `/api/auth/logout` | Keluar |
| GET | `/api/auth/me` | Data akun yang sedang login |
| GET | `/api/auth/verify?token=` | Verifikasi email |
| POST | `/api/auth/resend-verification` | Kirim ulang email verifikasi |
| GET | `/api/admin/customers` | Daftar customer (khusus admin, butuh login PIN) |
