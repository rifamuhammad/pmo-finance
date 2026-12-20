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
- **Keputusan (10 Desember 2026):** dikelola Super Admin saja (`admin:manage`). Daftar unit tetap 5 unit di seed (BU-ITS, BU-MICE, BU-TCI, BU-KLINIK, PMO-MGMT). Tidak ada hapus unit, termasuk unit tanpa transaksi; unit hanya dinonaktifkan dan bisa diaktifkan lagi.
- **Hasil:** `GET /master/business-units` (bawaan hanya unit aktif, `includeInactive=true` untuk `admin:view`), `POST`, `PUT /:id` (kode tidak bisa diubah), `POST /:id/deactivate` dan `/:id/activate` dengan alasan. Helper `assertActiveBusinessUnit` di `apps/api/src/shared/business-unit.ts` untuk endpoint yang membuat data baru. Halaman `/master/unit-bisnis` (menu Sistem > Unit Bisnis).

### FIN-39 Master Rekening Bank (High)

- **Sudah sesuai:** lihat daftar rekening.
- **Ubah:** halaman bank di menu Penerimaan (`/penerimaan/master/bank`) dijadikan master bersama.
- **Tambah:** tambah dan ubah rekening.
- **Titik mulai:** model `BankAccount`; `GET /reconciliation/bank-accounts`.
- **Keputusan (10 Desember 2026):** dikelola Super Admin saja (`admin:manage`). Daftar awal tetap 2 rekening seed (BNK-MDR-01 Pendapatan, BNK-BTN-01 Pengeluaran). Rekening bisa dinonaktifkan dan diaktifkan lagi dengan alasan; tidak ada hapus. Akun GL dipilih dari COA aktif berawalan 1101 (Kas dan Bank).
- **Hasil:** `GET/POST /master/bank-accounts`, `PUT /:id`, `POST /:id/deactivate` dan `/:id/activate`, `GET /gl-options`. Kode rekening tidak bisa diubah; peruntukan hanya bisa diubah selama rekening belum dipakai; rekening aktif terakhir per peruntukan tidak bisa dinonaktifkan. Halaman `/master/rekening-bank` (menu Sistem > Rekening Bank). Halaman bank di Master Pendapatan menjadi hanya baca untuk rekening PMO dan menaut ke master bersama; rekening tujuan setor pajak tetap diatur di sana.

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
- **Keputusan (10 Desember 2026):** target ditetapkan GM PMO saja, tanpa approval. Target per unit, per bulan, dipisah per jenis Eksternal dan Internal UT. Target hanya bisa diubah sebelum bulannya berjalan; bulan berjalan dan bulan lalu terkunci.
- **Keputusan (14 Desember 2026):** target tidak lagi dipisah per jenis. Satu angka per unit per bulan (diisi lewat upload RAB). Realisasi tetap dipecah Eksternal dan Internal UT; capaian = realisasi Eksternal + Internal UT dibanding target. Saat laporan difilter per jenis atau per sumber bayar, target tidak dibandingkan. Internal UT tetap bisa dibayar dan mengikuti alur yang sama, tetapi tidak menjadi piutang.
- **Hasil:** tabel `RevenueTarget`, API `GET/PUT /revenue/targets`, halaman `/penerimaan/master/target` (menu Master Pendapatan > Target Pendapatan; `/penerimaan/target` dialihkan ke sini). Pengaturan `rabTargets` dan halaman `/penerimaan/master/target-rab` dihapus.

### FIN-30 Input Pendapatan Harian

