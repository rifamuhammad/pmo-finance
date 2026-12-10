# Iterasi 1: Modul Pengeluaran dan Pendapatan

Dokumen ini adalah konteks kerja untuk developer dan agent AI (Claude Code, Antigravity, atau lainnya) yang mengerjakan Sprint 3 Development Iterasi 1. Baca file ini dulu, lalu [security.md](security.md), lalu file modul yang kamu pegang.

| File | Isi | Pemegang |
|------|-----|----------|
| [pengeluaran.md](pengeluaran.md) | Modul Pengeluaran: FIN-22 s.d. FIN-28 | Syah Bintang |
| [pendapatan.md](pendapatan.md) | Modul Pendapatan dan Fondasi bersama: FIN-29 s.d. FIN-41 | Nafis |
| [security.md](security.md) | Standar keamanan wajib untuk semua tiket [DEV] (FIN-43) | Semua |

Diperbarui: 9 Desember 2026.

## 1. Latar belakang

- Proyek dimulai ulang dari requirement pada 3 Desember 2026 di Jira project **FIN**. Project lama **KOI** hanya arsip. Jangan membuat tiket di KOI dan jangan memakai isi tiket KOI atau dokumen lama di `docs/` (misalnya `MASTER-BLUEPRINT-ERP-PMO-FINANCE.md`, `docs/tasks/KOI-*`) sebagai requirement.
- Requirement Iterasi 1 hanya berasal dari empat diagram yang sudah difinalkan:

| Diagram | Tiket | File |
|---------|-------|------|
| Flowchart Pengeluaran | FIN-15 | [flowchart-pengeluaran.jpeg](../requirements/FIN-15-flowchart-pengeluaran/flowchart-pengeluaran.jpeg) |
| Flowchart Pendapatan | FIN-16 | [flowchart-pendapatan.jpeg](../requirements/FIN-16-flowchart-pendapatan/flowchart-pendapatan.jpeg) |
| Usecase Diagram Pendapatan | FIN-17 | [pendapatan-1-usecase.jpeg](../requirements/FIN-17-usecase-pendapatan/pendapatan-1-usecase.jpeg) |
| Usecase Diagram Pengeluaran | FIN-18 | [pengeluaran-1-usecase.jpeg](../requirements/FIN-18-usecase-pengeluaran/pengeluaran-1-usecase.jpeg) |

## 2. Prinsip kerja

1. **Requirement adalah acuan utama.** Use case per role menentukan apa yang dibangun. Kode yang sudah ada hanya dipakai ulang kalau cocok dengan flow terbaru.
2. **Kerjakan selisihnya saja.** Tiap tiket berisi "Yang harus diubah" dan "Yang harus ditambah". Bagian "Sudah sesuai flow" tidak dikerjakan ulang.
3. **Kode lama bukan requirement.** Banyak kode Penerimaan dibangun sebelum restart. Kalau perilaku kode berbeda dengan diagram, ikuti diagram dan catat perubahannya di PR.
4. **Tanda (usulan)** berarti rincian tambahan dari PM agent yang belum ada di diagram. **TODO: konfirmasi** berarti belum ada jawaban. Jangan mengarang jawaban TODO. Bangun dengan cara yang mudah diubah, lalu tanyakan ke Syah Bintang.

## 3. Role (keputusan 8 Desember 2026)

Ada enam aktor di use case. Role disimpan sebagai tabel `Role` dengan daftar permission, didefinisikan di `apps/api/src/modules/master/syncRoles.ts` dan di-seed di `prisma/seed.ts`.

| Aktor di diagram | Role di kode | Status |
|------------------|--------------|--------|
| GM PMO | `GM_PMO` | Sudah ada |
| Manager Keuangan | `FINANCE_MANAGER` | Sudah ada |
| Manager Unit | `UNIT_MANAGER` | Sudah ada |
| Purchasing | `PROCUREMENT` | Sudah ada |
| Bendahara | `BENDAHARA` | **Baru.** Masuk divisi Finance, atasannya Manager Keuangan. Bukan alias `FINANCE_MANAGER` |
| Staff Unit | `STAFF_UNIT` | **Baru.** Terikat ke satu unit. Menggantikan `REVENUE_OPERATOR` dan `CASHIER` |

Konsekuensi: hak bayar, approval akhir pengadaan, rekonsiliasi, dan finalisasi pendapatan yang sekarang dipegang `FINANCE_MANAGER` dipindah ke `BENDAHARA` sesuai use case. Semua ini dikerjakan di FIN-37 (pegangan Nafis). Fitur lain yang butuh role baru menunggu FIN-37.

