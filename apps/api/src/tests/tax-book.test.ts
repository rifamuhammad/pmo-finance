import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * Buku Pajak Bulanan:
 * - Mutasi bulanan berbasis jurnal kewajiban pajak (saldo awal, potong/pungut, setor/pembalik, saldo berjalan, saldo akhir).
 * - Kasus lintas bulan: PPh dipotong Desember -> saldo akhir Desember terbawa ke saldo awal Januari -> disetor Januari.
 * - Pembedaan PPN tagihan pengadaan vendor (beban, info terpisah) vs PPN Keluaran yang benar-benar dipungut di jurnal.
 * - Jurnal pembalik dihitung pada tanggal masing-masing (tidak hilang dan tidak ganda).
 * - Ekspor Excel (.xlsx) menggunakan sumber hitungan yang sama dengan layar + pengecekan revision.
 */
describe('Buku Pajak Bulanan', () => {
  const tag = `TB${Date.now().toString(36)}${randomUUID().slice(0, 6)}`.toUpperCase();
  const password = `TaxBook!${tag}`;
  const email = (k: string) => `taxbook.${k}.${tag.toLowerCase()}@test.local`;
  const roleAllowed = `TEST_TB_VIEW_${tag}`;
  const roleBlocked = `TEST_TB_NONE_${tag}`;
  const decMonth = '2022-12';
  const janMonth = '2023-01';
  const tokens: Record<string, string> = {};

  let unitId = '';
  let bankId = '';
  let bankGl = '';
  let decPeriodId = '';
  let janPeriodId = '';
  let fy2022Id = '';
  let fundId = '';
  let budgetId = '';
  let crId = '';
  let crDoc = `PGJ-${tag}`;
  let crJournalNumber = '';
  let remittanceId = '';
  let remittanceRef = `NTPN${tag}`;
  let paymentId = '';
  let ppnJournalNumber = '';
  let revOrigJournalId = '';
  let revJournalNumber = '';
  let bendaharaId = '';
  const createdJournalIds: string[] = [];

  const auth = (k: 'bendahara' | 'staf') => ({ Authorization: `Bearer ${tokens[k]}` });

  beforeAll(async () => {
    const cc = await prisma.costCenter.findFirstOrThrow({ where: { isActive: true }, orderBy: { code: 'asc' } });
    unitId = cc.businessUnitId;

    const bank = await prisma.bankAccount.findFirstOrThrow({ where: { isActive: true }, orderBy: { code: 'asc' } });
    bankId = bank.id;
    bankGl = bank.glAccountCode;

    await prisma.role.create({
      data: { code: roleAllowed, name: roleAllowed, description: 'Tes Buku Pajak', permissions: ['procurement:finalize', 'report:view', 'accounting:view'] },
    });
    await prisma.role.create({
      data: { code: roleBlocked, name: roleBlocked, description: 'Tes Buku Pajak tanpa izin', permissions: ['costrequest:view'] },
    });
    for (const [k, r] of [['bendahara', roleAllowed], ['staf', roleBlocked]] as const) {
      const u = await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} ${tag}`, passwordHash: hashPassword(password), roleCode: r, isDemoData: false },
      });
      if (k === 'bendahara') bendaharaId = u.id;
      const login = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      tokens[k] = login.body.data.token;
    }

    const fy = await prisma.fiscalPeriod.create({
      data: {
        code: `FY-2022-${tag}`,
        name: `Tahun 2022 ${tag}`,
        startDate: new Date('2022-01-01T00:00:00+07:00'),
        endDate: new Date('2022-12-31T23:59:59+07:00'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    fy2022Id = fy.id;

    const decP = await prisma.fiscalPeriod.upsert({
      where: { code: `FP-${decMonth}` },
      update: { status: 'OPEN', isClosed: false },
      create: {
        code: `FP-${decMonth}`,
        name: 'Desember 2022',
        startDate: new Date('2022-12-01T00:00:00+07:00'),
        endDate: new Date('2022-12-31T23:59:59+07:00'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    decPeriodId = decP.id;

    const janP = await prisma.fiscalPeriod.upsert({
      where: { code: `FP-${janMonth}` },
      update: { status: 'OPEN', isClosed: false },
      create: {
        code: `FP-${janMonth}`,
        name: 'Januari 2023',
        startDate: new Date('2023-01-01T00:00:00+07:00'),
        endDate: new Date('2023-01-31T23:59:59+07:00'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    janPeriodId = janP.id;

    const fund = await prisma.fundSource.create({ data: { code: `FS-${tag}`, name: `Dana ${tag}`, type: 'BLOCK_GRANT' } });
    fundId = fund.id;

    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-${tag}`,
        title: `DRAUK ${tag}`,
        businessUnitId: unitId,
        fiscalPeriodId: fy2022Id,
        fundSourceId: fundId,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: new Prisma.Decimal(10_000_000),
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        isDemoData: false,
        lines: {
          create: [{ costCenterId: cc.id, accountCode: '520201010100', category: 'OPEX', description: 'Pos tes pajak', allocatedAmount: new Prisma.Decimal(10_000_000) }],
        },
      },
      include: { lines: true },
    });
    budgetId = b.id;

    // 1. Pengadaan dibayar Desember 2022: Rp 1.110.000 INCL_PPN -> DPP 1.000.000, PPN tagihan 110.000 (beban), PPh 23 2% = 20.000.
    const crJournal = await prisma.journalEntry.create({
      data: {
        journalNumber: `JV-${tag}-CR`,
        idempotencyKey: `JV-${tag}-CR`,
        entryDate: new Date('2022-12-20T04:00:00.000Z'), // 2022-12-20 11:00 WIB
        fiscalPeriodId: decPeriodId,
        businessUnitId: unitId,
        sourceType: 'COST_REQUEST_PAYMENT',
        sourceDocNumber: crDoc,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal(1_110_000),
        totalCredit: new Prisma.Decimal(1_110_000),
        description: `Pembayaran ${crDoc}: Jasa servis AC`,
        lines: {
          create: [
            { accountCode: '520201010100', description: `Realisasi ${crDoc}`, debit: new Prisma.Decimal(1_110_000), credit: new Prisma.Decimal(0) },
            { accountCode: bankGl, description: `Transfer ${crDoc}`, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(1_090_000) },
            { accountCode: '210201010300', description: `PPh dipotong ${crDoc} (PPH23 2%)`, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(20_000) },
          ],
        },
      },
    });
    crJournalNumber = crJournal.journalNumber;
    createdJournalIds.push(crJournal.id);

    const cr = await prisma.costRequest.create({
      data: {
        docNumber: crDoc,
        businessUnitId: unitId,
        budgetId,
        title: 'Jasa servis AC Desember',
        status: 'SELESAI',
        totalAmount: new Prisma.Decimal(1_110_000),
        priceAmount: new Prisma.Decimal(1_110_000),
        priceBasis: 'INCL_PPN',
        ppnIncluded: true,
        pphType: 'PPH23',
        pphRate: new Prisma.Decimal(2),
        paidAt: new Date('2022-12-20T04:00:00.000Z'),
        paidFromBankAccountId: bankId,
        paymentJournalId: crJournal.id,
        paymentCount: 1,
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        items: {
          create: [
            {
              budgetLineId: b.lines[0].id,
              name: 'Servis AC',
              costType: 'VARIABLE',
              quantity: new Prisma.Decimal(1),
              unitPrice: new Prisma.Decimal(1_110_000),
              totalAmount: new Prisma.Decimal(1_110_000),
            },
          ],
        },
      },
    });
    crId = cr.id;
    await prisma.journalEntry.update({ where: { id: crJournal.id }, data: { sourceId: crId } });
  });

  afterAll(async () => {
    const rem = await prisma.taxRemittance.findMany({ where: { reference: { startsWith: `NTPN${tag}` } }, select: { id: true } });
    const remIds = rem.map((r) => r.id);
    const remJournals = await prisma.journalEntry.findMany({ where: { sourceType: 'TAX_REMITTANCE', sourceId: { in: remIds } }, select: { id: true } });
    const allJIds = [...new Set([...createdJournalIds, ...remJournals.map((j) => j.id)])];
    await prisma.journalLine.deleteMany({ where: { journalEntryId: { in: allJIds } } });
    await prisma.journalEntry.updateMany({ where: { id: { in: allJIds } }, data: { reversedFromId: null } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: allJIds } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: remIds } } });
    await prisma.taxRemittance.deleteMany({ where: { id: { in: remIds } } });
    if (paymentId) await prisma.payment.deleteMany({ where: { id: paymentId } });
    if (crId) await prisma.costRequest.deleteMany({ where: { id: crId } });
    if (budgetId) await prisma.budget.deleteMany({ where: { id: budgetId } });
    if (fundId) await prisma.fundSource.deleteMany({ where: { id: fundId } });
    if (decPeriodId) await prisma.fiscalPeriod.deleteMany({ where: { id: decPeriodId } });
    if (janPeriodId) await prisma.fiscalPeriod.deleteMany({ where: { id: janPeriodId } });
    if (fy2022Id) await prisma.fiscalPeriod.deleteMany({ where: { id: fy2022Id } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'taxbook.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: [roleAllowed, roleBlocked] } } });
  });

  it('1. memisahkan PPN tagihan vendor dari kewajiban pajak dan hanya memuat jenis pajak yang punya data', async () => {
    const res = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}`).set(auth('bendahara'));
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.month).toBe(decMonth);
    expect(d.openingBalance).toBe('0.00');
    expect(d.totalWithheld).toBe('20000.00');
    expect(d.totalRemitted).toBe('0.00');
    expect(d.closingBalance).toBe('20000.00');
    expect(d.accounts).toHaveLength(1);
    expect(d.accounts[0]).toMatchObject({
      accountCode: '210201010300',
      taxType: 'PPH23',
      openingBalance: '0.00',
      totalWithheld: '20000.00',
      totalRemitted: '0.00',
      closingBalance: '20000.00',
    });
    expect(d.entries).toHaveLength(1);
    expect(d.entries[0]).toMatchObject({
      date: '2022-12-20',
      accountCode: '210201010300',
      taxPeriod: decMonth,
      reference: crDoc,
      journalNumber: crJournalNumber,
      withheld: '20000.00',
      remitted: '0.00',
      runningBalance: '20000.00',
    });
    // PPN tagihan vendor (Rp 110.000) tampil terpisah, tidak masuk saldo kewajiban pajak.
    expect(d.invoicePpnInfo.totalAmount).toBe('110000.00');
    expect(d.invoicePpnInfo.transactionCount).toBe(1);
  });

  it('2. membawa saldo akhir Desember ke saldo awal Januari saat PPh Desember disetor di Januari', async () => {
    const setor = await request(app)
      .post('/api/v1/buku-pajak/setor')
      .set(auth('bendahara'))
      .send({ period: decMonth, pphType: 'PPH23', paidAt: '2023-01-10', reference: remittanceRef, bankAccountId: bankId });
    expect(setor.status).toBe(201);
    remittanceId = setor.body.data.id;

    // Desember tetap menyimpan potongan dan saldo akhir 20.000 (belum berkurang oleh setoran Januari).
    const decRes = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}`).set(auth('bendahara'));
    expect(decRes.status).toBe(200);
    expect(decRes.body.data.openingBalance).toBe('0.00');
    expect(decRes.body.data.totalWithheld).toBe('20000.00');
    expect(decRes.body.data.totalRemitted).toBe('0.00');
    expect(decRes.body.data.closingBalance).toBe('20000.00');

    // Januari membawa saldo awal 20.000, mencatat setoran 20.000 dengan NTPN dan nomor jurnal, lalu saldo akhir 0.
    const janRes = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${janMonth}`).set(auth('bendahara'));
    expect(janRes.status).toBe(200);
    const jan = janRes.body.data;
    expect(jan.openingBalance).toBe('20000.00');
    expect(jan.totalWithheld).toBe('0.00');
    expect(jan.totalRemitted).toBe('20000.00');
    expect(jan.closingBalance).toBe('0.00');
    expect(jan.entries).toHaveLength(1);
    expect(jan.entries[0]).toMatchObject({
      date: '2023-01-10',
      accountCode: '210201010300',
      taxPeriod: decMonth,
      reference: remittanceRef,
      sourceType: 'TAX_REMITTANCE',
      withheld: '0.00',
      remitted: '20000.00',
      runningBalance: '0.00',
    });
    expect(jan.entries[0].journalNumber).toBeTruthy();
  });

  it('3. memasukkan PPN Keluaran yang benar-benar dipungut di jurnal dan mendukung filter akun pajak', async () => {
    const pay = await prisma.payment.create({
      data: {
        businessUnitId: unitId,
        bankAccountId: bankId,
        receiptNumber: `KU-${tag}`,
        referenceNo: `KU-${tag}`,
        idempotencyKey: `KU-${tag}`,
        grossAmount: new Prisma.Decimal(1_120_000),
        netAmount: new Prisma.Decimal(1_120_000),
        method: 'TRANSFER',
        payerName: 'PT Pelanggan Uji',
        receivedById: bendaharaId,
        receivedByName: `Tes bendahara ${tag}`,
      },
    });
    paymentId = pay.id;

    const jPpn = await prisma.journalEntry.create({
      data: {
        journalNumber: `JV-${tag}-PPN`,
        idempotencyKey: `JV-${tag}-PPN`,
        entryDate: new Date('2022-12-22T03:00:00.000Z'),
        fiscalPeriodId: decPeriodId,
        businessUnitId: unitId,
        sourceType: 'DIRECT_RECEIPT',
        sourceId: paymentId,
        sourceDocNumber: `KU-${tag}`,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal(1_120_000),
        totalCredit: new Prisma.Decimal(1_120_000),
        description: `Penerimaan langsung KU-${tag}`,
        lines: {
          create: [
            { accountCode: bankGl, description: `Kas masuk KU-${tag}`, debit: new Prisma.Decimal(1_120_000), credit: new Prisma.Decimal(0) },
            { accountCode: '420301090100', description: `Pendapatan KU-${tag}`, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(1_000_000) },
            { accountCode: '210202010100', description: `Utang PPN Keluaran 12% (KU-${tag})`, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(120_000) },
          ],
        },
      },
    });
    ppnJournalNumber = jPpn.journalNumber;
    createdJournalIds.push(jPpn.id);

    const allDec = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}`).set(auth('bendahara'));
    expect(allDec.status).toBe(200);
    expect(allDec.body.data.totalWithheld).toBe('140000.00');
    expect(allDec.body.data.closingBalance).toBe('140000.00');
    expect(allDec.body.data.invoicePpnInfo.totalAmount).toBe('110000.00');

    const ppnOnly = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}&taxAccount=210202010100`).set(auth('bendahara'));
    expect(ppnOnly.status).toBe(200);
    expect(ppnOnly.body.data.totalWithheld).toBe('120000.00');
    expect(ppnOnly.body.data.closingBalance).toBe('120000.00');
    expect(ppnOnly.body.data.entries).toHaveLength(1);
    expect(ppnOnly.body.data.entries[0]).toMatchObject({
      accountCode: '210202010100',
      reference: `KU-${tag}`,
      journalNumber: ppnJournalNumber,
      counterparty: 'PT Pelanggan Uji',
    });
  });

  it('4. menghitung jurnal asli dan pembalik sesuai bulan masing-masing', async () => {
    const orig = await prisma.journalEntry.create({
      data: {
        journalNumber: `JV-${tag}-ORIG`,
        idempotencyKey: `JV-${tag}-ORIG`,
        entryDate: new Date('2022-12-28T05:00:00.000Z'),
        fiscalPeriodId: decPeriodId,
        businessUnitId: unitId,
        sourceType: 'COST_REQUEST_PAYMENT',
        sourceDocNumber: `PGJ-REV-${tag}`,
        status: 'REVERSED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal(1_000_000),
        totalCredit: new Prisma.Decimal(1_000_000),
        description: `Pembayaran PGJ-REV-${tag}`,
        lines: {
          create: [
            { accountCode: '520201010100', description: 'Beban barang', debit: new Prisma.Decimal(1_000_000), credit: new Prisma.Decimal(0) },
            { accountCode: bankGl, description: 'Bank', debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(985_000) },
            { accountCode: '210201010200', description: `PPh 22 dipotong PGJ-REV-${tag}`, debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(15_000) },
          ],
        },
      },
    });
    revOrigJournalId = orig.id;
    createdJournalIds.push(orig.id);

    const rev = await prisma.journalEntry.create({
      data: {
        journalNumber: `JV-${tag}-REV`,
        idempotencyKey: `JV-${tag}-REV`,
        entryDate: new Date('2023-01-03T05:00:00.000Z'),
        fiscalPeriodId: janPeriodId,
        businessUnitId: unitId,
        sourceType: 'REVERSAL',
        sourceDocNumber: `PGJ-REV-${tag}`,
        reversedFromId: revOrigJournalId,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal(1_000_000),
        totalCredit: new Prisma.Decimal(1_000_000),
        description: `Pembalik pembayaran PGJ-REV-${tag}`,
        lines: {
          create: [
            { accountCode: '520201010100', description: 'Pembalik beban barang', debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(1_000_000) },
            { accountCode: bankGl, description: 'Pembalik bank', debit: new Prisma.Decimal(985_000), credit: new Prisma.Decimal(0) },
            { accountCode: '210201010200', description: `Pembalik PPh 22 PGJ-REV-${tag}`, debit: new Prisma.Decimal(15_000), credit: new Prisma.Decimal(0) },
          ],
        },
      },
    });
    revJournalNumber = rev.journalNumber;
    createdJournalIds.push(rev.id);

    const decPph22 = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}&taxAccount=210201010200`).set(auth('bendahara'));
    expect(decPph22.status).toBe(200);
    expect(decPph22.body.data.closingBalance).toBe('15000.00');

    const janPph22 = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${janMonth}&taxAccount=210201010200`).set(auth('bendahara'));
    expect(janPph22.status).toBe(200);
    expect(janPph22.body.data.openingBalance).toBe('15000.00');
    expect(janPph22.body.data.totalRemitted).toBe('15000.00');
    expect(janPph22.body.data.closingBalance).toBe('0.00');
    expect(janPph22.body.data.entries[0]).toMatchObject({
      date: '2023-01-03',
      journalNumber: revJournalNumber,
      isReversal: true,
      remitted: '15000.00',
      runningBalance: '0.00',
    });
  });

  it('5. mengekspor Excel yang angkanya sama persis dengan layar dan menolak revision usang', async () => {
    const screen = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${janMonth}`).set(auth('bendahara'));
    expect(screen.status).toBe(200);
    const data = screen.body.data;

    const stale = await request(app)
      .get(`/api/v1/buku-pajak/mutasi/export?month=${janMonth}&revision=${'0'.repeat(64)}`)
      .set(auth('bendahara'));
    expect(stale.status).toBe(409);

    const exp = await request(app)
      .get(`/api/v1/buku-pajak/mutasi/export?month=${janMonth}&revision=${data.revision}`)
      .set(auth('bendahara'))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(exp.status).toBe(200);
    expect(exp.headers['content-type']).toContain('spreadsheetml.sheet');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(exp.body);
    const ws = wb.getWorksheet('Mutasi Buku Pajak');
    expect(ws).toBeTruthy();

    const rows: unknown[][] = [];
    ws!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
    const openingRow = rows.find((r) => r[4] === 'Saldo awal');
    const totalRow = rows.find((r) => r[4] === 'Total dan saldo akhir');
    expect(openingRow?.[9]).toBe(Number(data.openingBalance));
    expect(totalRow?.[7]).toBe(Number(data.totalWithheld));
    expect(totalRow?.[8]).toBe(Number(data.totalRemitted));
    expect(totalRow?.[9]).toBe(Number(data.closingBalance));

    for (const entry of data.entries) {
      const matched = rows.find((r) => r[6] === entry.journalNumber && r[2] === entry.accountCode);
      expect(matched).toBeTruthy();
      expect(matched?.[5]).toBe(entry.reference);
      expect(matched?.[7]).toBe(Number(entry.withheld));
      expect(matched?.[8]).toBe(Number(entry.remitted));
      expect(matched?.[9]).toBe(Number(entry.runningBalance));
    }

    const summaryWs = wb.getWorksheet('Ringkasan per Jenis');
    expect(summaryWs).toBeTruthy();
  });

  it('6. mengurutkan mutasi pada tanggal Jakarta yang sama berdasarkan nomor jurnal agar potong tampil sebelum setor', async () => {
    const jPotong = await prisma.journalEntry.create({
      data: {
        journalNumber: `JV-${tag}-SAME-0001`,
        idempotencyKey: `JV-${tag}-SAME-0001`,
        entryDate: new Date('2023-01-20T04:00:00.000Z'), // 2023-01-20 11:00 WIB
        fiscalPeriodId: janPeriodId,
        businessUnitId: unitId,
        sourceType: 'COST_REQUEST_PAYMENT',
        sourceDocNumber: `PGJ-SAME-${tag}`,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal(100_000),
        totalCredit: new Prisma.Decimal(100_000),
        description: `Potong PPh 4(2) hari sama`,
        lines: {
          create: [
            { accountCode: '520201010100', description: 'Beban sewa', debit: new Prisma.Decimal(100_000), credit: new Prisma.Decimal(0) },
            { accountCode: bankGl, description: 'Bank', debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(90_000) },
            { accountCode: '210201010500', description: 'Potong PPh 4(2)', debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(10_000) },
          ],
        },
      },
    });
    const jSetor = await prisma.journalEntry.create({
      data: {
        journalNumber: `JV-${tag}-SAME-0002`,
        idempotencyKey: `JV-${tag}-SAME-0002`,
        entryDate: new Date('2023-01-19T17:00:00.000Z'), // 2023-01-20 00:00 WIB (timestamp UTC lebih awal, tanggal Jakarta sama)
        fiscalPeriodId: janPeriodId,
        businessUnitId: unitId,
        sourceType: 'TAX_REMITTANCE',
        sourceDocNumber: `NTPNSAME${tag}`,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal(10_000),
        totalCredit: new Prisma.Decimal(10_000),
        description: `Setor PPh 4(2) hari sama`,
        lines: {
          create: [
            { accountCode: '210201010500', description: 'Setor PPh 4(2)', debit: new Prisma.Decimal(10_000), credit: new Prisma.Decimal(0) },
            { accountCode: bankGl, description: 'Bank', debit: new Prisma.Decimal(0), credit: new Prisma.Decimal(10_000) },
          ],
        },
      },
    });
    createdJournalIds.push(jPotong.id, jSetor.id);

    const res = await request(app).get(`/api/v1/buku-pajak/mutasi?month=${janMonth}&taxAccount=210201010500`).set(auth('bendahara'));
    expect(res.status).toBe(200);
    expect(res.body.data.entries).toHaveLength(2);
    expect(res.body.data.entries[0]).toMatchObject({
      date: '2023-01-20',
      journalNumber: jPotong.journalNumber,
      withheld: '10000.00',
      runningBalance: '10000.00',
    });
    expect(res.body.data.entries[1]).toMatchObject({
      date: '2023-01-20',
      journalNumber: jSetor.journalNumber,
      remitted: '10000.00',
      runningBalance: '0.00',
    });
  });

  it('7. menolak pengguna tanpa izin dan parameter bulan tidak valid', async () => {
    expect((await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}`).set(auth('staf'))).status).toBe(403);
    expect((await request(app).get(`/api/v1/buku-pajak/mutasi/export?month=${decMonth}`).set(auth('staf'))).status).toBe(403);
    expect((await request(app).get('/api/v1/buku-pajak/mutasi?month=2022-13').set(auth('bendahara'))).status).toBe(400);
    expect((await request(app).get(`/api/v1/buku-pajak/mutasi?month=${decMonth}&taxAccount=999999999999`).set(auth('bendahara'))).status).toBe(400);
  });
});
