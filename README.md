# TemanBeres
Pelayanan jasa kebersihan, ojek langganan, dan pendamping rumah sakit di Bogor.

## Cara tercepat di Windows
Klik dua kali **`jalankan.bat`**. File itu memeriksa Node.js, memasang paket bila perlu, membuat `.env` bila belum ada (tidak pernah menimpa yang sudah ada), menjalankan server, lalu membuka `http://localhost:3000` di browser.

## Online gratis dari komputer sendiri
Klik dua kali **`jalankan-online.bat`**. File itu menyalakan situs dan membuat alamat publik gratis lewat Cloudflare Quick Tunnel (tanpa akun), mengisi `PUBLIC_URL` otomatis, lalu membuka alamat itu di browser. Pertama kali dijalankan, `cloudflared` diunduh otomatis ke folder `tools/`.
- Alamat publik berganti setiap dijalankan ulang dan hanya aktif selama jendela hitam terbuka. Komputer harus menyala dan terhubung internet.
- Akun customer tetap tersimpan di komputermu (`data/`).
- Buat PIN admin lebih dulu lewat `http://localhost:3000/admin` (pembuatan PIN pertama hanya diizinkan dari komputer ini), atau isi `ADMIN_PIN` di `.env`.

## Menjalankan manual
```
npm install
cp .env.example .env     # lalu isi sesuai kebutuhan
npm start                # http://localhost:3000
```
Butuh Node.js 20.12 atau lebih baru.

## Catatan: daftar dan login di halaman utama sudah dihapus
Halaman `index.html` tidak lagi memakai daftar, login, atau Supabase. Customer cukup mengisi form booking. Kode di `auth.js` dan endpoint `/api/auth/*` pada server masih ada tetapi tidak dipakai halaman utama, sehingga bagian "Customer Terdaftar" di `/admin` akan kosong. Login PIN admin tidak berubah.

## Akun customer lama (tidak dipakai lagi oleh halaman utama)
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

### Deploy online (mis. Render, Railway, VPS)
1. Unggah kode ke GitHub. Jangan unggah `.env`, `data/`, dan `node_modules/` (sudah ada di `.gitignore`).
2. Di hosting, buat Web Service dari repo itu. Build command `npm install`, start command `npm start`.
3. Isi semua variabel dari `.env.example` lewat menu Environment di dashboard hosting, bukan lewat file. Wajib: `PUBLIC_URL` (alamat publik situs), `TRUST_PROXY=1`, `SMTP_*`, `MAIL_FROM`, `ADMIN_NOTIFY_EMAIL`, dan `ADMIN_PIN` yang kuat.
4. Data akun disimpan di file. Paket gratis kebanyakan hosting memakai disk sementara, sehingga akun hilang saat restart atau deploy ulang. Untuk pemakaian sungguhan, pasang disk permanen lalu arahkan `DATA_DIR` ke lokasinya (misalnya `/var/data`).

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
