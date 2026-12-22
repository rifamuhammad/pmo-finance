import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { releasedCentsForBudget } from '../modules/budget/blockGrantAllocation.js';
import { yearFromFileName } from '../modules/budget/drauk.js';

/**
 * FIN-24 Alokasi Budget Unit mengikuti DRAUK.
 * Tes membuat file DRAUK contoh (format Tabel Semula-Menjadi), role, user, rekening, block grant, dan tahun buku
 * sementara sendiri, lalu menghapusnya lagi. Angka di file contoh hanya untuk tes.
 */
describe('FIN-24 Alokasi Budget Unit sesuai DRAUK', () => {
  // Tag acak supaya tidak bentrok dengan tes lain yang berjalan paralel dan membersihkan user sejenis.
  const tag = `A${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin24!${tag}`;
  const fiscalYear = 2092;
  const roles = {
    bendahara: { code: `TEST_ALK_BENDAHARA_${tag}`, perms: ['budget:view', 'allocation:view', 'allocation:create', 'budget:approve'] },
    viewer: { code: `TEST_ALK_VIEWER_${tag}`, perms: ['budget:view', 'allocation:view'] },
    manager: { code: `TEST_ALK_MANAGER_${tag}`, perms: ['allocation:view'] },
  };
  const email = (k: string) => `fin24.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; code: string }[] = [];
  const grant: Record<string, string> = {};
  const drauk: Record<number, string> = {};
  let bankAccountId = '';
  let periodId = '';

  async function login(e: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email: e, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
  }
  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });

  /** File DRAUK contoh: unit 0 pagu 600.000 (2 pos), unit 1 pagu 400.000 (1 pos) dan 1 pos tanpa harga. */
  async function draukFile(rows: [string, string, number[], number | null][]) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Tabel anggaran');
    ws.getRow(2).values = [null, 'TABEL SEMULA - MENJADI'];
    ws.getRow(3).values = [null, null, null, null, null, null, null, null, null, null, 'SEMULA'];
    ws.getRow(4).values = [
      null, 'No.', 'IKPS', 'Kegiatan Unit', 'KODE STANDAR KEGIATAN', 'Standar Kegiatan', 'PMO', 'Sub Kegiatan Unit', 'FTE',
      'Detil', 'KELOMPOK PAGU', 'BAS/AKUN', 'COA', 'Nama COA', 'vol', 'sat', 'vol', 'sat', 'vol', 'sat', 'vol', 'sat', 'total',
      'HARGA SATUAN', 'JUMLAH BIAYA', 'JUMLAH PAGU SEMULA',
    ];
    rows.forEach(([unit, detil, vols, harga], i) => {
      ws.getRow(5 + i).values = [
        null, i + 1, 'IKPS tes', 'Kegiatan tes', '26.1.1.1.1', 'Pengembangan usaha', unit, 'Sub kegiatan tes', '192',
        detil, 'Layanan Dasar', '525112', '520201010100', 'Beban Barang Habis Pakai',
        vols[0], 'ORG', vols[1] ?? 1, 'KEG', 1, 'KL', 1, 'THN', null, harga, null, null,
      ];
    });
    return Buffer.from(await wb.xlsx.writeBuffer()).toString('base64');
  }
  let fileOk = '';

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

  const allocate = (k: string, blockGrantId: string, allocations: { budgetId: string; amount: number }[]) =>
    request(app).post('/api/v1/budgets/block-grant-allocation').set(as(k)).send({ blockGrantId, allocations });
  const summary = async (k: string, key: string) => {
    const res = await request(app).get('/api/v1/budgets/block-grant-allocation').set(as(k));
    expect(res.status).toBe(200);
    return res.body.data.find((g: any) => g.id === grant[key]);
  };

  beforeAll(async () => {
    for (const [k, r] of Object.entries(roles)) {
      if (k === 'manager') {
        await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-24', permissions: r.perms } });
        continue;
      }
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-24', permissions: r.perms } });
      await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-24`, passwordHash: hashPassword(password), roleCode: r.code, isDemoData: false },
      });
      token[k] = await login(email(k));
    }

    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, include: { businessUnit: true }, orderBy: { code: 'asc' } });
    for (const cc of ccs) {
      if (!units.some((u) => u.id === cc.businessUnitId)) units.push({ id: cc.businessUnitId, code: cc.businessUnit.code });
      if (units.length === 2) break;
    }
    expect(units.length).toBe(2);

    // Manager unit dengan izin allocation:view (FIN-37), terikat ke unit 1.
    await prisma.user.create({
      data: {
        email: email('manager'),
        fullName: 'Tes manager FIN-24',
        passwordHash: hashPassword(password),
        roleCode: roles.manager.code,
        businessUnitId: units[1].id,
        isDemoData: false,
      },
    });
    token.manager = await login(email('manager'));
    // Penerima notifikasi: user UNIT_MANAGER asli di unit 1.
    await prisma.user.create({
      data: {
        email: email('um'),
        fullName: 'Tes UNIT_MANAGER FIN-24',
        passwordHash: hashPassword(password),
        roleCode: 'UNIT_MANAGER',
        businessUnitId: units[1].id,
        isDemoData: false,
      },
    });

    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-24)`,
          startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
          endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
          // Bukan OPEN supaya accounting-engine tidak memilih periode ini untuk jurnal erp.test.ts yang berjalan paralel. isClosed tetap false karena DRAUK memeriksanya.
          status: 'LOCKED',
        },
      })
    ).id;
    bankAccountId = (
      await prisma.bankAccount.create({
        data: {
          domain: 'PENGELUARAN',
          code: `TST-${tag}-ALK`,
          bankName: 'Bank Tes FIN-24',
          accountNumberMasked: '000-****-0000',
          accountHolder: 'PMO Tes FIN-24',
          businessUnitId: units[0].id,
        },
      })
    ).id;

    fileOk = await draukFile([
      [units[0].code, 'Pos A1', [2], 200000],
      [units[0].code, 'Pos A2', [1], 200000],
      [units[1].code, 'Pos B1', [4], 100000],
      [units[1].code, 'Pos B2 tanpa harga', [3], null],
    ]);
    await makeGrant('A', '500000');
    await makeGrant('B', '800000');
    await makeGrant('C', '100000');
    await makeGrant('D', '300000', 'MENUNGGU_REKONSILIASI');
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { entityType: 'BlockGrant', entityId: { in: Object.values(grant) } } });
    const budgets = await prisma.budget.findMany({ where: { docNumber: { startsWith: `DRAUK-${fiscalYear}-` } }, select: { id: true } });
    const ids = budgets.map((b) => b.id);
    await prisma.notification.deleteMany({ where: { entityType: 'Budget', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.budgetAllocation.deleteMany({ where: { budgetId: { in: ids } } });
    await prisma.budget.deleteMany({ where: { id: { in: ids } } });
    await prisma.blockGrant.deleteMany({ where: { id: { in: Object.values(grant) } } });
    await prisma.bankAccount.deleteMany({ where: { id: bankAccountId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin24.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('1. Tanpa izin allocation:create tidak bisa mengimpor DRAUK', async () => {
    const res = await request(app).post('/api/v1/budgets/drauk/preview').set(as('viewer')).send({ fileBase64: fileOk, fiscalYear });
    expect(res.status).toBe(403);
  });

  it('2. Pratinjau membaca pagu per unit dan menandai pos tanpa harga', async () => {
    const res = await request(app).post('/api/v1/budgets/drauk/preview').set(as('bendahara')).send({ fileBase64: fileOk, fiscalYear });
    expect(res.status).toBe(200);
    expect(res.body.data.hasUnitColumn).toBe(true);
    expect(res.body.data.errorCount).toBe(0);
    const [u0, u1] = units.map((u) => res.body.data.units.find((x: any) => x.businessUnitId === u.id));
    expect(u0.pagu).toBe(600000);
    expect(u0.lineCount).toBe(2);
    expect(u1.pagu).toBe(400000);
    expect(u1.zeroPaguLines).toBe(1);
    // Rincian pos ikut dikirim supaya bisa dicek sebelum disimpan.
    expect(u0.lines).toHaveLength(2);
    expect(u0.lines[0]).toEqual(expect.objectContaining({ rowNumber: expect.any(Number), description: expect.any(String), accountCode: expect.any(String), pagu: expect.any(Number) }));
    expect(res.body.data.fileYear).toBeNull();
  });

  it('2b. Tahun di nama file dibaca untuk mengingatkan kalau beda dengan tahun yang dipilih', async () => {
    const res = await request(app)
      .post('/api/v1/budgets/drauk/preview')
      .set(as('bendahara'))
      .send({ fileBase64: fileOk, fiscalYear, fileName: 'Data RKATU PMO Tahun 2027 - data tes.xlsx' });
    expect(res.status).toBe(200);
    expect(res.body.data.fileYear).toBe(2027);
    expect(yearFromFileName('Data RKATU Unit Tahun 2026 11122026.xlsx')).toBe(2026);
    expect(yearFromFileName('DRAUK 2026 dan 2027.xlsx')).toBeNull();
    expect(yearFromFileName('drauk-tes.xlsx')).toBeNull();
  });

  it('3. Unit yang tidak dikenal ditolak di pratinjau', async () => {
    const bad = await draukFile([['UNIT ANTAH', 'Pos X', [1], 1000]]);
    const res = await request(app).post('/api/v1/budgets/drauk/preview').set(as('bendahara')).send({ fileBase64: bad, fiscalYear });
    expect(res.status).toBe(200);
    expect(res.body.data.errorCount).toBe(1);
    const imp = await request(app).post('/api/v1/budgets/drauk/import').set(as('bendahara')).send({ fileBase64: bad, fiscalYear });
    expect(imp.status).toBe(400);
  });

  it('4. Impor membuat satu dokumen DRAUK per unit', async () => {
    const res = await request(app)
      .post('/api/v1/budgets/drauk/import')
      .set(as('bendahara'))
      .send({ fileBase64: fileOk, fiscalYear, fileName: 'drauk-tes.xlsx' });
    expect(res.status).toBe(201);
    expect(res.body.data.documents).toHaveLength(2);
    for (const [i, u] of units.entries()) {
      const b = await prisma.budget.findFirstOrThrow({
        where: { docNumber: `DRAUK-${fiscalYear}-${u.code.replace(/^BU-/, '')}` },
        include: { lines: true },
      });
      expect(b.isDrauk).toBe(true);
      expect(b.status).toBe('APPROVED');
      drauk[i] = b.id;
    }
    const b0 = await prisma.budget.findUniqueOrThrow({ where: { id: drauk[0] }, include: { lines: true } });
    expect(b0.totalAllocated.toString()).toBe('600000');
    expect(b0.lines.map((l) => l.accountCode)).toEqual(['520201010100', '520201010100']);
  });

  it('5. Usulan pembagian mengikuti porsi pagu DRAUK', async () => {
    const a = await summary('bendahara', 'A');
    expect(a.drauk.available).toBe(true);
    expect(a.drauk.totalPagu).toBe(1000000);
    const [u0, u1] = [0, 1].map((i) => a.drauk.units.find((x: any) => x.budgetId === drauk[i]));
    expect(u0.share).toBe(60);
    expect(u0.proposed).toBe(300000);
    expect(u1.proposed).toBe(200000);
    expect(u0.allocated).toBeNull();
  });

  it('6. Block grant yang belum dikonfirmasi tidak bisa dibagi', async () => {
    const res = await allocate('bendahara', grant.D, [{ budgetId: drauk[0], amount: 1000 }]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('BLOCK_GRANT_NOT_CONFIRMED');
  });

  it('7. Total melebihi dana block grant ditolak', async () => {
    const res = await allocate('bendahara', grant.A, [
      { budgetId: drauk[0], amount: 350000 },
      { budgetId: drauk[1], amount: 200000 },
    ]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALLOCATION_EXCEEDS_BLOCK_GRANT');
  });

  it('8. Usulan DRAUK bisa disimpan dan dana habis terbagi', async () => {
    const res = await allocate('bendahara', grant.A, [
      { budgetId: drauk[0], amount: 300000 },
      { budgetId: drauk[1], amount: 200000 },
    ]);
    expect(res.status).toBe(201);
    const a = await summary('bendahara', 'A');
    expect(a.allocated).toBe(500000);
    expect(a.remaining).toBe(0);
  });

  it('9. Unit tidak bisa menerima melebihi pagu DRAUK setahun', async () => {
    const b = await summary('bendahara', 'B');
    const u0 = b.drauk.units.find((x: any) => x.budgetId === drauk[0]);
    expect(u0.room).toBe(300000);
    expect(u0.proposed).toBe(300000);
    const res = await allocate('bendahara', grant.B, [{ budgetId: drauk[0], amount: 350000 }]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALLOCATION_EXCEEDS_DRAUK');
  });

  it('10. Dua penyimpanan bersamaan tidak bisa melewati dana', async () => {
    const [r1, r2] = await Promise.all([
      allocate('bendahara', grant.C, [{ budgetId: drauk[0], amount: 100000 }]),
      allocate('bendahara', grant.C, [{ budgetId: drauk[1], amount: 100000 }]),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
  });

  it('11. Alokasi tidak bisa dikurangi di bawah yang sudah terpakai', async () => {
    await prisma.budget.update({ where: { id: drauk[1] }, data: { totalCommitted: new Prisma.Decimal('150000') } });
    const c = await summary('bendahara', 'C');
    const cOnU1 = c.drauk.units.find((x: any) => x.budgetId === drauk[1]).allocated ?? 0;
    const res = await allocate('bendahara', grant.A, [{ budgetId: drauk[1], amount: Math.max(0, 140000 - cOnU1) }]);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ALLOCATION_BELOW_USED');
    await prisma.budget.update({ where: { id: drauk[1] }, data: { totalCommitted: new Prisma.Decimal('0') } });
  });

  it('12. DRAUK yang sudah dipakai tidak bisa diimpor ulang, dan pagunya tidak bisa direvisi di bawah dana diterima', async () => {
    const imp = await request(app).post('/api/v1/budgets/drauk/import').set(as('bendahara')).send({ fileBase64: fileOk, fiscalYear });
    expect(imp.status).toBe(409);
    expect(imp.body.error.code).toBe('DRAUK_IN_USE');

    const b0 = await prisma.budget.findUniqueOrThrow({ where: { id: drauk[0] }, include: { lines: { orderBy: { description: 'asc' } } } });
    const rev = await request(app)
      .post(`/api/v1/budgets/${drauk[0]}/revise`)
      .set(as('bendahara'))
      .send({ reason: 'Tes revisi FIN-24', lineUpdates: [{ lineId: b0.lines[0].id, newAllocatedAmount: 50000 }] });
    expect(rev.status).toBe(409);
    expect(rev.body.error.code).toBe('REVISION_BELOW_RELEASED');
  });

  it('13. Manager Unit hanya melihat bagian unitnya', async () => {
    const a = await summary('manager', 'A');
    expect(a.amount).toBeNull();
    expect(a.drauk.totalPagu).toBeNull();
    expect(a.drauk.units).toHaveLength(1);
    expect(a.drauk.units[0].budgetId).toBe(drauk[1]);
    expect(a.drauk.units[0].allocated).toBe(200000);
    const manager = await prisma.user.findUniqueOrThrow({ where: { email: email('um') } });
    const notif = await prisma.notification.count({ where: { entityType: 'Budget', entityId: drauk[1], userId: manager.id } });
    expect(notif).toBeGreaterThan(0);
  });
  describe('Manager Unit mengecek alokasi', () => {
    const unitRow = async (k: string, key: string, budgetId: string) =>
      (await summary(k, key)).drauk.units.find((x: any) => x.budgetId === budgetId);
    const decide = (k: string, allocationId: string, kind: 'accept' | 'return', note?: string) =>
      request(app).post(`/api/v1/budgets/block-grant-allocation/${allocationId}/${kind}`).set(as(k)).send(note ? { note } : {});

    it('14. Alokasi yang belum diterima Manager Unit belum bisa dipakai untuk pengajuan', async () => {
      const row = await unitRow('manager', 'A', drauk[1]);
      expect(row.unitStatus).toBe('MENUNGGU');
      expect(row.canDecide).toBe(true);
      expect(await releasedCentsForBudget(prisma, drauk[1])).toBe(0n);
      expect(await releasedCentsForBudget(prisma, drauk[1], { includeUnchecked: true })).toBeGreaterThan(0n);
    });

    it('15. Hanya Manager Unit dari unit itu yang bisa mengecek', async () => {
      const own = await unitRow('bendahara', 'A', drauk[1]);
      const other = await unitRow('bendahara', 'A', drauk[0]);
      expect((await decide('bendahara', own.allocationId, 'accept')).status).toBe(403);
      expect((await decide('manager', other.allocationId, 'accept')).status).toBe(403);
    });

    it('16. Dikembalikan wajib dengan catatan, Bendahara dapat notifikasi, lalu disimpan ulang jadi menunggu lagi', async () => {
      const row = await unitRow('manager', 'A', drauk[1]);
      const noNote = await decide('manager', row.allocationId, 'return');
      expect(noNote.status).toBe(400);
      expect(noNote.body.error.code).toBe('NOTE_REQUIRED');
      const ret = await decide('manager', row.allocationId, 'return', 'Nominal belum sesuai rapat unit');
      expect(ret.status).toBe(200);
      expect(ret.body.data.unitStatus).toBe('DIKEMBALIKAN');
      expect(await prisma.notification.count({ where: { entityType: 'BlockGrant', entityId: grant.A, roleCode: 'BENDAHARA' } })).toBe(1);
      const a = await summary('bendahara', 'A');
      expect(a.returnedCount).toBe(1);

      const again = await allocate('bendahara', grant.A, [{ budgetId: drauk[1], amount: row.allocated }]);
      expect(again.status).toBe(201);
      expect((await unitRow('manager', 'A', drauk[1])).unitStatus).toBe('MENUNGGU');
    });

    it('17. Diterima: dana langsung bisa dipakai unit', async () => {
      const row = await unitRow('manager', 'A', drauk[1]);
      const ok = await decide('manager', row.allocationId, 'accept');
      expect(ok.status).toBe(200);
      expect(ok.body.data.unitStatus).toBe('DITERIMA');
      expect(await releasedCentsForBudget(prisma, drauk[1])).toBe(BigInt(row.allocated) * 100n);
      expect((await decide('manager', row.allocationId, 'accept')).status).toBe(409);
    });
  });
});