- **Sudah sesuai:** input Buku Harian, import CSV, upload bukti pembayaran.
- **Ubah:** satu metode bayar per catatan menjadi rincian nominal per sumber (Transfer, QRIS, Debit, Kredit, Tunai); kartu EDC dipisah jadi Debit dan Kredit; catatan diberi status Draft dulu, bukan langsung menunggu approval; penanda Internal UT yang lewat profil pajak diubah menjadi pilihan jenis pendapatan Eksternal atau Internal UT.
- **Tambah:** input oleh Staff Unit dengan unit terisi otomatis.
- **Titik mulai:** `POST /revenue/direct-receipts` di `penerimaan-routes.ts`, model `Payment`, `RevenueCashierView.vue` tab Buku Harian.
- **Keputusan (9 Desember 2026):** bukti bayar wajib untuk semua sumber, termasuk Tunai.
- **Penyesuaian Staf Unit (10 Desember 2026):**
  - Staf Unit hanya menginput pendapatan. Tidak ada dashboard, setelah login langsung ke Buku Harian. Sidebar hanya berisi Buku Harian, Invoice, dan Kwitansi. Menu Faktur Pajak dibahas terpisah.
  - Kartu ringkasan Buku Harian tidak tampil untuk Staf Unit.
  - Form input berisi jenis pendapatan, tanggal, nama pembayar, rincian, uraian kegiatan, sumber pembayaran (dropdown per baris dengan nominal dan bukti bayar), dokumen pendukung, dan catatan. No. referensi dan pilihan invoice dihapus dari form.
  - Dokumen pendukung bisa lebih dari satu, maksimal 10 per catatan. Nama diisi manual. Hanya bisa ditambah atau dihapus selama Draft.
  - Draft dibuka lagi lewat aksi Ubah Draft untuk diubah, disimpan, atau dikirim.
  - Lengkapi Invoice: aksi ini membuka popup invoice yang sama seperti sekarang, lalu invoice ditautkan ke catatan. Setelah itu COA dan skema pajak catatan mengikuti invoice. Selama belum dilengkapi, COA di detail tampil merah "Lengkapi invoice terlebih dahulu".
  - Invoice dari Lengkapi Invoice boleh tertaut walau belum disetujui Bendahara. Finalisasi tetap menolak invoice yang belum disetujui.
  - Alur Staf Unit: Draft lalu Simpan dan Kirim. Catatan yang terkirim tanpa invoice berstatus Lengkapi Invoice dan belum masuk antrean siapa pun. Tombol Lengkapi Invoice hanya muncul di status ini, tidak di Draft.
  - Setelah invoice dilengkapi, catatan langsung masuk antrean Bendahara tanpa verifikasi Manajer Unit. Bendahara bisa memfinalisasi atau mengembalikan. Catatan lama yang sudah Terverifikasi tetap bisa difinalisasi.
  - Catatan yang belum dilengkapi invoice (Draft atau Lengkapi Invoice) bisa dihapus beserta bukti dan dokumennya. Setelah invoice dilengkapi, tidak bisa dihapus.
  - Kwitansi pendapatan harian baru bisa dibuat setelah dilunasi: catatan Final dan invoice tertaut Lunas (`RECEIPT_NOT_SETTLED`).
  - Pelanggan di invoice bisa diketik manual untuk pelanggan yang belum tercatat. Nama yang sama (tanpa beda huruf besar kecil) memakai pelanggan yang sudah ada.
  - Dropdown layanan Master Tarif hanya menampilkan nama layanan, tanpa harga.
  - Cek Bukti ada di Buku Harian (tombol clip dan detail No. Bukti) dan di detail Invoice. Dari invoice, bukti bayar dan dokumen pendukung input harian yang tertaut ikut tampil.
  - Perbaikan: Draft dan status Terverifikasi sebelumnya tidak tampil di tabel Buku Harian karena filter status di `loadMonthlyBukuHarianData`.
- **Keputusan (17 Desember 2026), pelanggan dan form invoice:**
  - Pelanggan punya kategori Bisnis atau Perorangan, dengan filter kategori di Master Pelanggan. Perorangan selalu bertipe Perorangan / Umum. NPWP wajib untuk Bisnis (15 atau 16 digit), opsional untuk Perorangan.
  - Staf Unit boleh menambah dan mengubah pelanggan di Master Pelanggan (menu Master Data > Pelanggan), tetapi tidak mengubah Tarif Layanan.
  - Pelanggan yang diketik manual di invoice wajib memilih kategori dan langsung tersimpan ke Master Pelanggan.
  - Pelanggan Bisnis baru dari ketik manual belum lengkap datanya. Buku Harian yang invoicenya ke pelanggan ini berstatus Lengkapi Data Pelanggan dan belum terkirim ke Bendahara. Setelah Staf Unit melengkapi NPWP, PIC, email, telepon, dan alamat, catatan langsung terkirim ke Bendahara.
  - Lengkapi Invoice: pilihan invoice adalah invoice unit yang sudah ada dan belum lunas, termasuk yang belum disetujui, dan masih punya item jadwal yang belum dibayar dengan jenis yang sama dengan Buku Harian (lihat keputusan 18 Desember).
  - Form invoice: Tanggal Kegiatan berupa tanggal, Jumlah bilangan bulat, Satuan maksimal 3 huruf kapital (mis. PAX). Staf Unit tidak memilih unit.
  - Nama pembayar di input pendapatan harian dipilih dari Master Pelanggan atau diketik manual dengan kategori (tersimpan ke master), sama seperti pelanggan di invoice. Saat Lengkapi Invoice, pelanggan invoice terisi dari nama pembayar Buku Harian.
