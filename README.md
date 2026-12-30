# PMO Finance ERP

Aplikasi keuangan untuk PMO Universitas Terbuka. Pendapatan dan pengeluaran lima unit bisnis dicatat di satu sistem, menggantikan spreadsheet dan berkas yang selama ini dikirim lewat chat.

Aplikasi mengikuti alur kerja PMO yang sebenarnya. Pendapatan dimulai dari Buku Harian di unit sampai rekonsiliasi dan laporan di Bendahara. Pengeluaran dimulai dari pengajuan cost di unit, berlanjut ke persetujuan berjenjang dan pembayaran, sampai rekonsiliasi rekening setiap bulan.

## Modul

### Pendapatan

Dipakai Staf Unit, Manager Unit, dan Bendahara untuk mencatat uang masuk dari empat unit layanan: MICE, Klinik, IT Solution, dan TCI.

- **Buku Harian**: Staf Unit mencatat pendapatan harian per sumber bayar beserta buktinya. Manager Unit memverifikasi, lalu Bendahara memfinalisasi. Pendapatan di luar DRAUK (adhoc) dicatat di sini juga, dengan akun COA pendapatan resmi.
- **Invoice dan Kwitansi**: Invoice untuk pelanggan, termasuk pembayaran cicilan, dan kwitansi setelah pembayaran diterima.
- **Rekonsiliasi Bank**: Mutasi rekening koran Mandiri diunggah, lalu dicocokkan dengan Buku Harian Final, bukti bayar, dan rekening koran sekaligus. Selisih dicatat dan dijelaskan oleh Manager Unit.
- **Pembukuan**: Buku Kas Umum, Jurnal Umum, Perincian Pajak, dan Surat Penarikan Pajak.
- **Laporan**: Laporan Periodik, Realisasi RAB terhadap target, Aging Piutang, dan Rekap per Sumber Bayar.
- **Master Pendapatan**: Tarif Layanan, Pelanggan, Akun COA, Rekening Bank, Penandatangan, dan Target Pendapatan.

### Pengeluaran

Dipakai Staf Unit, Manager Unit, Purchasing, Cost Control, Manager Keuangan, GM PMO, dan Bendahara untuk belanja yang dibiayai dana block grant.

- **Anggaran**: DRAUK per unit dibuat otomatis per tahun dari RKATU. Bendahara mengatur alokasi dana per triwulan, dan setiap revisi tersimpan beserta dokumennya.
- **Pengajuan Cost**: Unit mengajukan biaya dari pos DRAUK-nya. Biaya rutin (fixed cost) langsung disetujui Manager Unit lalu dibayar Bendahara. Pengajuan lain melewati Cost Control, Manager Keuangan, dan GM PMO.
- **Pengadaan**: Purchasing membandingkan penawaran vendor, menerbitkan PO, dan mencatat penerimaan barang.
- **Pembayaran**: Bendahara membayar dan mencatat pengeluaran beserta pajaknya. Pajak terkumpul di Buku Pajak.
- **Honorarium KSU**: Honor bulanan karyawan dihitung dari rekap absen mesin dengan aturan hitung yang bisa diatur, termasuk PPh 21 dan BPJS. Satu pengajuan per bulan untuk semua unit dibebankan ke DRAUK KSU. Staf Sekretariat KSU menyiapkan rekap absen dan bukti izin atau sakit tanpa melihat nominal gaji. Bendahara memilih pos DRAUK dan mengusulkan gaji. Manager Keuangan memverifikasi dan mengesahkan dalam satu langkah. GM PMO memberi ACC atau mengembalikan ke Bendahara untuk dikoreksi. Setelah itu Bendahara membayar dan Pajak mencatat bukti potong PPh 21. Master Karyawan bisa diisi sekaligus lewat Impor Excel: template berisi data sekarang, karyawan dikenali dari NIP, dan hasilnya diperiksa dulu sebelum disimpan.
- **Perjalanan Dinas**: Staf Unit mengisi tujuan dan peserta. Manager Unit memilih moda dan kelas, lalu menyusun rincian biaya dari SBM Peraturan Rektor UT No. 62 Tahun 2026. Pengajuan diperiksa Manager Keuangan, disahkan GM PMO, lalu dicairkan Bendahara. Sepulang perjalanan, pelaksana mengirim SPJ dan Bendahara menyelesaikannya.
- **Rekonsiliasi Bank**: Dana Block Grant dicocokkan dengan mutasi masuk rekening BTN. Setiap akhir bulan semua mutasi dicocokkan, lalu bulan dikunci.
- **Antrean Tugas**: Daftar pekerjaan yang menunggu tindakan setiap role.
- **Riwayat dan Laporan**: Riwayat pengajuan dan pengeluaran, bisa diekspor.

### Akuntansi

Daftar Jurnal, Buku Besar, Tutup Buku, Paket LPJ Bulanan dan Laporan Keuangan tersedia sesuai izin pengguna. Jurnal tetap terbentuk otomatis dari transaksi Pendapatan dan Pengeluaran.

