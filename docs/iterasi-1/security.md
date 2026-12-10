# Standar Keamanan Iterasi 1

Standar wajib untuk developer dan agent AI (Claude Code, Antigravity, Cursor, Copilot, atau lainnya) yang mengerjakan tiket [DEV] Iterasi 1. Tujuannya: semua fitur punya tingkat keamanan yang sama, ditulis dengan pola yang sama, supaya tidak ada modul yang tertinggal dan tidak ada bentrok saat merge.

Baca [README.md](README.md) dulu, lalu file ini, lalu file modul yang kamu pegang.

Tiket induk: **FIN-43 [DEV] Fondasi: Keamanan Aplikasi**. Diperbarui: 9 Desember 2026.

> **Untuk agent AI:** semua aturan bertanda **WAJIB** tidak boleh dilewati, walaupun tiket tidak menyebutnya. Kalau aturan di sini bertentangan dengan kode lama, ikuti aturan ini. Kalau aturan di sini bertentangan dengan requirement di tiket Jira, berhenti dan tanyakan ke Syah Bintang.

---

## 1. Prinsip

1. **Server adalah penjaga terakhir.** Menyembunyikan tombol atau menu di web tidak dihitung sebagai keamanan. Setiap endpoint harus menolak sendiri request dari role yang tidak berwenang, walaupun request dikirim langsung lewat API.
2. **Hak akses mengikuti use case.** Siapa boleh melakukan apa diambil dari bagian "Akun yang berwenang" di tiket [DEV] dan dari use case diagram (FIN-17, FIN-18). Jangan menambah role lain karena "sekalian".
3. **Tolak secara default.** Kalau ragu, tolak. Izin yang terlewat lebih mudah ditambah daripada kebocoran data yang sudah terjadi.
4. **Data identitas diambil dari token, bukan dari body.** User, role, dan unit selalu dibaca dari `req.user`, tidak pernah dari isi request.
5. **Satu pola untuk semua.** Pakai helper bersama di `middleware/auth.ts`. Jangan membuat versi cek izin sendiri di modul masing-masing.

---

## 2. Pembagian file supaya tidak bentrok (WAJIB)

Banyak konflik merge berasal dari file bersama. Aturan pemegang file:

| File | Yang boleh mengubah | Catatan |
|------|---------------------|---------|
| `apps/api/src/middleware/auth.ts` | FIN-43 saja | Helper keamanan bersama. Butuh helper baru? Minta lewat FIN-43, jangan tambah sendiri |
| `apps/api/src/shared/security.ts` | FIN-43 saja | JWT, hash password, HMAC |
| `apps/api/src/app.ts` (bagian middleware global) | FIN-43 saja | Helmet, CORS, rate limit, batas body. Mendaftarkan router baru boleh oleh tiket fitur, cukup satu baris |
| `apps/api/src/modules/master/syncRoles.ts` dan role di `prisma/seed.ts` | FIN-37 saja | Daftar role dan permission. Lihat bagian 4 |
| Upload file (penyimpanan, validasi isi file) | FIN-41 saja | Fitur lain memakai komponen dari FIN-41 |
| `apps/api/src/modules/<modul-kamu>/` | Pemegang tiket | Bebas, asal mengikuti standar ini |
| Tes keamanan per fitur | Pemegang tiket | Satu file per tiket: `apps/api/src/tests/<fin-key>.test.ts`. **Jangan menambah tes ke `erp.test.ts`** |

Urutan merge: PR helper dari FIN-43 dan role dari FIN-37 di-merge lebih dulu. Selama belum di-merge, tiket fitur boleh jalan dengan permission dari tabel di bagian 4, lalu rebase ke `main` setelah keduanya masuk.

---

## 3. Pola endpoint standar (WAJIB)

Setiap router modul diawali `requireAuth`. Setiap endpoint punya `requirePermission(...)` secara eksplisit, termasuk endpoint GET.

