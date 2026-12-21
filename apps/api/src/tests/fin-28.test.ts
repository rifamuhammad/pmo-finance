import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { transitionCostRequest, type CrAction } from '../modules/costrequest/flow.js';

/**
 * FIN-28 Riwayat dan Laporan Pengeluaran.
 * Ringkasan DRAUK terhadap realisasi per unit, dan riwayat dengan filter unit, periode, kategori, status.
 * Data dibuat sementara oleh tes lalu dihapus lagi. Angka hanya untuk tes.
 */
describe('FIN-28 Riwayat dan Laporan Pengeluaran', () => {
  const tag = `L${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin28!${tag}`;
  const fiscalYear = 2094;
  const roles = {
    staff: { code: `TEST_LAP_STAFF_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    manager: { code: `TEST_LAP_MANAGER_${tag}`, perms: ['costrequest:view', 'costrequest:approve', 'expense:view'] },
    finance: { code: `TEST_LAP_FINANCE_${tag}`, perms: ['expense:view', 'expense:export'] },
    none: { code: `TEST_LAP_NONE_${tag}`, perms: ['budget:view'] },
  };
  const email = (k: string) => `fin28.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const budget: string[] = [];
  const line: Record<string, string> = {};
  const cr: Record<string, string> = {};
  let periodId = '';
  let bankAccountId = '';
  let bgId = '';

  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const get = (k: string, path: string) => request(app).get(`/api/v1/expense-reports${path}`).set(as(k));
  const actor = (key: string, permissions: string[], roleCode = `TEST_${key.toUpperCase()}`) => ({
    userId: `test-${key}-${tag}`,
    email: `${key}@test.local`,
    fullName: `Tes ${key}`,
    roleCode,
    businessUnitId: null,
    permissions,
  });
  const steps: [ReturnType<typeof actor>, CrAction][] = [
    [actor('pur', ['procurement:submit']), 'procure_submit'],
    [actor('cc', ['procurement:control']), 'cc_accept'],
    // Tahap Manager Keuangan dan GM PMO dibatasi role (FIN-26).
    [actor('fm', ['procurement:approve'], 'FINANCE_MANAGER'), 'fm_approve'],
    [actor('gm', ['procurement:approve'], 'GM_PMO'), 'gm_ratify'],
    [actor('bdh', ['procurement:finalize']), 'finalize'],
  ];

  async function makeRequest(key: string, title: string, items: { line: string; costType: string; qty: number; price: number }[], upto: number) {
    const res = await request(app)
      .post('/api/v1/cost-requests')
      .set(as('staff'))
      .send({
        neededDate: '2026-12-31', budgetId: budget[0],
        title,
        items: items.map((i) => ({ budgetLineId: line[i.line], name: `Item ${title}`, costType: i.costType, quantity: i.qty, unit: 'PKT', unitPrice: i.price })),
      });
    expect(res.status).toBe(201);
    cr[key] = res.body.data.id;
    if (upto >= 1) expect((await request(app).post(`/api/v1/cost-requests/${cr[key]}/submit`).set(as('staff'))).status).toBe(200);
    // Semua item Fixed Cost: dari Manager Unit langsung ke Bendahara (17 Des 2026), Purchasing sampai GM dilewati.
    if (items.every((i) => i.costType === 'FIXED')) {
      if (upto >= 2) expect((await request(app).post(`/api/v1/cost-requests/${cr[key]}/approve`).set(as('manager'))).status).toBe(200);
      if (upto >= 7) {
        const [user, action] = steps[steps.length - 1];
        await transitionCostRequest({ user: user as any, id: cr[key], action, ref: `BKK-${key}` });
      }
      return;
    }
    if (upto >= 2) expect((await request(app).post(`/api/v1/cost-requests/${cr[key]}/approve`).set(as('manager'))).status).toBe(200);
    for (let i = 0; i < upto - 2; i++) {
      const [user, action] = steps[i];
      await transitionCostRequest({ user: user as any, id: cr[key], action, ref: action === 'finalize' ? `BKK-${key}` : undefined });
    }
  }

  beforeAll(async () => {
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const cc of ccs) {
      if (!units.some((u) => u.id === cc.businessUnitId)) units.push({ id: cc.businessUnitId, ccId: cc.id });
      if (units.length === 2) break;
    }
    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-28', permissions: r.perms } });
    }
    const people: [string, string, number | null][] = [
      ['staff', roles.staff.code, 0],
      ['manager', roles.manager.code, 0],
      ['managerB', roles.manager.code, 1],
      ['finance', roles.finance.code, null],
      ['none', roles.none.code, null],
    ];
    for (const [k, role, u] of people) {
      await prisma.user.create({
        data: {
          email: email(k),
          fullName: `Tes ${k} FIN-28`,
          passwordHash: hashPassword(password),
          roleCode: role,
          businessUnitId: u === null ? null : units[u].id,
          isDemoData: false,
        },
      });
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }

    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-28)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
          // Bukan OPEN supaya accounting-engine tidak memilih periode ini untuk jurnal erp.test.ts yang berjalan paralel.
          status: 'CLOSED',
          isClosed: true,
        },
      })
    ).id;
    const fund = await prisma.fundSource.upsert({
      where: { code: 'FS-BLOCK-GRANT' },
      update: {},
      create: { code: 'FS-BLOCK-GRANT', name: 'Dana Block Grant UT', type: 'BLOCK_GRANT' },
    });
    for (const [u, lines] of [
      [0, [['Pos Operasional', '1000000'], ['Pos Server', '500000']]],
      [1, [['Pos Unit B', '400000']]],
    ] as [number, [string, string][]][]) {
      const b = await prisma.budget.create({
        data: {
          docNumber: `DRAUK-${fiscalYear}-${tag}-${u}`,
          title: `DRAUK tes ${u}`,
          businessUnitId: units[u].id,
          fiscalPeriodId: periodId,
          fundSourceId: fund.id,
          isDrauk: true,
          status: 'APPROVED',
          totalAllocated: new Prisma.Decimal(lines.reduce((s, [, a]) => s + Number(a), 0)),
          createdById: 'test',
          createdByName: 'Tes FIN-28',
          isDemoData: false,
          lines: {
            create: lines.map(([d, a]) => ({
              costCenterId: units[u].ccId,
              accountCode: '520201010100',
              category: 'OPEX',
              description: d,
              allocatedAmount: new Prisma.Decimal(a),
            })),
          },
        },
        include: { lines: true },
      });
      budget[u] = b.id;
      for (const l of b.lines) line[l.description] = l.id;
    }

    bankAccountId = (
      await prisma.bankAccount.create({
        data: { domain: 'PENGELUARAN', code: `TST-${tag}-LAP`, bankName: 'Bank Tes FIN-28', accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes FIN-28', businessUnitId: units[0].id },
      })
    ).id;
    bgId = (
      await prisma.blockGrant.create({
        data: {
          code: `BG-${tag}-LAP`,
          fiscalYear,
          stage: 'Triwulan 1',
          receivedDate: new Date(`${fiscalYear}-01-10T00:00:00.000Z`),
          amount: new Prisma.Decimal('1500000'),
          bankAccountId,
          status: 'DISETUJUI',
          createdById: 'test',
          createdByName: 'Tes FIN-28',
        },
      })
    ).id;
    // Unit A menerima Rp 1.000.000 (sudah dicek), unit B Rp 300.000 (belum dicek Manager Unit).
    await prisma.budgetAllocation.createMany({
      data: [
        { blockGrantId: bgId, budgetId: budget[0], amount: new Prisma.Decimal('1000000'), proposedAmount: new Prisma.Decimal('1000000'), unitStatus: 'DITERIMA', createdById: 't', createdByName: 'Tes' },
        { blockGrantId: bgId, budgetId: budget[1], amount: new Prisma.Decimal('300000'), proposedAmount: new Prisma.Decimal('300000'), createdById: 't', createdByName: 'Tes' },
      ],
    });

    // Selesai dicatat: Rp 200.000 (fixed). Disahkan GM: Rp 150.000 (variabel). Disetujui unit: Rp 100.000 (campuran). Draft: Rp 50.000.
    await makeRequest('done', 'Sewa server Januari', [{ line: 'Pos Server', costType: 'FIXED', qty: 1, price: 200000 }], 7);
    await makeRequest('committed', 'Konsumsi rapat', [{ line: 'Pos Operasional', costType: 'VARIABLE', qty: 3, price: 50000 }], 6);
    await makeRequest(
      'reserved',
      'ATK dan langganan',
      [
        { line: 'Pos Operasional', costType: 'VARIABLE', qty: 1, price: 40000 },
        { line: 'Pos Server', costType: 'FIXED', qty: 1, price: 60000 },
      ],
      2
    );
    await makeRequest('draft', 'Draft belum diajukan', [{ line: 'Pos Operasional', costType: 'VARIABLE', qty: 1, price: 50000 }], 0);
  });

  afterAll(async () => {
    const ids = Object.values(cr);
    await prisma.notification.deleteMany({ where: { entityType: 'CostRequest', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.costRequest.deleteMany({ where: { id: { in: ids } } });
    await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } });
    await prisma.blockGrant.deleteMany({ where: { id: bgId } });
    await prisma.budget.deleteMany({ where: { id: { in: budget } } });
    await prisma.bankAccount.deleteMany({ where: { id: bankAccountId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin28.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('1. Tanpa izin expense:view ditolak', async () => {
    expect((await get('none', `/summary?fiscalYear=${fiscalYear}`)).status).toBe(403);
    expect((await get('none', `/history?fiscalYear=${fiscalYear}`)).status).toBe(403);
  });

  it('2. Ringkasan per unit: pagu, diterima, dipesan, komitmen, realisasi, sisa', async () => {
    const res = await get('finance', `/summary?fiscalYear=${fiscalYear}`);
    expect(res.status).toBe(200);
    const a = res.body.data.units.find((u: any) => u.budgetId === budget[0]);
    expect(a.pagu).toBe(1500000);
    expect(a.received).toBe(1000000);
    expect(a.reserved).toBe(100000);
    expect(a.committed).toBe(150000);
    expect(a.actual).toBe(200000);
    expect(a.remainingPagu).toBe(1050000);
    expect(a.availableFunds).toBe(550000);
    expect(a.actualPct).toBeCloseTo(13.33, 2);
    const server = a.lines.find((l: any) => l.description === 'Pos Server');
    expect(server).toMatchObject({ pagu: 500000, reserved: 60000, committed: 0, actual: 200000, remaining: 240000 });

    const b = res.body.data.units.find((u: any) => u.budgetId === budget[1]);
    expect(b.received).toBe(0);
    expect(b.receivedUnchecked).toBe(300000);
  });

  it('3. Riwayat: realisasi sama dengan ringkasan, filter status, kategori, dan unit', async () => {
    const all = await get('finance', `/history?fiscalYear=${fiscalYear}`);
    expect(all.body.data.totals.count).toBe(4);
    expect(all.body.data.totals.actual).toBe(200000);

    const done = await get('finance', `/history?fiscalYear=${fiscalYear}&status=SELESAI`);
    expect(done.body.data.rows.map((r: any) => r.id)).toEqual([cr.done]);
    expect(done.body.data.rows[0].completedRef).toBe('BKK-done');

    const process = await get('finance', `/history?fiscalYear=${fiscalYear}&status=PROSES`);
    expect(process.body.data.rows.map((r: any) => r.id).sort()).toEqual([cr.committed, cr.reserved].sort());

    const fixed = await get('finance', `/history?fiscalYear=${fiscalYear}&costType=FIXED`);
    expect(fixed.body.data.rows.map((r: any) => r.id).sort()).toEqual([cr.done, cr.reserved].sort());
    expect(fixed.body.data.rows.find((r: any) => r.id === cr.reserved).costType).toBe('CAMPURAN');

    const unitB = await get('finance', `/history?fiscalYear=${fiscalYear}&businessUnitId=${units[1].id}`);
    expect(unitB.body.data.totals.count).toBe(0);
  });

  it('4. Filter periode memakai tanggal dicatat untuk yang selesai', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const inRange = await get('finance', `/history?fiscalYear=${fiscalYear}&status=SELESAI&from=${today}&to=${today}`);
    expect(inRange.body.data.totals.actual).toBe(200000);
    const past = await get('finance', `/history?fiscalYear=${fiscalYear}&from=2000-01-01&to=2000-12-31`);
    expect(past.body.data.totals.count).toBe(0);
    expect((await get('finance', `/history?fiscalYear=${fiscalYear}&from=01-01-2000`)).status).toBe(400);
  });

  it('5. Manager Unit hanya melihat unitnya, walaupun meminta unit lain', async () => {
    const s = await get('managerB', `/summary?fiscalYear=${fiscalYear}&businessUnitId=${units[0].id}`);
    expect(s.body.data.units.map((u: any) => u.budgetId)).toEqual([budget[1]]);
    const h = await get('managerB', `/history?fiscalYear=${fiscalYear}&businessUnitId=${units[0].id}`);
    expect(h.body.data.totals.count).toBe(0);
    const own = await get('manager', `/history?fiscalYear=${fiscalYear}`);
    expect(own.body.data.totals.count).toBe(4);
  });

  it('7. Halaman Anggaran (FIN-24) memakai angka yang sama dengan laporan', async () => {
    const page = (k: string) => request(app).get(`/api/v1/budgets/drauk-summary?fiscalYear=${fiscalYear}`).set(as(k));
    expect((await page('finance')).status).toBe(403);
    const res = await page('none');
    expect(res.status).toBe(200);
    const report = await get('finance', `/summary?fiscalYear=${fiscalYear}`);
    const pick = (d: any) => d.units.find((u: any) => u.budgetId === budget[0]);
    expect(pick(res.body.data)).toEqual(pick(report.body.data));
    expect(res.body.data.yearsWithDrauk).toContain(fiscalYear);
  });

  it('6. Export Excel berisi ringkasan dan riwayat, hanya untuk expense:export', async () => {
    expect((await get('manager', `/export?fiscalYear=${fiscalYear}`)).status).toBe(403);
    const res = await get('finance', `/export?fiscalYear=${fiscalYear}`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(`laporan-pengeluaran-${fiscalYear}.xlsx`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Ringkasan DRAUK', 'Riwayat Pengeluaran']);
    const hist = wb.getWorksheet('Riwayat Pengeluaran')!;
    expect(hist.rowCount).toBe(1 + 4 + 1);
  });
});