## Unit bisnis dan sekretariat

| Kode | Unit |
| :--- | :--- |
| `BU-MICE` | Divisi MICE (Wisma, Ballroom dan F&B) |
| `BU-KLINIK` | Divisi Klinik Pratama |
| `BU-ITS` | Divisi IT Solution |
| `BU-TCI` | Divisi TCI (Training, Certification and Innovation) |
| `KSU` | Keuangan Sekretariat Umum |

## Penugasan Honorarium KSU

KSU adalah pusat administrasi, terpisah dari MICE, Klinik, ITS dan TCI. Di Manajemen Akses, pilih Staf Unit dan penugasan KSU untuk sekretariat. Manajer KSU hanya meninjau rekap tanpa nominal. Staf dan manajer unit bisnis serta Purchasing tidak mengakses Honorarium maupun master karyawan. Penugasan karyawan tetap mengikuti unit asalnya.

Bendahara memakai peran pusat untuk usulan dan pembayaran. Manajer Keuangan memverifikasi dan mengatur master serta aturan hitung. GM mengesahkan, Pajak mencatat bukti, Akuntansi dan Auditor meninjau dokumen. Super Admin mempertahankan akses administratif. Master Karyawan PMO hanya tampil untuk sekretariat dan manajer KSU, Bendahara, Manajer Keuangan serta Super Admin.

## Role

Hak akses setiap role diatur di `apps/api/src/modules/master/syncRoles.ts`. Saat server dijalankan, permission role inti di database diganti sesuai file ini. Jadi perubahan hak akses dilakukan di file itu, bukan lewat halaman admin.

| Role | Tugas utama |
| :--- | :--- |
| `STAFF_UNIT` | Mencatat pendapatan harian dan membuat pengajuan cost untuk unitnya sendiri. |
| `UNIT_MANAGER` | Memverifikasi pendapatan unit, menyetujui pengajuan cost unit, dan menjelaskan selisih rekonsiliasi. |
| `BENDAHARA` | Memfinalisasi pendapatan, mengatur block grant dan alokasi dana, membayar pengeluaran, mengunggah rekening koran, dan mengunci rekonsiliasi bulanan. |
| `FINANCE_MANAGER` | Menyetujui pengadaan dan memantau piutang serta laporan. Membuka kunci rekonsiliasi kalau perlu. |
| `GM_PMO` | Menyetujui block grant dan pengadaan, dan menetapkan target pendapatan. |
| `PROCUREMENT` | Membandingkan penawaran vendor, menerbitkan PO, dan mencatat penerimaan barang. |
| `ACCOUNTING` | Mengelola COA dan jurnal untuk modul Akuntansi. |
| `TAX_OFFICER` | Memeriksa faktur dan bukti potong pajak. |
| `AUDITOR` | Melihat seluruh data tanpa bisa mengubah. |
| `SUPER_ADMIN` | Mengelola master data, akun pengguna, dan hak akses. Tidak dipakai sebagai penyetuju. |

Role `COST_CONTROL` untuk tahap Cost Control di Pengeluaran sedang ditambahkan ke `syncRoles.ts`.

## Teknologi

- **Web** (`apps/web`): Vue 3, TypeScript, Pinia, Vue Router, dan Vite.
- **API** (`apps/api`): Node.js, Express, TypeScript, Zod, dan Prisma.
- **Database**: PostgreSQL 15 ke atas. Nilai uang disimpan sebagai `DECIMAL(18,2)`.
- **Tes**: Vitest dan Supertest di `apps/api/src/tests`.

```text
apps/api      REST API, satu folder per modul di src/modules
apps/web      Aplikasi web
prisma        Skema database, migration, dan seed
docs          Requirement, catatan iterasi, dan dokumen rujukan
```

## Menjalankan di komputer lokal

Butuh Node.js 20 atau lebih baru dan PostgreSQL 15 atau lebih baru. PostgreSQL bisa dijalankan dengan `docker compose up -d`.

```bash
cp .env.example .env        # isi DATABASE_URL ke database lokal
npm install
npm run db:generate
npm run db:push
npm run db:seed             # master data, unit bisnis, role, dan akun demo
npm run dev                 # API di http://localhost:4000, web di http://localhost:5173
```

`npm run db:seed` mengisi master yang belum ada dalam satu transaksi. Nilai konfigurasi, peran pengguna, riwayat transaksi, serta status periode yang sudah ada dipertahankan. Kebijakan persetujuan bawaan hanya dibuat untuk modul tanpa kebijakan. Akun contoh hanya dibuat pada database lokal tanpa pengguna dengan `NODE_ENV=development` atau `test`.

Skrip data demo dapat mengganti transaksi. Jalankan hanya pada PostgreSQL lokal khusus demo atau tes dengan nama database berakhiran `_demo` atau `_test`. Skrip sinkronisasi tarif SBM terpisah dari seed master.

