# QA integrasi PMO Finance · 29 Desember 2026

Pengujian dilakukan pada basis main `bc046e5` setelah PR #107, #108, #98, dan #109, termasuk perubahan Accounting dan perapian lokal yang belum dipush. Laporan 578 tes sebelum penggabungan tetap tersimpan sebagai riwayat.

## Hasil

| Pemeriksaan | Hasil |
| --- | --- |
| Regresi salinan pmo_erp_test | 51 berkas, 587 lulus, 0 gagal, 63,40 detik |
| Regresi instalasi kosong lewat skema Prisma | 51 berkas, 587 lulus, 0 gagal, 60,88 detik |
| Seed master dua kali pada klon | 417 → 417 → 417 baris. Isi data lama tetap sama |
| Seed master dua kali pada skema kosong | 0 → 202 → 202 baris. Pengulangan tidak mengubah data |
| TypeScript dan build API serta web | Berhasil. Vite memperingatkan ukuran bundel di atas 500 kB |
| Chrome | 23 tampilan × 4 lebar layar. Tidak terdeteksi halaman melebar, galat JavaScript atau respons HTTP gagal dalam pemeriksaan terakhir |
| Navigasi | Penerimaan, Akuntansi, Pengeluaran dan navigasi Kembali sesuai modul aktif |

Dua kegagalan awal berasal dari transaksi perjalanan dinas bertanggal Mei 2002. Periode uji bulan itu kini disiapkan pada klon. Pemeriksaan tidak mengubah status periode database kerja.

## Pengujian bulanan dengan data sintetis

Pada klon lokal, dua jurnal manual diposting melalui API. Data mutasi bank yang sudah difinalisasi disiapkan sebagai contoh. Pengujian ini tidak mencakup input transaksi asli dari invoice atau pengajuan vendor sampai ke bank dalam satu sesi.

| Juni 2024 | Nominal |
| --- | ---: |
| Dana masuk melalui rekening penerimaan | Rp1.250.000 |
| Dana keluar melalui rekening pengeluaran | Rp450.000 |
| Saldo akhir BKU | Rp800.000 |

Kedua saldo rekening cocok dengan bukti saldo simulasi. Pengulangan permintaan jurnal mengembalikan ID yang sama. Setelah pemeriksaan kas, tutup buku dan pengesahan LPJ v1, sistem menolak jurnal baru dan pengesahan ulang tanpa perubahan. Chrome berhasil mengunduh PDF dan Excel. Ketiga nilai ditemukan pada Excel yang memuat sembilan lembar. Tata letak setiap halaman PDF belum diperiksa.

Pada simulasi terpisah untuk September 2024, LPJ bisa disahkan ketika dua saldo rekening belum dicocokkan. Dialog pengesahan kini memberi peringatan. Aturan server yang mengizinkan pengesahan tersebut tetap berlaku. PMO perlu memutuskan apakah semua rekening harus cocok sebelum LPJ final.

## Lingkup tampilan

Pemeriksaan memakai peran Manajer Keuangan, Bendahara dan Staf Unit pada 320, 390, 768 dan 1360 piksel. Setiap halaman diuji dengan satu peran yang memiliki akses. Pemeriksaan lebar halaman tidak menjamin isi semua modal atau semua kemungkinan data selalu muat.

- Penerimaan mencakup dasbor, Buku Harian, invoice, kuitansi, pembukuan, laporan periodik, mutasi bank, verifikasi, rekonsiliasi dan selisih.
- Pengeluaran mencakup ringkasan, antrean, pengajuan biaya, pengadaan, pembayaran, block grant, pengajuan perjalanan dinas, SPJ, honorarium dan DRAUK.
- Akuntansi mencakup ringkasan, Buku Bank dan LPJ.

## Pengulangan dan batasan

Gunakan `npm run test:isolated` untuk klon dan `npm run test:isolated -- --fresh` untuk skema kosong. Gunakan `npm run build` untuk kompilasi. Mode kosong menggunakan Prisma db push pada database baru sementara. Riwayat migrasi produksi dari nol belum divalidasi. Migrasi nomor surat mengasumsikan tabel Perjadin tersedia. Pastikan tabel tersebut tersedia pada target sebelum deployment.

Tidak ada migrasi atau seed yang diterapkan ke database operasional. Skrip demo berbeda dari seed master dan dapat mengganti data. Gunakan database lokal khusus demo. Belum dilakukan UAT dengan data operasional PMO, pengiriman ke GitHub untuk perubahan lokal ini, atau deployment.