Role lain di kode (`SUPER_ADMIN`, `ACCOUNTING`, `TAX_OFFICER`, `AUDITOR`) tidak muncul di use case Iterasi 1. Jangan dihapus, tapi jangan dipakai sebagai penyetuju di alur baru.

## 4. Struktur repo singkat

- Monorepo npm workspaces: `apps/api` (Express, TypeScript), `apps/web` (Vue 3, Vite), `prisma/schema.prisma` (PostgreSQL).
- Endpoint API di bawah `/api/v1/...`, didaftarkan di `apps/api/src/app.ts`.
- Middleware akses: `apps/api/src/middleware/auth.ts` (`requirePermission`, `requireRoles`, `enforceUnitScope`, `enforceSeparationOfDuties`).
- Bersama: `apps/api/src/shared/notifications.ts` (notifikasi per role atau user), `shared/audit.ts` (audit log), `shared/accounting-engine.ts` (jurnal berimbang).
- Halaman web: `apps/web/src/modules/*View.vue`.
- Konvensi API: `docs/api-conventions.md`. Aturan kolaborasi: `CONTRIBUTING.md`.

## 5. Alur kerja Jira dan GitHub

- Hierarki: Epic FIN-1 (Iterasi 1) > Task sprint (FIN-9 = Sprint 3 Development) > Subtask fitur `[DEV] ...`.
- Ada dua branch modul: `pengeluaran` (Syah) dan `penerimaan` (Nafis). Keduanya dibuat dari `main`.
- Satu tiket [DEV] = satu branch: `feature/<FIN-KEY>-<slug>` dari branch modulnya yang terbaru, contoh `feature/FIN-22-block-grant` dari `pengeluaran`.
- PR tiket fitur diarahkan ke branch modulnya, bukan ke `main`. Setelah modul siap, branch modul di-PR ke `main`.
- Tiket Fondasi (FIN-37 sampai FIN-43) dipakai kedua modul, jadi PR-nya langsung ke `main`. Setelah masuk, kedua branch modul menarik `main` (`git merge origin/main`) supaya fondasinya sama.
- CI (typecheck dan build) berjalan untuk push dan PR ke `main`, `pengeluaran`, dan `penerimaan`.
- Dilarang push atau merge langsung ke `main` maupun ke branch modul. Selalu lewat PR, pakai template PR.
- Syah Bintang sebagai PM yang mereview dan memutuskan merge PR. Agent hanya me-merge PR kalau Syah memintanya secara eksplisit untuk PR itu, dan hanya kalau CI hijau tanpa konflik.
- Commit dan PR tanpa baris co-author atau atribusi agent AI.
- Status tiket: To Do > In Progress > In Review. Agent berhenti di In Review dan melapor. **Agent tidak pernah memindahkan tiket ke Done.**
- Saat pindah ke In Review, link PR dan bukti uji wajib ada di komentar tiket.
- Tulisan di Jira memakai Bahasa Indonesia, kalimat pendek, tanpa tanda pisah panjang, tanpa tanda seru.
- Perubahan requirement setelah disetujui dicatat sebagai tiket `[CR]`, contoh FIN-42.

## 6. Ketergantungan antar tiket

```
FIN-37 Akun dan Role ──► FIN-25, FIN-26, FIN-27, FIN-30, FIN-31, FIN-34 (butuh BENDAHARA / STAFF_UNIT)
FIN-40 Import Rekening Koran ──► FIN-23 Rekonsiliasi Block Grant, FIN-31 Pemeriksaan Rekening
FIN-41 Upload Bukti ──► FIN-27 Pencatatan Pengeluaran, FIN-25 Pengajuan Cost
FIN-22 Block Grant ──► FIN-23 ──► FIN-24 Alokasi Budget Unit ──► FIN-25 ──► FIN-26 ──► FIN-27 ──► FIN-28
FIN-30 Input Harian ──► FIN-32 Three Way Matching ──► FIN-33 Selisih ──► FIN-34 Verifikasi ──► FIN-36 Laporan
FIN-29 Target ──► FIN-36
```

Urutan mulai yang disarankan: Nafis mengerjakan FIN-37 dulu. Syah mulai dari FIN-22 yang tidak butuh role baru.

## 7. Aturan database bersama

Kedua modul menyentuh `prisma/schema.prisma` dan `prisma/seed.ts`. Untuk menghindari bentrok migrasi:
- Satu migrasi per PR, nama jelas: `npx prisma migrate dev --name fin-22-block-grant`.
- Tarik `main` terbaru sebelum membuat migrasi.
- Jangan mengedit migrasi yang sudah ada di `main`.
- Perubahan role dan permission hanya lewat FIN-37 supaya tidak dobel.