Seed tambahan untuk data contoh:

```bash
npm run db:seed:penerimaan-demo   # Buku Harian Final dan piutang contoh, aman diulang
npm run db:seed:target-demo       # target pendapatan contoh
npm run db:seed:sbm-perjadin      # tarif SBM perjalanan dinas 2026, wajib untuk Perjalanan Dinas, aman diulang
npm run db:seed:perjadin-demo     # perjalanan dinas contoh di semua status, butuh DRAUK unit yang sudah menerima dana block grant
```

### Akun demo

Semua akun memakai kata sandi `DemoErp!2026`. Akun ini hanya untuk lingkungan lokal dan demo.

| Email | Role | Unit |
| :--- | :--- | :--- |
| `admin@pmoutama.demo.id` | `SUPER_ADMIN` | Semua |
| `gm@pmoutama.demo.id` | `GM_PMO` | Semua |
| `finance@pmoutama.demo.id` | `FINANCE_MANAGER` | Semua |
| `bendahara@pmoutama.demo.id` | `BENDAHARA` | Semua |
| `unit.manager@pmoutama.demo.id` | `UNIT_MANAGER` | `BU-TCI` |
| `staf.tci@pmoutama.demo.id` | `STAFF_UNIT` | `BU-TCI` |
| `staf.its@pmoutama.demo.id` | `STAFF_UNIT` | `BU-ITS` |
| `procurement@pmoutama.demo.id` | `PROCUREMENT` | Semua |
| `accounting@pmoutama.demo.id` | `ACCOUNTING` | Semua |
| `tax@pmoutama.demo.id` | `TAX_OFFICER` | Semua |
| `auditor@pmoutama.demo.id` | `AUDITOR` | Semua |

## Tes dan build

```bash
npm run typecheck   # cek tipe API dan web
npm run build       # build API dan web
npm run test:isolated   # seluruh tes API pada salinan PostgreSQL lokal
```

Gunakan Node.js 22.3+ dan utilitas PostgreSQL (pg_dump, pg_restore, createdb, dropdb, psql).
Siapkan database lokal `pmo_erp_test` dengan skema dan seed PMO terbaru. Pengguna PostgreSQL
di `DATABASE_URL` perlu akses baca ke database itu dan izin membuat database.
Perintah ini menyalin `pmo_erp_test` ke database sementara, melengkapi tarif SBM, pelanggan
Internal UT dan periode simulasi, lalu menjalankan Vitest secara serial dengan persetujuan
sendiri dinonaktifkan. Setelah selesai, skrip menghapus salinan dan berkas sementara.
Untuk menguji skema Prisma dari nol tanpa menyalin template, jalankan `npm run test:isolated -- --fresh`.
Kedua mode memeriksa bahwa seed master tidak mengubah baris lama dan pemanggilan kedua menghasilkan data yang sama.
Untuk satu berkas, jalankan `npm run test:isolated -- bank-book.test.ts`.

Perintah lama `npm test` menulis langsung ke database di `DATABASE_URL`. Gunakan hanya
dengan database uji khusus. Untuk pemeriksaan UAT, sertakan `prisma/seeds/coa-pmo-official.json`
saat menyalin aplikasi ke server.

CI di GitHub menjalankan typecheck dan build untuk setiap PR.

## Alur kerja tim

- Pekerjaan dicatat di Jira project **FIN**. Project lama **KOI** hanya arsip.
- `main` adalah branch stabil. Setiap modul punya branch sendiri: `pengeluaran` dan `penerimaan`.
- Fitur dikerjakan di branch baru dari branch modulnya, lalu PR ke branch modul itu. Setelah dites, branch modul di-merge ke `main`.
- Branch fitur terhapus otomatis setelah PR-nya di-merge.
- Aturan penulisan commit dan PR ada di [CONTRIBUTING.md](CONTRIBUTING.md).

## Dokumen

- [`docs/iterasi-1/`](docs/iterasi-1/README.md): konteks kerja Iterasi 1, mulai dari sini.
- [`docs/requirements/`](docs/requirements): flowchart dan use case yang menjadi acuan (FIN-15, FIN-16, FIN-17, FIN-18, FIN-57).
- [`docs/api-conventions.md`](docs/api-conventions.md): format request dan response API.
- [`docs/PANDUAN-DEPLOYMENT-SERVER.md`](docs/PANDUAN-DEPLOYMENT-SERVER.md): panduan deploy ke server.
- Rujukan resmi: Pertor 310 Tahun 2025, Kode COA UT, dan tabel kerja anggaran PMO di folder `docs/`.

File `docs/MASTER-BLUEPRINT-ERP-PMO-FINANCE.md`, `docs/JIRA-*.md`, dan `docs/tasks/KOI-*` berasal dari project KOI. Simpan sebagai arsip, jangan dipakai sebagai requirement.
