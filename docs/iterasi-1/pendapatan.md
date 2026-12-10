# Modul Pendapatan dan Fondasi (FIN-29 s.d. FIN-41)

Pemegang: Nafis. Baca [README.md](README.md) dulu untuk role, aturan kerja, dan ketergantungan.

Sumber requirement: [Flowchart Pendapatan (FIN-16)](../requirements/FIN-16-flowchart-pendapatan/flowchart-pendapatan.jpeg) dan [Usecase Diagram Pendapatan (FIN-17)](../requirements/FIN-17-usecase-pendapatan/pendapatan-1-usecase.jpeg). Perubahan use case: FIN-42 [CR] menambah "Menetapkan target pendapatan".

**Penamaan:** di diagram modul ini bernama **Pendapatan**, di kode dan menu bernama **Penerimaan** (`/revenue`, `/penerimaan/*`, `penerimaan-routes.ts`). Isinya sama. Kode Penerimaan dibangun sebelum restart requirement, jadi tidak semua perilakunya sesuai diagram. Ikuti diagram.

## 1. Alur besar

1. Unit bisnis membuat laporan operasional harian.
2. Pendapatan diklasifikasikan: Eksternal atau Internal UT.
3. Rekap sumber pembayaran: Transfer, QRIS, Debit, Kredit, Tunai.
4. Bendahara melakukan rekonsiliasi three way matching berdasarkan rekening koran, invoice, dan faktur pajak.
5. Kalau sumber belum sesuai: konfirmasi ke Manager Unit. Kalau selisih bisa diselesaikan, data dikoreksi dan direkonsiliasi ulang. Kalau belum, dicatat sebagai selisih atau belum terverifikasi.
6. Kalau sudah sesuai: Bendahara memfinalisasi pendapatan.
7. Laporan pendapatan harian, mingguan, bulanan, triwulan, tahunan.

Target pendapatan adalah rencana di awal periode, sejajar dengan Alokasi Budget Unit di Pengeluaran. Target tidak ikut alur harian, hanya dipakai sebagai pembanding di laporan.

## 2. Use case per role

| Role             | Use case                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Staff Unit       | Input pendapatan harian, Memilih jenis pendapatan, Melampirkan bukti pembayaran                                                                                         |
| Bendahara        | Memeriksa rekening dan rekap pembayaran, Rekonsiliasi tiga sumber data, Mencatat selisih dan bukti pendukung, Melakukan verifikasi pendapatan, Melihat laporan periodik |
| Manager Unit     | Mencatat selisih dan bukti pendukung, Melakukan verifikasi pendapatan                                                                                                   |
| Manager Keuangan | Melihat laporan periodik, Memantau piutang                                                                                                                              |
| GM PMO           | Melihat target vs realisasi, Melihat laporan periodik, Menetapkan target pendapatan (usulan, FIN-42)                                                                    |

## 3. Status dokumen

| Objek              | Status                                                                                          |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| Pendapatan harian  | Draft > Dikirim > Terverifikasi Manager Unit > Final                                            |
| Baris rekonsiliasi | Cocok / Selisih                                                                                 |
| Selisih            | Selisih > Dikonfirmasi Manager Unit > Dikoreksi (kembali ke rekonsiliasi) / Belum Terverifikasi |

## 4. Pekerjaan Fondasi (kerjakan dulu, dipakai kedua modul)

### FIN-37 Akun dan Role (High, mulai dari sini)

- **Sudah sesuai:** login, hak akses per permission, pembatasan per unit, pemisahan tugas; role GM PMO, Manager Keuangan, Manager Unit, Purchasing; kelola user dan role.
- **Ubah:** `REVENUE_OPERATOR` dan `CASHIER` dilebur ke `STAFF_UNIT`; hak bayar dan approval yang dipegang `FINANCE_MANAGER` dipindah ke `BENDAHARA` sesuai use case; daftar pembayaran pendapatan (`GET /revenue/payments`) dibatasi per unit.
- **Tambah:** role `BENDAHARA` di divisi Finance, atasan Manager Keuangan; role `STAFF_UNIT` terikat ke satu unit.
- **Titik mulai:** `apps/api/src/modules/master/syncRoles.ts`, `prisma/seed.ts`, `apps/api/src/middleware/auth.ts`, `apps/api/src/modules/master/routes.ts`.
- **TODO:** satu orang boleh punya lebih dari satu role atau tidak; siapa yang membuat akun pengguna.
- **Catatan:** permission Pengeluaran (pembayaran, approval pengadaan) juga dipindah di tiket ini. Koordinasi dengan Syah supaya nama permission disepakati.

