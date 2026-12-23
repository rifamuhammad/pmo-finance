import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { BULAN, parseDraukXlsx, splitPerBulan, splitPerTriwulan } from '../modules/budget/drauk.js';
import { RKATU_HEADERS, TW_LABEL } from '../modules/budget/draukConstants.js';
import { KAK_HEADERS } from '../modules/budget/draukTemplate.js';
import { buildDraukTemplateLama } from '../modules/budget/draukTemplateLama.js';

/**
 * FIN-24 lanjutan: impor DRAUK format RKATU dengan prognosis per bulan dan per triwulan.
 * Template diunduh dari aplikasi, diisi seperti Bendahara mengisi Excel, lalu dipratinjau dan diimpor.
 * Tes membuat role, user, dan tahun buku sementara sendiri, lalu menghapusnya lagi.
 */
describe('FIN-24 Impor DRAUK per triwulan', () => {
  const tag = `T${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin24Tw!${tag}`;
  const fiscalYear = 2086;
  const roles = {
    bendahara: { code: `TEST_TW_BENDAHARA_${tag}`, perms: ['budget:view', 'allocation:view', 'allocation:create'] },
    viewer: { code: `TEST_TW_VIEWER_${tag}`, perms: ['budget:view', 'allocation:view'] },
  };
  const email = (k: string) => `fin24tw.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; code: string }[] = [];
  let periodId = '';
  let template: Buffer = Buffer.alloc(0);

  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const preview = (fileBase64: string, extra: Record<string, unknown> = {}) =>
    request(app).post('/api/v1/budgets/drauk/preview').set(as('bendahara')).send({ fileBase64, fiscalYear, ...extra });

  type Cell = string | number | null;
  type Row = Record<string, Cell>;
  /** Mengisi template unduhan seperti Bendahara: baris mulai baris 5, kolom dicari dari judul di baris 4. */
  async function fill(rows: Row[]) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(template as any);
    const ws = wb.getWorksheet('DRAUK')!;
    const headers = (ws.getRow(4).values as unknown[]).map((v) => (v == null ? '' : String(v)));
    rows.forEach((r, k) => {
      const row = ws.getRow(5 + k);
      for (const [h, v] of Object.entries(r)) {
        const i = headers.indexOf(h);
        if (i < 0) throw new Error(`Kolom ${h} tidak ada di template`);
        row.getCell(i).value = v as ExcelJS.CellValue;
      }
    });
    return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  }
  /** Prognosis bulanan: harga dibagi rata ke bulan yang disebut. */
  const bulanan = (amount: number, months: number[]): Row =>
    Object.fromEntries(
      splitPerBulan(BigInt(amount) * 100n, months).flatMap((c, i) => (months.includes(i + 1) ? [[`Prognosis ${BULAN[i]}`, Number(c / 100n)]] : []))
    );
  const row = (unit: number, detil: string, harga: number, months: number[], extra: Row = {}): Row => ({
    'Unit PMO': units[unit].code,
    Detil: detil,
    'Volume 1': 1,
    'Satuan 1': 'PKT',
    'Satuan Harga': harga,
    ...bulanan(harga, months),
    ...extra,
  });

  beforeAll(async () => {
    for (const [k, r] of Object.entries(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-24 triwulan', permissions: r.perms } });
      await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-24 TW`, passwordHash: hashPassword(password), roleCode: r.code, isDemoData: false },
      });
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, include: { businessUnit: true }, orderBy: { code: 'asc' } });
    for (const cc of ccs) {
      if (!units.some((u) => u.id === cc.businessUnitId)) units.push({ id: cc.businessUnitId, code: cc.businessUnit.code });
      if (units.length === 2) break;
    }
    expect(units.length).toBe(2);
    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-24 triwulan)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
          // Bukan OPEN supaya accounting-engine tidak memilih periode ini untuk jurnal tes lain. isClosed false karena DRAUK memeriksanya.
          status: 'LOCKED',
        },
      })
    ).id;
  });

  afterAll(async () => {
    const budgets = await prisma.budget.findMany({ where: { docNumber: { startsWith: `DRAUK-${fiscalYear}-` } }, select: { id: true } });
    const ids = budgets.map((b) => b.id);
    await prisma.costRequest.deleteMany({ where: { budgetId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.budget.deleteMany({ where: { id: { in: ids } } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin24tw.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('1. Pembagian rata per bulan: dibulatkan ke rupiah, sisa ke bulan terakhir, total selalu sama', () => {
    // Contoh KAK IT Solution: Promise Rp 480 juta bulan 2 sampai 7.
    expect(splitPerTriwulan(48_000_000_000n, [2, 3, 4, 5, 6, 7])).toEqual([16_000_000_000n, 24_000_000_000n, 8_000_000_000n, 0n]);
    // Rp 1.000 di bulan 1, 4, 7: 333 + 333 + 334.
    expect(splitPerBulan(100_000n, [1, 4, 7]).filter((c) => c > 0n)).toEqual([33_300n, 33_300n, 33_400n]);
    expect(splitPerTriwulan(100_000n, [1, 4, 7])).toEqual([33_300n, 33_300n, 33_400n, 0n]);
    const months = splitPerBulan(7_915_900_000n, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(months.reduce((a, b) => a + b, 0n)).toBe(7_915_900_000n);
  });

  it('2. Template unduhan memakai format RKATU KAK (11 kolom), hanya untuk allocation:create', async () => {
    const denied = await request(app).get(`/api/v1/budgets/drauk/template?fiscalYear=${fiscalYear}`).set(as('viewer'));
    expect(denied.status).toBe(403);

    const res = await request(app)
      .get(`/api/v1/budgets/drauk/template?fiscalYear=${fiscalYear}`)
      .set(as('bendahara'))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(res.headers['content-disposition']).toContain(`Template DRAUK ${fiscalYear}.xlsx`);
    const kak = res.body as Buffer;
    const kwb = new ExcelJS.Workbook();
    await kwb.xlsx.load(kak as any);
    expect(kwb.worksheets.map((w) => w.name)).toEqual(['DRAUK', 'Alasan Mapping COA', 'COA', 'Petunjuk']);
    expect((kwb.getWorksheet('DRAUK')!.getRow(1).values as unknown[]).slice(1).map(String)).toEqual([...KAK_HEADERS]);
    const kosong = await preview(kak.toString('base64'));
    expect(kosong.status).toBe(200);
    expect(kosong.body.data).toMatchObject({ format: 'RKATU_KAK', errorCount: 0, totalLines: 0, hasTriwulan: true });

    // Template lama (40 kolom e-Budgeting) tetap bisa diimpor. Tes berikutnya memakai template lama ini.
    const units = await prisma.businessUnit.findMany({ where: { isActive: true }, select: { code: true, name: true }, orderBy: { code: 'asc' } });
    template = await buildDraukTemplateLama(fiscalYear, units);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(template as any);
    const headers = (wb.getWorksheet('DRAUK')!.getRow(4).values as unknown[]).slice(1).map(String);
    expect(headers.slice(0, 40)).toEqual(RKATU_HEADERS);
    expect(headers[40]).toBe('Unit PMO');
    expect(headers.slice(41, 53)).toEqual(BULAN.map((b) => `Prognosis ${b}`));
    expect(wb.getWorksheet('Petunjuk')).toBeTruthy();

    const empty = await preview(template.toString('base64'));
    expect(empty.status).toBe(200);
    expect(empty.body.data.errorCount).toBe(0);
    expect(empty.body.data.totalLines).toBe(0);
    expect(empty.body.data.hasTriwulan).toBe(true);
  });

  it('2b. Template RKATU KAK: unit dari Sub Kegiatan, pagu = jumlah Prognosis TW, Sekretariat Keuangan Umum dan nama lama Non Operational masuk KSU', async () => {
    const res = await request(app)
      .get(`/api/v1/budgets/drauk/template?fiscalYear=${fiscalYear}`)
      .set(as('bendahara'))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as any);
    const ws = wb.getWorksheet('DRAUK')!;
    const rows: (string | number | null)[][] = [
      ['26.1.1.1.1', 'PMO UTama IT Solution', 'Proyek Implementasi Promise', '520901070100', null, 80_000_000, 160_000_000, 240_000_000, 80_000_000, 0, 0],
      ['21.1.2.2', 'PMO UTama Sekretariat Keuangan Umum', 'Honorarium Karyawan PMO', '520901050100', null, 364_386_000, 1_093_158_000, 1_093_158_000, 1_093_158_000, 1_093_158_000, 0],
      ['21.1.2.2', 'PMO UTama Non Operational', 'Biaya Pajak operasional', null, null, 48_000_000, 48_000_000, 48_000_000, 48_000_000, 48_000_000, 0],
    ];
    rows.forEach((v, i) => v.forEach((x, c) => c !== 4 && (ws.getCell(i + 2, c + 1).value = x)));
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const pv = await preview(buf.toString('base64'));
    expect(pv.status).toBe(200);
    expect(pv.body.data).toMatchObject({ format: 'RKATU_KAK', errorCount: 0, totalLines: 3, totalPagu: 480_000_000 + 4_372_632_000 + 192_000_000 });
    const byCode = Object.fromEntries(pv.body.data.units.map((u: { code: string; pagu: number; triwulan: number[] }) => [u.code, u]));
    expect(byCode['BU-ITS']).toMatchObject({ pagu: 480_000_000, triwulan: [160_000_000, 240_000_000, 80_000_000, 0] });
    expect(byCode.KSU.pagu).toBe(4_372_632_000 + 192_000_000);
    expect(byCode.KSU.missingCoaLines).toBe(1);

    // Salah isi dilaporkan per baris: unit tidak dikenal, prognosis kosong, COA bukan angka, TW minus.
    const bad: (string | number | null)[][] = [
      ['1', 'PMO UTama Wisata', 'Unit asing', '520901050100', null, 1, 1, 0, 0, 0, 0],
      ['1', 'PMO UTama TCI', 'Tanpa prognosis', '520901050100', null, 1, null, null, null, null, 0],
      ['1', 'PMO UTama TCI', 'COA salah', 'ABC', null, 1, 1, 0, 0, 0, 0],
      ['1', 'PMO UTama TCI', 'Minus', '520901050100', null, 1, -5, 0, 0, 0, 0],
    ];
    const wb2 = new ExcelJS.Workbook();
    await wb2.xlsx.load(res.body as any);
    bad.forEach((v, i) => v.forEach((x, c) => c !== 4 && (wb2.getWorksheet('DRAUK')!.getCell(i + 2, c + 1).value = x)));
    const pv2 = await preview(Buffer.from(await wb2.xlsx.writeBuffer()).toString('base64'));
    const msgs = pv2.body.data.errors.map((e: { rowNumber: number; message: string }) => `${e.rowNumber}: ${e.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^2: Sub Kegiatan "PMO UTama Wisata" belum dikenali/),
        expect.stringMatching(/^3: Prognosis TW I sampai IV masih kosong/),
        expect.stringMatching(/^4: COA "ABC" tidak valid/),
        expect.stringMatching(new RegExp(`^5: ${TW_LABEL[0]} tidak boleh minus`)),
      ])
    );
  });

  it('3. Prognosis TW dihitung dari prognosis bulanan, atau dipakai langsung kalau hanya TW yang diisi', async () => {
    const file = await fill([
      row(0, 'Proyek Implementasi Promise', 480_000_000, [2, 3, 4, 5, 6, 7], { 'Kode Detil': 'TW-1' }),
      row(0, 'Hosting tahunan', 1_200_000, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], { 'Kode Detil': 'TW-2' }),
      row(1, 'Diisi TW saja', 1_000_000, [], { 'Kode Detil': 'TW-3', 'Prognosis TW I': 100_000, 'Prognosis TW II': 0, 'Prognosis TW III': 400_000, 'Prognosis TW IV': 500_000 }),
      // Bulan dan TW sama-sama diisi dan cocok: diterima.
      row(1, 'Bulan dan TW cocok', 300_000, [1, 2, 3], { 'Kode Detil': 'TW-4', 'Prognosis TW I': 300_000 }),
    ]);
    const res = await preview(file);
    expect(res.status).toBe(200);
    expect(res.body.data.format).toBe('TEMPLATE');
    expect(res.body.data.errors).toEqual([]);
    const [u0, u1] = units.map((u) => res.body.data.units.find((x: any) => x.businessUnitId === u.id));
    expect(u0.pagu).toBe(481_200_000);
    expect(u0.triwulan).toEqual([160_300_000, 240_300_000, 80_300_000, 300_000]);
    expect(u1.triwulan).toEqual([400_000, 0, 400_000, 500_000]);
    expect(res.body.data.totalTriwulan).toEqual([160_700_000, 240_300_000, 80_700_000, 800_000]);
  });

  it('4. Isi yang salah dilaporkan per baris dan kolom, dan impor ditolak', async () => {
    const file = await fill([
      row(0, 'Benar', 1_000_000, [1], { 'Kode Detil': 'E-1' }),
      row(0, 'Unit salah', 1_000_000, [1], { 'Unit PMO': 'UNIT ANTAH', 'Kode Detil': 'E-2' }),
      row(0, 'Volume teks', 1_000_000, [1], { 'Volume 1': 'dua', 'Kode Detil': 'E-3' }),
      row(0, 'Harga minus', -5_000, [], { 'Kode Detil': 'E-4' }),
      row(0, 'Jumlah beda', 10_000, [1], { 'Volume 1': 2, Jumlah: 25_000, 'Prognosis Januari': 25_000, 'Kode Detil': 'E-5' }),
      row(0, 'TW beda', 100_000, [], { 'Prognosis TW I': 50_000, 'Prognosis TW II': 30_000, 'Kode Detil': 'E-6' }),
      row(0, 'Kode dobel', 1_000, [1], { 'Kode Detil': 'E-1' }),
      row(0, 'COA salah', 1_000, [1], { COA: 'ABC', 'Kode Detil': 'E-8' }),
      row(0, 'Tanpa prognosis', 1_000, [], { 'Kode Detil': 'E-9' }),
      row(0, 'Unit kosong', 1_000, [1], { 'Unit PMO': null, 'Kode Detil': 'E-10' }),
      row(0, 'Volume minus', 1_000, [1], { 'Volume 2': -1, 'Kode Detil': 'E-11' }),
      row(0, 'Bulanan kurang', 1_000_000, [], { 'Prognosis Maret': 600_000, 'Kode Detil': 'E-12' }),
      row(0, 'TW tidak cocok dengan bulan', 1_000_000, [4], { 'Prognosis TW II': 900_000, 'Kode Detil': 'E-13' }),
    ]);
    const res = await preview(file);
    expect(res.status).toBe(200);
    const errs = res.body.data.errors as { rowNumber: number; column: string; message: string }[];
    const at = (r: number) => errs.filter((e) => e.rowNumber === r).map((e) => `${e.column}: ${e.message}`).join(' | ');
    expect(errs.some((e) => e.rowNumber === 5)).toBe(false);
    expect(at(6)).toContain('Unit PMO: Unit "UNIT ANTAH" tidak dikenal');
    expect(at(7)).toContain('Volume 1: Volume 1 harus berisi angka');
    expect(at(8)).toContain('Satuan Harga: Satuan Harga tidak boleh minus');
    expect(at(9)).toContain('Jumlah: Jumlah Rp 25.000 tidak sama dengan volume x harga (Rp 20.000)');
    expect(at(10)).toContain('Prognosis TW: Total Prognosis TW I-IV Rp 80.000 tidak sama dengan Jumlah Rp 100.000');
    expect(at(11)).toContain('Kode Detil: Kode Detil E-1 sudah dipakai di baris 5');
    expect(at(12)).toContain('COA: COA "ABC" tidak valid');
    expect(at(13)).toContain('Prognosis: Prognosis belum diisi');
    expect(at(14)).toContain('Unit PMO: Unit PMO kosong');
    expect(at(15)).toContain('Volume 2: Volume 2 tidak boleh minus');
    expect(at(16)).toContain('Prognosis Bulanan: Total Prognosis Januari-Desember Rp 600.000 tidak sama dengan Jumlah Rp 1.000.000');
    expect(at(17)).toContain('Prognosis TW II: Prognosis TW II Rp 900.000 tidak sama dengan jumlah prognosis April-Juni (Rp 1.000.000)');
    expect(res.body.data.errorCount).toBe(12);

    const imp = await request(app).post('/api/v1/budgets/drauk/import').set(as('bendahara')).send({ fileBase64: file, fiscalYear });
    expect(imp.status).toBe(400);
    expect(imp.body.error.code).toBe('DRAUK_ROW_ERRORS');
    expect(await prisma.budget.count({ where: { docNumber: { startsWith: `DRAUK-${fiscalYear}-` } } })).toBe(0);
  });

  it('5. Volume 0 (pos dinolkan seperti di RKATU) diterima dengan pagu 0', async () => {
    const file = await fill([row(0, 'Pos dinolkan', 9_000_000, [], { 'Volume 2': 0, Jumlah: 0, 'Prognosis TW I': 0, 'Prognosis TW II': 0, 'Prognosis TW III': 0, 'Prognosis TW IV': 0 })]);
    const res = await preview(file);
    expect(res.body.data.errorCount).toBe(0);
    expect(res.body.data.totalPagu).toBe(0);
  });

  it('6. File yang bukan Excel ditolak dari isinya, walaupun namanya .xlsx', async () => {
    const fake = Buffer.from('Unit,Detil,Jumlah\nTCI,Tes,1000\n').toString('base64');
    const res = await preview(fake, { fileName: 'drauk.xlsx' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_FILE');
  });

  it('7. Impor menyimpan prognosis bulanan, TW, dan kolom RKATU per pos, dan Ringkasan DRAUK menampilkannya', async () => {
    const file = await fill([
      row(0, 'Proyek Implementasi Promise', 480_000_000, [2, 3, 4, 5, 6, 7], {
        'Kode Dokumen Program Sastra - ( RKT )': 'PS 20.1.1',
        'Program Sastra - ( RKT )': 'Peningkatan profit bersih RGA',
        'Kode Dokumen Indikator Kinerja Program Strategis (KODE IKPS) - ( RKT )': 'IKPS 26.1.1.1.1',
        'Indikator Kinerja Program Strategis - ( RKT )': 'Jumlah profit bersih RGA',
        'Kode Sub Kegiatan Unit': '26805',
        'Sub Kegiatan Unit': 'Proyek Promise',
        'Kode Detil': 'TW-1',
        'Jumlah Revisi': 2,
        'Kelompok Pagu': 'Layanan Dasar',
        BAS: '525112',
        COA: '520201010100',
        'Nama COA': 'Beban Jasa Implementasi',
        'Status Barjas': 'BARJAS',
        'Sumber Dana': 'SELAIN APBN',
        'Detail Sumber Dana': 'SA_SELAIN-APBN',
        // Kolom realisasi di file tidak dibaca.
        'Realisasi TW I': 999,
      }),
      row(1, 'Diisi TW saja', 1_000_000, [], { 'Prognosis TW I': 100_000, 'Prognosis TW II': 0, 'Prognosis TW III': 400_000, 'Prognosis TW IV': 500_000 }),
    ]);
    const imp = await request(app).post('/api/v1/budgets/drauk/import').set(as('bendahara')).send({ fileBase64: file, fiscalYear, fileName: 'tes.xlsx' });
    expect(imp.status).toBe(201);

    const line = await prisma.budgetLine.findFirstOrThrow({ where: { budget: { docNumber: { startsWith: `DRAUK-${fiscalYear}-` } }, kodeDetil: 'TW-1' } });
    expect(line).toMatchObject({
      kodeProgramSastra: 'PS 20.1.1',
      programSastra: 'Peningkatan profit bersih RGA',
      kodeIkps: 'IKPS 26.1.1.1.1',
      namaIkps: 'Jumlah profit bersih RGA',
      kodeSubKegiatan: '26805',
      jumlahRevisi: 2,
      basCode: '525112',
      accountCode: '520201010100',
      accountName: 'Beban Jasa Implementasi',
      statusBarjas: 'BARJAS',
      sumberDana: 'SELAIN APBN',
      detailSumberDana: 'SA_SELAIN-APBN',
      bulanPelaksanaan: '2,3,4,5,6,7',
    });
    expect((line.prognosisBulanan as string[]).map(Number)).toEqual([0, 80e6, 80e6, 80e6, 80e6, 80e6, 80e6, 0, 0, 0, 0, 0]);
    expect([line.prognosisTw1, line.prognosisTw2, line.prognosisTw3, line.prognosisTw4].map(Number)).toEqual([160_000_000, 240_000_000, 80_000_000, 0]);

    const sum = await request(app).get(`/api/v1/budgets/drauk-summary?fiscalYear=${fiscalYear}`).set(as('bendahara'));
    expect(sum.status).toBe(200);
    const u0 = sum.body.data.units.find((u: any) => u.businessUnit.id === units[0].id);
    expect(u0.triwulan).toEqual([160_000_000, 240_000_000, 80_000_000, 0]);
    expect(u0.lines[0]).toMatchObject({ kelompokPagu: 'Layanan Dasar', sumberDana: 'SELAIN APBN', bulanPelaksanaan: '2,3,4,5,6,7' });
    expect(u0.lines[0].prognosisBulanan[1]).toBe(80_000_000);
    const u1 = sum.body.data.units.find((u: any) => u.businessUnit.id === units[1].id);
    expect(u1.triwulan).toEqual([100_000, 0, 400_000, 500_000]);
    expect(u1.lines[0].prognosisBulanan).toBeNull();
  });

  it('8. Realisasi per bulan dan per triwulan dihitung dari pengajuan yang sudah dibayar, menurut tanggal bayar WIB', async () => {
    const line = await prisma.budgetLine.findFirstOrThrow({
      where: { budget: { docNumber: { startsWith: `DRAUK-${fiscalYear}-` } }, kodeDetil: 'TW-1' },
      include: { budget: true },
    });
    const make = (n: number, status: string, paidAt: Date | null, amount: number) =>
      prisma.costRequest.create({
        data: {
          docNumber: `PGJ-TW-${tag}-${n}`,
          businessUnitId: line.budget.businessUnitId,
          budgetId: line.budgetId,
          title: `Tes realisasi ${n}`,
          status,
          totalAmount: amount,
          paidAt,
          createdById: 'test',
          createdByName: 'Tes FIN-24 TW',
          items: { create: { budgetLineId: line.id, name: 'Item tes', costType: 'BARANG', quantity: 1, unitPrice: amount, totalAmount: amount } },
        },
      });
    // Dibayar 15 Mei (TW II) dan 1 Oktober pukul 00.30 WIB (TW IV walau masih 30 September UTC).
    await make(1, 'SELESAI', new Date(`${fiscalYear}-05-15T03:00:00.000Z`), 25_000_000);
    await make(2, 'SELESAI', new Date(`${fiscalYear}-09-30T17:30:00.000Z`), 5_000_000);
    // Belum dibayar: tidak dihitung sebagai realisasi.
    await make(3, 'MENUNGGU_BENDAHARA', null, 7_000_000);

    const sum = await request(app).get(`/api/v1/budgets/drauk-summary?fiscalYear=${fiscalYear}`).set(as('bendahara'));
    expect(sum.status).toBe(200);
    const u0 = sum.body.data.units.find((u: any) => u.businessUnit.id === units[0].id);
    expect(u0.realisasiTriwulan).toEqual([0, 25_000_000, 0, 5_000_000]);
    const l = u0.lines.find((x: any) => x.id === line.id);
    expect(l.realisasiTriwulan).toEqual([0, 25_000_000, 0, 5_000_000]);
    expect(l.realisasiBulanan[4]).toBe(25_000_000);
    expect(l.realisasiBulanan[9]).toBe(5_000_000);
    expect(l.realisasiBulanan.reduce((a: number, b: number) => a + b, 0)).toBe(30_000_000);
  });

  it('9. File lama dengan centang bulan 1-12 tetap terbaca: dibagi rata ke bulan yang dicentang', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Lama');
    ws.getRow(1).values = [null, 'Unit', 'Detil', 'Kelompok Pagu', 'Volume 1', 'Satuan Harga', 'Jumlah', ...Array.from({ length: 12 }, (_, i) => String(i + 1))];
    ws.getRow(2).values = [null, units[0].code, 'Pakai centang', 'Layanan Dasar', 1, 600_000, null, null, '✓', '✓', '✓', null, null, null, null, null, null, null, '✓'];
    const res = await preview(Buffer.from(await wb.xlsx.writeBuffer()).toString('base64'));
    expect(res.body.data.errorCount).toBe(0);
    const u0 = res.body.data.units.find((x: any) => x.businessUnitId === units[0].id);
    expect(u0.triwulan).toEqual([300_000, 150_000, 0, 150_000]);
  });

  it('10. Ekspor RKATU mentah tanpa kolom Unit PMO: unit dari Sub Kegiatan "PMO UTama ...", unit UT lain dilewati', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Worksheet-1');
    ws.getRow(1).values = [null, ...RKATU_HEADERS];
    // values diawali null, jadi judul pertama ada di kolom B.
    const col = (h: string) => RKATU_HEADERS.indexOf(h) + 2;
    const rows: [string, string, number, number][] = [
      ['PMO UTama IT Solution', 'Honorarium Pegawai PMO IT Solution', 7, 6_472_000],
      ['PMO UTama Non Operational', 'Biaya Jasa Administrasi Perbankan', 1, 31_240_000],
      ['Kegiatan Wisuda UT Pusat', 'Konsumsi Wisuda', 1, 1_000_000],
      ['PMO UTama Klinik', 'Pemeliharaan Alat Kesehatan Klinik', 1, 20_000_000],
      ['PMO UTama Lainnya', 'Unit baru', 1, 5_000_000],
    ];
    rows.forEach(([sub, detil, vol, harga], i) => {
      const r = ws.getRow(2 + i);
      r.getCell(col('Sub Kegiatan Unit')).value = sub;
      r.getCell(col('Detil')).value = detil;
      r.getCell(col('Kelompok Pagu')).value = 'Layanan Dasar';
      r.getCell(col('COA')).value = '520901050100';
      r.getCell(col('Volume 1')).value = vol;
      r.getCell(col('Satuan Harga')).value = harga;
      r.getCell(col('Jumlah')).value = vol * harga;
      r.getCell(col('Prognosis TW IV')).value = vol * harga;
    });
    const fake = ['BU-ITS', 'BU-KLINIK', 'KSU'].map((code) => ({ id: `id-${code}`, code, name: code }));
    const p = await parseDraukXlsx(Buffer.from(await wb.xlsx.writeBuffer()), fake);
    expect(p.unitFromSubKegiatan).toBe(true);
    expect(p.skippedRows).toBe(1);
    expect(p.lines.map((l) => l.businessUnitId)).toEqual(['id-BU-ITS', 'id-KSU', 'id-BU-KLINIK', null]);
    expect(p.errors).toEqual([expect.objectContaining({ rowNumber: 6, column: 'Sub Kegiatan Unit' })]);
  });

  it('11. File dengan kolom Unit PMO tidak memakai Sub Kegiatan dan tidak melewati baris', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('DRAUK');
    ws.getRow(1).values = [null, ...RKATU_HEADERS, 'Unit PMO'];
    const col = (h: string) => (h === 'Unit PMO' ? RKATU_HEADERS.length + 2 : RKATU_HEADERS.indexOf(h) + 2);
    const r = ws.getRow(2);
    r.getCell(col('Sub Kegiatan Unit')).value = 'Program kerja lain';
    r.getCell(col('Detil')).value = 'Pos biasa';
    r.getCell(col('Kelompok Pagu')).value = 'Layanan Dasar';
    r.getCell(col('Volume 1')).value = 1;
    r.getCell(col('Satuan Harga')).value = 100_000;
    r.getCell(col('Unit PMO')).value = 'IT SOLUTION';
    const p = await parseDraukXlsx(Buffer.from(await wb.xlsx.writeBuffer()), [{ id: 'id-its', code: 'BU-ITS', name: 'IT' }]);
    expect(p.unitFromSubKegiatan).toBe(false);
    expect(p.skippedRows).toBe(0);
    expect(p.lines.map((l) => l.businessUnitId)).toEqual(['id-its']);
  });
});
