import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// Penyusutan saat tutup buku menyentuh semua aset aktif. Di tes diganti tiruan supaya aset tes lain tidak berubah.
const depr = vi.hoisted(() => ({ calls: [] as Array<{ periodYear: number; periodMonth: number }>, pause: undefined as (() => Promise<void>) | undefined }));
vi.mock('../modules/assets/routes.js', async (orig) => ({
  ...(await orig<typeof import('../modules/assets/routes.js')>()),
  runDepreciation: async (input: { periodYear: number; periodMonth: number }) => {
    depr.calls.push({ periodYear: input.periodYear, periodMonth: input.periodMonth });
    await depr.pause?.();
    return { data: { depreciatedCount: 2, totalDepreciationAmount: 150000, journalEntry: null }, message: 'tiruan' };
  },
}));
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { createOrGetBalancedJournal } from '../shared/accounting-engine.js';
import { postDirectReceiptJournal } from '../modules/revenue/penerimaan-routes.js';

/**
 * FIN-58 Siklus akuntansi bulanan.
 * Jurnal masuk periode bulanan, jurnal koreksi dicatat terpisah, neraca lajur seimbang,
 * dan Manager Keuangan menutup bulan setelah daftar cek lolos. Penyusutan dicatat saat bulan ditutup.
 * Memakai tahun 2091 dengan periode dan rekening koran sendiri supaya tidak tercampur data lain.
 */