### FIN-38 Master Unit Bisnis (High)

- **Sudah sesuai:** tambah unit bisnis.
- **Tambah:** ubah dan nonaktifkan unit; halaman master unit.
- **Titik mulai:** model `BusinessUnit`, `CostCenter`; `POST /master/business-units`.
- **Aturan:** unit yang sudah punya transaksi dinonaktifkan, tidak dihapus (usulan).

### FIN-39 Master Rekening Bank (High)

- **Sudah sesuai:** lihat daftar rekening.
- **Ubah:** halaman bank di menu Penerimaan (`/penerimaan/master/bank`) dijadikan master bersama.
- **Tambah:** tambah dan ubah rekening.
- **Titik mulai:** model `BankAccount`; `GET /reconciliation/bank-accounts`.

### FIN-40 Import Rekening Koran (Low)

- **Sudah sesuai:** import Mandiri XLSX dan BRI CSV, template, pratinjau, anti duplikat.
- **Ubah:** penentuan rekening Penerimaan atau Pengeluaran yang sekarang berupa tebakan dibuat pasti, supaya rekening Pengeluaran terbaca benar untuk FIN-23.
- **Titik mulai:** `apps/api/src/modules/reconciliation/routes.ts` (`parseBankStatementXlsx`, `parseBriStatementContent`).

### FIN-41 Upload Bukti (Medium)

- **Sudah sesuai:** upload bukti pembayaran pendapatan (JPG, PNG, WebP, PDF, maks 4MB).
- **Ubah:** lampiran umum (`POST /reports/attachments`) yang sekarang hanya menyimpan data tanpa file diubah supaya menyimpan file.
- **Tambah:** upload file untuk Pengeluaran dan Pengadaan.
- **Titik mulai:** `apps/api/src/modules/revenue/payment-proof.ts`, model `FileAttachment`.

## 5. Pekerjaan Pendapatan

### FIN-29 Target Pendapatan

- **Sudah sesuai:** tampilan target vs realisasi per unit.
- **Ubah:** target tahunan yang disimpan sebagai pengaturan (`rabTargets`) diubah menjadi data target per unit per bulan; hak menetapkan target dipindah ke GM PMO.
- **Tambah:** daftar target per unit dan periode; ubah target selama periode belum berjalan (usulan).
- **Titik mulai:** `penerimaan-routes.ts` (`OFFICIAL_UNIT_RAB_TARGETS`, `PUT /revenue/master/config`), halaman `/penerimaan/master/target-rab`, `PenerimaanLaporanView.vue`.
- **TODO:** penetap target GM PMO saja atau Manager Keuangan input lalu GM PMO approve; target dipisah per jenis Eksternal/Internal UT atau total.

### FIN-30 Input Pendapatan Harian

- **Sudah sesuai:** input Buku Harian, import CSV, upload bukti pembayaran.
- **Ubah:** satu metode bayar per catatan menjadi rincian nominal per sumber (Transfer, QRIS, Debit, Kredit, Tunai); kartu EDC dipisah jadi Debit dan Kredit; catatan diberi status Draft dulu, bukan langsung menunggu approval; penanda Internal UT yang lewat profil pajak diubah menjadi pilihan jenis pendapatan Eksternal atau Internal UT.
- **Tambah:** input oleh Staff Unit dengan unit terisi otomatis.
- **Titik mulai:** `POST /revenue/direct-receipts` di `penerimaan-routes.ts`, model `Payment`, `RevenueCashierView.vue` tab Buku Harian.
- **TODO:** bukti bayar wajib untuk semua sumber termasuk Tunai.