- **Keputusan (18 Desember 2026), DP, Termin, dan Pelunasan lewat jadwal invoice:**
  - Invoice selalu bernilai total kegiatan atau kontrak. Pembayarannya diatur lewat jadwal: DP (opsional), Termin 1..n, lalu Pelunasan. Nominal Pelunasan adalah sisa total dan dihitung otomatis. Kalau termin sudah menutup total, tidak ada item Pelunasan.
  - Setiap item jadwal wajib punya tanggal pembayaran. Tanggal ini dicetak di invoice.
  - Jenis pembayaran (Pelunasan, DP, atau Termin) dipilih Staf Unit saat input pendapatan harian. Saat Lengkapi Invoice, catatan membayar item pertama yang belum dibayar dengan jenis yang sama. Kalau ada lebih dari satu, Staf Unit bisa memilih itemnya.
  - Buat invoice baru dari Buku Harian: jadwal terisi otomatis. DP atau Termin 1 diisi sebesar nominal Buku Harian, lalu Staf Unit mengisi total invoice serta DP, termin, dan tanggalnya. Buku Harian berjenis Pelunasan langsung menjadi satu item Pelunasan sebesar total.
  - Satu item jadwal hanya dibayar satu Buku Harian. Beberapa Buku Harian boleh berjalan bersamaan di invoice yang sama, asal itemnya berbeda. Item yang sudah dibayar atau sedang diproses tidak bisa dipilih lagi.
  - Rekon: nominal Buku Harian harus sama persis dengan nominal item yang dibayar. Kalau berbeda, hasilnya Selisih. Bendahara boleh mengganti item, termasuk ke jenis lain, saat Periksa.
  - Jadwal boleh diubah lewat tombol Jadwal di daftar invoice selama total tetap sama. Item yang sudah dibayar atau sedang diproses dikunci.
  - Cetak invoice menampilkan tabel Jadwal Pembayaran (tahap, tanggal, nominal, status). Tahap yang ditagih mengikuti Buku Harian: dari Buku Harian, item yang dibayar catatan itu; dari daftar invoice, item yang sedang diproses atau item berikutnya yang belum dibayar.
  - Invoice lama tanpa jadwal dianggap punya satu item untuk tiap pembayaran yang sudah ada, ditambah Pelunasan untuk sisanya. Jadwal ini disimpan saat invoice pertama kali ditautkan atau diubah.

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
- **Keputusan (9 Desember 2026):** pelunasan dicatat lewat pendapatan harian yang ditautkan ke invoice (Staf Unit input, Bendahara finalisasi). Pengingat penagihan dikirim Manajer Keuangan.
- **Keputusan (13 Desember 2026):** piutang hanya dari invoice Eksternal yang sudah disetujui dan belum lunas. Pendapatan Internal UT hanya dicatat, tidak menjadi piutang dan tidak ditagih. Invoice Internal UT (profil pemungut `INTERNAL_UT`) tidak tampil di daftar piutang, aging, Dashboard Penerimaan, ringkasan laporan, dan tidak bisa diberi pengingat penagihan.

### FIN-36 Laporan Periodik dan Target vs Realisasi

- **Sudah sesuai:** laporan bulanan dan realisasi terhadap RAB per unit dengan export; pembukuan BKU, Jurnal, Perincian Pajak.
- **Ubah:** pilihan periode yang sekarang hanya bulanan.
- **Tambah:** periode harian, mingguan, triwulan, tahunan; filter jenis pendapatan dan sumber bayar; akses Bendahara, Manager Keuangan, GM PMO.
- **Titik mulai:** `PenerimaanLaporanView.vue`, `penerimaan-routes.ts`.
- **Aturan:** laporan hanya menghitung data Final (usulan). Target tidak ditampilkan di laporan harian dan mingguan (usulan).
- **Keputusan (10 Desember 2026):** Manager Unit boleh melihat laporan dan target unitnya sendiri. Export .xlsx untuk semua periode. Laporan hanya menghitung data Final. Target tampil di laporan bulanan, triwulan, dan tahunan untuk Bendahara, Manager Keuangan, GM PMO, dan Manager Unit (unit sendiri); tidak tampil di harian dan mingguan.
- **Hasil:** `GET /revenue/reports/periodic` dan `/periodic/export.xlsx`, halaman `/penerimaan/laporan/periodik` (menu Laporan Periodik). `revenuetarget:view` dan `revenuereport:view` diperluas, lihat security.md.

## 6. Tambahan hasil meeting 8 Desember 2026

