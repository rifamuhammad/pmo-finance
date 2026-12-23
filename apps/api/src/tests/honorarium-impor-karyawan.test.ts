import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * Impor Master Karyawan dari Excel: template berisi data sekarang, NIP sebagai kunci (lama diperbarui, baru ditambah),
 * pratinjau dulu lalu simpan, semua atau tidak sama sekali. Hanya Manager Keuangan.
 */
describe('Honorarium: impor Master Karyawan dari Excel', () => {
  const tag = `K${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Imp!${tag}`;
  const hrdRole = `TEST_IMP_HRD_${tag}`;
  const email = (k: string) => `imp.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const userIds: string[] = [];
  const nip = (s: string) => `NIP-${tag}-${s}`;
  const url = (p: string) => `/api/v1/honorarium${p}`;
  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  let lamaId = '';

  async function loadTemplate(k = 'fm') {
    const res = await request(app).get(url('/karyawan/template')).set(as(k)).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    return res;
  }
  const kirim = async (wb: ExcelJS.Workbook, simpan = false, k = 'fm') =>
    request(app)
      .post(url('/karyawan/impor'))
      .set(as(k))
      .send({ fileName: `impor-${tag}.xlsx`, contentBase64: Buffer.from(await wb.xlsx.writeBuffer()).toString('base64'), simpan });
  /** Hanya baris tes ini, karena template juga berisi karyawan lain di database. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mine = (rows: any[]): any[] => rows.filter((r) => r.nip.startsWith(`NIP-${tag}`));
  const headerIdx = (ws: ExcelJS.Worksheet) => {
    const m: Record<string, number> = {};
    (ws.getRow(1).values as string[]).forEach((v, i) => v && (m[String(v).replace('*', '')] = i));
    return m;
  };

  beforeAll(async () => {
    await prisma.role.create({ data: { code: hrdRole, name: hrdRole, description: 'Role sementara tes impor karyawan', permissions: ['costrequest:view', 'costrequest:create'] } });
    for (const [k, role] of [['fm', 'FINANCE_MANAGER'], ['gm', 'GM_PMO'], ['hrd', hrdRole]] as const) {
      const u = await prisma.user.create({ data: { email: email(k), fullName: `Tes ${k} IMP`, passwordHash: hashPassword(password), roleCode: role, isDemoData: false } });
      userIds.push(u.id);
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }
    const ksu = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'KSU' } });
    const lama = await request(app)
      .post(url('/karyawan'))
      .set(as('fm'))
      .send({ nip: nip('LAMA'), fullName: `Lama ${tag}`, businessUnitId: ksu.id, position: 'Staf Keuangan', joinDate: '2026-01-05', gaji: '5000000', honorGroup: 'KARYAWAN', ikutBpjs: true, nik: '3201010101010001', noKontrak: `SK/${tag}/1`, kontrakMulai: '2026-01-05', kontrakAkhir: '2026-12-31' });
    expect(lama.status).toBe(201);
    lamaId = lama.body.data.id;
  });

  afterAll(async () => {
    await prisma.employee.deleteMany({ where: { nip: { startsWith: `NIP-${tag}` } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.role.deleteMany({ where: { code: hrdRole } });
    await prisma.$disconnect();
  });

  it('template dan impor hanya untuk Manager Keuangan', async () => {
    expect((await loadTemplate('hrd')).status).toBe(403);
    expect((await loadTemplate('gm')).status).toBe(403);
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('x').addRow(['NIP', 'Nama Lengkap']);
    expect((await kirim(wb, false, 'hrd')).status).toBe(403);
    expect((await kirim(wb, false, 'gm')).status).toBe(403);
    expect((await request(app).post(url('/karyawan/impor')).set(as('fm')).send({ fileName: 'a.xlsx', contentBase64: 'eA==', isAdmin: true })).status).toBe(400);
  });

  it('template berisi karyawan sekarang lengkap dengan gaji, NIK sebagai teks', async () => {
    const res = await loadTemplate();
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Karyawan', 'Referensi', 'Petunjuk']);
    const ws = wb.getWorksheet('Karyawan')!;
    const h = headerIdx(ws);
    expect(Object.keys(h)).toEqual(expect.arrayContaining(['NIP', 'Nama Lengkap', 'NIK', 'Kode Unit', 'Jabatan', 'Tanggal Masuk', 'Gaji per Bulan', 'Kelompok Pos', 'Ikut BPJS', 'Nomor Kontrak']));
    let found: ExcelJS.Row | undefined;
    ws.eachRow((row) => {
      if (row.getCell(h.NIP).value === nip('LAMA')) found = row;
    });
    expect(found).toBeTruthy();
    expect(found!.getCell(h.NIK).value).toBe('3201010101010001');
    expect(found!.getCell(h['Gaji per Bulan']).value).toBe(5000000);
    expect(found!.getCell(h['Kode Unit']).value).toBe('KSU');
    expect(found!.getCell(h['Kelompok Pos']).value).toBe('Karyawan PMO');
    expect(found!.getCell(h['Nomor Kontrak']).value).toBe(`SK/${tag}/1`);
    expect((found!.getCell(h['Tanggal Masuk']).value as Date).toISOString().slice(0, 10)).toBe('2026-01-05');
  });

  it('template diunggah ulang tanpa diubah: tidak ada yang berubah', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await loadTemplate()).body);
    const res = await kirim(wb);
    expect(res.status).toBe(200);
    expect(res.body.data.errors).toEqual([]);
    // Data yang sudah ada (termasuk karyawan lain di database) lolos pemeriksaan dan tidak berubah.
    expect(res.body.data.rows.filter((r: { aksi: string }) => r.aksi !== 'SAMA')).toEqual([]);
    expect(mine(res.body.data.rows)).toEqual([expect.objectContaining({ nip: nip('LAMA'), aksi: 'SAMA' })]);
  });

  it('pratinjau: baris baru, berubah, dan salah dilaporkan per baris, tanpa menyimpan', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await loadTemplate()).body);
    const ws = wb.getWorksheet('Karyawan')!;
    const h = headerIdx(ws);
    ws.eachRow((row) => {
      if (row.getCell(h.NIP).value === nip('LAMA')) {
        row.getCell(h['Gaji per Bulan']).value = 5500000;
        row.getCell(h.Jabatan).value = 'Koordinator Keuangan';
      }
    });
    const add = (vals: Record<string, ExcelJS.CellValue>) => {
      const row = ws.getRow(ws.actualRowCount + 1);
      for (const [k, v] of Object.entries(vals)) row.getCell(h[k]).value = v;
      row.commit();
    };
    add({ NIP: nip('BARU'), 'Nama Lengkap': `Baru ${tag}`, NIK: '3201010101010002', 'Kode Unit': 'BU-ITS', Jabatan: 'Staf IT', 'Status Kepegawaian': 'Tetap', 'Tanggal Masuk': '15/02/2027', 'Gaji per Bulan': 'Rp 6.250.000', 'Kelompok Pos': 'GM dan Manager', 'Ikut BPJS': 'Tidak', 'Nomor Kontrak': `SK/${tag}/2`, 'Mulai Kontrak': new Date('2027-02-15T00:00:00Z'), 'Akhir Kontrak': '2027-12-31' });
    add({ NIP: nip('NIKANGKA'), 'Nama Lengkap': `Angka ${tag}`, NIK: 3201010101010003, Jabatan: 'Staf', 'Tanggal Masuk': '2027-01-01', 'Gaji per Bulan': 1 });
    add({ NIP: nip('UNIT'), 'Nama Lengkap': `Unit ${tag}`, 'Kode Unit': 'XYZ', Jabatan: 'Staf', 'Tanggal Masuk': '2027-01-01', 'Gaji per Bulan': 1 });
    add({ NIP: nip('BARU'), 'Nama Lengkap': `Ganda ${tag}`, Jabatan: 'Staf', 'Tanggal Masuk': '2027-01-01', 'Gaji per Bulan': 1 });
    add({ NIP: nip('KOSONG'), 'Nama Lengkap': `Kosong ${tag}`, Jabatan: 'Staf', 'Tanggal Masuk': '31/02/2027', 'Kelompok Pos': 'Direktur' });
    add({ NIP: nip('KONTRAK'), 'Nama Lengkap': `Kontrak ${tag}`, Jabatan: 'Staf', 'Tanggal Masuk': '2027-01-01', 'Gaji per Bulan': 1, 'Nomor Kontrak': 'SK/X' });

    const res = await kirim(wb);
    expect(res.status).toBe(200);
    const rows = mine(res.body.data.rows) as { nip: string; aksi: string; perubahan: string[]; errors: string[]; gaji: number | null; unit: string | null }[];
    const by = (n: string) => rows.filter((r) => r.nip === nip(n));
    expect(by('LAMA')[0]).toMatchObject({ aksi: 'UBAH', perubahan: ['Jabatan', 'Gaji'] });
    expect(by('BARU')[0]).toMatchObject({ aksi: 'BARU', gaji: 6250000, unit: 'BU-ITS' });
    expect(by('BARU')[1].aksi).toBe('SALAH');
    expect(by('BARU')[1].errors.join()).toContain('sudah dipakai di baris');
    expect(by('NIKANGKA')[0].errors.join()).toContain('Format sel sebagai Teks');
    expect(by('UNIT')[0].errors.join()).toContain('Kode Unit "XYZ" tidak dikenal');
    expect(by('KOSONG')[0].errors).toEqual(expect.arrayContaining(['Tanggal Masuk: tanggal tidak valid', 'Gaji per Bulan wajib diisi', expect.stringContaining('Kelompok Pos: pilihan "Direktur" tidak dikenal')]));
    expect(by('KONTRAK')[0].errors.join()).toContain('Isi tanggal mulai dan akhir kontrak');
    expect(res.body.data.ringkasan.salah).toBe(5);

    // Masih ada baris salah: simpan ditolak, tidak ada yang tersimpan.
    const gagal = await kirim(wb, true);
    expect(gagal.status).toBe(400);
    expect(await prisma.employee.count({ where: { nip: nip('BARU') } })).toBe(0);
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: lamaId } })).position).toBe('Staf Keuangan');
  });

  it('simpan: karyawan baru ditambah, yang lama diperbarui, lalu impor ulang tidak mengubah apa pun', async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await loadTemplate()).body);
    const ws = wb.getWorksheet('Karyawan')!;
    const h = headerIdx(ws);
    ws.eachRow((row) => {
      if (row.getCell(h.NIP).value === nip('LAMA')) {
        row.getCell(h['Gaji per Bulan']).value = 5500000;
        row.getCell(h['Nomor Kontrak']).value = `SK/${tag}/1B`;
        row.getCell(h['Mulai Kontrak']).value = '2027-01-01';
        row.getCell(h['Akhir Kontrak']).value = '2027-12-31';
      }
    });
    const row = ws.getRow(ws.actualRowCount + 1);
    const vals: Record<string, ExcelJS.CellValue> = { NIP: nip('BARU'), 'Nama Lengkap': `Baru ${tag}`, NIK: '3201010101010002', 'Kode Unit': 'ITS', Jabatan: 'Staf IT', 'Tanggal Masuk': '2027-02-15', 'Gaji per Bulan': 6250000, 'Ikut BPJS': 'Tidak', 'Nomor Kontrak': `SK/${tag}/2`, 'Mulai Kontrak': '2027-02-15', 'Akhir Kontrak': '2027-12-31' };
    for (const [k, v] of Object.entries(vals)) row.getCell(h[k]).value = v;
    row.commit();

    const res = await kirim(wb, true);
    expect(res.status).toBe(200);
    expect(res.body.data.disimpan).toBe(true);
    expect(mine(res.body.data.rows).map((r: { nip: string; aksi: string }) => [r.nip, r.aksi])).toEqual([
      [nip('LAMA'), 'UBAH'],
      [nip('BARU'), 'BARU'],
    ]);

    const baru = await prisma.employee.findUniqueOrThrow({ where: { nip: nip('BARU') }, include: { businessUnit: true, contracts: true } });
    expect(baru).toMatchObject({ fullName: `Baru ${tag}`, nik: '3201010101010002', ikutBpjs: false, honorGroup: 'KARYAWAN', employmentStatus: 'CONTRACT', status: 'ACTIVE' });
    expect(baru.businessUnit?.code).toBe('BU-ITS');
    expect(Number(baru.baseSalary)).toBe(6250000);
    expect(baru.contracts.map((c) => c.contractNumber)).toEqual([`SK/${tag}/2`]);

    const lama = await prisma.employee.findUniqueOrThrow({ where: { id: lamaId }, include: { contracts: { orderBy: { startDate: 'asc' } } } });
    expect(Number(lama.baseSalary)).toBe(5500000);
    expect(lama.nik).toBe('3201010101010001');
    // Kontrak baru tercatat, kontrak lama ditandai diperpanjang.
    expect(lama.contracts.map((c) => [c.contractNumber, c.status])).toEqual([
      [`SK/${tag}/1`, 'RENEWED'],
      [`SK/${tag}/1B`, 'ACTIVE'],
    ]);
    const logs = await prisma.auditLog.findMany({ where: { actorId: userIds[0], summary: { contains: 'impor Excel' } } });
    expect(logs.map((l) => l.action).sort()).toEqual(['EMPLOYEE_CREATED', 'EMPLOYEE_UPDATED']);

    // Template baru diunggah ulang tanpa diubah: semua sama.
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load((await loadTemplate()).body);
    const ulang = await kirim(wb2, true);
    expect(ulang.status).toBe(200);
    expect(mine(ulang.body.data.rows).every((r: { aksi: string }) => r.aksi === 'SAMA')).toBe(true);
  });

  it('file yang bukan template ditolak dengan pesan yang jelas', async () => {
    const bukan = await request(app).post(url('/karyawan/impor')).set(as('fm')).send({ fileName: 'a.xlsx', contentBase64: Buffer.from('bukan excel').toString('base64') });
    expect(bukan.status).toBe(200);
    expect(bukan.body.data.errors[0]).toContain('Bukan file Excel');
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Lain').addRow(['Nama', 'Alamat']);
    const lain = await kirim(wb);
    expect(lain.body.data.errors[0]).toContain('Kolom NIP dan Nama Lengkap tidak ditemukan');
    expect((await kirim(wb, true)).status).toBe(400);
  });
});