```ts
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { AppError, requireAuth, requirePermission, enforceUnitScope } from '../../middleware/auth.js';

export const blockGrantRouter = Router();
blockGrantRouter.use(requireAuth); // 1. wajib login untuk semua endpoint di router ini

const createSchema = z
  .object({
    tahunAnggaran: z.number().int().min(2020).max(2100),
    nominal: z.string().regex(/^\d+(\.\d{1,2})?$/, 'Nominal tidak valid.'),
    keterangan: z.string().trim().max(500).optional(),
  })
  .strict(); // 2. tolak field yang tidak dikenal (status, createdById, businessUnitId, dll)

blockGrantRouter.post('/', requirePermission('blockgrant:create'), async (req, res, next) => {
  try {
    const input = createSchema.parse(req.body); // 3. validasi di server

    const result = await prisma.$transaction(async (tx) => {
      const created = await tx.blockGrant.create({
        data: {
          ...input,
          status: 'DRAFT',                 // 4. status ditentukan server
          createdById: req.user!.userId,   // 5. identitas dari token
        },
      });
      await recordAuditLog(                // 6. audit di transaksi yang sama
        {
          actorId: req.user!.userId,
          actorName: req.user!.fullName,
          actorRole: req.user!.roleCode,
          action: 'BLOCK_GRANT_CREATED',
          module: 'BLOCK_GRANT',
          entityType: 'BlockGrant',
          entityId: created.id,
          summary: `Block grant ${created.id} dibuat`,
          afterData: created,
          ipAddress: req.ip,
          requestId: req.requestId,
        },
        tx as typeof prisma
      );
      return created;
    });

    res.status(201).json({ success: true, data: result, meta: { requestId: req.requestId } });
  } catch (err) {
    next(err); // 7. error lewat errorHandler, jangan kirim pesan error mentah
  }
});
```

Contoh di atas hanya pola. Nama model dan field block grant final mengikuti FIN-22.

---

## 4. Permission dan role

### 4.1 Format nama
- Format: `<objek>:<aksi>`, huruf kecil, tanpa spasi. Contoh: `blockgrant:view`, `costrequest:approve`.
- Aksi standar: `view`, `create` (termasuk ubah selama Draft), `submit`, `approve`, `finalize`, `import`, `export`.
- Satu permission untuk satu jenis aksi. Jangan memakai satu permission `*:manage` untuk semuanya.

### 4.2 Peta permission Iterasi 1 (usulan, difinalkan di FIN-37)

Diturunkan dari use case FIN-17 dan FIN-18. Nama final ditetapkan di FIN-37. Kalau berubah, tabel ini ikut diperbarui di PR FIN-37.

