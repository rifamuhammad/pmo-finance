import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { fundProblems, lineFunds, transitionCostRequest } from '../modules/costrequest/flow.js';

/**
 * FIN-52 Pengajuan khusus yang melebihi pagu pos.
 * Kekurangan pagu ditutup dengan menggeser sisa pagu dari pos lain di DRAUK yang sama.
 * Geseran dipesan selama diproses, dipindah ke pagu saat GM mengesahkan, dan dibalik kalau Bendahara mengembalikan.
 * Data dibuat sementara oleh tes lalu dihapus lagi.
 */
describe('FIN-52 Pengajuan khusus geser pos', () => {
  const tag = `K${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin52!${tag}`;
  const fiscalYear = 2087;
  const roleCode = `TEST_KHUSUS_${tag}`;
  const email = (k: string) => `fin52.${k}.${tag.toLowerCase()}@test.local`;
  let token = '';
  let staffId = '';
  let gmId = '';
  let unitId = '';
  let budgetId = '';
  let periodId = '';
  let bgId = '';
  let posA = '';
  let posB = '';
  let posC = '';
  const D = (n: number) => new Prisma.Decimal(n);
  const gm = () => ({ userId: gmId, fullName: 'GM Tes FIN-52', roleCode: 'GM_PMO', permissions: ['procurement:approve', 'procurement:finalize'], businessUnitId: null }) as any;
  const pagu = async (id: string) => Number((await prisma.budgetLine.findUniqueOrThrow({ where: { id } })).allocatedAmount);
  const sisa = async (ids: string[]) => {
    const m = await lineFunds(prisma, ids);
    return ids.map((id) => Number(m.get(id)!.available) / 100);
  };
  const body = (special?: unknown) => ({
    neededDate: '2026-12-31',
    budgetId,
    title: 'Konsumsi event wisuda',
    items: [{ budgetLineId: posA, name: 'Snack wisuda', costType: 'VARIABLE', quantity: 1, unitPrice: 1_500_000 }],
    ...(special ? { special } : {}),
  });

  beforeAll(async () => {
    const cc = await prisma.costCenter.findFirstOrThrow({ where: { isActive: true }, orderBy: { code: 'asc' } });
    unitId = cc.businessUnitId;
    await prisma.role.create({
      data: { code: roleCode, name: roleCode, description: 'Role sementara tes FIN-52', permissions: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    });
    staffId = (
      await prisma.user.create({ data: { email: email('staf'), fullName: 'Staf FIN-52', passwordHash: hashPassword(password), roleCode, businessUnitId: unitId, isDemoData: false } })
    ).id;
    gmId = (await prisma.user.create({ data: { email: email('gm'), fullName: 'GM FIN-52', passwordHash: hashPassword(password), roleCode: 'GM_PMO', isDemoData: false } })).id;
    token = (await request(app).post('/api/v1/auth/login').send({ email: email('staf'), password })).body.data.token;

    periodId = (
      await prisma.fiscalPeriod.create({
        data: { code: `FY-${fiscalYear}`, name: `Tahun Buku ${fiscalYear} (tes FIN-52)`, startDate: new Date(`${fiscalYear}-01-01`), endDate: new Date(`${fiscalYear}-12-31`), status: 'CLOSED', isClosed: true },
      })
    ).id;
    const fund = await prisma.fundSource.create({ data: { code: `FS-T52-${tag}`, name: 'Dana tes FIN-52', type: 'BLOCK_GRANT' } });
    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-${fiscalYear}-${tag}`,
        title: 'DRAUK tes FIN-52',
        businessUnitId: unitId,
        fiscalPeriodId: periodId,
        fundSourceId: fund.id,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: D(4_000_000),
        createdById: 'test',
        createdByName: 'Tes FIN-52',
        isDemoData: false,
        lines: {
          create: [
            ['A Konsumsi', 1_000_000],
            ['B Perjalanan', 2_000_000],
            ['C ATK', 1_000_000],
          ].map(([d, amt]) => ({ costCenterId: cc.id, accountCode: '520201010100', category: 'OPEX', description: String(d), allocatedAmount: D(Number(amt)) })),
        },
      },
      include: { lines: { orderBy: { description: 'asc' } } },
    });
    budgetId = b.id;
    [posA, posB, posC] = b.lines.map((l) => l.id);
    const bank = await prisma.bankAccount.findFirstOrThrow();
    bgId = (
      await prisma.blockGrant.create({
        data: { code: `BG-${tag}`, fiscalYear, stage: 'Triwulan 1', receivedDate: new Date(`${fiscalYear}-01-10`), amount: D(4_000_000), bankAccountId: bank.id, status: 'DISETUJUI', createdById: 'test', createdByName: 'Tes FIN-52' },
      })
    ).id;
    await prisma.budgetAllocation.create({
      data: { blockGrantId: bgId, budgetId, amount: D(4_000_000), proposedAmount: D(4_000_000), unitStatus: 'DITERIMA', createdById: 'test', createdByName: 'Tes' },
    });
  });

  afterAll(async () => {
    const ids = (await prisma.costRequest.findMany({ where: { budgetId }, select: { id: true } })).map((c) => c.id);
    await prisma.notification.deleteMany({ where: { entityType: 'CostRequest', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.costRequest.deleteMany({ where: { id: { in: ids } } });
    await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } });
    await prisma.blockGrant.deleteMany({ where: { id: bgId } });
    await prisma.budget.deleteMany({ where: { id: budgetId } });
    await prisma.fundSource.deleteMany({ where: { code: `FS-T52-${tag}` } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin52.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: roleCode } });
  });

  it('1. validasi: alasan wajib, pos tujuan harus dipakai item, pos sumber tidak boleh dipakai item', async () => {
    const post = (special: unknown) => request(app).post('/api/v1/cost-requests').set({ Authorization: `Bearer ${token}` }).send(body(special));
    expect((await post({ reason: 'event', shifts: [{ fromLineId: posB, toLineId: posA, amount: 500_000 }] })).status).toBe(400);
    expect((await post({ reason: 'Konsumsi wisuda semester ganjil', shifts: [{ fromLineId: posB, toLineId: posC, amount: 500_000 }] })).body.error?.code).toBe('SHIFT_TARGET');
    expect((await post({ reason: 'Konsumsi wisuda semester ganjil', shifts: [{ fromLineId: posA, toLineId: posA, amount: 500_000 }] })).body.error?.code).toBe('SHIFT_SAME_LINE');
  });

  it('2. geser pos menutup kekurangan, dipesan selama diproses, dipindah saat GM mengesahkan, dibalik saat dikembalikan', async () => {
    const plain = await request(app).post('/api/v1/cost-requests').set({ Authorization: `Bearer ${token}` }).send(body());
    const plainCr = await prisma.costRequest.findUniqueOrThrow({ where: { id: plain.body.data.id }, include: { items: true, shifts: true } });
    expect((await fundProblems(prisma, plainCr)).join(' ')).toContain('A Konsumsi');
    await prisma.costRequest.delete({ where: { id: plainCr.id } });

    const res = await request(app)
      .post('/api/v1/cost-requests')
      .set({ Authorization: `Bearer ${token}` })
      .send(body({ reason: 'Konsumsi wisuda semester ganjil', shifts: [{ fromLineId: posB, toLineId: posA, amount: 500_000 }] }));
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ isSpecial: true, specialReason: 'Konsumsi wisuda semester ganjil' });
    expect(res.body.data.shifts).toEqual([expect.objectContaining({ fromLine: 'B Perjalanan', toLine: 'A Konsumsi', amount: 500_000, appliedAt: null })]);
    const id = res.body.data.id;
    const load = () => prisma.costRequest.findUniqueOrThrow({ where: { id }, include: { items: true, shifts: true } });
    expect(await fundProblems(prisma, await load())).toEqual([]);

    // Draft belum memesan apa pun.
    expect(await sisa([posA, posB])).toEqual([1_000_000, 2_000_000]);
    // Selama diproses, item dan geseran sama-sama dipesan.
    await prisma.costRequest.update({ where: { id }, data: { status: 'MENUNGGU_GM' } });
    expect(await sisa([posA, posB])).toEqual([0, 1_500_000]);

    await transitionCostRequest({ user: gm(), id, action: 'gm_ratify' });
    expect([await pagu(posA), await pagu(posB)]).toEqual([1_500_000, 1_500_000]);
    expect((await load()).shifts[0].appliedAt).not.toBeNull();
    expect(await sisa([posA, posB])).toEqual([0, 1_500_000]);

    await transitionCostRequest({ user: gm(), id, action: 'bendahara_return', note: 'Vendor berubah, cek ulang harga' });
    expect([await pagu(posA), await pagu(posB)]).toEqual([1_000_000, 2_000_000]);
    expect((await load()).shifts[0].appliedAt).toBeNull();
    expect(await sisa([posA, posB])).toEqual([0, 1_500_000]);
  });

  it('3. pos sumber yang tidak cukup ditandai', async () => {
    const res = await request(app)
      .post('/api/v1/cost-requests')
      .set({ Authorization: `Bearer ${token}` })
      .send({ ...body({ reason: 'Konsumsi wisuda semester genap', shifts: [{ fromLineId: posC, toLineId: posA, amount: 1_600_000 }] }), items: [{ budgetLineId: posA, name: 'Snack', costType: 'VARIABLE', quantity: 1, unitPrice: 1_600_000 }] });
    expect(res.status).toBe(201);
    const cr = await prisma.costRequest.findUniqueOrThrow({ where: { id: res.body.data.id }, include: { items: true, shifts: true } });
    expect((await fundProblems(prisma, cr)).join(' ')).toContain('Pos sumber "C ATK"');
  });
});
