import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { computePtnbhRevenueTax } from '../modules/revenue/tax-engine.js';
import { CL_ACCOUNTS } from '../modules/revenue/city-ledger.js';

/**
 * FIN-71 (CR-13): City Ledger pencatatan Internal UT. Dicatat Staf Unit tanpa uang masuk, dicatat Bendahara sebagai
 * piutang internal, lalu diselesaikan lewat Transfer / Potong Anggaran, atau ditandai Tidak Dibayar.
 */
describe('FIN-71 City Ledger Internal UT', () => {
  const PASSWORD = 'DemoErp!2026';
  const CL = '/api/v1/revenue/city-ledger';
  const REPORT = '/api/v1/revenue/reports/periodic';
  // Tanggal sendiri (bukan hari ini) supaya laporan tidak tercampur pendapatan uji suite lain yang berjalan paralel.
  const today = '2025-03-10';
  const settleDay = '2025-03-17';
  const tag = crypto.randomBytes(4).toString('hex');
  const satkerName = `Satker Uji FIN-71 ${tag}`;

  const tok: Record<string, Record<string, string>> = {};
  let unitTciId = '';
  let service: { id: string; taxScheme: string; taxInclusive: boolean } = { id: '', taxScheme: '', taxInclusive: true };
  let importId = '';
  let bankAccountId = '';
  const entryIds: string[] = [];
  const settlementIds: string[] = [];
  const bankLineIds: string[] = [];

  async function loginAs(email: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return { Authorization: `Bearer ${res.body.data.token}` };
  }

  async function createEntry(body: Record<string, unknown> = {}) {
    const res = await request(app)
      .post(CL)
      .set(tok.staff)
      .send({
        newSatkerName: satkerName,
        usageDate: today,
        activityTitle: 'Konsumsi rapat Satker FIN-71',
        productServiceId: service.id,
        description: 'Snack rapat',
        quantity: 2,
        unitPrice: 500000,
        ...body,
      });
    if (res.status === 201) entryIds.push(res.body.data.id);
    return res;
  }

  async function recordedEntry(body: Record<string, unknown> = {}) {
    const c = await createEntry(body);
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect((await request(app).post(`${CL}/${c.body.data.id}/submit`).set(tok.staff)).status).toBe(200);
    const r = await request(app).post(`${CL}/${c.body.data.id}/record`).set(tok.bend);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data;
  }

  async function bankLine(amount: string) {
    const ref = `FIN71-${tag}-${bankLineIds.length}`;
    const l = await prisma.bankStatementLine.create({
      data: {
        importId,
        bankAccountId,
        transactionDate: new Date(`${settleDay}T00:00:00.000Z`),
        description: `Transfer Satker ${ref}`,
        referenceNo: ref,
        direction: 'CREDIT',
        amount,
        fingerprint: `uji-fin71-${ref}`,
      },
    });
    bankLineIds.push(l.id);
    return l;
  }

  const report = () =>
    request(app).get(REPORT).query({ period: 'DAILY', date: settleDay, businessUnitId: unitTciId, revenueType: 'INTERNAL_UT' }).set(tok.finance);

  beforeAll(async () => {
    tok.staff = await loginAs('staf.tci@pmoutama.demo.id');
    tok.staffIts = await loginAs('staf.its@pmoutama.demo.id');
    tok.bend = await loginAs('bendahara@pmoutama.demo.id');
    tok.finance = await loginAs('finance@pmoutama.demo.id');
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    const opts = await request(app).get(`${CL}/options`).set(tok.staff);
    expect(opts.status).toBe(200);
    expect(opts.body.data.services.length).toBeGreaterThan(0);
    service = opts.body.data.services[0];
    bankAccountId = (await prisma.bankAccount.findFirstOrThrow({ where: { domain: 'PENERIMAAN', isActive: true } })).id;
    const imp = await prisma.bankStatementImport.create({
      data: { importNumber: `UJI-FIN71-${tag}`, bankAccountId, periodLabel: 'Uji FIN-71', fileName: 'uji.csv', totalLines: 0, importedById: 'uji', importedByName: 'Uji' },
    });
    importId = imp.id;
  });

  afterAll(async () => {
    const settlements = await prisma.internalLedgerSettlement.findMany({ where: { entries: { some: { id: { in: entryIds } } } }, select: { id: true } });
    const ids = [...entryIds, ...settlementIds, ...settlements.map((s) => s.id)];
    await prisma.journalEntry.deleteMany({ where: { sourceId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { entityId: { in: entryIds } } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: entryIds } } });
    await prisma.internalLedgerEntry.deleteMany({ where: { id: { in: entryIds } } });
    await prisma.internalLedgerSettlement.deleteMany({ where: { id: { in: ids } } });
    await prisma.bankStatementLine.deleteMany({ where: { importId } });
    await prisma.bankStatementImport.deleteMany({ where: { id: importId } });
    // Suite lain bisa memakai Satker uji ini sebagai pelanggan lengkap; hapus hanya kalau tidak dipakai.
    await prisma.customer.deleteMany({ where: { name: satkerName, customerInvoices: { none: {} }, payments: { none: {} } } });
  });

  it('Staf Unit mencatat pemakaian tanpa uang masuk; Satker baru tersimpan sebagai Internal UT dan pajak memakai mesin yang sama', async () => {
    const res = await createEntry();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const e = res.body.data;
    expect(e.status).toBe('DRAFT');
    expect(e.docNumber).toMatch(/^No\.\d{3}\/CL\/PMO\/\d{2}-\d{4}$/);
    const tax = computePtnbhRevenueTax({ amountAfterDiscount: 1000000, taxScheme: service.taxScheme, taxInclusive: service.taxInclusive !== false, taxCollectorProfile: 'INTERNAL_UT' });
    expect(e.totalAmount).toBe(tax.netReceivableAmount);
    expect(e.ppnAmount).toBe(tax.ppnAmount);
    const satker = await prisma.customer.findFirstOrThrow({ where: { name: satkerName } });
    expect(satker.taxCollectorProfile).toBe('INTERNAL_UT');
    expect(satker.organizationType).toBe('INTERNAL_UT');
  });

  it('Draft tidak terlihat Bendahara dan tidak terlihat unit lain', async () => {
    const id = entryIds[0];
    expect((await request(app).get(`${CL}/${id}`).set(tok.bend)).status).toBe(404);
    expect((await request(app).get(`${CL}/${id}`).set(tok.staffIts)).status).toBe(404);
  });

  it('validasi: layanan wajib dari unit sendiri, harga lebih dari 0, satker wajib', async () => {
    expect((await createEntry({ unitPrice: 0 })).status).toBe(400);
    expect((await createEntry({ newSatkerName: undefined })).status).toBe(400);
    const its = await prisma.productService.findFirst({ where: { businessUnit: { code: 'BU-ITS' } } });
    if (its) expect((await createEntry({ productServiceId: its.id })).body.error.code).toBe('SERVICE_NOT_IN_UNIT');
    const ext = await prisma.customer.findFirstOrThrow({ where: { taxCollectorProfile: 'FP_040_UMUM' } });
    expect((await createEntry({ newSatkerName: undefined, customerId: ext.id })).body.error.code).toBe('NOT_INTERNAL_SATKER');
  });

  it('Kirim, dikembalikan Bendahara dengan alasan, kirim ulang, lalu dicatat: jurnal Piutang Internal UT seimbang', async () => {
    const id = entryIds[0];
    expect((await request(app).post(`${CL}/${id}/submit`).set(tok.staff)).status).toBe(200);
    expect((await request(app).post(`${CL}/${id}/record`).set(tok.staff)).status).toBe(403);
    expect((await request(app).post(`${CL}/${id}/return`).set(tok.bend).send({ reason: 'abc' })).status).toBe(400);
    const ret = await request(app).post(`${CL}/${id}/return`).set(tok.bend).send({ reason: 'Jumlah peserta salah' });
    expect(ret.body.data.status).toBe('DRAFT');
    expect(ret.body.data.returnReason).toBe('Jumlah peserta salah');
    expect((await request(app).post(`${CL}/${id}/submit`).set(tok.staff)).status).toBe(200);
    const rec = await request(app).post(`${CL}/${id}/record`).set(tok.bend);
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    expect(rec.body.data.status).toBe('TERCATAT');
    expect(rec.body.data.settlementStatus).toBe('BELUM');
    const j = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: id }, include: { lines: true } });
    const debit = j.lines.reduce((s, l) => s + Number(l.debit), 0);
    const credit = j.lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(debit).toBe(credit);
    expect(Number(j.lines.find((l) => l.accountCode === CL_ACCOUNTS.receivable.code)?.debit)).toBe(rec.body.data.totalAmount);
    // Sudah dicatat: tidak bisa diubah Staf Unit.
    expect((await request(app).put(`${CL}/${id}`).set(tok.staff).send({ newSatkerName: satkerName, usageDate: today, activityTitle: 'Ubah', productServiceId: service.id, description: 'Ubah', quantity: 1, unitPrice: 1000 })).status).toBe(409);
  });

  it('Tidak Dibayar tetap jadi saldo piutang internal di rekap per Satker', async () => {
    const e2 = await recordedEntry({ quantity: 1, unitPrice: 300000 });
    const un = await request(app).post(`${CL}/${e2.id}/unpaid`).set(tok.bend).send({ note: 'Satker tidak menganggarkan' });
    expect(un.body.data.settlementStatus).toBe('TIDAK_DIBAYAR');
    const sum = await request(app).get(`${CL}/summary`).set(tok.bend).query({ businessUnitId: unitTciId });
    const row = sum.body.data.satkers.find((s: any) => s.name === satkerName);
    const e1 = (await request(app).get(`${CL}/${entryIds[0]}`).set(tok.bend)).body.data;
    expect(Number(row.balance)).toBe(e1.totalAmount + e2.totalAmount);
    expect(Number(row.unpaid)).toBe(e2.totalAmount);
  });

  it('Transfer: nominal mutasi harus sama dengan total catatan; setelah diselesaikan ikut realisasi Internal UT', async () => {
    const [id1, id2] = entryIds.filter(Boolean).slice(0, 1).concat(entryIds.slice(-1));
    const e1 = (await request(app).get(`${CL}/${id1}`).set(tok.bend)).body.data;
    const e2 = (await request(app).get(`${CL}/${id2}`).set(tok.bend)).body.data;
    const total = e1.totalAmount + e2.totalAmount;
    const before = Number((await report()).body.data.totals.internalUt);

    const wrong = await bankLine(String(total + 1));
    const bad = await request(app)
      .post(`${CL}/settlements`)
      .set(tok.bend)
      .send({ entryIds: [id1, id2], method: 'TRANSFER', settlementDate: settleDay, bankStatementLineId: wrong.id });
    expect(bad.status).toBe(409);
    expect(bad.body.error.code).toBe('AMOUNT_MISMATCH');

    const ok = await bankLine(String(total));
    const res = await request(app)
      .post(`${CL}/settlements`)
      .set(tok.bend)
      .send({ entryIds: [id1, id2], method: 'TRANSFER', settlementDate: settleDay, bankStatementLineId: ok.id });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    settlementIds.push(res.body.data.id);
    expect(res.body.data.docNumber).toMatch(/\/CL-PL\/PMO\//);
    const line = await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: ok.id } });
    expect(line.matchStatus).toBe('MATCHED');
    expect(line.matchedEntityType).toBe('InternalLedgerSettlement');
    const after = (await request(app).get(`${CL}/${id2}`).set(tok.bend)).body.data;
    expect(after.settlementStatus).toBe('DISELESAIKAN');
    expect(after.settlement.method).toBe('TRANSFER');

    // Mutasi yang sama tidak bisa dipakai lagi, catatan yang sudah selesai tidak bisa diselesaikan lagi.
    const again = await request(app)
      .post(`${CL}/settlements`)
      .set(tok.bend)
      .send({ entryIds: [id1], method: 'POTONG_ANGGARAN', settlementDate: settleDay, referenceNo: 'SPM-1' });
    expect(again.status).toBe(409);

    const rep = (await report()).body.data;
    expect(Number(rep.totals.internalUt) - before).toBe(total);
  });

  it('Potong Anggaran wajib nomor dokumen dan tercatat sebagai sumber Potong Anggaran', async () => {
    const e3 = await recordedEntry({ quantity: 1, unitPrice: 250000 });
    const before = (await report()).body.data.sources.find((s: any) => s.code === 'POTONG_ANGGARAN');
    const noRef = await request(app).post(`${CL}/settlements`).set(tok.bend).send({ entryIds: [e3.id], method: 'POTONG_ANGGARAN', settlementDate: today });
    expect(noRef.status).toBe(400);
    expect(noRef.body.error.code).toBe('REFERENCE_REQUIRED');
    const res = await request(app)
      .post(`${CL}/settlements`)
      .set(tok.bend)
      .send({ entryIds: [e3.id], method: 'POTONG_ANGGARAN', settlementDate: settleDay, referenceNo: `SPM/${tag}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    settlementIds.push(res.body.data.id);
    const j = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: res.body.data.id }, include: { lines: true } });
    expect(j.lines.find((l) => Number(l.debit) > 0)?.accountCode).toBe(CL_ACCOUNTS.budgetCut.code);
    const after = (await report()).body.data.sources.find((s: any) => s.code === 'POTONG_ANGGARAN');
    expect(Number(after.amount) - Number(before?.amount ?? 0)).toBe(e3.totalAmount);
  });

  it('tanggal penyelesaian tidak boleh di masa depan atau sebelum tanggal pemakaian', async () => {
    const e = await recordedEntry({ quantity: 1, unitPrice: 120000 });
    const future = await request(app).post(`${CL}/settlements`).set(tok.bend).send({ entryIds: [e.id], method: 'POTONG_ANGGARAN', settlementDate: '2099-01-01', referenceNo: 'SPM-F' });
    expect(future.body.error.code).toBe('SETTLEMENT_DATE_FUTURE');
    const early = await request(app).post(`${CL}/settlements`).set(tok.bend).send({ entryIds: [e.id], method: 'POTONG_ANGGARAN', settlementDate: '2025-03-01', referenceNo: 'SPM-E' });
    expect(early.body.error.code).toBe('SETTLEMENT_BEFORE_USAGE');
  });

  it('Satker berbeda tidak bisa diselesaikan dalam satu penyelesaian', async () => {
    const other = await recordedEntry({ newSatkerName: undefined, customerId: (await prisma.customer.findFirstOrThrow({ where: { taxCollectorProfile: 'INTERNAL_UT', name: { not: satkerName } } })).id });
    const mine = await recordedEntry({ quantity: 1, unitPrice: 100000 });
    const res = await request(app)
      .post(`${CL}/settlements`)
      .set(tok.bend)
      .send({ entryIds: [other.id, mine.id], method: 'POTONG_ANGGARAN', settlementDate: settleDay, referenceNo: 'SPM-X' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MIXED_SATKER');
  });
});
