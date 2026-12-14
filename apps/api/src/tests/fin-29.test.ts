import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { isTargetMonthLocked, currentJakartaPeriod } from '../modules/revenue/revenue-target.js';
import { syncCoreRoles } from '../modules/master/syncRoles.js';

/**
 * FIN-29 Target Pendapatan: GM PMO menetapkan target per unit, per bulan, per jenis (Eksternal / Internal UT).
 * Target hanya bisa diubah sebelum bulannya berjalan. Target dipakai sebagai pembanding di laporan.
 * Butuh database yang sudah di-seed dengan prisma/seed.ts. Tes keamanan mengikuti security.md bagian 13.
 * Tahun uji 2035 dipakai supaya tidak menyentuh target sungguhan.
 */
describe('FIN-29 Target Pendapatan', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/revenue/targets';
  const TEST_YEAR = 2035;

  let gmToken = '';
  let financeToken = '';
  let bendaharaToken = '';
  let staffToken = '';
  let unitManagerToken = '';
  let miceId = '';

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  const save = (token: string, body: object) => request(app).put(BASE).set(auth(token)).send(body);

  beforeAll(async () => {
    await syncCoreRoles(prisma);
    gmToken = await loginAs('gm@pmoutama.demo.id');
    financeToken = await loginAs('finance@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    staffToken = await loginAs('staf.tci@pmoutama.demo.id');
    unitManagerToken = await loginAs('unit.manager@pmoutama.demo.id');
    miceId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-MICE' } })).id;
    await prisma.revenueTarget.deleteMany({ where: { year: TEST_YEAR } });
  });

  afterAll(async () => {
    await prisma.revenueTarget.deleteMany({ where: { year: TEST_YEAR } });
    await prisma.auditLog.deleteMany({ where: { action: 'REVENUE_TARGET_SET', entityId: { endsWith: `-${TEST_YEAR}` } } });
  });

  describe('Akses', () => {
    it('tanpa login ditolak 401', async () => {
      expect((await request(app).get(BASE)).status).toBe(401);
      expect((await request(app).put(BASE).send({})).status).toBe(401);
    });

    it('role selain GM PMO tidak bisa menetapkan target', async () => {
      for (const token of [financeToken, bendaharaToken, staffToken, unitManagerToken]) {
        const res = await save(token, { businessUnitId: miceId, year: TEST_YEAR, months: [{ month: 1, amount: 1 }] });
        expect(res.status).toBe(403);
      }
      expect(await prisma.revenueTarget.count({ where: { year: TEST_YEAR } })).toBe(0);
    });

    it('FIN-36: Bendahara dan Manager Keuangan melihat semua unit, Manager Unit hanya unitnya, Staf Unit ditolak', async () => {
      for (const token of [financeToken, bendaharaToken]) {
        const res = await request(app).get(`${BASE}?year=${TEST_YEAR}`).set(auth(token));
        expect(res.status).toBe(200);
        expect(res.body.data.units.length).toBeGreaterThanOrEqual(4);
      }
      const um = await request(app).get(`${BASE}?year=${TEST_YEAR}`).set(auth(unitManagerToken));
      expect(um.status).toBe(200);
      expect(um.body.data.units.map((u: any) => u.code)).toEqual(['BU-TCI']);
      expect((await request(app).get(BASE).set(auth(staffToken))).status).toBe(403);
    });
  });

  describe('Daftar target', () => {
    it('GM PMO melihat 4 unit pendapatan dengan 12 bulan, satu target per bulan', async () => {
      const res = await request(app).get(`${BASE}?year=${TEST_YEAR}`).set(auth(gmToken));
      expect(res.status).toBe(200);
      const codes = res.body.data.units.map((u: any) => u.code);
      expect(codes).toEqual(expect.arrayContaining(['BU-MICE', 'BU-ITS', 'BU-TCI', 'BU-KLINIK']));
      expect(codes).not.toContain('PMO-MGMT');
      const mice = res.body.data.units.find((u: any) => u.code === 'BU-MICE');
      expect(mice.months).toHaveLength(12);
      expect(mice.months[0]).toEqual({ month: 1, total: 0, locked: false });
      expect(res.body.data.totals).toEqual({ total: 0 });
    });

    it('tahun di luar rentang ditolak', async () => {
      expect((await request(app).get(`${BASE}?year=1999`).set(auth(gmToken))).status).toBe(400);
    });
  });

  describe('Menetapkan target', () => {
    it('GM PMO menyimpan satu target per bulan dan total tahunan dihitung', async () => {
      const res = await save(gmToken, {
        businessUnitId: miceId,
        year: TEST_YEAR,
        months: [
          { month: 3, amount: 1250000 },
          { month: 4, amount: '2000000' },
        ],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const mice = res.body.data.units.find((u: any) => u.code === 'BU-MICE');
      expect(mice.months[2]).toMatchObject({ month: 3, total: 1250000 });
      expect(mice.months[3]).toMatchObject({ month: 4, total: 2000000 });
      expect(mice.total).toBe(3250000);

      const rows = await prisma.revenueTarget.findMany({ where: { businessUnitId: miceId, year: TEST_YEAR } });
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.revenueType === 'TOTAL')).toBe(true);
      const audit = await prisma.auditLog.findFirst({ where: { action: 'REVENUE_TARGET_SET', entityId: `BU-MICE-${TEST_YEAR}` } });
      expect(audit).not.toBeNull();
    });

    it('menyimpan ulang mengubah nilai, tidak menambah baris', async () => {
      const res = await save(gmToken, { businessUnitId: miceId, year: TEST_YEAR, months: [{ month: 3, amount: 1750000 }] });
      expect(res.status).toBe(200);
      const mice = res.body.data.units.find((u: any) => u.code === 'BU-MICE');
      expect(mice.months[2].total).toBe(1750000);
      expect(await prisma.revenueTarget.count({ where: { businessUnitId: miceId, year: TEST_YEAR } })).toBe(2);
    });

    it('target lama yang masih dipecah per jenis dijumlah saat dibaca dan diganti satu baris saat disimpan', async () => {
      const gm = await prisma.user.findFirstOrThrow({ where: { email: 'gm@pmoutama.demo.id' } });
      await prisma.revenueTarget.createMany({
        data: [
          { businessUnitId: miceId, year: TEST_YEAR, month: 6, revenueType: 'EKSTERNAL', amount: '400000', createdById: gm.id, updatedById: gm.id },
          { businessUnitId: miceId, year: TEST_YEAR, month: 6, revenueType: 'INTERNAL_UT', amount: '100000', createdById: gm.id, updatedById: gm.id },
        ],
      });
      const list = await request(app).get(`${BASE}?year=${TEST_YEAR}`).set(auth(gmToken));
      expect(list.body.data.units.find((u: any) => u.code === 'BU-MICE').months[5].total).toBe(500000);

      expect((await save(gmToken, { businessUnitId: miceId, year: TEST_YEAR, months: [{ month: 6, amount: 600000 }] })).status).toBe(200);
      const rows = await prisma.revenueTarget.findMany({ where: { businessUnitId: miceId, year: TEST_YEAR, month: 6 } });
      expect(rows.map((r) => [r.revenueType, Number(r.amount)])).toEqual([['TOTAL', 600000]]);
      await prisma.revenueTarget.deleteMany({ where: { businessUnitId: miceId, year: TEST_YEAR, month: 6 } });
    });

    it('nominal negatif, bulan ganda, bulan tidak valid, field per jenis, dan unit bukan unit pendapatan ditolak', async () => {
      expect((await save(gmToken, { businessUnitId: miceId, year: TEST_YEAR, months: [{ month: 5, amount: -1 }] })).status).toBe(400);
      expect((await save(gmToken, { businessUnitId: miceId, year: TEST_YEAR, months: [{ month: 13, amount: 1 }] })).status).toBe(400);
      expect((await save(gmToken, { businessUnitId: miceId, year: TEST_YEAR, months: [{ month: 5, eksternal: 1, internalUt: 0 }] })).status).toBe(400);
      expect(
        (
          await save(gmToken, {
            businessUnitId: miceId,
            year: TEST_YEAR,
            months: [
              { month: 5, amount: 1 },
              { month: 5, amount: 2 },
            ],
          })
        ).status
      ).toBe(400);
      const pmo = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'PMO-MGMT' } });
      expect((await save(gmToken, { businessUnitId: pmo.id, year: TEST_YEAR, months: [{ month: 5, amount: 1 }] })).status).toBe(404);
      expect((await save(gmToken, { businessUnitId: 'tidak-ada', year: TEST_YEAR, months: [{ month: 5, amount: 1 }] })).status).toBe(404);
    });
  });

  describe('Kunci bulan berjalan', () => {
    it('bulan berjalan dan bulan lalu terkunci, bulan depan terbuka', () => {
      const now = new Date('2026-12-10T03:00:00Z');
      expect(isTargetMonthLocked(2026, 12, now)).toBe(true);
      expect(isTargetMonthLocked(2026, 11, now)).toBe(true);
      expect(isTargetMonthLocked(2027, 1, now)).toBe(false);
      // 31 Desember 20:00 UTC = 1 Januari 03:00 WIB: Januari sudah berjalan.
      expect(isTargetMonthLocked(2027, 1, new Date('2026-12-31T20:00:00Z'))).toBe(true);
    });

    it('mengubah target bulan berjalan ditolak 409 dan tidak tersimpan', async () => {
      const cur = currentJakartaPeriod();
      const before = await prisma.revenueTarget.findMany({ where: { businessUnitId: miceId, year: cur.year, month: cur.month } });
      const res = await save(gmToken, { businessUnitId: miceId, year: cur.year, months: [{ month: cur.month, amount: 999 }] });
      expect(res.status).toBe(409);
      expect(res.body.error?.code ?? res.body.code).toBe('REVENUE_TARGET_LOCKED');
      const after = await prisma.revenueTarget.findMany({ where: { businessUnitId: miceId, year: cur.year, month: cur.month } });
      expect(after.map((r) => Number(r.amount))).toEqual(before.map((r) => Number(r.amount)));

      const list = await request(app).get(`${BASE}?year=${cur.year}`).set(auth(gmToken));
      const mice = list.body.data.units.find((u: any) => u.code === 'BU-MICE');
      expect(mice.months[cur.month - 1].locked).toBe(true);
    });
  });

  describe('Pembanding di laporan', () => {
    it('target muncul di laporan target vs realisasi per unit sebagai satu angka', async () => {
      const res = await request(app).get(`/api/v1/revenue/tax-recap?month=${TEST_YEAR}-03`).set(auth(financeToken));
      expect(res.status).toBe(200);
      const mice = res.body.data.byUnit.find((u: any) => u.unitCode === 'BU-MICE');
      expect(mice.targetRabMonthly).toBe(1750000);
      expect(mice.targetRabAnnual).toBe(3750000);
      expect(mice.targetEksternalMonthly).toBeUndefined();
      expect(mice.targetInternalUtMonthly).toBeUndefined();
    });
  });
});
