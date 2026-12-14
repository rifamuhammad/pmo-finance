import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { syncCoreRoles } from '../modules/master/syncRoles.js';

/**
 * Dashboard Penerimaan. Akses revenuereport:view, Manajer Unit hanya unit sendiri,
 * daftar penagihan hanya untuk Manajer Keuangan, realisasi sama dengan Laporan Periodik FIN-36.
 */
describe('Dashboard Penerimaan', () => {
  const PASSWORD = 'DemoErp!2026';
  const DASH = '/api/v1/revenue/dashboard';
  const tokens: Record<string, string> = {};
  let otherUnitId = '';
  let managerUnitId = '';

  const get = (who: string, qs = '') => request(app).get(`${DASH}${qs ? `?${qs}` : ''}`).set({ Authorization: `Bearer ${tokens[who]}` });

  beforeAll(async () => {
    await syncCoreRoles(prisma);
    const users: Record<string, string> = {
      gm: 'gm@pmoutama.demo.id',
      finance: 'finance@pmoutama.demo.id',
      bendahara: 'bendahara@pmoutama.demo.id',
      unitManager: 'unit.manager@pmoutama.demo.id',
      staff: 'staf.tci@pmoutama.demo.id',
    };
    for (const [k, email] of Object.entries(users)) {
      const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
      expect(res.status).toBe(200);
      tokens[k] = res.body.data.token;
    }
    const um = await prisma.user.findFirstOrThrow({ where: { email: users.unitManager }, select: { businessUnitId: true } });
    managerUnitId = um.businessUnitId!;
    const other = await prisma.businessUnit.findFirstOrThrow({ where: { type: 'REVENUE_CENTER', id: { not: managerUnitId } } });
    otherUnitId = other.id;
  });

  it('GM PMO dan Bendahara melihat semua unit, tanpa daftar penagihan', async () => {
    for (const who of ['gm', 'bendahara']) {
      const res = await get(who, 'period=MONTHLY&date=2026-12-01');
      expect(res.status).toBe(200);
      const d = res.body.data;
      expect(d.scope.unitScoped).toBe(false);
      expect(d.perUnit.length).toBeGreaterThanOrEqual(2);
      expect(d.monthly).toHaveLength(12);
      expect(d.showTarget).toBe(true);
      expect(d.receivables.list).toBeNull();
      expect(typeof d.reconciliation.unmatchedBankLines).toBe('number');
    }
  });

  it('Manajer Keuangan mendapat daftar penagihan', async () => {
    const res = await get('finance', 'period=YEARLY&date=2026-01-01');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data.receivables.list)).toBe(true);
    expect(res.body.data.receivables.aging).toHaveLength(5);
  });

  it('Manajer Unit hanya melihat unitnya sendiri walau meminta unit lain', async () => {
    const res = await get('unitManager', `period=MONTHLY&date=2026-12-01&businessUnitId=${otherUnitId}`);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.scope.unitScoped).toBe(true);
    expect(d.scope.businessUnitId).toBe(managerUnitId);
    expect(d.perUnit.every((u: any) => u.unitId === managerUnitId)).toBe(true);
    expect(d.reconciliation.unmatchedBankLines).toBeNull();
    expect(d.receivables.list).toBeNull();
  });

  it('Staf Unit tidak punya akses', async () => {
    expect((await get('staff')).status).toBe(403);
  });

  it('realisasi sama dengan Laporan Periodik', async () => {
    const qs = 'period=QUARTERLY&date=2026-10-01';
    const [dash, report] = await Promise.all([
      get('gm', qs),
      request(app).get(`/api/v1/revenue/reports/periodic?${qs}`).set({ Authorization: `Bearer ${tokens.gm}` }),
    ]);
    expect(dash.status).toBe(200);
    expect(report.status).toBe(200);
    expect(dash.body.data.totals.total).toBe(report.body.data.totals.total);
    expect(dash.body.data.totals.target).toBe(report.body.data.totals.target);
    expect(dash.body.data.totals.achievement).toBe(report.body.data.totals.achievement);
  });

  it('target vs realisasi per layanan dari rincian upload, dijumlah sesuai bulan periode', async () => {
    const YEAR = 2035;
    const its = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } });
    const svc = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: its.id } });
    await prisma.revenueTargetDetail.deleteMany({ where: { year: YEAR } });
    await prisma.revenueTargetDetail.create({
      data: {
        businessUnitId: its.id, year: YEAR, productServiceId: svc.id, serviceSku: svc.sku, serviceName: svc.name,
        accountCode: svc.revenueAccountCode, accountName: 'Akun uji', description: 'Rincian uji', annualTarget: 1200,
        monthlyAmounts: Array(12).fill(100), createdById: 'uji',
      },
    });
    try {
      const q = await get('gm', `period=QUARTERLY&date=${YEAR}-04-01`);
      expect(q.status).toBe(200);
      const st = q.body.data.serviceTargets;
      expect(st.months).toEqual([4, 6]);
      const unit = st.units.find((u: any) => u.unitCode === 'BU-ITS');
      expect(unit.target).toBe('300.00');
      expect(unit.accounts[0].services[0]).toMatchObject({ sku: svc.sku, target: '300.00', realization: '0.00' });
      // Manager Unit TCI tidak melihat layanan ITS.
      const um = await get('unitManager', `period=YEARLY&date=${YEAR}-01-01`);
      expect(um.body.data.serviceTargets.units.every((u: any) => u.unitCode === 'BU-TCI')).toBe(true);
    } finally {
      await prisma.revenueTargetDetail.deleteMany({ where: { year: YEAR } });
    }
  });

  it('menolak periode harian', async () => {
    expect((await get('gm', 'period=DAILY')).status).toBe(400);
  });
});
