import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { buildDraukTemplate } from '../modules/budget/draukTemplate.js';
import { quarterOfStage } from '../modules/budget/blockGrantAllocation.js';

/**
 * FIN-24: usulan pembagian dana block grant mengikuti Prognosis TW di RKATU, bukan porsi pagu setahun.
 * DRAUK diimpor dari template RKATU KAK, lalu block grant per triwulan dibuat langsung berstatus DISETUJUI.
 */
describe('FIN-24 Alokasi mengikuti Prognosis TW RKATU', () => {
  const tag = `A${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin24Al!${tag}`;
  const fiscalYear = 2087;
  const roleCode = `TEST_ALOK_BENDAHARA_${tag}`;
  const email = `fin24alok.${tag.toLowerCase()}@test.local`;
  let token = '';
  let userId = '';
  let periodId = '';
  const bgIds: string[] = [];
  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function newBlockGrant(stage: string, amount: number) {
    const bank = await prisma.bankAccount.findFirstOrThrow({ where: { isActive: true } });
    const bg = await prisma.blockGrant.create({
      data: {
        code: `BG-${tag}-${bgIds.length + 1}`,
        fiscalYear,
        stage,
        receivedDate: new Date(`${fiscalYear}-01-15T00:00:00.000Z`),
        amount,
        bankAccountId: bank.id,
        status: 'DISETUJUI',
        createdById: userId,
        createdByName: 'Tes alokasi',
      },
    });
    bgIds.push(bg.id);
    return bg.id;
  }
  async function summary(id: string) {
    const res = await request(app).get('/api/v1/budgets/block-grant-allocation').set(auth());
    expect(res.status).toBe(200);
    const g = res.body.data.find((x: { id: string }) => x.id === id);
    const by = Object.fromEntries(g.drauk.units.map((u: { businessUnit: { code: string } }) => [u.businessUnit.code, u]));
    return { g, by };
  }

  beforeAll(async () => {
    await prisma.role.create({
      data: { code: roleCode, name: roleCode, description: 'Role sementara tes alokasi prognosis', permissions: ['budget:view', 'allocation:view', 'allocation:create'] },
    });
    userId = (
      await prisma.user.create({ data: { email, fullName: 'Tes Alokasi Prognosis', passwordHash: hashPassword(password), roleCode, isDemoData: false } })
    ).id;
    token = (await request(app).post('/api/v1/auth/login').send({ email, password })).body.data.token;
    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes alokasi prognosis)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
          status: 'LOCKED',
        },
      })
    ).id;

    // DRAUK dua unit dari template RKATU KAK. IT Solution: TW I 218.941.749 seperti RKATU PMO 2027.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildDraukTemplate(fiscalYear, [{ code: 'BU-ITS', name: 'ITS' }, { code: 'BU-TCI', name: 'TCI' }])) as any);
    const ws = wb.getWorksheet('DRAUK')!;
    const rows: (string | number)[][] = [
      ['26.1.1.1.1', 'PMO UTama IT Solution', 'Proyek Implementasi Promise', '520901070100', '', 80_000_000, 160_000_000, 240_000_000, 80_000_000, 0],
      ['26.1.1.1.1', 'PMO UTama IT Solution', 'Lisensi Software & Tools', '520901050100', '', 6_596_583, 58_941_749, 0, 0, 0],
      ['26.1.1.1.1', 'PMO UTama TCI', 'Pelatihan Pekerti', '520901050100', '', 19_975_000, 100_000_000, 300_000_000, 0, 0],
    ];
    rows.forEach((r, i) => r.forEach((v, c) => c !== 4 && (ws.getCell(i + 2, c + 1).value = v)));
    const fileBase64 = Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
    const im = await request(app).post('/api/v1/budgets/drauk/import').set(auth()).send({ fileBase64, fiscalYear, fileName: 'RKATU tes.xlsx' });
    expect(im.status).toBe(201);
  });

  afterAll(async () => {
    const budgets = await prisma.budget.findMany({ where: { docNumber: { startsWith: `DRAUK-${fiscalYear}-` } }, select: { id: true } });
    const ids = budgets.map((b) => b.id);
    await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: { in: bgIds } } });
    await prisma.notification.deleteMany({ where: { OR: [{ entityId: { in: [...ids, ...bgIds] } }] } }).catch(() => undefined);
    await prisma.auditLog.deleteMany({ where: { entityId: { in: [...ids, ...bgIds] } } });
    await prisma.blockGrant.deleteMany({ where: { id: { in: bgIds } } });
    await prisma.budget.deleteMany({ where: { id: { in: ids } } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email } });
    await prisma.role.deleteMany({ where: { code: roleCode } });
  });

  it('1. Triwulan dibaca dari nama tahap block grant', () => {
    expect(quarterOfStage('Triwulan 1')).toBe(1);
    expect(quarterOfStage('TW II')).toBe(2);
    expect(quarterOfStage('triwulan-3')).toBe(3);
    expect(quarterOfStage('Q4')).toBe(4);
    expect(quarterOfStage('Tambahan')).toBeNull();
  });

  it('2. Dana cukup: tiap unit diusulkan persis sebesar Prognosis TW I-nya', async () => {
    const id = await newBlockGrant('Triwulan 1', 400_000_000);
    const { g, by } = await summary(id);
    expect(g).toMatchObject({ quarter: 1, basis: 'PROGNOSIS_TW', totalTarget: 318_941_749 });
    expect(by['BU-ITS']).toMatchObject({ prognosisTw: 218_941_749, proposed: 218_941_749 });
    expect(by['BU-TCI']).toMatchObject({ prognosisTw: 100_000_000, proposed: 100_000_000 });
    // Sisa dana di atas total prognosis tidak dibagi otomatis.
  });

  it('3. Dana kurang: dibagi sebanding Prognosis TW, total tetap sama dengan dana', async () => {
    const id = await newBlockGrant('Triwulan 1', 159_470_874);
    const { by } = await summary(id);
    expect(by['BU-ITS'].proposed + by['BU-TCI'].proposed).toBe(159_470_874);
    expect(Math.abs(by['BU-ITS'].proposed - 109_470_874)).toBeLessThanOrEqual(1);
    // Data tes ini dipakai lagi di tes 4 sebagai dana TW I yang kurang, jadi blok grant tes 2 dihapus.
    await prisma.blockGrant.delete({ where: { id: bgIds[0] } });
  });

  it('4. Triwulan berikutnya menambahkan kekurangan triwulan sebelumnya', async () => {
    const tw1 = bgIds[1];
    const before = await summary(tw1);
    const save = await request(app)
      .post('/api/v1/budgets/block-grant-allocation')
      .set(auth())
      .send({
        blockGrantId: tw1,
        allocations: Object.values(before.by).map((u: any) => ({ budgetId: u.budgetId, amount: u.proposed })),
      });
    expect(save.status).toBe(201);
    const itsTw1 = before.by['BU-ITS'].proposed;

    const tw2 = await newBlockGrant('Triwulan 2', 2_000_000_000);
    const { g, by } = await summary(tw2);
    expect(g.quarter).toBe(2);
    expect(by['BU-ITS'].prognosisTw).toBe(240_000_000);
    // Target ITS = TW I + TW II - yang sudah diterima di TW I.
    expect(by['BU-ITS'].target).toBe(218_941_749 + 240_000_000 - itsTw1);
    expect(by['BU-ITS'].proposed).toBe(by['BU-ITS'].target);
  });

  it('5. Block grant Tambahan memakai porsi pagu setahun', async () => {
    const id = await newBlockGrant('Tambahan', 100_000_000);
    const { g, by } = await summary(id);
    expect(g).toMatchObject({ quarter: null, basis: 'PAGU', totalTarget: null });
    expect(by['BU-ITS'].prognosisTw).toBeNull();
    expect(by['BU-ITS'].proposed + by['BU-TCI'].proposed).toBe(100_000_000);
  });
});
