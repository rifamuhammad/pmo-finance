import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-27 Pencatatan Pengeluaran.
 * Bendahara mencatat pembayaran pengadaan yang sudah disahkan GM: rekening sumber dari rekening penerima block grant,
 * nominal sama dengan harga final, komitmen DRAUK jadi realisasi, dan jurnal diposting. Pembatalan membalik semuanya.
 * Data dibuat sementara oleh tes lalu dihapus lagi. Angka hanya untuk tes.
 */
describe('FIN-27 Pencatatan Pengeluaran', () => {
  const tag = `P${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin27!${tag}`;
  const fiscalYear = 2096; // 2090-2095 dipakai tes FIN-22 sampai FIN-28
  // Tanggal bayar harus sudah lewat dan punya periode akuntansi terbuka. Tes memakai tahun 2001 supaya
  // periode sementara ini tidak pernah dipilih tes lain yang memposting jurnal untuk hari ini.
  const payYear = 2001;
  const expenseCoa = '520201010100';
  const bankCoa = `T27${tag}`.slice(0, 20);
  const roles = {
    staff: { code: `TEST_BDH_STAFF_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit'] },
    manager: { code: `TEST_BDH_MANAGER_${tag}`, perms: ['costrequest:view', 'costrequest:approve'] },
    bendahara: { code: `TEST_BDH_BENDAHARA_${tag}`, perms: ['procurement:view', 'procurement:finalize'] },
    // Staff yang juga memegang izin Bendahara, untuk menguji pemisahan tugas.
    staffBdh: { code: `TEST_BDH_STAFFBDH_${tag}`, perms: ['costrequest:view', 'costrequest:create', 'costrequest:submit', 'procurement:finalize'] },
  };
  const email = (k: string) => `fin27.${k.toLowerCase()}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const units: { id: string; ccId: string }[] = [];
  const cr: Record<string, string> = {};
  const createdCoa: string[] = [];
  let budgetId = '';
  let lineId = '';
  const periodIds: string[] = [];
  let payPeriodId = '';
  const bank: Record<string, string> = {};
  let bgId = '';

  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  const base = (id: string) => `/api/v1/cost-requests/${id}`;
  const api = {
    detail: (k: string, id = cr.main) => request(app).get(`${base(id)}/pembayaran`).set(as(k)),
    record: (k: string, body: object, id = cr.main) => request(app).post(`${base(id)}/pembayaran`).set(as(k)).send(body),
    void: (k: string, body: object, id = cr.main) => request(app).post(`${base(id)}/pembayaran/batal`).set(as(k)).send(body),
    ret: (k: string, body: object, id = cr.main) => request(app).post(`${base(id)}/bendahara-return`).set(as(k)).send(body),
  };
  const valid = (extra: object = {}) => ({ bankAccountId: bank.A, paidAt: `${payYear}-03-15`, paymentRef: 'BKK-001', amount: '300000', ...extra });
  const status = async (id = cr.main) => (await prisma.costRequest.findUniqueOrThrow({ where: { id } })).status;
  const funds = async () => {
    const b = await prisma.budget.findUniqueOrThrow({ where: { id: budgetId } });
    const l = await prisma.budgetLine.findUniqueOrThrow({ where: { id: lineId } });
    return { committed: Number(b.totalCommitted), actual: Number(b.totalActual), lineCommitted: Number(l.committedAmount), lineActual: Number(l.actualAmount) };
  };

  /** Buat pengajuan lewat API, setujui Manager Unit, lalu anggap sudah disahkan GM (status dan komitmen seperti gm_ratify). */
  async function ratified(creator: string, amount: number) {
    const created = await request(app)
      .post('/api/v1/cost-requests')
      .set(as(creator))
      .send({ neededDate: '2026-12-31', budgetId, title: `Pengadaan tes ${amount}`, items: [{ budgetLineId: lineId, name: 'Barang tes', costType: 'VARIABLE', quantity: 1, unit: 'UNIT', unitPrice: amount }] });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    expect((await request(app).post(`${base(id)}/submit`).set(as(creator))).status).toBe(200);
    expect((await request(app).post(`${base(id)}/approve`).set(as('manager'))).status).toBe(200);
    const value = new Prisma.Decimal(amount);
    await prisma.costRequest.update({ where: { id }, data: { status: 'MENUNGGU_BENDAHARA' } });
    await prisma.budgetLine.update({ where: { id: lineId }, data: { committedAmount: { increment: value } } });
    await prisma.budget.update({ where: { id: budgetId }, data: { totalCommitted: { increment: value } } });
    return id;
  }

  beforeAll(async () => {
    // Unit kedua, supaya DRAUK sementara tes ini tidak ikut muncul di tes FIN-25 dan FIN-26 (unit pertama) yang berjalan paralel.
    const ccs = await prisma.costCenter.findMany({ where: { isActive: true }, orderBy: { code: 'asc' } });
    for (const c of ccs) {
      if (!units.some((u) => u.id === c.businessUnitId)) units.push({ id: c.businessUnitId, ccId: c.id });
      if (units.length === 2) break;
    }
    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-27', permissions: r.perms } });
    }
    const people: [string, string, number | null][] = [
      ['staff', roles.staff.code, 1],
      ['manager', roles.manager.code, 1],
      ['managerB', roles.manager.code, 0],
      ['bendahara', roles.bendahara.code, null],
      ['staffBdh', roles.staffBdh.code, 1],
      ['gm', 'GM_PMO', null],
    ];
    for (const [k, role, u] of people) {
      await prisma.user.create({
        data: {
          email: email(k),
          fullName: `Tes ${k} FIN-27`,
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

    // Akun beban pos DRAUK dan akun bank harus ada di bagan akun supaya jurnal bisa diposting.
    for (const [code, name, type, normalBalance] of [
      [expenseCoa, 'Beban tes FIN-27', 'EXPENSE', 'DEBIT'],
      [bankCoa, 'Bank tes FIN-27', 'ASSET', 'DEBIT'],
    ]) {
      if (!(await prisma.chartOfAccount.findUnique({ where: { code } }))) {
        await prisma.chartOfAccount.create({ data: { code, name, type, normalBalance } });
        createdCoa.push(code);
      }
    }

    // Periode DRAUK dibuat tertutup. Kalau OPEN, accounting-engine bisa memilihnya sebagai periode cadangan
    // (startDate paling akhir) untuk jurnal erp.test.ts yang berjalan paralel. Pembayaran memakai periode bayar di bawah.
    const draukPeriod = await prisma.fiscalPeriod.create({
      data: {
        code: `FY-${fiscalYear}`,
        name: `Tahun Buku ${fiscalYear} (tes FIN-27)`,
        startDate: new Date(`${fiscalYear}-01-01T00:00:00.000Z`),
        endDate: new Date(`${fiscalYear}-12-31T00:00:00.000Z`),
        status: 'CLOSED',
        isClosed: true,
      },
    });
    payPeriodId = (
      await prisma.fiscalPeriod.create({
        data: { code: `T27-${tag}`, name: `Periode bayar tes FIN-27`, startDate: new Date(`${payYear}-01-01T00:00:00.000Z`), endDate: new Date(`${payYear}-12-31T00:00:00.000Z`) },
      })
    ).id;
    periodIds.push(draukPeriod.id, payPeriodId);

    const fund = await prisma.fundSource.upsert({
      where: { code: 'FS-BLOCK-GRANT' },
      update: {},
      create: { code: 'FS-BLOCK-GRANT', name: 'Dana Block Grant UT', type: 'BLOCK_GRANT' },
    });
    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-${fiscalYear}-${tag}`,
        title: 'DRAUK tes FIN-27',
        businessUnitId: units[1].id,
        fiscalPeriodId: draukPeriod.id,
        fundSourceId: fund.id,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: new Prisma.Decimal('2000000'),
        createdById: 'test',
        createdByName: 'Tes FIN-27',
        isDemoData: false,
        lines: { create: [{ costCenterId: units[1].ccId, accountCode: expenseCoa, category: 'OPEX', description: 'Pos tes FIN-27', allocatedAmount: new Prisma.Decimal('2000000') }] },
      },
      include: { lines: true },
    });
    budgetId = b.id;
    lineId = b.lines[0].id;

    // A menerima block grant untuk DRAUK ini. B aktif tapi tidak pernah menerima block grant.
    const mkBank = (k: string) =>
      prisma.bankAccount.create({
        data: { domain: 'PENGELUARAN', code: `TST-${tag}-${k}`, bankName: `Bank Tes ${k}`, accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes FIN-27', businessUnitId: units[1].id, glAccountCode: bankCoa },
      });
    bank.A = (await mkBank('A')).id;
    bank.B = (await mkBank('B')).id;
    bgId = (
      await prisma.blockGrant.create({
        data: {
          code: `BG-${tag}-BDH`,
          fiscalYear,
          stage: 'Triwulan 1',
          receivedDate: new Date(`${fiscalYear}-01-10T00:00:00.000Z`),
          amount: new Prisma.Decimal('1500000'),
          bankAccountId: bank.A,
          status: 'DISETUJUI',
          createdById: 'test',
          createdByName: 'Tes FIN-27',
        },
      })
    ).id;
    await prisma.budgetAllocation.create({
      data: { blockGrantId: bgId, budgetId, amount: new Prisma.Decimal('1500000'), proposedAmount: new Prisma.Decimal('1500000'), unitStatus: 'DITERIMA', createdById: 'test', createdByName: 'Tes' },
    });

    cr.main = await ratified('staff', 300000);
  });

  afterAll(async () => {
    // Setiap langkah tetap dijalankan walau langkah sebelumnya gagal, supaya data tes (bank, user, role, COA)
    // tidak tertinggal di DB dev. Error dikumpulkan lalu dilempar di akhir agar tetap terlihat.
    const errors: unknown[] = [];
    const step = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e);
      }
    };
    // Tutup periode tes lebih dulu supaya tidak ada jurnal lain yang masuk lagi.
    await step(() => prisma.fiscalPeriod.updateMany({ where: { id: { in: periodIds } }, data: { status: 'CLOSED', isClosed: true } }));
    const ids = budgetId ? (await prisma.costRequest.findMany({ where: { budgetId }, select: { id: true } })).map((c) => c.id) : [];
    await step(() => prisma.journalEntry.deleteMany({ where: { sourceId: { in: ids } } }));
    await step(() => prisma.notification.deleteMany({ where: { entityType: 'CostRequest', entityId: { in: ids } } }));
    await step(() => prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } }));
    await step(() => prisma.costRequest.deleteMany({ where: { id: { in: ids } } }));
    if (bgId) await step(() => prisma.budgetAllocation.deleteMany({ where: { blockGrantId: bgId } }));
    if (bgId) await step(() => prisma.blockGrant.deleteMany({ where: { id: bgId } }));
    if (budgetId) await step(() => prisma.budget.deleteMany({ where: { id: budgetId } }));
    // Hapus menurut kode bertag, bukan hanya id: tetap kena walau beforeAll berhenti sebelum id tersimpan.
    await step(() => prisma.bankAccount.deleteMany({ where: { code: { startsWith: `TST-${tag}-` } } }));
    // Periode bayar harus OPEN selama tes. Kalau saat itu tidak ada periode OPEN lain (erp.test.ts mengunci FP-2026-12),
    // jurnal tes lain bisa masuk ke sini. Jurnal itu bukan milik tes ini, jadi periodenya dibiarkan tertutup, tidak dihapus.
    for (const pid of periodIds) {
      await step(async () => {
        if (!(await prisma.journalEntry.count({ where: { fiscalPeriodId: pid } }))) await prisma.fiscalPeriod.delete({ where: { id: pid } });
      });
    }
    await step(() => prisma.chartOfAccount.deleteMany({ where: { code: { in: createdCoa } } }));
    await step(() => prisma.user.deleteMany({ where: { email: { startsWith: 'fin27.', endsWith: `.${tag.toLowerCase()}@test.local` } } }));
    await step(() => prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } }));
    if (errors.length) throw new AggregateError(errors, `Pembersihan tes FIN-27 gagal di ${errors.length} langkah`);
  }, 60_000);

  it('1. Tanpa login ditolak (401)', async () => {
    expect((await request(app).get(`${base(cr.main)}/pembayaran`)).status).toBe(401);
    expect((await request(app).post(`${base(cr.main)}/pembayaran`).send(valid())).status).toBe(401);
    expect((await request(app).post(`${base(cr.main)}/pembayaran/batal`).send({ reason: 'tes' })).status).toBe(401);
    expect((await request(app).post(`${base(cr.main)}/bendahara-return`).send({})).status).toBe(401);
  });

  it('2. Hanya Bendahara yang bisa mencatat pembayaran (403 untuk Staff, Manager Unit, dan GM PMO)', async () => {
    for (const k of ['staff', 'manager', 'gm']) {
      expect((await api.record(k, valid())).status).toBe(403);
      expect((await api.ret(k, { note: 'Harga berubah dari vendor' })).status).toBe(403);
    }
    expect(await status()).toBe('MENUNGGU_BENDAHARA');
  });

  it('3. Bendahara melihat nominal, pos DRAUK, dan hanya rekening penerima block grant', async () => {
    const res = await api.detail('bendahara');
    expect(res.status).toBe(200);
    expect(res.body.data.amount).toBe(300000);
    expect(res.body.data.actions).toEqual({ canRecord: true, canReturn: true, canVoid: false });
    expect(res.body.data.accounts.map((a: any) => a.id)).toEqual([bank.A]);
    expect(res.body.data.lines).toEqual([{ lineId, accountCode: expenseCoa, description: 'Pos tes FIN-27', amount: 300000 }]);
    expect(res.body.data.problems).toEqual([]);

    expect((await api.detail('managerB')).status).toBe(403);
    const own = await api.detail('manager');
    expect(own.status).toBe(200);
    expect(Object.values(own.body.data.actions).every((v) => v === false)).toBe(true);
    expect(own.body.data.accounts).toEqual([]);
  });

  it('4. Input tidak valid ditolak, dana dan status tidak berubah', async () => {
    expect((await api.record('bendahara', { ...valid(), status: 'SELESAI' })).status).toBe(400);
    expect((await api.record('bendahara', valid({ paidAt: `${payYear}-02-30` }))).status).toBe(400);
    expect((await api.record('bendahara', valid({ paymentRef: '' }))).status).toBe(400);
    expect((await api.record('bendahara', valid({ amount: '300000.123' }))).status).toBe(400);

    const future = await api.record('bendahara', valid({ paidAt: `${fiscalYear}-01-15` }));
    expect(future.body.error.code).toBe('PAYMENT_DATE_IN_FUTURE');
    const mismatch = await api.record('bendahara', valid({ amount: '250000' }));
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');
    const otherBank = await api.record('bendahara', valid({ bankAccountId: bank.B }));
    expect(otherBank.body.error.code).toBe('BANK_ACCOUNT_NOT_ALLOWED');
    const noPeriod = await api.record('bendahara', valid({ paidAt: '2000-06-01' }));
    expect(noPeriod.body.error.code).toBe('FISCAL_PERIOD_NOT_OPEN');

    expect(await status()).toBe('MENUNGGU_BENDAHARA');
    expect(await funds()).toEqual({ committed: 300000, actual: 0, lineCommitted: 300000, lineActual: 0 });
    expect(await prisma.journalEntry.count({ where: { sourceId: cr.main } })).toBe(0);
  });

  it('5. Pembayaran dicatat: komitmen jadi realisasi, sisa anggaran berkurang, dan jurnal seimbang diposting', async () => {
    const res = await api.record('bendahara', valid({ note: 'Transfer ke vendor' }));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SELESAI');
    expect(res.body.data.completedRef).toBe('BKK-001');
    expect(await funds()).toEqual({ committed: 0, actual: 300000, lineCommitted: 0, lineActual: 300000 });

    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } });
    expect(row.paidFromBankAccountId).toBe(bank.A);
    expect(row.paidAt?.toISOString()).toBe(`${payYear}-03-15T00:00:00.000Z`);
    expect(row.paymentCount).toBe(1);
    const journal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.paymentJournalId! }, include: { lines: true } });
    expect(journal.status).toBe('POSTED');
    expect(journal.fiscalPeriodId).toBe(payPeriodId);
    expect(journal.sourceType).toBe('COST_REQUEST_PAYMENT');
    const debit = journal.lines.find((l) => l.accountCode === expenseCoa)!;
    const credit = journal.lines.find((l) => l.accountCode === bankCoa)!;
    expect([Number(debit.debit), Number(credit.credit)]).toEqual([300000, 300000]);

    expect(await prisma.notification.count({ where: { entityId: cr.main, category: 'APPROVAL_APPROVED', title: { contains: 'dibeli dan dicatat' } } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { entityId: cr.main, action: 'COST_REQUEST_PAYMENT_POSTED' } })).toBe(1);
    const detail = await api.detail('bendahara');
    expect(detail.body.data.payment.journal.journalNumber).toBe(journal.journalNumber);
    expect(detail.body.data.actions).toEqual({ canRecord: false, canReturn: false, canVoid: true });
  });

  it('6. Pembayaran yang sudah dicatat tidak bisa dicatat dua kali', async () => {
    const res = await api.record('bendahara', valid({ paymentRef: 'BKK-002' }));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expect(await prisma.journalEntry.count({ where: { sourceId: cr.main } })).toBe(1);
  });

  it('7. Pembatalan pembayaran: alasan wajib, jurnal dibalik, realisasi kembali jadi komitmen', async () => {
    expect((await api.void('bendahara', { reason: '' })).body.error.code).toBe('NOTE_REQUIRED');
    expect((await api.void('manager', { reason: 'Salah rekening sumber' })).status).toBe(403);
    const original = (await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } })).paymentJournalId!;

    const res = await api.void('bendahara', { reason: 'Salah rekening sumber' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('MENUNGGU_BENDAHARA');
    expect(await funds()).toEqual({ committed: 300000, actual: 0, lineCommitted: 300000, lineActual: 0 });

    expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: original } })).status).toBe('REVERSED');
    const reversal = await prisma.journalEntry.findFirstOrThrow({ where: { reversedFromId: original }, include: { lines: true } });
    expect(reversal.fiscalPeriodId).toBe(payPeriodId);
    expect(Number(reversal.lines.find((l) => l.accountCode === bankCoa)!.debit)).toBe(300000);
    expect(Number(reversal.lines.find((l) => l.accountCode === expenseCoa)!.credit)).toBe(300000);

    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } });
    expect([row.paidAt, row.paidFromBankAccountId, row.paymentJournalId, row.completedRef]).toEqual([null, null, null, null]);
    const detail = await api.detail('bendahara');
    expect(detail.body.data.voidReason).toBe('Salah rekening sumber');
    expect(detail.body.data.actions.canRecord).toBe(true);
    expect(await prisma.notification.count({ where: { entityId: cr.main, roleCode: 'BENDAHARA', title: { contains: 'dibatalkan' } } })).toBe(1);
  });

  it('8. Setelah dibatalkan, pembayaran bisa dicatat ulang dengan jurnal baru', async () => {
    const res = await api.record('bendahara', valid({ paymentRef: 'BKK-003', paidAt: `${payYear}-03-20` }));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SELESAI');
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.main } });
    expect(row.paymentCount).toBe(2);
    expect(await prisma.journalEntry.count({ where: { sourceId: cr.main, sourceType: 'COST_REQUEST_PAYMENT', status: 'POSTED' } })).toBe(1);
    expect(await funds()).toEqual({ committed: 0, actual: 300000, lineCommitted: 0, lineActual: 300000 });
  });

  it('9. Pembuat pengajuan tidak bisa mencatat pembayaran pengajuannya sendiri', async () => {
    cr.own = await ratified('staffBdh', 100000);
    const res = await api.record('staffBdh', valid({ amount: '100000' }), cr.own);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    expect((await api.detail('staffBdh', cr.own)).body.data.actions.canRecord).toBe(false);
  });

  it('10. Bendahara bisa mengembalikan ke Purchasing sebelum membayar: catatan wajib, komitmen dilepas', async () => {
    expect((await api.ret('bendahara', { note: '' }, cr.own)).body.error.code).toBe('NOTE_REQUIRED');
    const before = await funds();
    const res = await api.ret('bendahara', { note: 'Harga dari vendor berubah' }, cr.own);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DISETUJUI_UNIT');
    expect(res.body.data.returnedTo).toBe('PURCHASING');
    expect((await funds()).committed).toBe(before.committed - 100000);
  });

  // FIN-49: Bendahara membayar nilai bersih, PPh dicatat sebagai utang pajak.
  // Sejak 21 Des 2026 pajak ditentukan Bendahara saat membayar. Tes a dan b memakai pajak yang sudah tersimpan (data lama).
  it('FIN-49 a. Harga termasuk PPN dan dipotong PPh 23: yang dibayar nilai bersih', async () => {
    // 555.000 termasuk PPN 11%: DPP 500.000, PPN 55.000. PPh 23 2% dari DPP = 10.000. Bersih 545.000.
    cr.pph = await ratified('staff', 555000);
    await prisma.costRequest.update({ where: { id: cr.pph }, data: { ppnIncluded: true, pphType: 'PPH23', pphRate: new Prisma.Decimal('2') } });
    const res = await api.detail('bendahara', cr.pph);
    expect(res.status).toBe(200);
    expect(res.body.data.amount).toBe(545000);
    expect(res.body.data.tax).toMatchObject({ total: 555000, dpp: 500000, ppn: 55000, pph: 10000, net: 545000, pphType: 'PPH23' });
    expect(res.body.data.pphLine).toEqual({ accountCode: '210201010300', amount: 10000 });
    // Form pajak Bendahara terisi dari pajak yang tersimpan.
    expect(res.body.data.taxForm).toMatchObject({ source: 'saved', priceBasis: 'INCL_PPN', pphType: 'PPH23', pphRate: 2, pphBorne: false });
    expect(res.body.data.price).toBe(555000);

    const wrong = await api.record('bendahara', valid({ amount: '555000', paymentRef: 'BKK-PPH-1' }), cr.pph);
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');
  });

  it('FIN-49 b. Jurnal: beban sebesar total, bank sebesar nilai bersih, utang PPh 23 sebesar potongan', async () => {
    const res = await api.record('bendahara', valid({ amount: '545000', paymentRef: 'BKK-PPH-2' }), cr.pph);
    expect(res.status).toBe(200);
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.pph } });
    const journal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.paymentJournalId! }, include: { lines: true } });
    const sum = (code: string, side: 'debit' | 'credit') => journal.lines.filter((l) => l.accountCode === code).reduce((t, l) => t + Number(l[side]), 0);
    expect(sum(expenseCoa, 'debit')).toBe(555000);
    expect(sum(bankCoa, 'credit')).toBe(545000);
    expect(sum('210201010300', 'credit')).toBe(10000);
    // Realisasi DRAUK tetap total tagihan, bukan nilai bersih.
    const line = await prisma.budgetLine.findUniqueOrThrow({ where: { id: lineId } });
    expect(Number(line.actualAmount)).toBeGreaterThanOrEqual(555000);
  });

  it('FIN-49 c. Bendahara menentukan pajak saat bayar: PPN di atas harga dan PPh ditanggung PMO menambah beban ke pagu', async () => {
    // Harga final 400.000 dari Purchasing, tanpa pajak. Komitmen dari GM = 400.000.
    cr.taxed = await ratified('staff', 400000);
    const detail = await api.detail('bendahara', cr.taxed);
    expect(detail.status).toBe(200);
    expect(detail.body.data.price).toBe(400000);
    // Tanpa vendor (data tes) isian awalnya tanpa pajak.
    expect(detail.body.data.taxForm).toMatchObject({ source: 'none', priceBasis: 'NON_PKP', pphType: 'NONE' });

    const tax = { spendType: 'JASA', priceBasis: 'EXCL_PPN', pphType: 'PPH23', pphRate: '2', pphBorne: true };
    expect((await api.record('bendahara', valid({ amount: '444000', paymentRef: 'BKK-TAX-0', tax: { ...tax, pphRate: '0' } }), cr.taxed)).status).toBe(400);
    expect((await api.record('bendahara', valid({ amount: '444000', paymentRef: 'BKK-TAX-0', tax: { ...tax, priceBasis: 'X' } }), cr.taxed)).status).toBe(400);
    // Nominal lama (sebelum pajak) ditolak dan tidak ada yang berubah.
    const before = await funds();
    const stale = await api.record('bendahara', valid({ amount: '400000', paymentRef: 'BKK-TAX-1', tax }), cr.taxed);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('PAYMENT_AMOUNT_MISMATCH');
    expect(await funds()).toEqual(before);
    expect(Number((await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.taxed } })).totalAmount)).toBe(400000);

    // PPN 11% di atas harga: tagihan 444.000. PPh 23 2% gross-up = 400.000 x 2 / 98 = 8.163,27. Beban 452.163,27.
    const res = await api.record('bendahara', valid({ amount: '444000', paymentRef: 'BKK-TAX-2', tax }), cr.taxed);
    expect(res.status).toBe(200);
    const after = await funds();
    expect(after.committed).toBeCloseTo(before.committed - 400000, 2);
    expect(after.actual).toBeCloseTo(before.actual + 452163.27, 2);
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.taxed }, include: { items: true } });
    expect(row).toMatchObject({ priceBasis: 'EXCL_PPN', pphType: 'PPH23', pphBorne: true, spendType: 'JASA', ppnIncluded: false });
    expect(Number(row.priceAmount)).toBe(400000);
    expect(Number(row.totalAmount)).toBe(452163.27);
    expect(Number(row.ppnAmount)).toBe(44000);
    expect(Number(row.pphAmount)).toBe(8163.27);
    expect(row.taxCheckedByName).toBeTruthy();
    expect(row.items.reduce((t, i) => t + Math.round(Number(i.totalAmount) * 100), 0)).toBe(45216327);
    const journal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: row.paymentJournalId! }, include: { lines: true } });
    const sum = (code: string, side: 'debit' | 'credit') => journal.lines.filter((l) => l.accountCode === code).reduce((t, l) => t + Number(l[side]), 0);
    expect(sum(expenseCoa, 'debit')).toBeCloseTo(452163.27, 2);
    expect(sum(bankCoa, 'credit')).toBe(444000);
    expect(sum('210201010300', 'credit')).toBeCloseTo(8163.27, 2);
    // Detail setelah dibayar menampilkan pajak yang dipakai.
    const paid = await api.detail('bendahara', cr.taxed);
    expect(paid.body.data.tax).toMatchObject({ basis: 'EXCL_PPN', pphType: 'PPH23', pphBorne: true, price: 400000, beban: 452163.27, net: 444000 });
  });

  it('FIN-49 d. Batal lalu bayar ulang dengan pajak lain: beban dihitung ulang dari harga final', async () => {
    const before = await funds();
    expect((await api.void('bendahara', { reason: 'Faktur pajak vendor ternyata termasuk PPN' }, cr.taxed)).status).toBe(200);
    const voided = await funds();
    expect(voided.committed).toBeCloseTo(before.committed + 452163.27, 2);
    expect(voided.actual).toBeCloseTo(before.actual - 452163.27, 2);
    // Termasuk PPN, PPh 23 dipotong: DPP 360.360,36, PPh 7.207,21, bersih 392.792,79. Beban kembali 400.000.
    const tax = { priceBasis: 'INCL_PPN', pphType: 'PPH23', pphRate: '2', pphBorne: false };
    const res = await api.record('bendahara', valid({ amount: '392792.79', paymentRef: 'BKK-TAX-3', tax }), cr.taxed);
    expect(res.status).toBe(200);
    const after = await funds();
    expect(after.committed).toBeCloseTo(before.committed, 2);
    expect(after.actual).toBeCloseTo(before.actual - 52163.27, 2);
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id: cr.taxed } });
    expect(Number(row.totalAmount)).toBe(400000);
    expect(Number(row.pphAmount)).toBe(7207.21);
  });

  it('FIN-49 e. Tambahan beban pajak yang melebihi dana ditolak, komitmen dan pajak tidak berubah', async () => {
    const id = await ratified('staff', 20000);
    const before = await funds();
    // PPh ditanggung PMO dengan tarif 99%: gross-up 20.000 x 99 / 1 = 1.980.000, di atas seluruh dana unit tes.
    const res = await api.record('bendahara', valid({ amount: '20000', paymentRef: 'BKK-TAX-4', tax: { priceBasis: 'NON_PKP', pphType: 'PPH21', pphRate: '99', pphBorne: true } }), id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COST_REQUEST_EXCEEDS_FUNDS');
    expect(res.body.error.message).toContain('PPh ditanggung PMO');
    expect(await funds()).toEqual(before);
    const row = await prisma.costRequest.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('MENUNGGU_BENDAHARA');
    expect(row.pphType).toBeNull();
    // Lepas lagi komitmennya supaya tes fixed cost di bawah punya dana.
    expect((await api.ret('bendahara', { note: 'Tes: kembalikan ke Purchasing' }, id)).status).toBe(200);
  });

  // Fixed cost (Syah, 17 Des 2026): semua item Fixed Cost, setelah Manager Unit langsung ke Bendahara tanpa Purchasing sampai GM PMO.
  async function draft(creator: string, amount: number, types: ('FIXED' | 'VARIABLE')[]) {
    const created = await request(app)
      .post('/api/v1/cost-requests')
      .set(as(creator))
      .send({
        neededDate: '2026-12-31', budgetId,
        title: `Fixed cost tes ${amount}`,
        items: types.map((t, i) => ({ budgetLineId: lineId, name: `Item ${i + 1}`, costType: t, quantity: 1, unit: 'BLN', unitPrice: amount / types.length })),
      });
    expect(created.status).toBe(201);
    return created.body.data.id as string;
  }

  it('Fixed cost a. Semua item Fixed Cost: diajukan ke Manager Unit, disetujui langsung ke Bendahara dan dana jadi komitmen', async () => {
    cr.fixed = await draft('staff', 50000, ['FIXED', 'FIXED']);
    const submitted = await request(app).post(`${base(cr.fixed)}/submit`).set(as('staff'));
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe('DIAJUKAN');
    expect(submitted.body.data.isFixedCost).toBe(true);
    const before = await funds();
    const res = await request(app).post(`${base(cr.fixed)}/approve`).set(as('manager'));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('MENUNGGU_BENDAHARA');
    expect(res.body.data.dueDate).not.toBeNull();
    expect((await funds()).committed).toBe(before.committed + 50000);
    const detail = await api.detail('bendahara', cr.fixed);
    expect(detail.body.data.isFixedCost).toBe(true);
    expect(detail.body.data.actions).toEqual({ canRecord: true, canReturn: true, canVoid: false });
  });

  it('Fixed cost b. Bendahara mengembalikan ke pengaju, bukan ke Purchasing, dan komitmen dilepas', async () => {
    const before = await funds();
    const res = await api.ret('bendahara', { note: 'Nominal tagihan bulan ini berbeda' }, cr.fixed);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DIKEMBALIKAN');
    expect(res.body.data.returnedTo).toBe('STAFF');
    expect((await funds()).committed).toBe(before.committed - 50000);
  });

  it('Fixed cost c. Diajukan ulang, disetujui, lalu dibayar: komitmen jadi realisasi', async () => {
    expect((await request(app).post(`${base(cr.fixed)}/submit`).set(as('staff'))).body.data.status).toBe('DIAJUKAN');
    expect((await request(app).post(`${base(cr.fixed)}/approve`).set(as('manager'))).body.data.status).toBe('MENUNGGU_BENDAHARA');
    const before = await funds();
    const res = await api.record('bendahara', valid({ amount: '50000', paymentRef: 'BKK-FIX-1' }), cr.fixed);
    expect(res.status).toBe(200);
    expect(await status(cr.fixed)).toBe('SELESAI');
    const after = await funds();
    expect(after.committed).toBe(before.committed - 50000);
    expect(after.actual).toBe(before.actual + 50000);
  });

  it('Fixed cost d. Dana tidak cukup: Manager Unit belum bisa menyetujui', async () => {
    const id = await draft('staff', 5000000, ['FIXED']);
    expect((await request(app).post(`${base(id)}/submit`).set(as('staff'))).status).toBe(200);
    const res = await request(app).post(`${base(id)}/approve`).set(as('manager'));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('COST_REQUEST_EXCEEDS_FUNDS');
    expect(await status(id)).toBe('DIAJUKAN');
  });

  it('Fixed cost e. Campuran Fixed dan Variable tetap ke Purchasing setelah Manager Unit', async () => {
    const id = await draft('staff', 40000, ['FIXED', 'VARIABLE']);
    expect((await request(app).post(`${base(id)}/submit`).set(as('staff'))).body.data.isFixedCost).toBe(false);
    const res = await request(app).post(`${base(id)}/approve`).set(as('manager'));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('DISETUJUI_UNIT');
  });
});