Poin ini belum ada di diagram FIN-16 dan FIN-17. Sesuai aturan README bagian 5, perubahan requirement dicatat sebagai tiket `[CR]` dulu sebelum dikerjakan. Rincian bertanda (usulan) berasal dari tafsiran catatan meeting, bukan keputusan.

### 6.1 Pengingat data yang belum selesai

Tujuan: data pendapatan cepat selesai sampai Final.

- Sistem mengirim pengingat untuk data yang belum diverifikasi, belum direkonsiliasi, atau masih perlu perbaikan.
- Pengingat dikirim ke orang yang harus bertindak dan orang yang perlu tahu.
- Penerima per kondisi (usulan):

| Kondisi | Harus bertindak | Perlu tahu |
|---------|-----------------|------------|
| Draft belum dikirim | Staff Unit pembuat | Manager Unit |
| Dikirim, belum diverifikasi Manager Unit | Manager Unit | Bendahara |
| Terverifikasi, belum direkonsiliasi atau difinalisasi | Bendahara | Manager Keuangan |
| Selisih menunggu penjelasan atau koreksi | Manager Unit, Staff Unit pembuat | Bendahara |

- **Titik mulai:** `apps/api/src/shared/notifications.ts`. Terkait FIN-33 dan FIN-34.
- **TODO:** jadwal pengingat (harian atau H-n sebelum deadline); kanal (notifikasi di aplikasi saja atau juga email).

### 6.2 Deadline dan penguncian (fungsi Outstanding)

- Setiap data yang belum selesai punya batas waktu penyelesaian.
- Lewat batas waktu, data dikunci. Data terkunci tidak bisa diubah, diverifikasi, atau direkonsiliasi.
- Data terkunci hanya bisa dibuka oleh GM PMO lewat fungsi Outstanding.
- Pembukaan kunci wajib menyertakan alasan, dicatat di audit log, dan memberi batas waktu baru (usulan).
- Permission baru diusulkan `revenue:unlock` untuk GM_PMO. Nama final ditetapkan di FIN-37.
- **Terkait:** FIN-34 (status dan penguncian), FIN-37 (permission).
- **TODO:** lama deadline dan dihitung dari kapan (tanggal transaksi, akhir hari, atau akhir bulan); deadline sama untuk semua tahap atau per tahap; isi daftar Outstanding untuk GM PMO.

### 6.3 Kwitansi diterbitkan setelah dana masuk

- Kwitansi tidak diterbitkan sebelum dana benar-benar masuk ke rekening.
- Tujuan: menghindari kwitansi untuk pembayaran yang baru masuk besoknya atau tidak real time.
- Kode sekarang: `POST /payments/:id/issue-receipt` di `penerimaan-routes.ts` bisa menerbitkan kwitansi selama status bukan VOID, termasuk saat masih menunggu approval. Ini perlu diubah.
- **TODO:** "dana masuk" berarti sudah cocok dengan mutasi rekening koran (FIN-32) atau cukup sudah Final; aturan untuk pembayaran Tunai.
- **Catatan cakupan:** Kwitansi tercatat di luar cakupan Iterasi 1 (bagian 7). Poin ini membuatnya masuk cakupan, jadi perlu `[CR]`.

### 6.4 Catatan di invoice untuk berita transfer

- Bagian catatan di invoice diisi teks: "Mohon untuk berita menggunakan kode".
- Tujuan: pembayar menulis kode di berita transfer, supaya mutasi bank mudah dicocokkan saat rekonsiliasi (FIN-32).
- Usulan: kode yang dimaksud adalah nomor invoice, dan teks catatan diisi otomatis.
- **Titik mulai:** model `CustomerInvoice`, cetak di `apps/web/src/components/PenerimaanPrintModal.vue` (`data.notes`).
- **TODO:** redaksi final kalimat dan kode yang dipakai (nomor invoice, kode unit, atau kode khusus); auto match di FIN-32 membaca kode dari berita transfer atau tidak.
- **Catatan cakupan:** Invoice tercatat di luar cakupan Iterasi 1 (bagian 7). Perlu `[CR]`.

### 6.5 Invoice dari nominal diterima dan bukti potong (FIN-70, CR-12)

Keputusan Nafis, 19 Desember 2026:

