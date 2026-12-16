import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import ExcelJS from 'exceljs';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { syncCoreRoles } from '../modules/master/syncRoles.js';
import { resolvePeriodRange } from '../modules/revenue/revenue-report.js';
import { makeRekonsiliasiCocok, cleanupRekonsiliasiCocok } from './support/rekonsiliasi-cocok.js';

/**
 * FIN-36 Laporan Periodik dan Target vs Realisasi.
 * Hanya data Final dihitung. Target tampil di bulanan, triwulan, tahunan untuk pemegang revenuetarget:view.
 * Manager Unit hanya melihat unitnya sendiri. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 */
describe('FIN-36 Laporan Periodik', () => {
  const PASSWORD = 'DemoErp!2026';
  const REPORT = '/api/v1/revenue/reports/periodic';
  const DAILY = '/api/v1/revenue/daily-revenues';
  const TARGET_YEAR = 2034;
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  // Tanggal khusus tes ini, supaya data Final dari tes lain yang berjalan paralel (hari ini) tidak ikut terhitung.
  const today = '2026-01-14';

  let gmToken = '';
  let financeToken = '';
  let bendaharaToken = '';
  let unitManagerToken = '';
  let staffTciToken = '';
  let tciId = '';
  let itsId = '';
  let gmId = '';
  const createdIds: string[] = [];

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const report = (token: string, qs: string) => request(app).get(`${REPORT}?${qs}`).set(auth(token));

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  /** Buat catatan pendapatan harian TCI, kirim, dan (opsional) verifikasi + finalisasi. */
  async function dailyRevenue(revenueType: 'EKSTERNAL' | 'INTERNAL_UT', lines: Array<{ source: string; amount: string }>, finalize = true) {
    const res = await request(app)
      .post(DAILY)
      .set(auth(staffTciToken))
      .send({ revenueType, paymentDate: today, payerName: 'Peserta Uji FIN-36', activityTitle: 'Laporan periodik', rincianLabel: 'Uji', lines });
    expect(res.status).toBe(201);
    const id = res.body.data.id as string;
    createdIds.push(id);
    for (const l of lines) {
      const proof = await request(app).post(`${DAILY}/${id}/lines/${l.source}/proof`).set(auth(staffTciToken)).send({ dataUrl: PNG, fileName: 'bukti.png' });
      expect(proof.status).toBe(201);
    }
    await linkTestInvoice(staffTciToken, id);
    expect((await request(app).post(`${DAILY}/${id}/submit`).set(auth(staffTciToken)).send({})).status).toBe(200);
    if (finalize) {
      expect((await request(app).post(`${DAILY}/${id}/verify`).set(auth(unitManagerToken)).send({})).status).toBe(200);
      await makeRekonsiliasiCocok(id); // FIN-32: finalisasi butuh rekonsiliasi Cocok
      expect((await request(app).post(`${DAILY}/${id}/finalize`).set(auth(bendaharaToken)).send({})).status).toBe(200);
    }
    return id;
  }

  const tci = (data: any) => data.perUnit.find((u: any) => u.unitCode === 'BU-TCI');

  beforeAll(async () => {
    await syncCoreRoles(prisma);
    gmToken = await loginAs('gm@pmoutama.demo.id');
    financeToken = await loginAs('finance@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    unitManagerToken = await loginAs('unit.manager@pmoutama.demo.id');
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    tciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    itsId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } })).id;
    gmId = (await prisma.user.findUniqueOrThrow({ where: { email: 'gm@pmoutama.demo.id' } })).id;

    // Target uji di tahun 2034 (FIN-29 memakai 2035) supaya tidak bentrok dengan target sungguhan. Ditulis langsung karena bulan lalu terkunci di API.
    await prisma.revenueTarget.deleteMany({ where: { year: TARGET_YEAR } });
    const rows = [
      { businessUnitId: tciId, month: 1, revenueType: 'EKSTERNAL', amount: 1000000 },
      { businessUnitId: tciId, month: 2, revenueType: 'EKSTERNAL', amount: 2000000 },
      { businessUnitId: tciId, month: 2, revenueType: 'INTERNAL_UT', amount: 500000 },
      { businessUnitId: tciId, month: 3, revenueType: 'EKSTERNAL', amount: 3000000 },
      { businessUnitId: itsId, month: 2, revenueType: 'EKSTERNAL', amount: 7000000 },
    ];
    await prisma.revenueTarget.createMany({ data: rows.map((r) => ({ ...r, year: TARGET_YEAR, createdById: gmId, updatedById: gmId })) });
  });

  afterAll(cleanupTestInvoices);

  afterAll(async () => {
    await prisma.revenueTarget.deleteMany({ where: { year: TARGET_YEAR } });
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdIds } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: lines.map((l) => l.id) } } });
    const journals = await prisma.payment.findMany({ where: { id: { in: createdIds } }, select: { journalEntryId: true } });
    await prisma.payment.deleteMany({ where: { id: { in: createdIds } } });
    const journalIds = journals.map((j) => j.journalEntryId).filter((x): x is string => !!x);
    if (journalIds.length) await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await cleanupRekonsiliasiCocok();
  });

  describe('Akses', () => {
    it('tanpa login 401, Staf Unit 403, empat role laporan 200', async () => {
      expect((await request(app).get(REPORT)).status).toBe(401);
      expect((await report(staffTciToken, 'period=MONTHLY')).status).toBe(403);
      expect((await request(app).get(`${REPORT}/export.xlsx`).set(auth(staffTciToken))).status).toBe(403);
      for (const token of [gmToken, financeToken, bendaharaToken, unitManagerToken]) {
        expect((await report(token, 'period=MONTHLY')).status).toBe(200);
      }
    });

    it('Manager Unit hanya melihat unitnya sendiri, walau meminta unit lain', async () => {
      const res = await report(unitManagerToken, `period=MONTHLY&businessUnitId=${itsId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.perUnit.map((u: any) => u.unitCode)).toEqual(['BU-TCI']);
      expect(res.body.data.filters.businessUnitId).toBe(tciId);
    });

    it('parameter tidak dikenal atau tidak valid ditolak 400', async () => {
      expect((await report(gmToken, 'period=HOURLY')).status).toBe(400);
      expect((await report(gmToken, 'date=2026-02-30')).status).toBe(400);
      expect((await report(gmToken, 'source=CEK')).status).toBe(400);
      expect((await report(gmToken, 'foo=bar')).status).toBe(400);
    });
  });

  describe('Rentang periode', () => {
    it('harian, mingguan Senin s.d. Minggu, bulanan, triwulan, tahunan', () => {
      expect(resolvePeriodRange('DAILY', '2026-12-10')).toMatchObject({ from: '2026-12-10', to: '2026-12-10' });
      expect(resolvePeriodRange('WEEKLY', '2026-12-10')).toMatchObject({ from: '2026-12-07', to: '2026-12-13' });
      expect(resolvePeriodRange('WEEKLY', '2026-12-13')).toMatchObject({ from: '2026-12-07', to: '2026-12-13' });
      expect(resolvePeriodRange('MONTHLY', '2028-02-15')).toMatchObject({ from: '2028-02-01', to: '2028-02-29' });
      expect(resolvePeriodRange('QUARTERLY', '2026-12-10')).toMatchObject({ from: '2026-10-01', to: '2026-12-31', label: 'Triwulan 4 2026' });
      expect(resolvePeriodRange('YEARLY', '2026-12-10')).toMatchObject({ from: '2026-01-01', to: '2026-12-31' });
    });

    it('baris rincian per hari untuk bulanan, per bulan untuk triwulan', async () => {
      const m = await report(gmToken, `period=MONTHLY&date=${TARGET_YEAR}-02-10`);
      expect(m.body.data.rows).toHaveLength(28);
      const q = await report(gmToken, `period=QUARTERLY&date=${TARGET_YEAR}-02-10`);
      expect(q.body.data.rows.map((r: any) => r.key)).toEqual([`${TARGET_YEAR}-01`, `${TARGET_YEAR}-02`, `${TARGET_YEAR}-03`]);
    });
  });

  describe('Hanya data Final', () => {
    it('realisasi bertambah hanya dari catatan Final, dipisah per jenis dan sumber', async () => {
      const periods = ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'];
      const before: Record<string, any> = {};
      for (const p of periods) before[p] = (await report(bendaharaToken, `period=${p}&date=${today}`)).body.data;
      const beforeQris = (await report(bendaharaToken, `period=MONTHLY&date=${today}&source=QRIS`)).body.data;
      const beforeInternal = (await report(bendaharaToken, `period=MONTHLY&date=${today}&revenueType=INTERNAL_UT`)).body.data;

      await dailyRevenue('EKSTERNAL', [
        { source: 'QRIS', amount: '500000' },
        { source: 'TUNAI', amount: '200000' },
      ]);
      await dailyRevenue('INTERNAL_UT', [{ source: 'TRANSFER', amount: '300000' }]);
      await dailyRevenue('EKSTERNAL', [{ source: 'QRIS', amount: '999000' }], false); // Dikirim saja, tidak dihitung

      // Tahunan dibandingkan lewat baris bulan Januari: tes lain yang berjalan paralel menambah data Final di bulan berjalan.
      const pick = (p: string, data: any) => (p === 'YEARLY' ? data.rows.find((r: any) => r.key === today.slice(0, 7)) : data.totals);
      for (const p of periods) {
        const after = (await report(bendaharaToken, `period=${p}&date=${today}`)).body.data;
        const [a, b] = [pick(p, after), pick(p, before[p])];
        expect(Number(a.total) - Number(b.total)).toBe(1000000);
        expect(Number(a.eksternal) - Number(b.eksternal)).toBe(700000);
        expect(Number(a.internalUt) - Number(b.internalUt)).toBe(300000);
        if (p !== 'YEARLY') expect(Number(tci(after).total) - Number(tci(before[p]).total)).toBe(1000000);
      }
      const afterQris = (await report(bendaharaToken, `period=MONTHLY&date=${today}&source=QRIS`)).body.data;
      expect(Number(afterQris.totals.total) - Number(beforeQris.totals.total)).toBe(500000);
      const afterInternal = (await report(bendaharaToken, `period=MONTHLY&date=${today}&revenueType=INTERNAL_UT`)).body.data;
      expect(Number(afterInternal.totals.total) - Number(beforeInternal.totals.total)).toBe(300000);
      expect(Number(afterInternal.totals.eksternal)).toBe(0);

      const day = (await report(bendaharaToken, `period=MONTHLY&date=${today}`)).body.data.rows.find((r: any) => r.key === today);
      expect(Number(day.total)).toBeGreaterThanOrEqual(1000000);
    });

    it('total bulanan sama dengan jumlah pendapatan Final di bulan tersebut', async () => {
      const data = (await report(financeToken, `period=MONTHLY&date=${today}`)).body.data;
      const from = new Date(Date.parse(`${data.range.from}T00:00:00Z`) - 7 * 3600 * 1000);
      const to = new Date(Date.parse(`${data.range.to}T00:00:00Z`) - 7 * 3600 * 1000 + 86400000);
      const agg = await prisma.payment.aggregate({
        _sum: { grossAmount: true },
        _count: true,
        where: { receiptType: 'LANGSUNG', status: { not: 'VOID' }, approvalStatus: 'APPROVED', paymentDate: { gte: from, lt: to } },
      });
      expect(Number(data.totals.total)).toBeCloseTo(Number(agg._sum.grossAmount ?? 0), 2);
      expect(data.totals.count).toBe(agg._count);
      const sumRows = data.rows.reduce((s: number, r: any) => s + Number(r.total), 0);
      expect(sumRows).toBeCloseTo(Number(data.totals.total), 2);
      const sumSources = data.sources.reduce((s: number, r: any) => s + Number(r.amount), 0);
      expect(sumSources).toBeCloseTo(Number(data.totals.total), 2);
    });
  });

  describe('Target vs realisasi', () => {
    it('bulanan memakai target bulan itu per jenis', async () => {
      const data = (await report(gmToken, `period=MONTHLY&date=${TARGET_YEAR}-02-10`)).body.data;
      expect(data.showTarget).toBe(true);
      expect(tci(data).target).toEqual({ eksternal: '2000000.00', internalUt: '500000.00', total: '2500000.00' });
      expect(tci(data).achievement.total).toBe(0);
      expect(Number(data.totals.target.total)).toBeGreaterThanOrEqual(9500000);
    });

    it('triwulan dan tahunan menjumlah target bulan-bulan di periode', async () => {
      const q = (await report(financeToken, `period=QUARTERLY&date=${TARGET_YEAR}-02-10`)).body.data;
      expect(tci(q).target.total).toBe('6500000.00');
      const y = (await report(bendaharaToken, `period=YEARLY&date=${TARGET_YEAR}-06-01`)).body.data;
      expect(tci(y).target.eksternal).toBe('6000000.00');
    });

    it('filter jenis hanya memakai target jenis itu', async () => {
      const data = (await report(gmToken, `period=MONTHLY&date=${TARGET_YEAR}-02-10&revenueType=INTERNAL_UT`)).body.data;
      expect(tci(data).target).toEqual({ eksternal: '0.00', internalUt: '500000.00', total: '500000.00' });
    });

    it('Manager Unit melihat target unitnya saja', async () => {
      const data = (await report(unitManagerToken, `period=MONTHLY&date=${TARGET_YEAR}-02-10`)).body.data;
      expect(data.perUnit).toHaveLength(1);
      expect(data.totals.target.total).toBe('2500000.00');
    });

    it('harian, mingguan, dan filter sumber bayar tidak menampilkan target', async () => {
      for (const qs of [`period=DAILY&date=${TARGET_YEAR}-02-10`, `period=WEEKLY&date=${TARGET_YEAR}-02-10`, `period=MONTHLY&date=${TARGET_YEAR}-02-10&source=QRIS`]) {
        const data = (await report(gmToken, qs)).body.data;
        expect(data.showTarget).toBe(false);
        expect(data.targetNote).toBeTruthy();
        expect(tci(data).target).toBeNull();
      }
    });
  });

  describe('Export', () => {
    it('export .xlsx untuk setiap periode, dengan kolom target di bulanan', async () => {
      for (const p of ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY']) {
        const res = await request(app)
          .get(`${REPORT}/export.xlsx?period=${p}&date=${TARGET_YEAR}-02-10`)
          .set(auth(gmToken))
          .buffer(true)
          .parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
          });
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('spreadsheetml');
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(res.body);
        expect(wb.worksheets.map((w) => w.name)).toEqual([
          ['QUARTERLY', 'YEARLY'].includes(p) ? 'Per Bulan' : 'Per Tanggal',
          'Per Unit',
          'Per Sumber Bayar',
        ]);
        const unitSheet = wb.getWorksheet('Per Unit')!;
        const headerText = unitSheet.getSheetValues().flat().join('|');
        expect(headerText.includes('Target Total')).toBe(['MONTHLY', 'QUARTERLY', 'YEARLY'].includes(p));
      }
    });
  });
});
