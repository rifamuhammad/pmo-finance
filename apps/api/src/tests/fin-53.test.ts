import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-53 Hapus dan tarik kembali pengajuan.
 * Pembuat bisa menarik pengajuan yang masih menunggu Manager Unit menjadi Draft,
 * dan menghapus pengajuan Draft atau Dikembalikan. Orang lain dan status lanjut ditolak.
 * Data dibuat sementara oleh tes lalu dihapus lagi.
 */
describe('FIN-53 Hapus dan tarik kembali pengajuan', () => {
  const tag = `H${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin53!${tag}`;
  const fiscalYear = 2088;
  const roleCode = `TEST_HAPUS_${tag}`;
  const email = (k: string) => `fin53.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const userId: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const budgetIds: string[] = [];
  const lines: string[] = [];
  let periodId = '';
  let seq = 0;

  async function mkCr(status: string) {
    const created = await prisma.costRequest.create({
      data: {
        docNumber: `PGJ-T53-${tag}-${++seq}`,
        businessUnitId: units[0].id,
        budgetId: budgetIds[0],
        title: `Pengajuan tes ${seq}`,
        status,
        totalAmount: new Prisma.Decimal(1_000_000),
        createdById: userId.a,
        createdByName: 'Tes a FIN-53',
        submittedAt: status === 'DRAFT' ? null : new Date(),
        items: {
          create: [{ budgetLineId: lines[0], name: 'Kertas A4', costType: 'VARIABLE', quantity: new Prisma.Decimal(1), unitPrice: new Prisma.Decimal(1_000_000), totalAmount: new Prisma.Decimal(1_000_000) }],
        },
      },
    });
    return created.id;
  }
  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const lastAudit = (id: string) => prisma.auditLog.findFirst({ where: { entityId: id }, orderBy: { createdAt: 'desc' } });

  beforeAll(async () => {
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    units.push({ id: ccs[0].businessUnitId, ccId: ccs[0].id });
    await prisma.role.create({
      data: { code: roleCode, name: roleCode, description: 'Role sementara tes FIN-53', permissions: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    });
    for (const k of ['a', 'b']) {
      const u = await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-53`, passwordHash: hashPassword(password), roleCode, businessUnitId: units[0].id, isDemoData: false },
      });
      userId[k] = u.id;
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      token[k] = res.body.data.token;
    }
    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-53)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
          status: 'CLOSED',
          isClosed: true,
        },
      })
    ).id;
    // Sumber dana sendiri supaya tidak berebut upsert dengan tes lain yang jalan paralel.
    const fund = await prisma.fundSource.create({ data: { code: `FS-T53-${tag}`, name: 'Dana tes FIN-53', type: 'BLOCK_GRANT' } });
    for (const u of [0]) {
      const b = await prisma.budget.create({
        data: {
          docNumber: `DRAUK-${fiscalYear}-${tag}-${u}`,
          title: `DRAUK tes FIN-53 ${u}`,
          businessUnitId: units[u].id,
          fiscalPeriodId: periodId,
          fundSourceId: fund.id,
          isDrauk: true,
          status: 'APPROVED',
          totalAllocated: new Prisma.Decimal(100_000_000),
          createdById: 'test',
          createdByName: 'Tes FIN-53',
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

  });

  afterAll(async () => {
    await prisma.costRequest.deleteMany({ where: { budgetId: { in: budgetIds } } });
    await prisma.budget.deleteMany({ where: { id: { in: budgetIds } } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.fundSource.deleteMany({ where: { code: `FS-T53-${tag}` } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin53.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: roleCode } });
  });

  it('1. pembuat menarik kembali pengajuan yang menunggu Manager Unit menjadi Draft', async () => {
    const id = await mkCr('DIAJUKAN');
    const detail = await request(app).get(`/api/v1/cost-requests/${id}`).set(as('a'));
    expect(detail.body.data.actions).toMatchObject({ canWithdraw: true, canDelete: false });

    const res = await request(app).post(`/api/v1/cost-requests/${id}/withdraw`).set(as('a')).send({});
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.actions).toMatchObject({ canWithdraw: false, canDelete: true, canSubmit: true });
    expect((await prisma.costRequest.findUniqueOrThrow({ where: { id } })).submittedAt).toBeNull();
    expect((await lastAudit(id))?.action).toBe('COST_REQUEST_WITHDRAWN');
  });

  it('2. orang lain tidak bisa menarik, dan pengajuan yang sudah disetujui tidak bisa ditarik', async () => {
    const id = await mkCr('DIAJUKAN');
    expect((await request(app).post(`/api/v1/cost-requests/${id}/withdraw`).set(as('b')).send({})).status).toBe(403);
    const approved = await mkCr('DISETUJUI_UNIT');
    expect((await request(app).post(`/api/v1/cost-requests/${approved}/withdraw`).set(as('a')).send({})).status).toBe(409);
  });

  it('3. pembuat menghapus Draft dan Dikembalikan, jejaknya ada di log audit', async () => {
    for (const status of ['DRAFT', 'DIKEMBALIKAN']) {
      const id = await mkCr(status);
      expect((await request(app).delete(`/api/v1/cost-requests/${id}`).set(as('b'))).status).toBe(403);
      const res = await request(app).delete(`/api/v1/cost-requests/${id}`).set(as('a'));
      expect(res.status).toBe(200);
      expect(await prisma.costRequest.findUnique({ where: { id } })).toBeNull();
      expect(await prisma.costRequestItem.count({ where: { costRequestId: id } })).toBe(0);
      const log = await lastAudit(id);
      expect(log?.action).toBe('COST_REQUEST_DELETED');
      expect(log?.summary).toContain('Rp 1.000.000');
    }
  });

  it('4. pengajuan yang sudah diajukan atau diproses tidak bisa dihapus', async () => {
    for (const status of ['DIAJUKAN', 'DISETUJUI_UNIT', 'MENUNGGU_GM', 'SELESAI', 'DITOLAK']) {
      const id = await mkCr(status);
      const res = await request(app).delete(`/api/v1/cost-requests/${id}`).set(as('a'));
      expect(res.status, status).toBe(409);
      expect(await prisma.costRequest.findUnique({ where: { id } })).not.toBeNull();
    }
  });
});
