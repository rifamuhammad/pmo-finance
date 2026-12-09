import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-24 Alokasi Budget Unit.
 * Bendahara membagi dana block grant berstatus Disetujui ke unit. Total alokasi tidak boleh melebihi dana.
 * Tes membuat role, user, rekening, block grant, dan tahun buku sementara sendiri, lalu menghapusnya lagi.
 */
describe('FIN-24 Alokasi Budget Unit', () => {
  const tag = `T${Date.now().toString(36).toUpperCase()}`;
  const password = `Fin24!${tag}`;
  const fiscalYear = 2092;
  const roles = {
    bendahara: { code: `TEST_ALK_BENDAHARA_${tag}`, perms: ['budget:view', 'budget:allocate', 'budget:approve'] },
    viewer: { code: `TEST_ALK_VIEWER_${tag}`, perms: ['budget:view'] },
  };
  const email = (k: string) => `fin24.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const grant: Record<string, string> = {};
  let bankAccountId = '';
  let periodId = '';

  async function login(e: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email: e, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
  }
  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });

  async function makeGrant(key: string, amount: string, status = 'DISETUJUI') {
    const g = await prisma.blockGrant.create({
      data: {
        code: `BG-${tag}-${key}`,
        fiscalYear,
        stage: `Triwulan ${key}`,
        receivedDate: new Date('2092-01-10T00:00:00.000Z'),
        amount: new Prisma.Decimal(amount),
        bankAccountId,
        status,
        createdById: 'test',
        createdByName: 'Tes FIN-24',
      },
    });
    grant[key] = g.id;
  }

  const body = (key: string, unitIdx: number, amounts: number[], ccIdx = unitIdx) => ({
    blockGrantId: grant[key],
    businessUnitId: units[unitIdx].id,
    lines: amounts.map((a, i) => ({
      costCenterId: units[ccIdx].ccId,
      accountCode: '520101030100',
      category: 'OPEX',
      description: `Mata anggaran tes ${i + 1}`,
      allocatedAmount: a,
    })),
  });
  const allocate = (k: string, payload: object) =>
    request(app).post('/api/v1/budgets/block-grant-allocation').set(as(k)).send(payload);

  beforeAll(async () => {
    for (const [k, r] of Object.entries(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-24', permissions: r.perms } });
      await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-24`, passwordHash: hashPassword(password), roleCode: r.code, isDemoData: false },
      });
      token[k] = await login(email(k));
    }

    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const cc of ccs) {
      if (!units.some((u) => u.id === cc.businessUnitId)) units.push({ id: cc.businessUnitId, ccId: cc.id });
      if (units.length === 2) break;
    }
    expect(units.length).toBe(2);

    // Manager Unit memakai role UNIT_MANAGER asli supaya pembatasan per unit ikut teruji.
    await prisma.user.create({
      data: {
        email: email('manager'),
        fullName: 'Tes manager FIN-24',
        passwordHash: hashPassword(password),
        roleCode: 'UNIT_MANAGER',
        businessUnitId: units[0].id,
        isDemoData: false,
      },
    });
    token.manager = await login(email('manager'));

    const period = await prisma.fiscalPeriod.create({
      data: {
        code: `FY-${fiscalYear}`,
        name: `Tahun Buku ${fiscalYear} (tes FIN-24)`,
        startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
        endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
      },
    });
    periodId = period.id;

    const acc = await prisma.bankAccount.create({
      data: {
        code: `TST-${tag}-ALK`,
        bankName: 'Bank Tes FIN-24',
        accountNumberMasked: '000-****-0000',
        accountHolder: 'PMO Tes FIN-24',
        businessUnitId: units[0].id,
      },
    });
    bankAccountId = acc.id;

    await makeGrant('A', '1000000');
    await makeGrant('B', '500000');
    await makeGrant('C', '800000', 'MENUNGGU_REKONSILIASI');
  });

  afterAll(async () => {
    const grantIds = Object.values(grant);
    const budgets = await prisma.budget.findMany({ where: { blockGrantId: { in: grantIds } }, select: { id: true } });
    const budgetIds = budgets.map((b) => b.id);
    await prisma.notification.deleteMany({ where: { entityType: 'Budget', entityId: { in: budgetIds } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: budgetIds } } });
    await prisma.budget.deleteMany({ where: { id: { in: budgetIds } } });
    await prisma.blockGrant.deleteMany({ where: { id: { in: grantIds } } });
    await prisma.bankAccount.deleteMany({ where: { id: bankAccountId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('1. Tanpa izin budget:allocate tidak bisa mengalokasikan', async () => {
    const res = await allocate('viewer', body('A', 0, [100000]));
    expect(res.status).toBe(403);
  });

  it('2. Block grant yang belum dikonfirmasi GM PMO ditolak', async () => {
    const res = await allocate('bendahara', body('C', 0, [100000]));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('BLOCK_GRANT_NOT_CONFIRMED');
  });

  it('3. Cost center unit lain ditolak', async () => {
    const res = await allocate('bendahara', body('A', 0, [100000], 1));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('COST_CENTER_OTHER_UNIT');
  });

  it('4. Alokasi sah langsung berlaku dan terhubung ke block grant', async () => {
    const res = await allocate('bendahara', body('A', 0, [400000, 200000]));
    expect(res.status).toBe(201);
    expect(res.body.data.docNumber).toBe(`ALK-BG-${tag}-A-01`);
    const b = await prisma.budget.findUniqueOrThrow({ where: { id: res.body.data.id }, include: { lines: true, fundSource: true } });
    expect(b.status).toBe('APPROVED');
    expect(b.blockGrantId).toBe(grant.A);
    expect(b.businessUnitId).toBe(units[0].id);
    expect(b.totalAllocated.toString()).toBe('600000');
    expect(b.lines).toHaveLength(2);
    expect(b.fundSource.code).toBe('FS-BLOCK-GRANT');
  });

  it('5. Alokasi melebihi sisa dana ditolak dengan sisa yang jelas', async () => {
    const res = await allocate('bendahara', body('A', 1, [500000]));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALLOCATION_EXCEEDS_BLOCK_GRANT');
    expect(res.body.error.message).toContain('Rp 400.000');
  });

  it('6. Sisa dana bisa dialokasikan sampai habis, ringkasan ikut berubah', async () => {
    const res = await allocate('bendahara', body('A', 1, [400000]));
    expect(res.status).toBe(201);

    const sum = await request(app).get('/api/v1/budgets/block-grant-allocation').set(as('bendahara'));
    expect(sum.status).toBe(200);
    const a = sum.body.data.find((g: any) => g.id === grant.A);
    expect(a.amount).toBe(1000000);
    expect(a.allocated).toBe(1000000);
    expect(a.remaining).toBe(0);
    expect(a.allocations).toHaveLength(2);
    // Block grant yang belum dikonfirmasi tidak muncul sebagai sumber.
    expect(sum.body.data.some((g: any) => g.id === grant.C)).toBe(false);
  });

  it('7. Dua alokasi bersamaan tidak bisa melewati dana', async () => {
    const [r1, r2] = await Promise.all([
      allocate('bendahara', body('B', 0, [300000])),
      allocate('bendahara', body('B', 1, [300000])),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
  });

  it('8. Revisi alokasi tidak boleh melebihi dana block grant', async () => {
    const b = await prisma.budget.findFirstOrThrow({
      where: { blockGrantId: grant.A, businessUnitId: units[1].id },
      include: { lines: true },
    });
    const over = await request(app)
      .post(`/api/v1/budgets/${b.id}/revise`)
      .set(as('bendahara'))
      .send({ reason: 'Tes revisi FIN-24', lineUpdates: [{ lineId: b.lines[0].id, newAllocatedAmount: 400001 }] });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('ALLOCATION_EXCEEDS_BLOCK_GRANT');

    const ok = await request(app)
      .post(`/api/v1/budgets/${b.id}/revise`)
      .set(as('bendahara'))
      .send({ reason: 'Tes revisi FIN-24', lineUpdates: [{ lineId: b.lines[0].id, newAllocatedAmount: 350000 }] });
    expect(ok.status).toBe(200);
  });

  it('9. Manager Unit hanya melihat alokasi unitnya, tanpa total dana PMO', async () => {
    const res = await request(app).get('/api/v1/budgets/block-grant-allocation').set(as('manager'));
    expect(res.status).toBe(200);
    const a = res.body.data.find((g: any) => g.id === grant.A);
    expect(a.amount).toBeNull();
    expect(a.allocations).toHaveLength(1);
    expect(a.allocations[0].businessUnit.id).toBe(units[0].id);
    const manager = await prisma.user.findUniqueOrThrow({ where: { email: email('manager') } });
    const notif = await prisma.notification.count({
      where: { entityType: 'Budget', entityId: a.allocations[0].budgetId, userId: manager.id },
    });
    expect(notif).toBe(1);
  });
});
