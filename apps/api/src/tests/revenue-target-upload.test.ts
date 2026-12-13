import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { syncCoreRoles } from '../modules/master/syncRoles.js';
import { parseAmount, toSystemUnitCode } from '../modules/revenue/revenue-target-upload.js';

/**
 * Upload Target Pendapatan dari Excel RAB. Tahun uji 2035 supaya tidak menyentuh target sungguhan.
 * Memakai layanan demo dari prisma/seed.ts: SRV-ITS-001 dan SRV-KNS-001 (BU-ITS), SRV-DKL-001 (BU-TCI), SRV-MICE-001 (BU-MICE).
 */
describe('Upload Target Pendapatan', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/revenue/targets';
  const YEAR = 2035;
  const tokens: Record<string, string> = {};
  const units: Record<string, string> = {};
  const auth = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

  type Row = [unit: string, sku: string, rincian: string, harga: number | null, setahun: number | string, bulan: Array<number | string | null>];

  async function fromTemplate(rows: Row[], year = YEAR): Promise<string> {
    const res = await request(app).get(`${BASE}/template?year=${year}`).set(auth('gm')).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    const ws = wb.getWorksheet('Target Pendapatan')!;
    rows.forEach(([unit, sku, rincian, harga, setahun, bulan], i) => {
      const r = ws.getRow(6 + i);
      r.getCell(1).value = i + 1;
      r.getCell(2).value = unit;
      r.getCell(3).value = sku;
      r.getCell(7).value = rincian;
      r.getCell(8).value = harga;
      r.getCell(9).value = setahun;
      bulan.forEach((v, m) => (r.getCell(10 + m).value = v));
    });
    return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  }

  const preview = (who: string, fileBase64: string) => request(app).post(`${BASE}/upload/preview`).set(auth(who)).send({ fileBase64, fileName: 'uji.xlsx' });
  const upload = (who: string, fileBase64: string) => request(app).post(`${BASE}/upload`).set(auth(who)).send({ fileBase64, fileName: 'uji.xlsx' });
  const flat = (v: number) => Array(12).fill(v);

  async function cleanup() {
    await prisma.revenueTargetDetail.deleteMany({ where: { year: YEAR } });
    await prisma.revenueTarget.deleteMany({ where: { year: YEAR } });
    await prisma.auditLog.deleteMany({ where: { action: 'REVENUE_TARGET_UPLOAD', entityId: { endsWith: `-${YEAR}` } } });
  }

  beforeAll(async () => {
    await syncCoreRoles(prisma);
    for (const [who, email] of Object.entries({
      gm: 'gm@pmoutama.demo.id',
      finance: 'finance@pmoutama.demo.id',
      bendahara: 'bendahara@pmoutama.demo.id',
      um: 'unit.manager@pmoutama.demo.id',
      staff: 'staf.tci@pmoutama.demo.id',
    })) {
      const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
      expect(res.status).toBe(200);
      tokens[who] = res.body.data.token;
    }
    for (const u of await prisma.businessUnit.findMany({ where: { code: { in: ['BU-ITS', 'BU-TCI', 'BU-MICE'] } } })) units[u.code] = u.id;
    await cleanup();
  });

  afterAll(cleanup);

  it('membaca angka dan kode unit dari Excel', () => {
    expect(parseAmount('Rp 1.500.000')).toBe(1500000);
    expect(parseAmount('1.500.000,50')).toBe(1500000.5);
    expect(parseAmount('1,500,000')).toBe(1500000);
    expect(parseAmount(2500)).toBe(2500);
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('abc')).toBe('INVALID');
    expect(toSystemUnitCode('PMO-ITS')).toBe('BU-ITS');
    expect(toSystemUnitCode(' pmo-klinik ')).toBe('BU-KLINIK');
    expect(toSystemUnitCode('BU-TCI')).toBe('BU-TCI');
  });

  it('hanya GM PMO yang bisa unduh template dan upload', async () => {
    const file = await fromTemplate([['PMO-ITS', 'SRV-ITS-001', 'Uji', null, 1200, flat(100)]]);
    for (const who of ['finance', 'bendahara', 'um', 'staff']) {
      expect((await preview(who, file)).status).toBe(403);
      expect((await upload(who, file)).status).toBe(403);
      expect((await request(app).get(`${BASE}/template`).set(auth(who))).status).toBe(403);
    }
    expect(await prisma.revenueTargetDetail.count({ where: { year: YEAR } })).toBe(0);
  });

  it('file dengan kesalahan ditandai per baris dan tidak bisa disimpan', async () => {
    const file = await fromTemplate([
      ['PMO-ITS', 'SRV-ITS-001', 'Benar', null, 1200, flat(100)],
      ['PMO-XYZ', 'SRV-ITS-001', 'Unit salah', null, 1200, flat(100)],
      ['PMO-ITS', 'TIDAK-ADA', 'Layanan tidak ada', null, 1200, flat(100)],
      ['PMO-TCI', 'SRV-ITS-001', 'Layanan milik ITS', null, 1200, flat(100)],
      ['PMO-ITS', 'SRV-KNS-001', 'Jumlah beda', null, 5000, flat(100)],
      ['PMO-ITS', 'SRV-KNS-001', 'Bukan angka', null, 1200, ['abc', ...Array(11).fill(100)]],
    ]);
    const res = await preview('gm', file);
    expect(res.status).toBe(200);
    expect(res.body.data.canSave).toBe(false);
    expect(res.body.data.validCount).toBe(1);
    const rows = res.body.data.errors.map((e: { row: number }) => e.row);
    expect(rows).toEqual(expect.arrayContaining([7, 8, 9, 10, 11]));
    expect(rows).not.toContain(6);

    const save = await upload('gm', file);
    expect(save.status).toBe(400);
    expect(save.body.error?.code ?? save.body.code).toBe('TARGET_UPLOAD_INVALID');
    expect(await prisma.revenueTargetDetail.count({ where: { year: YEAR } })).toBe(0);
  });

  it('upload menyimpan rincian dan target Eksternal per bulan = jumlah rincian', async () => {
    await prisma.revenueTarget.create({
      data: { businessUnitId: units['BU-ITS'], year: YEAR, month: 1, revenueType: 'INTERNAL_UT', amount: 777, createdById: 'uji', updatedById: 'uji' },
    });
    const file = await fromTemplate([
      ['PMO-ITS', 'SRV-ITS-001', 'Paket Adopsi', 100000, 1200000, flat(100000)],
      ['PMO-ITS', 'SRV-ITS-001', 'Implementasi', 500000, 1000000, [null, 500000, null, 500000, null, null, null, null, null, null, null, null]],
      ['PMO-ITS', 'SRV-KNS-001', 'Konsultasi', null, '600.000', [null, null, null, null, null, null, 300000, 300000, null, null, null, null]],
      ['PMO-TCI', 'SRV-DKL-001', 'Pelatihan', 50000, 240000, flat(20000)],
    ]);
    const pv = await preview('gm', file);
    expect(pv.status).toBe(200);
    expect(pv.body.data.canSave).toBe(true);
    expect(pv.body.data.year).toBe(YEAR);
    expect(pv.body.data.totals.annualTarget).toBe(3040000);
    const its = pv.body.data.units.find((u: { code: string }) => u.code === 'BU-ITS');
    expect(its.templateCode).toBe('PMO-ITS');
    expect(its.accounts).toHaveLength(1);
    expect(its.accounts[0].code).toBe('420301040200');
    expect(its.accounts[0].services.map((s: { sku: string }) => s.sku)).toEqual(['SRV-ITS-001', 'SRV-KNS-001']);
    expect(await prisma.revenueTargetDetail.count({ where: { year: YEAR } })).toBe(0);

    const res = await upload('gm', file);
    expect(res.status).toBe(200);
    expect(await prisma.revenueTargetDetail.count({ where: { year: YEAR, businessUnitId: units['BU-ITS'] } })).toBe(3);
    const eks = await prisma.revenueTarget.findMany({ where: { year: YEAR, businessUnitId: units['BU-ITS'], revenueType: 'EKSTERNAL' }, orderBy: { month: 'asc' } });
    expect(eks.map((t) => Number(t.amount))).toEqual([100000, 600000, 100000, 600000, 100000, 100000, 400000, 400000, 100000, 100000, 100000, 100000]);
    const internal = await prisma.revenueTarget.findFirst({ where: { year: YEAR, businessUnitId: units['BU-ITS'], revenueType: 'INTERNAL_UT', month: 1 } });
    expect(Number(internal?.amount)).toBe(777);
    expect(await prisma.auditLog.count({ where: { action: 'REVENUE_TARGET_UPLOAD', entityId: { endsWith: `-${YEAR}` } } })).toBe(2);
  });

  it('upload ulang mengganti rincian unit yang ada di file saja', async () => {
    const file = await fromTemplate([['PMO-ITS', 'SRV-KNS-001', 'Konsultasi revisi', null, 1200, flat(100)]]);
    const pv = await preview('gm', file);
    expect(pv.body.data.warnings.some((w: { message: string }) => w.message.includes('Rincian lama diganti'))).toBe(true);
    expect((await upload('gm', file)).status).toBe(200);
    const its = await prisma.revenueTargetDetail.findMany({ where: { year: YEAR, businessUnitId: units['BU-ITS'] } });
    expect(its.map((d) => d.description)).toEqual(['Konsultasi revisi']);
    expect(await prisma.revenueTargetDetail.count({ where: { year: YEAR, businessUnitId: units['BU-TCI'] } })).toBe(1);
    const feb = await prisma.revenueTarget.findFirst({ where: { year: YEAR, businessUnitId: units['BU-ITS'], revenueType: 'EKSTERNAL', month: 2 } });
    expect(Number(feb?.amount)).toBe(100);
  });

  it('rincian per Akun COA: GM lihat semua unit, Manager Unit hanya unitnya, Staf Unit ditolak', async () => {
    const gm = await request(app).get(`${BASE}/details?year=${YEAR}`).set(auth('gm'));
    expect(gm.status).toBe(200);
    expect(gm.body.data.units.map((u: { code: string }) => u.code)).toEqual(['BU-ITS', 'BU-TCI']);
    const tci = gm.body.data.units[1];
    expect(tci.accounts[0].code).toBe('420301010200');
    expect(tci.accounts[0].services[0].items[0]).toMatchObject({ description: 'Pelatihan', unitPrice: 50000, annualTarget: 240000 });
    expect(tci.lastUpload.fileName).toBe('uji.xlsx');

    const um = await request(app).get(`${BASE}/details?year=${YEAR}`).set(auth('um'));
    expect(um.status).toBe(200);
    expect(um.body.data.units.map((u: { code: string }) => u.code)).toEqual(['BU-TCI']);
    expect((await request(app).get(`${BASE}/details?year=${YEAR}`).set(auth('staff'))).status).toBe(403);
  });

  it('tahun yang semua bulannya sudah berjalan tidak bisa diupload', async () => {
    const file = await fromTemplate([['PMO-MICE', 'SRV-MICE-001', 'Kamar', null, 1200, flat(100)]], 2024);
    const res = await preview('gm', file);
    expect(res.status).toBe(200);
    expect(res.body.data.canSave).toBe(false);
    expect(res.body.data.lockedMonths).toHaveLength(12);
  });

  it('file bukan template ditolak', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Sheet1').getCell('A1').value = 'Halo';
    const b64 = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    const res = await preview('gm', b64);
    expect(res.status).toBe(400);
    expect((await preview('gm', Buffer.from('bukan excel').toString('base64'))).status).toBe(400);
  });
});
