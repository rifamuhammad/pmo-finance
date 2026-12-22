import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { buildQueue } from '../modules/costrequest/antrean.js';

/**
 * FIN-55 penyelarasan fitur lama dengan alur Pengeluaran baru.
 * Antrean tugas berisi pekerjaan alur baru sesuai role, dan Staf Unit dibatasi ke unitnya di endpoint lama.
 * Data dibuat sementara oleh tes lalu dihapus lagi.
 */
describe('FIN-55 antrean tugas dan pembatasan unit', () => {
  const tag = `Q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin55!${tag}`;
  const roleCode = `TEST_STAF_${tag}`;
  const email = `fin55.staf.${tag.toLowerCase()}@test.local`;
  let unitA = '';
  let unitB = '';
  let budgetA = '';
  let budgetB = '';
  let lineId = '';
  let staffId = '';
  let token = '';
  const cr: Record<string, string> = {};

  type U = NonNullable<Express.Request['user']>;
  const user = (roleCodeX: string, permissions: string[], businessUnitId: string | null, userId = `u-${roleCodeX}`) =>
    ({ userId, email: 'x', fullName: roleCodeX, roleCode: roleCodeX, businessUnitId, permissions }) as U;
  const mine = async (u: U) => (await buildQueue(u)).filter((t) => t.docNumber.includes(tag)).map((t) => t.docNumber.split('-').pop());

  beforeAll(async () => {
    const units = await prisma.businessUnit.findMany({ orderBy: { code: 'asc' }, take: 2, include: { costCenters: { take: 1 } } });
    [unitA, unitB] = units.map((u) => u.id);
    const fiscal = await prisma.fiscalPeriod.findFirstOrThrow({ where: { code: 'FY-2026' } });
    const fund = await prisma.fundSource.create({ data: { code: `FS-T55-${tag}`, name: 'Dana tes FIN-55', type: 'BLOCK_GRANT' } });
    const mk = (unit: string, cc: string, k: string) =>
      prisma.budget.create({
        data: {
          docNumber: `DRAUK-T55-${tag}-${k}`,
          title: 'DRAUK tes FIN-55',
          businessUnitId: unit,
          fiscalPeriodId: fiscal.id,
          fundSourceId: fund.id,
          isDrauk: true,
          status: 'APPROVED',
          totalAllocated: new Prisma.Decimal(1_000_000),
          createdById: 'test',
          createdByName: 'Tes FIN-55',
          isDemoData: false,
          lines: { create: [{ costCenterId: cc, accountCode: '520201010100', category: 'OPEX', description: 'Pos tes', allocatedAmount: new Prisma.Decimal(1_000_000) }] },
        },
        include: { lines: true },
      });
    const a = await mk(unitA, units[0].costCenters[0].id, 'A');
    const b = await mk(unitB, units[1].costCenters[0].id, 'B');
    budgetA = a.id;
    budgetB = b.id;
    lineId = a.lines[0].id;

    await prisma.role.create({ data: { code: roleCode, name: roleCode, description: 'Tes FIN-55', permissions: ['budget:view', 'costrequest:view', 'costrequest:create', 'costrequest:submit'] } });
    staffId = (await prisma.user.create({ data: { email, fullName: 'Tes staf FIN-55', passwordHash: hashPassword(password), roleCode, businessUnitId: unitA, isDemoData: false } })).id;
    token = (await request(app).post('/api/v1/auth/login').send({ email, password })).body.data.token;

    const statuses: [string, string, string][] = [
      ['DIAJUKAN', unitA, 'aju'],
      ['DIAJUKAN', unitB, 'ajuB'],
      ['DIKEMBALIKAN', unitA, 'kembali'],
      ['DISETUJUI_UNIT', unitA, 'beli'],
      ['MENUNGGU_GM', unitA, 'gm'],
      ['MENUNGGU_BENDAHARA', unitA, 'bayar'],
      ['SELESAI', unitA, 'selesai'],
    ];
    for (const [status, unit, k] of statuses) {
      cr[k] = (
        await prisma.costRequest.create({
          data: {
            docNumber: `PGJ-T55-${tag}-${k}`,
            businessUnitId: unit,
            budgetId: unit === unitA ? budgetA : budgetB,
            title: `Tes ${k}`,
            status,
            totalAmount: new Prisma.Decimal(100_000),
            createdById: staffId,
            createdByName: 'Tes staf FIN-55',
            items: { create: [{ budgetLineId: lineId, name: 'Barang', costType: 'VARIABLE', quantity: new Prisma.Decimal(1), unitPrice: new Prisma.Decimal(100_000), totalAmount: new Prisma.Decimal(100_000) }] },
          },
        })
      ).id;
    }
  });

  afterAll(async () => {
    await prisma.costRequest.deleteMany({ where: { docNumber: { startsWith: `PGJ-T55-${tag}` } } });
    await prisma.budget.deleteMany({ where: { id: { in: [budgetA, budgetB] } } });
    await prisma.fundSource.deleteMany({ where: { code: `FS-T55-${tag}` } });
    await prisma.auditLog.deleteMany({ where: { actorId: staffId } });
    await prisma.user.deleteMany({ where: { id: staffId } });
    await prisma.role.deleteMany({ where: { code: roleCode } });
  });

  it('1. setiap role hanya mendapat tugas di tahapnya', async () => {
    expect((await mine(user('UNIT_MANAGER', ['costrequest:view', 'costrequest:approve'], unitA))).sort()).toEqual(['aju']);
    expect(await mine(user('PROCUREMENT', ['procurement:view', 'procurement:submit'], null))).toEqual(['beli']);
    expect(await mine(user('GM_PMO', ['procurement:approve'], null))).toEqual(['gm']);
    // Manager Keuangan memegang izin yang sama, tapi tahap GM dibatasi role GM PMO.
    expect(await mine(user('FINANCE_MANAGER', ['procurement:approve'], null))).toEqual([]);
    expect(await mine(user('BENDAHARA', ['procurement:finalize'], null))).toEqual(['bayar']);
  });

  it('2. Staf Unit mendapat pengajuan yang dikembalikan, dan pembuat tidak menyetujui pengajuannya sendiri', async () => {
    expect(await mine(user(roleCode, ['costrequest:view', 'costrequest:submit'], unitA, staffId))).toEqual(['kembali']);
    const self = user('UNIT_MANAGER', ['costrequest:view', 'costrequest:approve', 'costrequest:submit'], unitA, staffId);
    expect((await mine(self)).sort()).toEqual(['kembali']);
  });

  it('3. tautan tugas membuka halaman tahapnya dengan detail pengajuan', async () => {
    const t = (await buildQueue(user('BENDAHARA', ['procurement:finalize'], null))).find((x) => x.id === cr.bayar)!;
    expect(t.link).toBe(`/pengeluaran/pencatatan?buka=${cr.bayar}`);
  });

  it('4. Staf Unit hanya melihat anggaran unitnya di daftar anggaran lama', async () => {
    const res = await request(app).get('/api/v1/budgets').set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const rows = (res.body.data.items ?? res.body.data) as { businessUnitId: string; id: string }[];
    expect(rows.some((b) => b.id === budgetA)).toBe(true);
    expect(rows.every((b) => b.businessUnitId === unitA)).toBe(true);
  });

  it('5. ringkasan dan antrean bisa dibuka Staf Unit, ringkasan dibatasi unitnya', async () => {
    const auth = { Authorization: `Bearer ${token}` };
    const q = await request(app).get('/api/v1/pengeluaran/antrean').set(auth);
    expect(q.status).toBe(200);
    expect(q.body.data.tasks.map((t: { id: string }) => t.id)).toContain(cr.kembali);
    const r = await request(app).get('/api/v1/pengeluaran/ringkasan?year=2026').set(auth);
    expect(r.status).toBe(200);
    expect(r.body.data.scoped).toBe(true);
    expect(r.body.data.blockGrant).toBeNull();
    expect(r.body.data.drauk.units.every((u: { businessUnit: { id?: string; code: string } }) => u.businessUnit)).toBe(true);
    // Pengajuan dihitung menurut tahun DRAUK yang dibebani: enam pengajuan unit A ada di DRAUK FY-2026.
    const total = (r.body.data.pengajuan as { count: number }[]).reduce((s, g) => s + g.count, 0);
    expect(total).toBeGreaterThanOrEqual(6);
    expect(r.body.data.years).toContain(2026);
  });

  it('6. tanpa tahun, ringkasan membuka tahun yang punya data dan memberi daftar tahun', async () => {
    const r = await request(app).get('/api/v1/pengeluaran/ringkasan').set({ Authorization: `Bearer ${token}` });
    expect(r.status).toBe(200);
    expect(r.body.data.years).toContain(r.body.data.year);
    expect(r.body.data.years).toContain(2026);
  });
});
