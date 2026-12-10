# Catatan: Proses Nyata yang Belum Ada di Requirement

Sumber requirement: [Flowchart Pengeluaran (FIN-15)](../requirements/FIN-15-flowchart-pengeluaran/flowchart-pengeluaran.jpeg) dan [Usecase Diagram Pengeluaran (FIN-18)](../requirements/FIN-18-usecase-pengeluaran/pengeluaran-1-usecase.jpeg).

File ini mencatat proses yang **benar-benar terjadi di PMO** tetapi **belum tergambar** di flowchart atau use case, beserta cara aplikasi menanganinya sekarang. Ini catatan kerja, bukan requirement resmi. Kalau atasan setuju, isinya dipindahkan ke flowchart dan use case lewat tiket [CR].

Status yang dipakai:
- **Sudah ditangani**: sudah ada di aplikasi.
- **Menunggu keputusan**: aplikasi memakai aturan sementara, perlu konfirmasi.

---

## 1. Rekonsiliasi akhir bulan setelah pengeluaran

**Kenyataannya:** block grant turun per triwulan. Bendahara mencocokkannya dengan rekening koran, lalu anggaran dibagi ke unit, lalu ada pengeluaran. Di akhir bulan, Bendahara mencocokkan lagi semua mutasi rekening koran dengan catatan aplikasi.

**Di requirement:** flowchart berhenti di "Pencatatan Pengeluaran" lalu End. Use case "Rekonsiliasi dengan rekening koran" hanya untuk dana block grant.

**Cara aplikasi menangani** (sudah ditangani):
- Menu Rekonsiliasi Bank di sisi Pengeluaran punya dua sub-menu:
  - **Dana Block Grant** (`/pengeluaran/block-grant`): dibuka tiap triwulan, untuk input, mencocokkan, dan kirim konfirmasi ke GM PMO.
  - **Rekonsiliasi Bulanan** (`/reconciliation`): dibuka tiap akhir bulan, untuk mencocokkan semua mutasi lalu mengunci bulan.
- Rekening koran diupload sekali per bulan dan dipakai dua-duanya.

**Fix di requirement:** tambah langkah "Rekonsiliasi akhir bulan" setelah "Pencatatan Pengeluaran" di FIN-15. Tambah use case Bendahara "Rekonsiliasi bulanan dan kunci bulan" di FIN-18.

## 2. Dana block grant dan tutup bulan saling mengganggu

**Kenyataannya:** dana block grant masuk ke rekening yang sama dengan pengeluaran. Kalau bulan dikunci duluan, mutasi dana block grant ikut terkunci dan tidak bisa dicocokkan lagi.

**Cara aplikasi menangani** (sudah ditangani):
- Uang masuk yang nominalnya sama dengan block grant yang belum dicocokkan, dan tanggalnya maksimal 45 hari dari tanggal terima, ditandai **"Menunggu Dana Block Grant"** di Rekonsiliasi Bulanan.
- Bulan tidak bisa dikunci selama masih ada mutasi seperti itu. Bendahara diarahkan ke menu Dana Block Grant.
- Rekening Penerimaan tidak terdampak.

## 3. Flowchart tidak punya langkah input dana block grant

**Di requirement:** use case FIN-18 punya "Input dana block grant", tetapi flowchart FIN-15 langsung mulai dari "Bendahara melakukan rekonsiliasi dengan rekening bank".

**Cara aplikasi menangani** (sudah ditangani): aplikasi mengikuti use case. Bendahara input dulu, baru mencocokkan.

**Fix di requirement:** tambah kotak "Bendahara input dana block grant" sebelum rekonsiliasi di FIN-15.

## 4. Dana block grant yang sudah dikonfirmasi belum masuk jurnal

**Kenyataannya:** setelah GM PMO mengonfirmasi, uangnya sudah ada di rekening BTN. Tapi saldo aplikasi dihitung dari jurnal, dan konfirmasi block grant belum membuat jurnal. Akibatnya kartu "Selisih Aplikasi vs Bank" di Rekonsiliasi Bulanan menunjukkan selisih sebesar dana block grant.

**Cara aplikasi menangani** (menunggu keputusan): belum dibuatkan jurnal otomatis, karena akun lawannya belum ada di COA PMO.

**Fix yang diusulkan:** saat GM PMO mengonfirmasi, aplikasi membuat jurnal Debit rekening BTN, Kredit akun dana block grant. TODO: konfirmasi kode akun lawan ke Manager Keuangan.

## 5. Dana satu triwulan cair bertahap

**Kenyataannya:** belum diketahui apakah dana satu triwulan bisa masuk lebih dari sekali.

**Cara aplikasi menangani** (menunggu keputusan):
- Mencocokkan satu block grant dengan beberapa mutasi tetap bisa dilakukan, asal bulannya belum dikunci.
- Tanda "Menunggu Dana Block Grant" hanya untuk mutasi yang nominalnya sama persis. Mutasi cicilan tidak ditandai, jadi bulan tetap bisa dikunci.

