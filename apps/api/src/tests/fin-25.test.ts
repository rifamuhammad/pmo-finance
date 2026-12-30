import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { transitionCostRequest, type CrAction } from '../modules/costrequest/flow.js';

/**
 * FIN-25 Pengajuan Cost.
 * Staff Unit mengajukan dari pos DRAUK unitnya, Manager Unit menyetujui, mengembalikan, atau menolak.
 * Batas dana: dana block grant yang sudah diterima unit (FIN-24) dan sisa pagu tiap pos.
 * Data dibuat sementara oleh tes lalu dihapus lagi. Angka hanya untuk tes.
 */
describe('FIN-25 Pengajuan Cost', () => {
  // Tag acak supaya tidak bentrok dengan tes lain yang berjalan paralel dan membersihkan user sejenis.
  const tag = `P${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin25!${tag}`;
  const fiscalYear = 2093;
  const roles = {
    staff: { code: `TEST_PGJ_STAFF_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    manager: { code: `TEST_PGJ_MANAGER_${tag}`, perms: ['costrequest:view', 'costrequest:approve'] },
  };
  const email = (k: string) => `fin25.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  let budgetId = '';
  let otherBudgetId = '';
  const line: Record<string, string> = {};
  let bankAccountId = '';
  let periodId = '';
  let bgId = '';
  const cr: Record<string, string> = {};

  async function login(e: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email: e, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
  }
  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const api = {
    create: (k: string, body: object) => request(app).post('/api/v1/cost-requests').set(as(k)).send({ neededDate: '2026-12-31', ...body }),
    put: (k: string, id: string, body: object) => request(app).put(`/api/v1/cost-requests/${id}`).set(as(k)).send({ neededDate: '2026-12-31', ...body }),
    act: (k: string, id: string, action: string, body: object = {}) =>
      request(app).post(`/api/v1/cost-requests/${id}/${action}`).set(as(k)).send(body),
  };
  const item = (lineKey: string, quantity: number, unitPrice: number, costType = 'VARIABLE') => ({
    budgetLineId: line[lineKey],
    name: `Item ${lineKey}`,
    costType,
    quantity,
    unit: 'PKT',
    unitPrice,
  });

  beforeAll(async () => {
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const cc of ccs) {
      if (!units.some((u) => u.id === cc.businessUnitId)) units.push({ id: cc.businessUnitId, ccId: cc.id });
      if (units.length === 2) break;
    }
    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-25', permissions: r.perms } });
    }
    const people: [string, string, number][] = [
      ['staff', roles.staff.code, 0],
      ['staffB', roles.staff.code, 1],
      ['manager', roles.manager.code, 0],
      ['managerB', roles.manager.code, 1],
      ['unitStaff', 'STAFF_UNIT', 0],
      ['um', 'UNIT_MANAGER', 0],
    ];
    for (const [k, role, u] of people) {
      await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-25`, passwordHash: hashPassword(password), roleCode: role, businessUnitId: units[u].id, isDemoData: false },
      });
      token[k] = await login(email(k));
    }

    periodId = (
      await prisma.fiscalPeriod.create({
        data: {
          code: `FY-${fiscalYear}`,
          name: `Tahun Buku ${fiscalYear} (tes FIN-25)`,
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
    const mkDrauk = (u: number, suffix: string, lines: [string, string][]) =>
      prisma.budget.create({
        data: {
          docNumber: `DRAUK-${fiscalYear}-${tag}-${suffix}`,
          title: `DRAUK tes ${suffix}`,
          businessUnitId: units[u].id,
          fiscalPeriodId: periodId,
          fundSourceId: fund.id,
          isDrauk: true,
          status: 'APPROVED',
          totalAllocated: new Prisma.Decimal(lines.reduce((s, [, a]) => s + Number(a), 0)),
          createdById: 'test',
          createdByName: 'Tes FIN-25',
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
    const b = await mkDrauk(0, 'A', [
      ['Pos L1', '1000000'],
      ['Pos L2', '300000'],
    ]);
    budgetId = b.id;
    line.L1 = b.lines.find((l) => l.description === 'Pos L1')!.id;
    line.L2 = b.lines.find((l) => l.description === 'Pos L2')!.id;
    const other = await mkDrauk(1, 'B', [['Pos B1', '500000']]);
    otherBudgetId = other.id;
    line.B1 = other.lines[0].id;

    bankAccountId = (
      await prisma.bankAccount.create({
        data: { domain: 'PENGELUARAN', code: `TST-${tag}-PGJ`, bankName: 'Bank Tes FIN-25', accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes FIN-25', businessUnitId: units[0].id },
      })
    ).id;
    bgId = (
      await prisma.blockGrant.create({
        data: {
          code: `BG-${tag}-PGJ`,
          fiscalYear,
          stage: 'Triwulan 1',
          receivedDate: new Date('2093-01-10T00:00:00.000Z'),
          amount: new Prisma.Decimal('800000'),
          bankAccountId,
          status: 'DISETUJUI',
          createdById: 'test',
          createdByName: 'Tes FIN-25',
        },
      })
    ).id;
    // Unit A sudah menerima Rp 800.000 dari block grant triwulan 1, dan Manager Unit sudah menerimanya (FIN-24).
    await prisma.budgetAllocation.create({
      data: { blockGrantId: bgId, budgetId, amount: new Prisma.Decimal('800000'), proposedAmount: new Prisma.Decimal('800000'), unitStatus: 'DITERIMA', createdById: 'test', createdByName: 'Tes' },
    });
  });

  afterAll(async () => {
    const crs = await prisma.costRequest.findMany({ where: { budgetId: { in: [budgetId, otherBudgetId] } }, select: { id: true } });
    const ids = crs.map((c) => c.id);
    await prisma.notification.deleteMany({ where: { entityType: 'CostRequest', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.costRequest.deleteMany({ where: { id: { in: ids } } });
    await prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } });
    await prisma.blockGrant.deleteMany({ where: { id: bgId } });
    await prisma.budget.deleteMany({ where: { id: { in: [budgetId, otherBudgetId] } } });
    await prisma.bankAccount.deleteMany({ where: { id: bankAccountId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin25.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
  });

  it('ringkasan staf dan manajer memakai pagu serta dana belanja yang sama, hanya untuk unitnya', async () => {
    for (const actor of ['unitStaff', 'um', 'staff']) {
      const summary = await request(app).get('/api/v1/pengeluaran/ringkasan').query({ year: fiscalYear }).set(as(actor));
      expect(summary.status).toBe(200);
      const { drauk, blockGrant } = summary.body.data;
      expect(blockGrant).toBeNull();
      expect(drauk.units.map((u: { budgetId: string }) => u.budgetId)).toEqual([budgetId]);
      expect(drauk.totals).toMatchObject({ pagu: 1300000, received: 800000, availableFunds: 800000 });
      const opts = await request(app).get('/api/v1/cost-requests/options').set(as(actor));
      const selected = opts.body.data.drauks.find((d: { budgetId: string }) => d.budgetId === budgetId);
      expect(selected.pagu).toBe(drauk.totals.pagu);
      expect(selected.funds.available).toBe(drauk.totals.availableFunds);
      const home = await request(app).get('/api/v1/pengeluaran/ringkasan').set(as(actor));
      expect(opts.body.data.defaultYear).toBe(home.body.data.year);
    }
    const other = await request(app).get('/api/v1/pengeluaran/ringkasan').query({ year: fiscalYear }).set(as('staffB'));
    expect(other.body.data.drauk.totals).toMatchObject({ pagu: 500000, received: 0, availableFunds: 0 });
  });

  it('1. Staff unit lain tidak bisa mengajukan dari DRAUK unit ini', async () => {
    const res = await api.create('staffB', { budgetId, title: 'Pengajuan lintas unit', items: [item('L1', 1, 1000)] });
    expect(res.status).toBe(403);
  });

  it('2. Pos dari DRAUK lain ditolak', async () => {
    const res = await api.create('staff', { budgetId, title: 'Pos salah', items: [{ ...item('L1', 1, 1000), budgetLineId: line.B1 }] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('LINE_NOT_IN_DRAUK');
  });

  it('3. Staff membuat draft, total dihitung server', async () => {
    const res = await api.create('staff', {
      budgetId,
      title: 'Kebutuhan operasional Januari',
      items: [item('L1', 2, 150000, 'FIXED'), item('L2', 1, 100000)],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.totalAmount).toBe(400000);
    expect(res.body.data.docNumber).toMatch(/^PGJ-\d{4}-\d{4}$/);
    expect(res.body.data.actions.canSubmit).toBe(true);
    cr.main = res.body.data.id;
  });

  it('4. Diajukan ke Manager Unit, Manager Unit dapat notifikasi', async () => {
    const res = await api.act('staff', cr.main, 'submit');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DIAJUKAN');
    expect(res.body.data.overBudgetAtSubmit).toBe(false);
    const um = await prisma.user.findUniqueOrThrow({ where: { email: email('um') } });
    expect(await prisma.notification.count({ where: { entityId: cr.main, userId: um.id, category: 'APPROVAL_REQUIRED' } })).toBe(1);
  });

  it('5. Staff tidak bisa menyetujui, Manager unit lain juga tidak', async () => {
    expect((await api.act('staff', cr.main, 'approve')).status).toBe(403);
    expect((await api.act('managerB', cr.main, 'approve')).status).toBe(403);
  });

  it('6. Dikembalikan wajib dengan catatan, lalu direvisi dan diajukan ulang', async () => {
    expect((await api.act('manager', cr.main, 'return', { note: '' })).status).toBe(400);
    const ret = await api.act('manager', cr.main, 'return', { note: 'Harga L1 terlalu tinggi' });
    expect(ret.status).toBe(200);
    expect(ret.body.data.status).toBe('DIKEMBALIKAN');
    expect(ret.body.data.returnNote).toBe('Harga L1 terlalu tinggi');

    const upd = await api.put('staff', cr.main, {
      budgetId,
      title: 'Kebutuhan operasional Januari',
      items: [item('L1', 2, 120000, 'FIXED'), item('L2', 1, 100000)],
    });
    expect(upd.status).toBe(200);
    expect(upd.body.data.totalAmount).toBe(340000);
    const sub = await api.act('staff', cr.main, 'submit');
    expect(sub.body.data.status).toBe('DIAJUKAN');
    expect(await prisma.auditLog.count({ where: { entityId: cr.main, action: 'COST_REQUEST_RESUBMITTED' } })).toBe(1);
  });

  it('7. Disetujui Manager Unit, Purchasing dapat notifikasi, dana unit terpesan', async () => {
    const res = await api.act('manager', cr.main, 'approve');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DISETUJUI_UNIT');
    expect(await prisma.notification.count({ where: { entityId: cr.main, roleCode: 'PROCUREMENT' } })).toBe(1);
    expect((await api.put('staff', cr.main, { budgetId, title: 'Ubah setelah disetujui', items: [item('L1', 1, 1)] })).status).toBe(409);

    const opt = await request(app).get('/api/v1/cost-requests/options').set(as('staff'));
    const d = opt.body.data.drauks.find((x: any) => x.budgetId === budgetId);
    expect(d.funds.released).toBe(800000);
    expect(d.funds.reserved).toBe(340000);
    expect(d.funds.available).toBe(460000);
    const summary = await request(app).get('/api/v1/pengeluaran/ringkasan').query({ year: fiscalYear }).set(as('unitStaff'));
    expect(summary.body.data.drauk.totals).toMatchObject({ pagu: 1300000, reserved: 340000, availableFunds: 460000 });
    expect(d.lines.find((l: any) => l.id === line.L2).available).toBe(200000);
  });

  it('8. Melebihi dana unit: boleh diajukan dengan tanda, tapi tidak bisa disetujui', async () => {
    const c = await api.create('staff', { budgetId, title: 'Pengadaan besar', items: [item('L1', 1, 500000)] });
    cr.over = c.body.data.id;
    const sub = await api.act('staff', cr.over, 'submit');
    expect(sub.status).toBe(200);
    expect(sub.body.data.overBudgetAtSubmit).toBe(true);
    const app1 = await api.act('manager', cr.over, 'approve');
    expect(app1.status).toBe(409);
    expect(app1.body.error.code).toBe('COST_REQUEST_EXCEEDS_FUNDS');
    expect(app1.body.error.message).toContain('Rp 460.000');
  });

  it('9. Melebihi sisa pagu satu pos juga tidak bisa disetujui', async () => {
    const c = await api.create('staff', { budgetId, title: 'Pos L2 penuh', items: [item('L2', 3, 100000)] });
    cr.line = c.body.data.id;
    await api.act('staff', cr.line, 'submit');
    const res = await api.act('manager', cr.line, 'approve');
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('Pos L2');
  });

  it('10. Ditolak wajib dengan alasan dan tidak bisa diajukan ulang', async () => {
    expect((await api.act('manager', cr.over, 'reject', {})).status).toBe(400);
    const rej = await api.act('manager', cr.over, 'reject', { note: 'Belum masuk prioritas triwulan ini' });
    expect(rej.status).toBe(200);
    expect(rej.body.data.status).toBe('DITOLAK');
    expect((await api.act('staff', cr.over, 'submit')).status).toBe(409);
  });

  it('11. Pengajuan bisa disalin untuk fixed cost bulan berikutnya', async () => {
    const res = await api.act('staff', cr.main, 'duplicate');
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.totalAmount).toBe(340000);
    expect(res.body.data.items).toHaveLength(2);
    cr.copy = res.body.data.id;
  });

  it('12. Manager unit lain tidak melihat pengajuan unit ini', async () => {
    const res = await request(app).get('/api/v1/cost-requests').set(as('managerB'));
    expect(res.status).toBe(200);
    expect(res.body.data.some((x: any) => Object.values(cr).includes(x.id))).toBe(false);
    expect((await request(app).get(`/api/v1/cost-requests/${cr.main}`).set(as('managerB'))).status).toBe(403);
  });
  describe('Alur lanjutan: Purchasing, Cost Control, Manager Keuangan, GM PMO, Bendahara', () => {
    // Tahap ini dipasang di FIN-26 dan FIN-27. Di sini mesinnya diuji langsung.
    const actor = (key: string, permissions: string[], userId = `test-${key}-${tag}`, roleCode = `TEST_${key.toUpperCase()}`) => ({
      userId,
      email: `${key}@test.local`,
      fullName: `Tes ${key}`,
      roleCode,
      businessUnitId: null,
      permissions,
    });
    const pur = actor('purchasing', ['procurement:submit']);
    const cc = actor('cc', ['procurement:control']);
    // Tahap Manager Keuangan dan GM PMO dibatasi role (FIN-26).
    const fm = actor('fm', ['procurement:approve'], undefined, 'FINANCE_MANAGER');
    const gm = actor('gm', ['procurement:approve'], undefined, 'GM_PMO');
    const bdh = actor('bendahara', ['procurement:finalize']);
    const move = (user: ReturnType<typeof actor>, action: CrAction, note?: string, ref?: string) =>
      transitionCostRequest({ user: user as any, id: cr.main, action, note, ref });
    const budgetNumbers = async () => {
      const b = await prisma.budget.findUniqueOrThrow({ where: { id: budgetId } });
      const l1 = await prisma.budgetLine.findUniqueOrThrow({ where: { id: line.L1 } });
      return { committed: Number(b.totalCommitted), actual: Number(b.totalActual), l1Committed: Number(l1.committedAmount), l1Actual: Number(l1.actualAmount) };
    };
    const status = async () => (await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } })).status;

    it('13. Role yang salah tahap ditolak, pembuat tidak bisa menggerakkan tahap mana pun', async () => {
      await expect(move(cc, 'procure_submit')).rejects.toMatchObject({ statusCode: 403 });
      await expect(move(gm, 'cc_accept')).rejects.toMatchObject({ statusCode: 403 });
      const staffId = (await prisma.user.findUniqueOrThrow({ where: { email: email('staff') } })).id;
      await expect(move(actor('purchasing', ['procurement:submit'], staffId), 'procure_submit')).rejects.toMatchObject({
        code: 'SEPARATION_OF_DUTIES_VIOLATION',
      });
    });

    it('14. Purchasing meneruskan, Cost Control mengembalikan dengan catatan, lalu menerima', async () => {
      await move(pur, 'procure_submit');
      expect(await status()).toBe('MENUNGGU_CC');
      await expect(move(cc, 'cc_return', '')).rejects.toMatchObject({ code: 'NOTE_REQUIRED' });
      await move(cc, 'cc_return', 'Vendor belum punya NPWP');
      const back = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } });
      expect(back.status).toBe('DISETUJUI_UNIT');
      expect(back.returnedTo).toBe('PURCHASING');
      expect(back.returnNote).toBe('Vendor belum punya NPWP');
      await move(pur, 'procure_submit');
      await move(cc, 'cc_accept');
      expect(await status()).toBe('MENUNGGU_KEUANGAN');
      await move(fm, 'fm_approve');
      expect(await status()).toBe('MENUNGGU_GM');
      expect((await budgetNumbers()).committed).toBe(0);
    });

    it('15. Disahkan GM: dana pindah dari dipesan menjadi komitmen', async () => {
      await move(gm, 'gm_ratify');
      expect(await status()).toBe('MENUNGGU_BENDAHARA');
      const n = await budgetNumbers();
      expect(n.committed).toBe(340000);
      expect(n.l1Committed).toBe(240000);
      const opt = await request(app).get('/api/v1/cost-requests/options').set(as('staff'));
      expect(opt.status, JSON.stringify(opt.body)).toBe(200);
      const d = opt.body.data.drauks.find((x: any) => x.budgetId === budgetId);
      expect(d.funds.reserved).toBe(0);
      expect(d.funds.used).toBe(340000);
      expect(d.funds.available).toBe(460000);
      const summary = await request(app).get('/api/v1/pengeluaran/ringkasan').query({ year: fiscalYear }).set(as('unitStaff'));
      expect(summary.body.data.drauk.totals).toMatchObject({ pagu: 1300000, reserved: 0, committed: 340000, availableFunds: 460000 });
    });

    it('16. Bendahara mengembalikan ke Purchasing: komitmen dilepas lagi', async () => {
      await move(bdh, 'bendahara_return', 'Rekening vendor salah');
      expect(await status()).toBe('DISETUJUI_UNIT');
      expect((await budgetNumbers()).committed).toBe(0);
      await move(pur, 'procure_submit');
      await move(cc, 'cc_accept');
      await move(fm, 'fm_approve');
      await move(gm, 'gm_ratify');
    });

    it('17. Bendahara menyetujui pembelian dan mencatat: komitmen menjadi realisasi', async () => {
      await move(bdh, 'finalize', undefined, 'BKK-TES-001');
      const done = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } });
      expect(done.status).toBe('SELESAI');
      expect(done.completedRef).toBe('BKK-TES-001');
      expect(Number(done.estimatedAmount)).toBe(340000);
      const n = await budgetNumbers();
      expect(n.committed).toBe(0);
      expect(n.actual).toBe(340000);
      expect(n.l1Actual).toBe(240000);
      expect(await prisma.notification.count({ where: { entityId: cr.main, roleCode: 'BENDAHARA' } })).toBe(2);
      await expect(move(bdh, 'finalize')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    });
  });
});
