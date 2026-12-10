import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-50 Peringatan pengajuan serupa.
 * Pengajuan lain dari unit yang sama dalam 30 hari, dengan pos dan nama item yang sama atau nominal yang sama,
 * tampil sebagai peringatan. Draft, pengajuan ditolak, unit lain, dan yang lewat 30 hari tidak ikut.
 * Data dibuat sementara oleh tes lalu dihapus lagi.
 */
describe('FIN-50 Pengajuan serupa', () => {
  const tag = `S${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin50!${tag}`;
  const fiscalYear = 2089;
  const roleCode = `TEST_SERUPA_${tag}`;
  const email = (k: string) => `fin50.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const budgetIds: string[] = [];
  const lines: string[] = [];
  let periodId = '';
  const cr: Record<string, string> = {};
  let seq = 0;

  const DAY = 86_400_000;
  const base = new Date('2089-06-15T03:00:00.000Z');

  async function mkCr(key: string, opts: { unit?: number; status?: string; at?: Date; total: number; items: [number, string][] }) {
    const u = opts.unit ?? 0;
    const at = opts.at ?? base;
    const created = await prisma.costRequest.create({
      data: {
        docNumber: `PGJ-T50-${tag}-${++seq}`,
        businessUnitId: units[u].id,
        budgetId: budgetIds[u],
        title: `Pengajuan ${key}`,
        status: opts.status ?? 'DIAJUKAN',
        totalAmount: new Prisma.Decimal(opts.total),
        createdById: 'test',
        createdByName: 'Tes FIN-50',
        createdAt: at,
        submittedAt: opts.status === 'DRAFT' ? null : at,
        items: {
          create: opts.items.map(([lineIdx, name]) => ({
            budgetLineId: lines[lineIdx],
            name,
            costType: 'VARIABLE',
            quantity: new Prisma.Decimal(1),
            unitPrice: new Prisma.Decimal(opts.total / opts.items.length),
            totalAmount: new Prisma.Decimal(opts.total / opts.items.length),
          })),
        },
      },
    });
    cr[key] = created.id;
  }
  const serupa = (k: string, id: string) => request(app).get(`/api/v1/cost-requests/${id}/serupa`).set({ Authorization: `Bearer ${token[k]}` });

  beforeAll(async () => {
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const cc of ccs) {
      if (!units.some((u) => u.id === cc.businessUnitId)) units.push({ id: cc.businessUnitId, ccId: cc.id });
      if (units.length === 2) break;
    }
    await prisma.role.create({ data: { code: roleCode, name: roleCode, description: 'Role sementara tes FIN-50', permissions: ['costrequest:view'] } });
    for (const [k, u] of [['a', 0], ['b', 1]] as const) {
      await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-50`, passwordHash: hashPassword(password), roleCode, businessUnitId: units[u].id, isDemoData: false },
      });
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      token[k] = res.body.data.token;
    }
    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-50)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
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
    for (const u of [0, 1]) {
      const b = await prisma.budget.create({
        data: {
          docNumber: `DRAUK-${fiscalYear}-${tag}-${u}`,
          title: `DRAUK tes FIN-50 ${u}`,
          businessUnitId: units[u].id,
          fiscalPeriodId: periodId,
          fundSourceId: fund.id,
          isDrauk: true,
          status: 'APPROVED',
          totalAllocated: new Prisma.Decimal(100_000_000),
          createdById: 'test',
          createdByName: 'Tes FIN-50',
          isDemoData: false,
          lines: {
            create: ['Pos ATK', 'Pos Konsumsi'].map((d) => ({
              costCenterId: units[u].ccId,
              accountCode: '520201010100',
              category: 'OPEX',
              description: d,
              allocatedAmount: new Prisma.Decimal(50_000_000),
            })),
          },
        },
        include: { lines: { orderBy: { description: 'asc' } } },
      });
      budgetIds.push(b.id);
      if (u === 0) lines.push(...b.lines.map((l) => l.id)); // 0 = Pos ATK, 1 = Pos Konsumsi
    }

    await mkCr('utama', { total: 1_500_000, items: [[0, 'Kertas A4'], [1, 'Snack rapat']] });
    // Item sama, nama beda huruf besar dan spasi, 10 hari sebelumnya.
    await mkCr('itemSama', { at: new Date(base.getTime() - 10 * DAY), total: 700_000, items: [[0, '  kertas   a4 ']] });
    // Nominal sama, item beda.
    await mkCr('nominalSama', { status: 'MENUNGGU_GM', at: new Date(base.getTime() + 5 * DAY), total: 1_500_000, items: [[1, 'Spanduk']] });
    // Tidak dihitung.
    await mkCr('draft', { status: 'DRAFT', total: 1_500_000, items: [[0, 'Kertas A4']] });
    await mkCr('ditolak', { status: 'DITOLAK', total: 1_500_000, items: [[0, 'Kertas A4']] });
    await mkCr('lama', { at: new Date(base.getTime() - 45 * DAY), total: 1_500_000, items: [[0, 'Kertas A4']] });
    await mkCr('posLain', { total: 900_000, items: [[1, 'Kertas A4']] });
  });

  afterAll(async () => {
    await prisma.costRequest.deleteMany({ where: { budgetId: { in: budgetIds } } });
    await prisma.budget.deleteMany({ where: { id: { in: budgetIds } } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin50.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: roleCode } });
  });

  it('1. Menemukan item sama di pos sama dan nominal sama, dengan alasannya', async () => {
    const res = await serupa('a', cr.utama);
    expect(res.status).toBe(200);
    const byId = new Map(res.body.data.map((r: { id: string; reasons: string[] }) => [r.id, r.reasons]));
    expect([...byId.keys()].sort()).toEqual([cr.itemSama, cr.nominalSama].sort());
    expect((byId.get(cr.itemSama) as string[])[0]).toContain('Pos ATK');
    expect((byId.get(cr.nominalSama) as string[]).join(' ')).toContain('Nominal sama');
  });

  it('2. Draft, ditolak, lewat 30 hari, dan nama sama di pos lain tidak ikut', async () => {
    const ids = (await serupa('a', cr.utama)).body.data.map((r: { id: string }) => r.id);
    for (const k of ['draft', 'ditolak', 'lama', 'posLain']) expect(ids).not.toContain(cr[k]);
  });

  it('3. Berlaku dua arah: dari pengajuan lama, pengajuan sesudahnya ikut terdeteksi', async () => {
    const ids = (await serupa('a', cr.itemSama)).body.data.map((r: { id: string }) => r.id);
    expect(ids).toContain(cr.utama);
  });

  it('4. User unit lain tidak bisa membuka pengajuan unit ini', async () => {
    const res = await serupa('b', cr.utama);
    expect(res.status).toBe(403);
  });
});