| Tiket | Permission | Role |
|-------|------------|------|
| FIN-22 | `blockgrant:view` | BENDAHARA, GM_PMO, FINANCE_MANAGER |
| FIN-22 | `blockgrant:create` | BENDAHARA |
| FIN-23 | `blockgrant:reconcile` | BENDAHARA |
| FIN-23 | `blockgrant:approve` | GM_PMO |
| FIN-24 | `allocation:view` | BENDAHARA, UNIT_MANAGER (unit sendiri) |
| FIN-24 | `allocation:create` | BENDAHARA |
| FIN-25 | `costrequest:view` | STAFF_UNIT, UNIT_MANAGER (unit sendiri) |
| FIN-25 | `costrequest:create`, `costrequest:submit` | STAFF_UNIT |
| FIN-25 | `costrequest:approve` | UNIT_MANAGER (unit sendiri) |
| FIN-26 | `procurement:view` | PROCUREMENT, FINANCE_MANAGER, GM_PMO, BENDAHARA |
| FIN-26 | `procurement:create`, `procurement:submit` | PROCUREMENT |
| FIN-26 | `procurement:approve` | FINANCE_MANAGER, GM_PMO |
| FIN-26 | `procurement:finalize` | BENDAHARA |
| FIN-27 | `expense:create` | BENDAHARA |
| FIN-28 | `expense:view`, `expense:export` | BENDAHARA, GM_PMO, FINANCE_MANAGER, UNIT_MANAGER (unit sendiri) |
| FIN-29 | `revenuetarget:create` | GM_PMO |
| FIN-30 | `revenue:create` | STAFF_UNIT (unit sendiri) |
| FIN-30 | `revenue:submit` | STAFF_UNIT (unit sendiri) |
| FIN-31, FIN-40 | `bankstatement:import` | BENDAHARA |
| FIN-31 | `revenuerecap:view` | BENDAHARA |
| FIN-32 | `revenue:reconcile` | BENDAHARA |
| FIN-33 | `discrepancy:create` | BENDAHARA, UNIT_MANAGER (unit sendiri) |
| FIN-34 | `revenue:verify` | UNIT_MANAGER (unit sendiri) |
| FIN-34 | `revenue:finalize` | BENDAHARA |
| FIN-35 | `receivable:view`, `receivable:remind` | FINANCE_MANAGER |
| FIN-36 | `revenuereport:view` | BENDAHARA, FINANCE_MANAGER, GM_PMO, UNIT_MANAGER (unit sendiri) |
| FIN-36 | `revenuetarget:view` | GM_PMO, BENDAHARA, FINANCE_MANAGER, UNIT_MANAGER (unit sendiri) |
| FIN-38 | `admin:view` (lihat), `admin:manage` (tambah, ubah, nonaktifkan) | Semua pemegang admin:view; kelola Super Admin saja |
| FIN-39 | `admin:view` (lihat daftar lengkap), `admin:manage` (tambah, ubah, nonaktifkan) | Semua pemegang admin:view; kelola Super Admin saja |

Catatan:
- Permission lama (`budget:*`, `payment:*`, `cashier:*`, dan lainnya) jangan dipakai ulang untuk fitur baru kalau artinya berbeda. Role lama yang masih memegangnya bisa ikut mendapat akses tanpa sengaja.
- `SUPER_ADMIN` memegang `*` untuk administrasi sistem. Jangan memakai `SUPER_ADMIN` sebagai penyetuju di alur Iterasi 1.
- `AUDITOR` otomatis hanya bisa `:view`. Jangan diubah.

---

## 5. Pembatasan per unit (WAJIB)

Role yang terikat unit: **STAFF_UNIT** dan **UNIT_MANAGER**. Role lain di Iterasi 1 melihat semua unit sesuai izinnya.

1. **Daftar (list):** filter `businessUnitId` diambil dari `req.user.businessUnitId` untuk role unit. Parameter `?businessUnitId=` dari query diabaikan untuk role unit.
2. **Detail, ubah, setujui (by id):** ambil datanya dulu, lalu panggil `enforceUnitScope(req.user, data.businessUnitId)` sebelum membalas atau mengubah. Ini mencegah user mengganti ID di URL untuk membuka data unit lain.
3. **Buat baru:** untuk role unit, `businessUnitId` diisi dari token. Jangan diterima dari body.
4. **Laporan dan ekspor:** filter unit yang sama berlaku. Ekspor tidak boleh lebih luas dari yang bisa dilihat di layar.
5. **Jangan menulis daftar role unit secara manual** (`['UNIT_MANAGER', 'CASHIER']`). Pakai helper bersama dari FIN-43 supaya saat role berubah, semua modul ikut berubah.
6. Data yang tidak ditemukan dan data unit lain dibalas dengan kode yang konsisten. Jangan memberi petunjuk bahwa data unit lain itu ada.

---

## 6. Approval dan perubahan status (WAJIB)