describe('FIN-58 Siklus Akuntansi', () => {
  const tag = `S${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin58!${tag}`;
  const email = (k: string) => `fin58.${k}.${tag.toLowerCase()}@test.local`;
  const roleNone = `TEST_SIKLUS_NONE_${tag}`;
  const token: Record<string, string> = {};
  const userIds: string[] = [];
  const periodIds: Record<string, string> = {};
  let unitId = '';
  let importId = '';
  const auth = (k: string) => ({ Authorization: `Bearer ${token[k]}` });

  beforeAll(async () => {
    await prisma.role.create({ data: { code: roleNone, name: roleNone, description: 'Tes FIN-58 tanpa izin', permissions: ['costrequest:view'] } });
    for (const [k, roleCode] of [['akuntansi', 'ACCOUNTING'], ['menkeu', 'FINANCE_MANAGER'], ['staf', roleNone]] as const) {
      const u = await prisma.user.create({ data: { email: email(k), fullName: `Tes ${k} FIN-58`, passwordHash: hashPassword(password), roleCode, isDemoData: false } });
      userIds.push(u.id);
      token[k] = (await request(app).post('/api/v1/auth/login').send({ email: email(k), password })).body.data.token;
    }
    for (const m of ['01', '02']) {
      const last = m === '01' ? 31 : 28;
      const p = await prisma.fiscalPeriod.create({
        data: { code: `FP-2091-${m}`, name: `Periode Tes ${m}/2091`, startDate: new Date(`2091-${m}-01T00:00:00.000Z`), endDate: new Date(`2091-${m}-${last}T23:59:59.000Z`) },
      });
      periodIds[m] = p.id;
    }
    unitId = (await prisma.businessUnit.findFirstOrThrow({ orderBy: { code: 'asc' } })).id;
    // Transaksi Januari 2091: beban konsultan dibayar dari bank.
    await createOrGetBalancedJournal({
      monthly: true,
      entryDate: new Date('2091-01-15T10:00:00+07:00'),
      businessUnitId: unitId,
      sourceType: 'MANUAL_JOURNAL',
      idempotencyKey: `FIN58_${tag}_TRX`,
      description: 'Tes FIN-58 transaksi Januari',
      createdById: userIds[0],
      createdByName: 'Tes',
      lines: [
        { accountCode: '520901050100', description: 'Beban konsultan', debit: '1000000.00', credit: '0' },
        { accountCode: '110102010300', description: 'Bank', debit: '0', credit: '1000000.00' },
      ],
    });
  });

  afterAll(async () => {
    const journals = await prisma.journalEntry.findMany({ where: { fiscalPeriodId: { in: Object.values(periodIds) } }, select: { id: true } });
    await prisma.journalLine.deleteMany({ where: { journalEntryId: { in: journals.map((j) => j.id) } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journals.map((j) => j.id) } } });
    if (importId) await prisma.bankStatementImport.delete({ where: { id: importId } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: { in: Object.values(periodIds) } } });
    await prisma.revokedToken.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.role.deleteMany({ where: { code: roleNone } });
  });

  it('jurnal masuk periode bulanan sesuai tanggal transaksinya', async () => {
    const j = await prisma.journalEntry.findFirstOrThrow({ where: { idempotencyKey: `FIN58_${tag}_TRX` } });
    expect(j.fiscalPeriodId).toBe(periodIds['01']);
    expect(j.journalNumber.startsWith('JRN-FP-2091-01-')).toBe(true);
    expect(j.entryKind).toBe('UMUM');
  });

  it('jurnal koreksi hanya oleh Manager Keuangan, dicatat terpisah dan divalidasi', async () => {
    const url = `/api/v1/siklus/bulan/${periodIds['01']}/koreksi`;
    const body = {
      adjustmentType: 'AKRUAL',
      entryDate: '2091-01-31',
      businessUnitId: unitId,
      description: 'Akrual jasa tenaga ahli Januari yang belum ditagih',
      lines: [
        { accountCode: '520901020100', debit: 250000, credit: 0 },
        { accountCode: '210301010200', debit: 0, credit: 250000 },
      ],
    };
    expect((await request(app).post(url).set(auth('staf')).send(body)).status).toBe(403);
    expect((await request(app).post(url).set(auth('akuntansi')).send(body)).body.error?.code).toBe('FORBIDDEN_ROLE');
    expect((await request(app).post(url).set(auth('menkeu')).send({ ...body, entryDate: '2091-02-01' })).body.error?.code).toBe('DATE_OUTSIDE_PERIOD');
    expect((await request(app).post(url).set(auth('menkeu')).send({ ...body, lines: [body.lines[0], { ...body.lines[1], credit: 1 }] })).body.error?.code).toBe('UNBALANCED_JOURNAL');
    const ok = await request(app).post(url).set(auth('menkeu')).send(body);
    expect(ok.status).toBe(201);
    const j = await prisma.journalEntry.findUniqueOrThrow({ where: { id: ok.body.data.id } });
    expect(j.entryKind).toBe('PENYESUAIAN');
    expect(j.adjustmentType).toBe('AKRUAL');
    expect(j.fiscalPeriodId).toBe(periodIds['01']);
  });

  it('neraca lajur memisahkan penyesuaian dan seimbang', async () => {
    const res = await request(app).get(`/api/v1/siklus/neraca-lajur?fiscalPeriodId=${periodIds['01']}&businessUnitId=${unitId}`).set(auth('akuntansi'));
    expect(res.status).toBe(200);
    const d = res.body.data;
    const ahli = d.rows.find((r: { code: string }) => r.code === '520901020100');
    expect(ahli.adjDebit).toBeGreaterThanOrEqual(250000);
    const accrued = d.rows.find((r: { code: string }) => r.code === '210301010200');
    expect(accrued.adjCredit).toBeGreaterThanOrEqual(250000);
    expect(d.balanced.adj).toBe(true);
    expect(d.balanced.adjusted).toBe(true);
    expect(d.balanced.final).toBe(true);
  });

  it('tutup buku hanya oleh Manager Keuangan dan ditolak selama daftar cek belum lolos', async () => {
    const detail = await request(app).get(`/api/v1/siklus/bulan/${periodIds['01']}`).set(auth('menkeu'));
    expect(detail.status).toBe(200);
    expect(detail.body.data.ready).toBe(false);
    expect(detail.body.data.can.close).toBe(true);
    expect((await request(app).post(`/api/v1/siklus/bulan/${periodIds['01']}/tutup`).set(auth('akuntansi')).send({})).body.error?.code).toBe('FORBIDDEN_ROLE');
    const res = await request(app).post(`/api/v1/siklus/bulan/${periodIds['01']}/tutup`).set(auth('menkeu')).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CHECKLIST_NOT_MET');
    expect(depr.calls.length).toBe(0);
    // Februari tidak bisa ditutup sebelum Januari.
    const feb = await request(app).get(`/api/v1/siklus/bulan/${periodIds['02']}`).set(auth('menkeu'));
    expect(feb.body.data.checks.find((c: { key: string }) => c.key === 'bulan_sebelumnya').ok).toBe(false);
  });

  it('alur lengkap: kunci rekening koran, tutup satu klik dengan penyusutan, buka kembali dengan alasan', async () => {
    const bank = await prisma.bankAccount.findFirstOrThrow();
    const imp = await prisma.bankStatementImport.create({
      data: {
        importNumber: `RK-${tag}`,
        bankAccountId: bank.id,
        periodLabel: 'Januari 2091',
        fileName: 'tes.csv',
        totalLines: 1,
        status: 'FINALIZED',
        importedById: userIds[0],
        importedByName: 'Tes',
        lines: { create: [{ bankAccountId: bank.id, transactionDate: new Date('2091-01-15T03:00:00Z'), description: 'Tes', referenceNo: tag, direction: 'DEBIT', amount: 1000000, fingerprint: `FIN58-${tag}` }] },
      },
    });
    importId = imp.id;
    const base = `/api/v1/siklus/bulan/${periodIds['01']}`;
    expect((await request(app).get(base).set(auth('menkeu'))).body.data.ready).toBe(true);

    const ok = await request(app).post(`${base}/tutup`).set(auth('menkeu')).send({ note: 'Sesuai' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('CLOSED');
    expect(ok.body.data.closedByName).toContain('menkeu');
    expect(ok.body.data.depreciation).toMatchObject({ count: 2, amount: 150000 });
    expect(depr.calls).toEqual([{ periodYear: 2091, periodMonth: 1 }]);

    // Bulan tertutup: jurnal baru ditolak.
    await expect(
      createOrGetBalancedJournal({
        monthly: true,
        entryDate: new Date('2091-01-20T10:00:00+07:00'),
        businessUnitId: unitId,
        sourceType: 'MANUAL_JOURNAL',
        idempotencyKey: `FIN58_${tag}_LOCKED`,
        description: 'Harus ditolak',
        createdById: userIds[0],
        createdByName: 'Tes',
        lines: [
          { accountCode: '520901050100', description: 'x', debit: '1.00', credit: '0' },
          { accountCode: '110102010300', description: 'x', debit: '0', credit: '1.00' },
        ],
      })
    ).rejects.toMatchObject({ code: 'FISCAL_PERIOD_CLOSED' });

    // Buka kembali wajib dengan alasan, lalu ditutup lagi.
    expect((await request(app).post(`${base}/buka`).set(auth('menkeu')).send({ reason: 'salah' })).status).toBe(400);
    const reopened = await request(app).post(`${base}/buka`).set(auth('menkeu')).send({ reason: 'Ada salah catat pembayaran vendor' });
    expect(reopened.status).toBe(200);
    expect(reopened.body.data.status).toBe('OPEN');
    expect(reopened.body.data.reopenReason).toContain('salah catat');
    expect((await request(app).post(`${base}/tutup`).set(auth('menkeu')).send({})).body.data.status).toBe('CLOSED');

    // Februari sekarang lolos cek bulan sebelumnya.
    const feb = await request(app).get(`/api/v1/siklus/bulan/${periodIds['02']}`).set(auth('menkeu'));
    expect(feb.body.data.checks.find((c: { key: string }) => c.key === 'bulan_sebelumnya').ok).toBe(true);
    const list = await request(app).get('/api/v1/siklus/bulan?year=2091').set(auth('akuntansi'));
    expect(list.body.data.map((m: { code: string; status: string }) => `${m.code}:${m.status}`)).toEqual(['FP-2091-01:CLOSED', 'FP-2091-02:OPEN']);
  });
  it('jurnal Penerimaan mengikuti bulan Jakarta dan menolak bulan tertutup atau belum tersedia', async () => {
    const actor = { userId: userIds[0], fullName: 'Tes FIN-58' };
    const post = (date: string) => prisma.$transaction((tx) => postDirectReceiptJournal(tx, {
      id: `FIN58_${tag}_${date}`,
      receiptNumber: `FIN58_${tag}`,
      businessUnitId: unitId,
      paymentDate: new Date(date),
      grossAmount: 100000,
      netAmount: 100000,
      taxScheme: 'NONE',
      method: 'TRANSFER',
    }, actor));
    await expect(post('2026-09-15T10:00:00+07:00')).rejects.toMatchObject({ code: 'FISCAL_PERIOD_CLOSED' });
    await expect(post('2026-10-15T10:00:00+07:00')).rejects.toMatchObject({ code: 'FISCAL_PERIOD_LOCKED' });
    await expect(post('2091-02-28T17:00:00Z')).rejects.toMatchObject({ code: 'FISCAL_MONTH_MISSING' });
    const boundary = await post('2091-01-31T17:00:00Z');
    expect(boundary.fiscalPeriodId).toBe(periodIds['02']);
    await prisma.journalEntry.delete({ where: { id: boundary.id } });
  });

  it('posting yang berjalan saat tutup buku menunggu lalu ditolak', async () => {
    const base = `/api/v1/siklus/bulan/${periodIds['01']}`;
    const reopened = await request(app).post(`${base}/buka`).set(auth('menkeu')).send({ reason: 'Uji posting bersamaan dengan penutupan' });
    expect(reopened.status).toBe(200);

    let entered!: () => void;
    let release!: () => void;
    const enteredClose = new Promise<void>((resolve) => { entered = resolve; });
    const releaseClose = new Promise<void>((resolve) => { release = resolve; });
    depr.pause = () => { entered(); return releaseClose; };
    const closing = request(app).post(`${base}/tutup`).set(auth('menkeu')).send({}).then((res) => res);
    try {
      await Promise.race([enteredClose, closing.then((res) => { throw new Error(`Tutup buku berhenti: ${res.status}`); })]);
      const posting = request(app).post('/api/v1/accounting/journals').set(auth('akuntansi')).send({
        businessUnitId: unitId,
        entryDate: '2091-01-20T10:00:00+07:00',
        description: 'Jurnal bersamaan',
        lines: [
          { accountCode: '520901050100', description: 'Beban', debit: 1, credit: 0 },
          { accountCode: '110102010300', description: 'Bank', debit: 0, credit: 1 },
        ],
      }).then((res) => res);
      release();
      expect((await closing).status).toBe(200);
      expect((await posting).body.error.code).toBe('FISCAL_PERIOD_CLOSED');
    } finally {
      release();
      depr.pause = undefined;
    }
  });

  it('jurnal umum manual ikut periode bulanan dan ditolak di bulan yang sudah ditutup', async () => {
    const fy = await prisma.fiscalPeriod.findFirstOrThrow({ where: { code: 'FY-2026' } });
    const body = (date: string) => ({
      entryDate: date,
      fiscalPeriodId: fy.id,
      businessUnitId: unitId,
      description: 'Tes FIN-58 jurnal umum',
      lines: [
        { accountCode: '520901050100', description: 'Beban', debit: 50000, credit: 0 },
        { accountCode: '110102010300', description: 'Bank', debit: 0, credit: 50000 },
      ],
    });
    const closed = await request(app).post('/api/v1/accounting/journals').set(auth('akuntansi')).send(body('2091-01-20T10:00:00+07:00'));
    expect(closed.status).toBe(409);
    expect(closed.body.error.code).toBe('FISCAL_PERIOD_CLOSED');
    const ok = await request(app).post('/api/v1/accounting/journals').set(auth('akuntansi')).send(body('2091-02-10T10:00:00+07:00'));
    expect(ok.status).toBe(201);
    const j = await prisma.journalEntry.findFirstOrThrow({ where: { description: 'Tes FIN-58 jurnal umum', fiscalPeriodId: periodIds['02'] } });
    expect(j.journalNumber.startsWith('JRN-FP-2091-02-')).toBe(true);
  });
  it('laporan keuangan: aktivitas per bulan, posisi kumulatif, dan jurnal yang dibalik tidak terhitung ganda', async () => {
    const fy = await prisma.fiscalPeriod.findFirstOrThrow({ where: { code: 'FY-2026' } });
    const post = (amount: number, desc: string) =>
      request(app).post('/api/v1/accounting/journals').set(auth('akuntansi')).send({
        entryDate: '2091-02-12T10:00:00+07:00',
        fiscalPeriodId: fy.id,
        businessUnitId: unitId,
        description: desc,
        lines: [
          { accountCode: '520901050100', description: 'Beban', debit: amount, credit: 0 },
          { accountCode: '110102010300', description: 'Bank', debit: 0, credit: amount },
        ],
      });
    const salah = await post(30000, 'Tes FIN-58 jurnal salah input');
    expect(salah.status).toBe(201);
    expect((await request(app).post(`/api/v1/accounting/journals/${salah.body.data.id}/reverse`).set(auth('akuntansi')).send({ reason: 'Salah input nominal' })).status).toBe(201);

    const res = await request(app).get(`/api/v1/reports/financial?fiscalPeriodId=${periodIds['02']}&businessUnitId=${unitId}`).set(auth('akuntansi'));
    expect(res.status).toBe(200);
    const act = res.body.data.statementOfActivities;
    // Februari hanya berisi jurnal umum 50.000. Jurnal 30.000 yang dibalik saling menghapus.
    expect(act.totalExpense).toBe(50000);
    expect(act.surplusDeficit).toBe(-50000);
    // Posisi Keuangan kumulatif: aset sama dengan liabilitas ditambah aset neto, termasuk transaksi Januari.
    expect(res.body.data.balanceSheet.isBalanced ?? res.body.data.statementOfFinancialPosition?.isBalanced).toBe(true);
    const jan = await request(app).get(`/api/v1/reports/financial?fiscalPeriodId=${periodIds['01']}&businessUnitId=${unitId}`).set(auth('akuntansi'));
    expect(jan.body.data.statementOfActivities.totalExpense).toBe(1250000);
  });
});