- Nominal Buku Harian adalah uang bersih yang masuk rekening, sesudah PPN/PPh yang dipotong pelanggan.
- Form invoice tanpa pilihan mode (keputusan 20 Desember 2026: pilihan Harga/Tarif vs Nominal Diterima membingungkan). Lengkapi Invoice dari Buku Harian Pelunasan mengisi Harga Satuan otomatis dari hitung mundur supaya tagihan neto sama dengan uang bersih. Contoh: diterima Rp1.090.000, PPN exclude + PPh 23 dipotong Badan, harga Rp1.000.000. DP/Termin dan Buat Invoice biasa tetap diisi harga.
- Kalau tagihan neto berbeda dari nominal Buku Harian, form memberi peringatan sebelum disimpan.
- Pembulatan: pajak dibulatkan per rupiah, jadi sekitar 10% nominal tidak bisa dicapai persis (skema exclude dan PB1). Selisih Rp1 dicatat sebagai Pembulatan di invoice dan ikut ke pendapatan saat jurnal, bukan selisih rekonsiliasi.
- Bukti potong wajib: invoice dengan PPN/PPh dipotong/dipungut pelanggan (020 Instansi, 030 BUMN, Badan Potong PPh) wajib dilampiri bukti potong per Buku Harian sebelum Final. Diunggah Bendahara di Periksa Rekonsiliasi, terkunci setelah Final. Tanpa file, hasil rekonsiliasi Belum Lengkap.
- Rincian pajak Buku Harian (nilai jual, DPP, PPN, PPh, bruto) mengikuti invoice, tidak dihitung ulang dari uang masuk. Invoice bertahap: porsi pajak invoice sebesar nominal catatan / total invoice; catatan yang melunasi mengambil sisa supaya jumlahnya sama dengan invoice. Sebelumnya uang bersih dianggap harga, sehingga PPN exclude terhitung dua kali di Pembukuan Pajak dan Surat Penarikan Dana Pajak. Data lama dibetulkan lewat migration; jurnal tidak berubah karena pajak dijurnal sekali saat invoice disetujui.
- Diskon tetap ada di form invoice, untuk tagihan yang memang diberi diskon dari tarif.
- Belum diputuskan: gross-up (UT menanggung PPh milik pelanggan).

### 6.6 City Ledger pencatatan Internal UT (FIN-71, CR-13)

- **Brief:** bentuk laporan pendapatan mewakili pendapatan Eksternal (Tamu). Pencatatan Internal (UT) mempunyai ruang sendiri mengikuti City Ledger.
- **Keputusan (20 Desember 2026):**
  - Menu baru **City Ledger Internal** untuk pemakaian layanan oleh Satker UT yang dibayar belakangan. Buku Harian tetap bisa mencatat Internal UT kalau uangnya langsung masuk.
  - Pencatat dan pemeriksa sama dengan alur yang berjalan: Staf Unit mencatat (Draft, lalu Kirim), Bendahara **Catat sebagai Piutang Internal** atau **Kembalikan** dengan alasan.
  - Pajak sama dengan yang sudah ada: mesin pajak yang sama dengan profil pemungut `INTERNAL_UT` (tidak ada potongan pelanggan). Skema pajak mengikuti layanan.
  - Opsi penyelesaian per Satker (satu atau beberapa catatan sekaligus):
    - **Transfer:** dicocokkan ke satu mutasi bank masuk dengan nominal yang sama persis.
    - **Potong Anggaran:** nomor dokumen (SPM / nota dinas) wajib.
    - **Tidak Dibayar:** tetap tercatat sebagai piutang internal dan masih bisa diselesaikan nanti.
  - Target: capaian unit tetap Eksternal + Internal UT. Internal UT dari City Ledger dihitung saat **sudah diselesaikan** (Transfer atau Potong Anggaran), pada tanggal penyelesaiannya. Contoh RAB: "Pendapatan Green Catering (konsumsi kegiatan UT & klien eksternal)".
  - Jurnal: saat dicatat, Piutang Internal UT di debit, pendapatan dan pajak yang disetor UT di kredit. Saat diselesaikan, Bank (Transfer) atau R/K Potong Anggaran UT di debit, Piutang Internal UT di kredit.
  - Akun sementara karena COA resmi belum punya: `110302039901 Piutang Internal UT (Satker) - sementara` dan `110302039902 R/K Potong Anggaran UT - sementara`. Diganti kalau akuntansi memberi kode resmi.
  - Rekap per Satker: tercatat, transfer, potong anggaran, tidak dibayar, saldo, dan umur saldo (0-30, 31-60, 61-90, lebih dari 90 hari dari tanggal pemakaian).
  - Laporan Periodik: sumber bayar baru **Potong Anggaran**.

## 7. Di luar cakupan Iterasi 1

Modul lain yang ada di kode (Tagihan, Invoice, Kwitansi, sesi kasir, petty cash, aset, HRIS, AI assistant) tidak masuk use case Iterasi 1. Jangan diubah kecuali terdampak perubahan role di FIN-37. Kalau terdampak, pastikan tetap jalan dan catat di PR.