1. **Pemisahan tugas:** pengaju tidak boleh menyetujui pengajuannya sendiri. Panggil `enforceSeparationOfDuties(data.createdById, req.user.userId)` di setiap endpoint approve, verify, dan finalize.
2. **Urutan tidak bisa dilompati.** Setiap aksi mengecek status asal. Contoh: Bendahara hanya bisa finalisasi pengadaan yang sudah disetujui Manager Keuangan dan GM PMO. Kirim request langsung ke endpoint finalize tetap ditolak kalau statusnya belum sesuai.
3. **Perubahan status bersifat atomik.** Pakai `updateMany` dengan syarat status asal, lalu cek jumlah baris yang berubah. Ini mencegah dua orang menyetujui data yang sama di waktu bersamaan.

   ```ts
   const updated = await tx.costRequest.updateMany({
     where: { id, status: 'DIAJUKAN' },
     data: { status: 'DISETUJUI', approvedById: req.user!.userId, approvedAt: new Date() },
   });
   if (updated.count !== 1) {
     throw new AppError(409, 'STATUS_CHANGED', 'Status pengajuan sudah berubah. Muat ulang halaman.');
   }
   ```
4. **Data yang sudah Disetujui atau Final tidak bisa diubah** lewat endpoint ubah biasa. Perubahan setelah final memakai alur koreksi yang tercatat.
5. Penolakan dan pengembalian wajib menyertakan alasan, dan alasannya disimpan.
6. `ALLOW_SELF_APPROVAL=true` hanya untuk development lokal. Tidak pernah dipakai di server.

---

## 7. Validasi input (WAJIB)

- Semua body, query, dan params divalidasi dengan Zod di server. Validasi di form web hanya untuk kenyamanan user.
- Pakai `.strict()` supaya field liar seperti `status`, `createdById`, `approvedById`, atau `businessUnitId` ditolak.
- **Jangan pernah** meneruskan `req.body` langsung ke Prisma (`data: req.body`).
- Nominal uang: terima sebagai string desimal, maksimal 2 angka di belakang koma, tidak negatif, dan dihitung dengan helper di `shared/decimal.ts`. Jangan memakai `number` JavaScript untuk menjumlah uang.
- Tanggal divalidasi sebagai tanggal yang benar dan masuk periode yang masuk akal.
- Teks bebas diberi batas panjang (`.max(...)`).
- ID di URL divalidasi formatnya sebelum dipakai query.
- Query database hanya lewat Prisma. `$queryRaw` dan `$executeRaw` tidak dipakai di Iterasi 1. Kalau terpaksa, pakai tagged template, jangan string gabungan.

---

## 8. Audit log (WAJIB)

- Setiap aksi tambah, ubah, ajukan, setujui, tolak, kembalikan, finalisasi, import, dan ekspor dicatat dengan `recordAuditLog`.
- Dicatat di transaksi database yang sama dengan perubahannya, supaya tidak ada perubahan tanpa jejak.
- Isi `beforeData` dan `afterData` untuk perubahan data.
- Nama aksi: `<OBJEK>_<AKSI>` huruf besar, contoh `COST_REQUEST_APPROVED`.
- Jangan mencatat password, token, atau isi file ke audit log maupun `console.log`.

---

## 9. Upload dan file (WAJIB, komponen dari FIN-41)

- Pakai komponen upload dari FIN-41. Jangan membuat penyimpanan file sendiri.
- Jenis dan ukuran file final: TODO: konfirmasi di FIN-41. Sampai dikonfirmasi, pakai yang sudah berjalan: JPG, PNG, WebP, PDF, maksimal 4 MB.
- Jenis file dicek dari isi file (magic bytes), bukan dari nama atau `mimeType` yang dikirim browser.
- File disimpan di luar folder publik (`STORAGE_DIR`) dengan nama acak. Nama asli hanya disimpan sebagai data.
- File hanya bisa diunduh lewat endpoint yang mengecek login, permission, dan unit pemilik datanya.
- Import rekening koran (FIN-40): file divalidasi formatnya, baris yang rusak ditolak dengan pesan jelas, dan import hanya oleh BENDAHARA.

---

## 10. Ekspor dan laporan

- Ekspor memakai permission `:export` sendiri dan filter unit yang sama dengan tampilan.
- Sel teks di CSV atau Excel yang diawali `=`, `+`, `-`, `@` diberi awalan tanda kutip tunggal supaya tidak dijalankan sebagai rumus saat dibuka di Excel.
- Setiap ekspor dicatat di audit log.

