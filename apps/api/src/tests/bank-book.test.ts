import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { signAccessToken } from '../shared/security.js';

describe('Buku Bank Akuntansi', () => {
  const key = 'BANK-BOOK-' + randomUUID();
  const path = '/api/v1/accounting/bank-book';
  const month = '2093-03';
  const expenseCoa = '520901050100';
  const tokens: Record<string, string> = {};
  let bankIn = '';
  let bankOut = '';
  let bankShared = '';
  let inCoa = '';
  let outCoa = '';
  let unitId = '';
  let periodId = '';
  let bendaharaId = '';
  let importId = '';
  let originalNumber = '';
  let reversalNumber = '';
  const auth = (role: string) => ({ Authorization: 'Bearer ' + tokens[role] });
  const query = (bankAccountId: string, selectedMonth = month) => ({ bankAccountId, month: selectedMonth });

  async function postJournal(opts: { key: string; date: string; bankCoa: string; amount: string; debit: boolean; sourceType: string; sourceId?: string; reversedFromId?: string; status?: string }) {
    const number = key + '-' + opts.key;
    return prisma.journalEntry.create({
      data: {
        journalNumber: number,
        idempotencyKey: number,
        entryDate: new Date(opts.date),
        fiscalPeriodId: periodId,
        businessUnitId: unitId,
        sourceType: opts.sourceType,
        sourceId: opts.sourceId ?? null,
        sourceDocNumber: number,
        status: opts.status ?? 'POSTED',
        reversedFromId: opts.reversedFromId ?? null,
        createdById: bendaharaId,
        createdByName: 'Tes Buku Bank',
        totalDebit: opts.amount,
        totalCredit: opts.amount,
        description: number,
        lines: { create: [
          { accountCode: opts.bankCoa, description: 'Mutasi ' + number, debit: opts.debit ? opts.amount : '0', credit: opts.debit ? '0' : opts.amount },
          { accountCode: expenseCoa, description: 'Akun lawan', debit: opts.debit ? '0' : opts.amount, credit: opts.debit ? opts.amount : '0' },
        ] },
      },
    });
  }

  async function makePayment(suffix: string, date: string, amount: string) {
    const reference = key + '-' + suffix;
    const payment = await prisma.payment.create({
      data: { businessUnitId: unitId, bankAccountId: bankIn, receiptNumber: reference, referenceNo: reference, idempotencyKey: reference, grossAmount: amount, netAmount: amount, method: 'TRANSFER', receivedById: bendaharaId, receivedByName: 'Tes Buku Bank' },
    });
    await postJournal({ key: suffix, date, amount, bankCoa: inCoa, debit: true, sourceType: 'DIRECT_RECEIPT', sourceId: payment.id });
  }

  async function costHistory(suffix: string, date: string, bankAccountId: string, amount: string, status = 'POSTED') {
    const costId = key + '-' + suffix;
    const original = await postJournal({ key: suffix, date, amount, bankCoa: outCoa, debit: false, sourceType: 'COST_REQUEST_PAYMENT', sourceId: costId, status });
    await prisma.auditLog.create({
      data: {
        actorName: 'Tes Buku Bank',
        actorRole: 'BENDAHARA',
        action: 'COST_REQUEST_PAYMENT_POSTED',
        module: 'COST_REQUEST',
        entityType: 'CostRequest',
        entityId: costId,
        summary: 'Riwayat rekening pembayaran',
        afterData: { journalNumber: original.journalNumber, bankAccountId, paymentRef: 'REF-' + suffix },
      },
    });
    return original;
  }

  beforeAll(async () => {
    const [inAccount, outAccount, users] = await Promise.all([
      prisma.bankAccount.findUniqueOrThrow({ where: { code: 'BNK-MDR-01' } }),
      prisma.bankAccount.findUniqueOrThrow({ where: { code: 'BNK-BTN-01' } }),
      prisma.user.findMany({ where: { roleCode: { in: ['BENDAHARA', 'ACCOUNTING', 'STAFF_UNIT'] } } }),
    ]);
    // Saldo awal mencakup seluruh riwayat. Pisahkan rekening dari transaksi suite lain.
    // Satu COA penerimaan tunggal dan satu COA pengeluaran bersama untuk skenario ambigu.
    inCoa = key + '-IN';
    outCoa = key + '-OUT';
    await prisma.chartOfAccount.createMany({
      data: [inCoa, outCoa].map(code => ({ code, name: code, type: 'ASSET', normalBalance: 'DEBIT' })),
    });
    const createAccount = (template: typeof inAccount) => prisma.bankAccount.create({
      data: {
        code: key + '-' + template.code, domain: template.domain, glAccountCode: template.domain === 'PENERIMAAN' ? inCoa : outCoa,
        businessUnitId: template.businessUnitId, bankName: template.bankName, accountHolder: 'Tes Buku Bank',
        accountNumberMasked: '•••• 1234',
      },
    });
    bankIn = (await createAccount(inAccount)).id;
    bankOut = (await createAccount(outAccount)).id;
    unitId = outAccount.businessUnitId;
    for (const { id, email, fullName, roleCode, businessUnitId } of users) {
      tokens[roleCode] = signAccessToken({ userId: id, email, fullName, roleCode, businessUnitId });
    }
    bendaharaId = users.find((u) => u.roleCode === 'BENDAHARA')!.id;
    bankShared = (await prisma.bankAccount.create({
      data: { code: key, bankName: 'BTN Buku Bank', accountNumberMasked: '1234-5678-9321', accountHolder: 'Tes', glAccountCode: outCoa, domain: 'PENGELUARAN', businessUnitId: unitId },
    })).id;

    periodId = (await prisma.fiscalPeriod.create({
      data: { code: 'FP-' + month, name: 'Maret Buku Bank', startDate: new Date('2093-03-01'), endDate: new Date('2093-03-31T23:59:59Z') },
    })).id;
    await makePayment('previous', '2093-02-28T23:59:59+07:00', '100.05');
    await makePayment('march', '2093-03-01T00:00:00+07:00', '33.21');
    await makePayment('after', '2093-04-01T00:00:00+07:00', '15.03');
    const original = await costHistory('paid', '2093-03-10T08:00:00+07:00', bankOut, '25.02', 'REVERSED');
    originalNumber = original.journalNumber;
    await costHistory('other', '2093-03-10T08:00:00+07:00', bankShared, '13.11');
    reversalNumber = (await postJournal({ key: 'reverse', date: '2093-04-01T09:00:00+07:00', bankCoa: outCoa, amount: '25.02', debit: true, sourceType: 'COST_REQUEST_PAYMENT_REVERSAL', sourceId: original.sourceId!, reversedFromId: original.id })).journalNumber;
    await postJournal({ key: 'unknown', date: '2093-04-01T10:00:00+07:00', bankCoa: outCoa, amount: '50', debit: true, sourceType: 'MANUAL_JOURNAL' });
    importId = (await prisma.bankStatementImport.create({
      data: {
        importNumber: key,
        bankAccountId: bankIn,
        periodLabel: month,
        fileName: 'rekening-koran.xlsx',
        totalLines: 1,
        status: 'FINALIZED',
        importedById: bendaharaId,
        importedByName: 'Tes Buku Bank',
        lines: { create: [{ bankAccountId: bankIn, transactionDate: new Date('2093-03-01'), description: 'Transfer masuk', referenceNo: key, fingerprint: key, direction: 'CREDIT', amount: '33.21', matchStatus: 'MATCHED' }] },
      },
    })).id;
  });

  afterAll(async () => {
    await prisma.bankStatementBalance.deleteMany({ where: { bankAccountId: { in: [bankIn, bankOut, bankShared] }, month: { in: [month, '2093-04'] } } });
    if (importId) await prisma.bankStatementImport.delete({ where: { id: importId } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { startsWith: key } }, { entityType: 'BankStatementBalance', entityId: { in: [bankIn, bankOut] }, entityCode: { endsWith: '/' + month } }] } });
    await prisma.journalEntry.deleteMany({ where: { journalNumber: { startsWith: key } } });
    await prisma.payment.deleteMany({ where: { receiptNumber: { startsWith: key } } });
    await prisma.bankAccount.deleteMany({ where: { code: { startsWith: key } } });
    await prisma.chartOfAccount.deleteMany({ where: { code: { in: [inCoa, outCoa] }, name: { startsWith: key } } });
    if (periodId) await prisma.fiscalPeriod.delete({ where: { id: periodId } });
  });

  it('membatasi akses dan menyamarkan nomor rekening', async () => {
    expect((await request(app).get(path + '/accounts')).status).toBe(401);
    expect((await request(app).get(path).query(query(bankIn)).set(auth('STAFF_UNIT'))).status).toBe(403);
    const res = await request(app).get(path + '/accounts').set(auth('BENDAHARA'));
    expect(res.status).toBe(200);
    expect(res.body.data.accounts.find((account: { id: string }) => account.id === bankShared).number).toBe('•••• 9321');
    expect((await request(app).get(path).query(query(bankIn, '2093-13')).set(auth('ACCOUNTING'))).status).toBe(400);
  });

  it('memakai bulan Jakarta untuk saldo awal dan mutasi, dan menandai saldo rekening koran yang belum dicatat', async () => {
    const res = await request(app).get(path).query(query(bankIn)).set(auth('ACCOUNTING'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ openingBalance: '100.05', totalDebit: '33.21', totalCredit: '0.00', closingBalance: '133.26' });
    expect(res.body.data.entries).toMatchObject([{ date: '2093-03-01', runningBalance: '133.26' }]);
    expect(res.body.data.reconciliation).toMatchObject({ status: 'INCOMPLETE', statementCount: 1, evidence: null });
  });

  it('membedakan rekening dengan COA yang sama dan membawa pembalik ke bulan dan rekening yang tepat', async () => {
    const out = await request(app).get(path).query(query(bankOut)).set(auth('ACCOUNTING'));
    const other = await request(app).get(path).query(query(bankShared)).set(auth('ACCOUNTING'));
    const april = await request(app).get(path).query(query(bankOut, '2093-04')).set(auth('ACCOUNTING'));
    expect(out.body.data).toMatchObject({ closingBalance: '-25.02', entries: [{ journalNumber: originalNumber, bankReference: 'REF-paid' }] });
    expect(other.body.data).toMatchObject({ closingBalance: '-13.11', entries: [{ bankReference: 'REF-other' }] });
    expect(april.body.data).toMatchObject({
      openingBalance: '-25.02',
      closingBalance: '0.00',
      periodStatus: 'MISSING',
      entries: [{ journalNumber: reversalNumber, bankReference: 'REF-paid' }],
      reconciliation: { status: 'INCOMPLETE', ambiguous: [key + '-unknown'] },
    });
  });

  it('membandingkan kedua saldo dengan rekening koran dan mengaudit perubahan', async () => {
    const body = { openingBalance: '100.05', closingBalance: '133.27', reference: 'Rekening koran Maret', noActivity: false };
    const put = (role: string, data: object) => request(app).put(path + '/statement-balance').query(query(bankIn)).set(auth(role)).send(data);
    expect((await put('ACCOUNTING', body)).status).toBe(403);
    expect((await put('BENDAHARA', { ...body, closingBalance: '100.05', noActivity: true })).status).toBe(409);
    expect((await put('BENDAHARA', body)).status).toBe(200);
    const difference = await request(app).get(path).query(query(bankIn)).set(auth('BENDAHARA'));
    expect(difference.body.data.reconciliation).toMatchObject({ status: 'DIFFERENCE', openingDifference: '0.00', closingDifference: '-0.01' });
    expect((await put('BENDAHARA', { ...body, closingBalance: '133.26' })).status).toBe(200);
    const match = await request(app).get(path).query(query(bankIn)).set(auth('BENDAHARA'));
    expect(match.body.data.reconciliation).toMatchObject({ status: 'MATCHED', openingDifference: '0.00', closingDifference: '0.00' });
    const oldExport = await request(app).get(path + '/export').query({ ...query(bankIn), revision: difference.body.data.revision }).set(auth('BENDAHARA'));
    expect(oldExport.status).toBe(409);
    const audits = await prisma.auditLog.findMany({ where: { entityId: bankIn, action: 'BANK_STATEMENT_BALANCE_RECORDED', entityCode: { endsWith: '/' + month } } });
    expect(audits).toHaveLength(2);
  });

  it('mengekspor mutasi dan saldo yang sama sebagai Excel', async () => {
    const visible = await request(app).get(path).query(query(bankIn)).set(auth('ACCOUNTING'));
    const res = await request(app).get(path + '/export').query({ ...query(bankIn), revision: visible.body.data.revision }).set(auth('ACCOUNTING')).buffer(true)
      .parse((incoming, done) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(month + '.xlsx');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body);
    const sheet = workbook.getWorksheet('Buku Bank')!;
    const last = sheet.getRow(sheet.rowCount);
    expect([last.getCell(6).value, last.getCell(7).value, last.getCell(8).value]).toEqual([33.21, 0, 133.26]);
    expect(sheet.getRow(sheet.rowCount - 1).getCell(3).value).toBe(key + '-march');
  });

  it('menampilkan hasil Buku Bank per rekening di checklist bulan yang sama', async () => {
    const res = await request(app).get('/api/v1/siklus/bulan/' + periodId).set(auth('ACCOUNTING'));
    expect(res.status).toBe(200);
    expect(res.body.data.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'buku_bank_' + bankIn, ok: true, required: false, link: '/laporan/buku-bank?bankAccountId=' + bankIn + '&month=' + month }),
      expect.objectContaining({ key: 'buku_bank_' + bankOut, ok: false, required: false }),
    ]));
  });
  it('BKU menggabungkan kas dan rekening tanpa menggandakan transfer internal', async () => {
    const cashPath = '/api/v1/accounting/cash-book';
    const cashCoa = '110101010100';
    const selectedMonth = '2093-05';
    const transfer = await prisma.journalEntry.create({
      data: {
        journalNumber: key + '-transfer',
        idempotencyKey: key + '-transfer',
        entryDate: new Date('2093-05-01T10:00:00+07:00'),
        fiscalPeriodId: periodId,
        businessUnitId: unitId,
        sourceType: 'CASH_DEPOSIT',
        sourceDocNumber: 'TES-TRANSFER',
        createdById: bendaharaId,
        createdByName: 'Tes BKU',
        description: 'Setor kas ke bank',
        totalDebit: '20.01',
        totalCredit: '20.01',
        lines: { create: [
          { accountCode: inCoa, description: 'Setor kas ke bank', debit: '20.01', credit: '0' },
          { accountCode: cashCoa, description: 'Keluar dari kas fisik', debit: '0', credit: '20.01' },
        ] },
      },
    });
    const requestScope = (scope: string) => request(app).get(cashPath).query({ month: selectedMonth, scope }).set(auth('ACCOUNTING'));
    const combined = await requestScope('GABUNGAN');
    expect(combined.status).toBe(200);
    expect(combined.body.data).toMatchObject({
      totalIn: '0.00', totalOut: '0.00', totalTransfer: '20.01',
      rows: [{ journalNumber: transfer.journalNumber, transfer: '20.01' }],
    });
    expect(combined.body.data.closing).toBe(combined.body.data.opening);
    expect((await requestScope('PENERIMAAN')).body.data).toMatchObject({ totalIn: '20.01', totalOut: '0.00', totalTransfer: '0.00' });
    expect((await requestScope('PENGELUARAN')).body.data.rows).toEqual([]);
    expect((await request(app).get(cashPath).query({ month: selectedMonth }).set(auth('STAFF_UNIT'))).status).toBe(403);

    const exportRequest = await request(app).get(cashPath + '/export').query({ month: selectedMonth, revision: combined.body.data.revision }).set(auth('ACCOUNTING')).buffer(true)
      .parse((incoming, done) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(exportRequest.status).toBe(200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(exportRequest.body);
    const sheet = workbook.getWorksheet('BKU PMO')!;
    expect(sheet.getRow(sheet.rowCount).getCell(8).value).toBe(20.01);
    expect(sheet.getRow(sheet.rowCount).getCell(9).value).toBe(Number(combined.body.data.closing));
  });

});