### FIN-31 Pemeriksaan Rekening dan Rekap Pembayaran

- **Sudah sesuai:** upload mutasi rekening koran; rekap bulanan per unit dan bank dengan export.
- **Ubah:** akses dipindah ke Bendahara.
- **Tambah:** rekap per tanggal dan per sumber bayar.
- **Titik mulai:** `/reconciliation/*`, `GET /revenue/tax-recap`.

### FIN-32 Rekonsiliasi Tiga Sumber Data

- **Sudah sesuai:** pencocokan otomatis dan manual antara mutasi bank dan pembayaran.
- **Ubah:** pencocokan dua sumber diperluas menjadi tiga sumber.
- **Tambah:** hasil per baris Cocok atau Selisih; data Selisih diteruskan ke FIN-33.
- **Titik mulai:** auto match dan manual match di `reconciliation/routes.ts`.
- **TODO:** tiga sumber yang dimaksud (dugaan: laporan unit, bukti bayar, mutasi bank); toleransi potongan MDR dan pencairan H+1 untuk QRIS, Debit, Kredit; Tunai dicocokkan ke setoran bank atau tidak.

### FIN-33 Pencatatan Selisih

- **Sudah sesuai:** catatan exception pada baris mutasi; tolak dan ajukan ulang pembayaran.
- **Tambah:** pencatatan selisih oleh Bendahara (nominal, penyebab, bukti); kirim ke Manager Unit; Manager Unit memberi penjelasan, bukti, dan koreksi; data dikoreksi kembali ke rekonsiliasi; status selisih.
- **TODO:** jalan keluar untuk selisih yang tidak bisa diselesaikan. Di flowchart alurnya berulang tanpa akhir.

### FIN-34 Verifikasi Pendapatan

- **Sudah sesuai:** posting jurnal saat pendapatan disetujui; penguncian baris setelah rekonsiliasi difinalisasi.
- **Ubah:** approval satu level (GM PMO atau Manager Keuangan) menjadi dua level: Manager Unit lalu Bendahara.
- **Tambah:** data dikunci setelah Final (usulan).
- **Titik mulai:** `POST /payments/:id/approve` di `penerimaan-routes.ts`.
- **TODO:** urutan verifikasi Manager Unit dulu baru Bendahara.

### FIN-35 Piutang (Low)

- **Sudah sesuai:** daftar umur piutang, export, sisa tagihan, pengingat.
- **Ubah:** akses dibatasi sesuai use case: Manager Keuangan.
- **Titik mulai:** `GET /revenue/aging`, `/accounting/ar-ap-aging`.
- **TODO:** sumber piutang (dugaan: pendapatan Internal UT); siapa yang mencatat pelunasan.

### FIN-36 Laporan Periodik dan Target vs Realisasi

- **Sudah sesuai:** laporan bulanan dan realisasi terhadap RAB per unit dengan export; pembukuan BKU, Jurnal, Perincian Pajak.
- **Ubah:** pilihan periode yang sekarang hanya bulanan.
- **Tambah:** periode harian, mingguan, triwulan, tahunan; filter jenis pendapatan dan sumber bayar; akses Bendahara, Manager Keuangan, GM PMO.
- **Titik mulai:** `PenerimaanLaporanView.vue`, `penerimaan-routes.ts`.
- **Aturan:** laporan hanya menghitung data Final (usulan). Target tidak ditampilkan di laporan harian dan mingguan (usulan).
- **TODO:** Manager Unit perlu akses laporan unitnya atau tidak.

## 6. Di luar cakupan Iterasi 1

Modul lain yang ada di kode (Tagihan, Invoice, Kwitansi, sesi kasir, petty cash, aset, HRIS, AI assistant) tidak masuk use case Iterasi 1. Jangan diubah kecuali terdampak perubahan role di FIN-37. Kalau terdampak, pastikan tetap jalan dan catat di PR.
