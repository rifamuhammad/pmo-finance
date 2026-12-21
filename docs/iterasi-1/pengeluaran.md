# Modul Pengeluaran (FIN-22 s.d. FIN-28)

Pemegang: Syah Bintang. Baca [README.md](README.md) dulu untuk role, aturan kerja, dan ketergantungan.

Sumber requirement: [Flowchart Pengeluaran (FIN-15)](../requirements/FIN-15-flowchart-pengeluaran/flowchart-pengeluaran.jpeg) dan [Usecase Diagram Pengeluaran (FIN-18)](../requirements/FIN-18-usecase-pengeluaran/pengeluaran-1-usecase.jpeg).

## 1. Alur besar

1. Bendahara input dana block grant.
2. Bendahara rekonsiliasi dengan rekening koran. Kalau nilai belum sesuai, menunggu konfirmasi PUSLAKEU, lalu rekonsiliasi ulang.
3. GM PMO menyetujui rekonsiliasi. Anggaran resmi masuk PMO.
4. Bendahara mengalokasikan anggaran ke tiap unit.
5. Staff Unit mengajukan kebutuhan cost (fixed cost dan variabel cost). Manager Unit menyetujui.
6. Purchasing memproses pengadaan dan memilih vendor, lalu mengajukan approval. Kalau tidak sesuai, Purchasing konfirmasi ulang.
7. Manager Keuangan dan GM PMO menyetujui pengadaan. Bendahara memberi persetujuan akhir.
8. Bendahara mencatat pengeluaran.

PUSLAKEU ada di luar sistem. Di sistem cukup dicatat sebagai status (usulan).

## 2. Use case per role

| Role | Use case |
|------|----------|
| Bendahara | Input dana block grant, Melihat dana block grant, Rekonsiliasi dengan rekening koran, Alokasi budget unit, Menyetujui pengadaan, Mencatat pengeluaran, Melihat riwayat dan laporan pengeluaran |
| GM PMO | Melihat dana block grant, Review dan approval rekonsiliasi, Review dan approval pengadaan, Melihat riwayat dan laporan pengeluaran |
| Manager Keuangan | Melihat dana block grant, Review dan approval pengadaan, Melihat riwayat dan laporan pengeluaran |
| Manager Unit | Melihat anggaran, Review dan approval pengajuan, Melihat riwayat dan laporan pengeluaran |
| Staff Unit | Menginput fixed cost dan variabel cost, Mengajukan kebutuhan cost |
| Purchasing | Proses pengadaan dan memilih vendor, Mengajukan pengadaan untuk approval |

## 3. Status dokumen

| Objek | Status |
|-------|--------|
| Block grant | Draft > Menunggu Rekonsiliasi > Belum Sesuai (Menunggu Konfirmasi PUSLAKEU) > Sesuai > Menunggu Approval GM PMO > Disetujui |
| Pengajuan cost | Draft > Diajukan > Disetujui / Dikembalikan / Ditolak |
| Pengadaan | Menunggu Proses > Diproses > Menunggu Approval > Disetujui (setelah Bendahara) |
| Pengeluaran | Selesai |

## 4. Pekerjaan per tiket

Format: **Ubah** = kode sekarang belum sesuai flow. **Tambah** = belum ada. **Sudah sesuai** = jangan dikerjakan ulang. **Titik mulai** = lokasi kode yang relevan.

### FIN-22 Block Grant
- **Tambah:** halaman daftar, form input Bendahara, halaman detail; data (usulan) tahun anggaran, tahap atau termin, tanggal terima, nominal, rekening penerima, dokumen pendukung; ubah selama belum direkonsiliasi (usulan); akses lihat GM PMO dan Manager Keuangan; status Draft lalu Menunggu Rekonsiliasi.
- **Titik mulai:** belum ada model block grant. `FundSource` di `prisma/schema.prisma` hanya sumber dana tanpa nominal.
- **TODO:** field final sesuai dokumen block grant dari UT.

### FIN-23 Rekonsiliasi Block Grant
- **Sudah sesuai:** upload dan pembacaan mutasi rekening koran (FIN-40).
- **Ubah:** auto match yang sekarang hanya untuk pembayaran pendapatan diperluas ke block grant.
- **Tambah:** pilih block grant, cocokkan dengan mutasi, tandai Sesuai atau Belum Sesuai; status Menunggu Konfirmasi PUSLAKEU dengan catatan; daftar approval GM PMO; GM PMO approve atau kembalikan.
- **Titik mulai:** `apps/api/src/modules/reconciliation/routes.ts` (model `BankStatementImport`, `BankStatementLine`), `apps/web/src/modules/ReconciliationView.vue`.
- **Aturan:** block grant baru bisa dialokasikan setelah Disetujui GM PMO.

### FIN-24 Alokasi Budget Unit
- **Sudah sesuai:** anggaran per unit dengan total alokasi, terpakai, sisa; Manager Unit hanya melihat unitnya.
- **Ubah:** anggaran yang sekarang disusun unit dari bawah diubah menjadi dialokasikan Bendahara dari block grant; hak membuat alokasi dipindah ke Bendahara.
- **Tambah:** pilihan block grant berstatus Disetujui sebagai sumber; validasi total alokasi tidak melebihi block grant; ringkasan alokasi terhadap dana.
- **Titik mulai:** model `Budget`, `BudgetLine`, `BudgetRevision`; `apps/api/src/modules/budget/routes.ts`; `apps/web/src/modules/BudgetsView.vue`.
- **TODO:** alokasi per unit saja, atau per unit dan per kategori fixed/variabel.