---

## 11. Frontend (apps/web)

- Setiap route baru diberi `meta.permission` sesuai permission view fiturnya.
- Tombol aksi disembunyikan dengan `auth.hasPermission(...)`. Ingat, ini hanya tampilan. Server tetap mengecek.
- `v-html` tidak dipakai untuk data dari user atau dari API. Kalau terpaksa, data harus di-escape dulu.
- Token tidak ditaruh di URL, query string, atau log.
- Pesan error ke user memakai `error.message` dari API, bukan detail teknis.

---

## 12. Secret dan konfigurasi

- Jangan commit `.env`, token, password, atau file kredensial.
- Env baru ditambahkan ke `.env.example` dengan nilai contoh yang jelas palsu.
- Jangan menulis nilai cadangan untuk secret di kode (`process.env.X || 'rahasia'`). Kalau secret wajib, server harus gagal start saat secret kosong (dikerjakan di FIN-43).
- Akun dan password demo hanya untuk lokal. Jangan dipakai di server.
- Package baru di `package.json` harus dikoordinasikan dulu (lihat `CONTRIBUTING.md`).

---

## 13. Tes keamanan per fitur (WAJIB)

Setiap tiket [DEV] menambah file `apps/api/src/tests/<fin-key>.test.ts` dengan minimal:

1. **Tanpa login:** request ditolak 401.
2. **Role berwenang:** aksi berhasil.
3. **Role tidak berwenang:** minimal satu role di luar "Akun yang berwenang" ditolak 403.
4. **Lintas unit** (kalau fitur punya data per unit): user unit A membuka atau mengubah data unit B, ditolak.
5. **Pemisahan tugas** (kalau ada approval): pembuat menyetujui pengajuannya sendiri, ditolak.
6. **Status:** aksi pada status yang salah ditolak (contoh: finalisasi sebelum disetujui).
7. **Validasi:** field liar seperti `status` di body ditolak, dan nominal negatif ditolak.

```ts
it('Staff Unit tidak bisa input block grant', async () => {
  const res = await request(app)
    .post('/api/v1/block-grants')
    .set('Authorization', `Bearer ${staffUnitToken}`)
    .send({ tahunAnggaran: 2027, nominal: '1000000.00' });
  expect(res.status).toBe(403);
});
```

FIN-43 menambahkan pemeriksaan di CI: endpoint baru tanpa `requirePermission` membuat CI gagal.

---

## 14. Checklist sebelum membuka PR

Salin ke deskripsi PR dan centang:

- [ ] Router memakai `requireAuth`, setiap endpoint punya `requirePermission(...)`
- [ ] Permission sesuai "Akun yang berwenang" di tiket dan tabel bagian 4
- [ ] Data per unit difilter dari token, akses by id memanggil `enforceUnitScope`
- [ ] Endpoint approval memanggil `enforceSeparationOfDuties` dan mengecek status asal secara atomik
- [ ] Input divalidasi Zod dengan `.strict()`, tidak ada `data: req.body`
- [ ] Nominal uang pakai string desimal dan helper `shared/decimal.ts`
- [ ] Semua aksi yang mengubah data tercatat di audit log, di transaksi yang sama
- [ ] Upload memakai komponen FIN-41
- [ ] Tidak mengubah file milik FIN-37, FIN-41, atau FIN-43 (bagian 2)
- [ ] File tes `apps/api/src/tests/<fin-key>.test.ts` berisi tes di bagian 13, dan lulus
- [ ] Tidak ada secret, `.env`, atau `console.log` data sensitif di commit

---

## 15. Kalau menemukan celah

Temukan celah di modul lain atau kode lama: jangan diperbaiki diam-diam di PR fiturmu, karena itu memicu bentrok. Catat di komentar FIN-43 (modul, endpoint, dan masalahnya), lalu lanjutkan pekerjaanmu.