**Fix kalau ternyata bertahap:** catat termin di block grant, lalu tandai mutasi yang nominalnya sama dengan termin. TODO: konfirmasi ke Bendahara.

## 6. Block grant Belum Sesuai menahan kunci bulan

**Kenyataannya:** block grant yang Belum Sesuai menunggu konfirmasi PUSLAKEU, dan ini bisa lama.

**Cara aplikasi menangani** (menunggu keputusan): mutasi yang nominalnya sama dengan block grant Belum Sesuai tetap ditandai, jadi bulan belum bisa dikunci sampai urusan PUSLAKEU selesai.

**Pilihan lain:** block grant Belum Sesuai tidak menahan kunci bulan, dan mutasinya dicocokkan di bulan berikutnya. TODO: konfirmasi ke Bendahara.

## 7. Alokasi dana ke unit harus mengikuti DRAUK

**Kenyataannya:** dana block grant tiap triwulan dibagi ke unit sesuai DRAUK (draft rencana anggaran keuangan) masing-masing unit.

**Di requirement:** FIN-24 hanya menyebut "Bendahara mengalokasikan anggaran ke tiap unit", tanpa menyebut DRAUK sebagai acuan.

**Cara aplikasi menangani** (sudah ditangani):
- Bendahara mengimpor DRAUK dari Excel format Tabel Semula-Menjadi di menu Anggaran. Hasilnya satu dokumen `DRAUK-<tahun>-<unit>` per unit.
- Saat membagi dana satu triwulan, aplikasi mengusulkan nominal per unit sesuai porsi pagu DRAUK. Bendahara boleh menyesuaikan.
- Batasnya: total tidak melebihi dana block grant, dan dana yang diterima unit dalam setahun tidak melebihi pagu DRAUK unit itu.

**Data DRAUK yang ada di `docs/` belum lengkap** (menunggu keputusan):
- `Semula-Menjadi Revisi ke 7 Block Grant PMO_rev wandi.xlsx` (2026): nominal ada (118 pos, Rp 20.157.959.000), tapi tidak ada kolom unit. Kalau diimpor, Bendahara harus memilih satu unit untuk seluruh file.
- `Tabel Kerja Anggaran Semula-Menjadi PMO 2027 30102026.xlsx` (2027): sudah per unit, tapi harga satuan kosong, jadi pagu semua pos Rp 0.
- Angka per unit 2027 di catatan KOI-100 berasal dari tarif bawaan script lama, bukan dari file.
- Prognosis bulanan di file 2026 menumpuk di triwulan III dan IV, sedangkan block grant cair rata per triwulan. Karena itu pembagian memakai porsi pagu, bukan prognosis.

**Fix:** TODO: minta file DRAUK per unit yang sudah lengkap nominalnya ke Bendahara.

## 8. Alur pengajuan sampai pencatatan disatukan

**Kenyataannya:** satu kebutuhan unit berjalan berurutan dari Staff Unit sampai Bendahara. Syah menetapkan alurnya pada 9 Desember 2026: Staff Unit, Manager Unit, Purchasing, Cost Control, GM PMO, lalu Bendahara yang menyetujui pembelian sekaligus mencatat pengeluaran.

**Di requirement:** `pengeluaran.md` menulis approval pengadaan oleh Manager Keuangan dan GM PMO, lalu Bendahara. Cost Control belum ada sebagai tahap maupun role. Activity diagram Pengeluaran tidak punya persetujuan Manager Unit untuk pengajuan.

**Cara aplikasi menangani** (sudah ditangani di FIN-25, tahap lanjutan dipasang di FIN-26 dan FIN-27):
- Pengajuan adalah satu dokumen dengan status per tahap. Aturan tahap, izin, dan dana ada di `apps/api/src/modules/costrequest/flow.ts`.
- Dana dipesan saat disetujui Manager Unit, menjadi komitmen saat disahkan GM PMO, dan menjadi realisasi saat dicatat Bendahara. Ditolak atau dikembalikan melepas dana.
- Masalah isi kebutuhan dikembalikan ke Staff Unit. Masalah vendor atau harga dikembalikan ke Purchasing.
- Fixed cost tetap lewat pengajuan. Untuk yang berulang tiap bulan, Staff Unit memakai tombol Salin.

**Perlu disiapkan di FIN-37:** role baru `COST_CONTROL` dengan izin `procurement:control` dan `procurement:view`. Purchasing, GM PMO, dan Bendahara memakai izin `procurement:*` yang sudah ada di `security.md`.

**Fix:** sudah dikonfirmasi saat FIN-26: Manager Keuangan tetap ikut menyetujui pengadaan, berurutan setelah Cost Control dan sebelum GM PMO. Alurnya menjadi Staff Unit, Manager Unit, Purchasing, Cost Control, Manager Keuangan, GM PMO, lalu Bendahara (status `MENUNGGU_KEUANGAN`). Tahap Manager Keuangan dan GM PMO dibatasi role (`FINANCE_MANAGER`, `GM_PMO`) karena keduanya memegang `procurement:approve`. Kalau FIN-37 nanti memecah izinnya, batasan role ini bisa diganti permission.