### FIN-25 Pengajuan Cost
- **Sudah sesuai:** pengajuan dengan status draft, disetujui, ditolak.
- **Ubah:** penyetuju dipindah dari GM PMO dan Manager Keuangan ke Manager Unit; kategori biaya (CAPEX, OPEX, dan lainnya) disesuaikan menjadi fixed cost dan variabel cost.
- **Tambah:** input oleh Staff Unit; aksi kembalikan untuk revisi lalu ajukan ulang; form item (usulan) nama, kategori, jumlah, estimasi harga, total, keterangan, lampiran.
- **Titik mulai:** model `Expense`; `apps/api/src/modules/procurement/routes.ts` (endpoint expenses).
- **TODO:** pengajuan melebihi sisa anggaran diblokir atau hanya peringatan; fixed cost diinput tiap bulan atau berulang otomatis.

### FIN-26 Pengadaan
- **Sudah sesuai:** master vendor (tambah, lihat); permintaan pembelian, penawaran vendor, PO, penerimaan barang, invoice vendor; pencadangan anggaran saat disetujui.
- **Ubah:** approval satu langkah berdasarkan nominal (GM PMO jika di atas Rp25 juta, selain itu Manager Keuangan) menjadi berlapis: Manager Keuangan dan GM PMO, lalu Bendahara; permintaan pembelian diambil dari Pengajuan Cost yang disetujui Manager Unit.
- **Tambah:** ubah data vendor; persetujuan akhir Bendahara; kembalikan ke Purchasing untuk konfirmasi ulang.
- **Titik mulai:** model `Vendor`, `PurchaseRequest`, `VendorQuotation`, `PurchaseOrder`, `GoodsReceipt`, `VendorInvoice`; `procurement/routes.ts`; `ProcurementView.vue`.
- **Keputusan (FIN-26):** approval Manager Keuangan dan GM PMO berurutan, setelah Cost Control. Minimal 3 vendor pembanding dari master vendor, satu vendor satu penawaran. Lihat `catatan-di-luar-requirement.md` bagian alur pengajuan.

### FIN-27 Pencatatan Pengeluaran
- **Sudah sesuai:** pembayaran mengurangi sisa anggaran dan membuat jurnal; pembatalan membalik transaksi.
- **Ubah:** hak mencatat pembayaran dipindah ke Bendahara; bukti bayar dari teks menjadi file (pakai FIN-41).
- **Tambah:** field rekening sumber; daftar pengadaan Disetujui yang belum dibayar.
- **Titik mulai:** endpoint `POST /expenses/:id/pay` di `procurement/routes.ts`, `shared/accounting-engine.ts`.
- **Keputusan (FIN-27):** nominal bayar harus sama dengan harga final yang disahkan GM PMO; kalau harga berubah, Bendahara mengembalikan ke Purchasing. Rekening sumber hanya rekening yang menerima block grant untuk DRAUK pengajuan itu. Pembatalan pembayaran membalik jurnal, realisasi kembali jadi komitmen, dan pengajuan kembali ke antrean Bendahara (alasan wajib). Tanggal bayar tidak boleh setelah hari ini dan harus masuk periode akuntansi yang terbuka. Pencatatan memakai dokumen Pengajuan Cost yang sama (`costrequest/pembayaran.ts`), bukan endpoint `/expenses/:id/pay` lama.
- **Keputusan (21 Des 2026, Syah):** pajak pengadaan (PPN dan PPh) ditentukan Bendahara di menu Pembayaran, bukan oleh Purchasing. Purchasing hanya mengisi penawaran, vendor, dan harga final. Komitmen yang disahkan GM sama dengan harga final Purchasing. Kalau pajak menambah beban (PPN di atas harga atau PPh ditanggung PMO), tambahannya dibebankan ke pos DRAUK saat pembayaran dicatat dan harus masih cukup dananya.
- **Belum:** bukti bayar berupa file menunggu komponen upload FIN-41 masuk ke branch `pengeluaran` (sekarang baru di `penerimaan`). Untuk sementara nomor bukti bayar diisi sebagai teks.

### FIN-28 Riwayat dan Laporan Pengeluaran
- **Sudah sesuai:** daftar pengeluaran dibatasi per unit untuk Manager Unit; export Excel anggaran.
- **Ubah:** pastikan laporan keuangan dibatasi per unit untuk Manager Unit.
- **Tambah:** halaman riwayat dengan filter unit, periode, kategori, status; ringkasan anggaran terhadap realisasi per unit.
- **Titik mulai:** `apps/api/src/modules/reports/routes.ts`, `budget/routes.ts` (export).
- **TODO:** perlu export atau tidak, dan formatnya.

## 5. Cara verifikasi umum

Uji per role dengan akun seed. Untuk tiap tiket, pastikan role yang tidak ada di use case tidak bisa melihat tombol aksi, dan Manager Unit tidak bisa melihat data unit lain. Uji alur lengkap: block grant > rekonsiliasi > approval GM PMO > alokasi > pengajuan > pengadaan > pembayaran > laporan, lalu cek sisa anggaran unit berkurang sesuai nominal.
