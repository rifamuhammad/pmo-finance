import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * Fitur 2 Akuntansi: Konsistensi Buku Besar, Neraca Saldo, Neraca Lajur, dan Laporan Keuangan (termasuk Arus Kas).
 * Memakai tahun terisolasi 2096-12 -> 2097-01 agar tidak bentrok dengan tes lain.
 */
describe('Konsistensi Buku Besar, Neraca Lajur, dan Laporan Keuangan', () => {
  const tag = `AC${Date.now().toString(36)}${randomUUID().slice(0, 6)}`.toUpperCase();
  const password = `AccTest!${tag}`;
  const email = `acc.consistency.${tag.toLowerCase()}@test.local`;
  const suspenseCode = `99${Date.now().toString().slice(-10)}`;

  let token = '';
  let userId = '';
  let unitAId = '';
  let unitBId = '';
  let dec2096Id = '';
  let jan2097Id = '';
  let bankOutId = '';
  let bankOutCoa = '';
  let unclassifiedJournalNumber = '';
  const createdJournalIds: string[] = [];

  const auth = () => ({ Authorization: `Bearer ${token}` });

  async function createJournal(opts: {
    suffix: string;
    entryDate: Date;
    fiscalPeriodId: string;
    businessUnitId: string;
    sourceType: string;
    entryKind?: string;
    status?: string;
    reversedFromId?: string;
    description: string;
    lines: Array<{ accountCode: string; debit: number; credit: number; description?: string }>;
  }) {
    const number = `JRN-${tag}-${opts.suffix}`;
    const total = opts.lines.reduce((s, l) => s + l.debit, 0);
    const j = await prisma.journalEntry.create({
      data: {
        journalNumber: number,
        idempotencyKey: number,
        entryDate: opts.entryDate,
        fiscalPeriodId: opts.fiscalPeriodId,
        businessUnitId: opts.businessUnitId,
        sourceType: opts.sourceType,
        sourceDocNumber: number,
        entryKind: opts.entryKind ?? 'UMUM',
        status: opts.status ?? 'POSTED',
        reversedFromId: opts.reversedFromId ?? null,
        createdById: userId,
        createdByName: `Tes ${tag}`,
        totalDebit: new Prisma.Decimal(total),
        totalCredit: new Prisma.Decimal(total),
        description: opts.description,
        lines: {
          create: opts.lines.map((l) => ({
            accountCode: l.accountCode,
            description: l.description ?? opts.description,
            debit: new Prisma.Decimal(l.debit),
            credit: new Prisma.Decimal(l.credit),
          })),
        },
      },
    });
    createdJournalIds.push(j.id);
    return j;
  }

  beforeAll(async () => {
    const units = await prisma.businessUnit.findMany({ where: { isActive: true }, orderBy: { code: 'asc' }, take: 2 });
    expect(units.length).toBeGreaterThanOrEqual(2);
    unitAId = units[0].id;
    unitBId = units[1].id;

    const bankOut = await prisma.bankAccount.findFirstOrThrow({ where: { isActive: true, domain: 'PENGELUARAN' }, orderBy: { code: 'asc' } });
    bankOutId = bankOut.id;
    bankOutCoa = bankOut.glAccountCode;

    const u = await prisma.user.create({
      data: { email, fullName: `Tes Konsistensi ${tag}`, passwordHash: hashPassword(password), roleCode: 'ACCOUNTING', isDemoData: false },
    });
    userId = u.id;
    const login = await request(app).post('/api/v1/auth/login').send({ email, password });
    token = login.body.data.token;

    const dec = await prisma.fiscalPeriod.create({
      data: {
        code: `FP-2096-12-${tag}`,
        name: `Desember 2096 ${tag}`,
        startDate: new Date('2096-12-01T00:00:00.000Z'),
        endDate: new Date('2096-12-31T23:59:59.000Z'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    dec2096Id = dec.id;

    const jan = await prisma.fiscalPeriod.create({
      data: {
        code: `FP-2097-01-${tag}`,
        name: `Januari 2097 ${tag}`,
        startDate: new Date('2097-01-01T00:00:00.000Z'),
        endDate: new Date('2097-01-31T23:59:59.000Z'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    jan2097Id = jan.id;

    // --- DESEMBER 2096 (Unit A) ---
    // 1. Jurnal historis memakai akun legacy 1-1120 dan 3-1100 (500.000).
    await createJournal({
      suffix: '2096-01',
      entryDate: new Date('2096-12-05T03:00:00.000Z'),
      fiscalPeriodId: dec2096Id,
      businessUnitId: unitAId,
      sourceType: 'MANUAL_JOURNAL',
      description: 'Saldo modal kerja historis (akun lama)',
      lines: [
        { accountCode: '1-1120', debit: 500_000, credit: 0 },
        { accountCode: '3-1100', debit: 0, credit: 500_000 },
      ],
    });
    // 2. Pendapatan 1.000.000 ke Bank Mandiri (110102010100).
    await createJournal({
      suffix: '2096-02',
      entryDate: new Date('2096-12-10T03:00:00.000Z'),
      fiscalPeriodId: dec2096Id,
      businessUnitId: unitAId,
      sourceType: 'DIRECT_RECEIPT',
      description: 'Penerimaan layanan Desember 2096',
      lines: [
        { accountCode: '110102010100', debit: 1_000_000, credit: 0 },
        { accountCode: '420301010100', debit: 0, credit: 1_000_000 },
      ],
    });
    // 3. Beban 300.000 dari Bank Pengeluaran.
    await createJournal({
      suffix: '2096-03',
      entryDate: new Date('2096-12-20T03:00:00.000Z'),
      fiscalPeriodId: dec2096Id,
      businessUnitId: unitAId,
      sourceType: 'COST_REQUEST_PAYMENT',
      description: 'Pembayaran beban Desember 2096',
      lines: [
        { accountCode: '520901050100', debit: 300_000, credit: 0 },
        { accountCode: bankOutCoa, debit: 0, credit: 300_000 },
      ],
    });

    // --- JANUARI 2097 (Unit A) ---
    // 4. Jurnal dibalik + pembaliknya (200.000 -> neto 0).
    const origRev = await createJournal({
      suffix: '2097-01',
      entryDate: new Date('2097-01-10T04:00:00.000Z'),
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitAId,
      sourceType: 'COST_REQUEST_PAYMENT',
      status: 'REVERSED',
      description: 'Pembayaran salah input (dibalik)',
      lines: [
        { accountCode: '520901050100', debit: 200_000, credit: 0 },
        { accountCode: bankOutCoa, debit: 0, credit: 200_000 },
      ],
    });
    await createJournal({
      suffix: '2097-02',
      entryDate: new Date('2097-01-10T05:00:00.000Z'),
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitAId,
      sourceType: 'REVERSAL',
      reversedFromId: origRev.id,
      description: 'Pembalik pembayaran salah input',
      lines: [
        { accountCode: '520901050100', debit: 0, credit: 200_000 },
        { accountCode: bankOutCoa, debit: 200_000, credit: 0 },
      ],
    });
    // 5. Pembayaran beban 100.000 dengan PPh 23 2.000 (kas keluar 98.000) dan setor PPh 23 2.000 di hari Jakarta yang sama
    //    (setor memakai 00:00 WIB untuk sekalian menguji urutan Buku Bank & BKU!).
    await createJournal({
      suffix: '2097-03',
      entryDate: new Date('2097-01-15T04:00:00.000Z'), // 2097-01-15 11:00 WIB
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitAId,
      sourceType: 'COST_REQUEST_PAYMENT',
      description: 'Pembayaran jasa Januari 2097',
      lines: [
        { accountCode: '520901050100', debit: 100_000, credit: 0 },
        { accountCode: bankOutCoa, debit: 0, credit: 98_000 },
        { accountCode: '210201010300', debit: 0, credit: 2_000 },
      ],
    });
    await createJournal({
      suffix: '2097-04',
      entryDate: new Date('2097-01-14T17:00:00.000Z'), // 2097-01-15 00:00 WIB (tanggal Jakarta sama!)
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitAId,
      sourceType: 'TAX_REMITTANCE',
      description: 'Setor PPh 23 Januari 2097',
      lines: [
        { accountCode: '210201010300', debit: 2_000, credit: 0 },
        { accountCode: bankOutCoa, debit: 0, credit: 2_000 },
      ],
    });
    // 6. Jurnal penyesuaian akrual 50.000 (non-kas).
    await createJournal({
      suffix: '2097-05',
      entryDate: new Date('2097-01-31T05:00:00.000Z'),
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitAId,
      sourceType: 'ADJUSTMENT',
      entryKind: 'PENYESUAIAN',
      description: 'Akrual jasa Januari 2097',
      lines: [
        { accountCode: '520901020100', debit: 50_000, credit: 0 },
        { accountCode: '210301010200', debit: 0, credit: 50_000 },
      ],
    });
    // 7. Transaksi di Unit B (999.000) -> tidak boleh bocor saat filter Unit A.
    await createJournal({
      suffix: '2097-UNITB',
      entryDate: new Date('2097-01-18T03:00:00.000Z'),
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitBId,
      sourceType: 'DIRECT_RECEIPT',
      description: 'Penerimaan Unit B (uji isolasi filter unit)',
      lines: [
        { accountCode: '110102010100', debit: 999_000, credit: 0 },
        { accountCode: '420301010100', debit: 0, credit: 999_000 },
      ],
    });
  });

  afterAll(async () => {
    await prisma.journalLine.deleteMany({ where: { journalEntryId: { in: createdJournalIds } } });
    await prisma.journalEntry.updateMany({ where: { id: { in: createdJournalIds } }, data: { reversedFromId: null } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: createdJournalIds } } });
    await prisma.chartOfAccount.deleteMany({ where: { code: suspenseCode } });
    await prisma.fiscalPeriod.deleteMany({ where: { id: { in: [dec2096Id, jan2097Id] } } });
    await prisma.revokedToken.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it('1. Buku Besar, Neraca Saldo, Neraca Lajur, dan Laporan Keuangan memberi saldo awal & akhir yang sama lintas tahun dan termasuk akun historis', async () => {
    const q = `fiscalPeriodId=${jan2097Id}&businessUnitId=${unitAId}`;
    const [ledgerRes, wsRes, finRes] = await Promise.all([
      request(app).get(`/api/v1/accounting/ledger?${q}`).set(auth()),
      request(app).get(`/api/v1/siklus/neraca-lajur?${q}`).set(auth()),
      request(app).get(`/api/v1/reports/financial?${q}`).set(auth()),
    ]);
    expect(ledgerRes.status).toBe(200);
    expect(wsRes.status).toBe(200);
    expect(finRes.status).toBe(200);

    const ledger = ledgerRes.body.data;
    const ws = wsRes.body.data;
    const fin = finRes.body.data;

    // Akun historis legacy 1-1120 & 3-1100 ikut tampil di Buku Besar, Neraca Lajur, dan Laporan Keuangan.
    const legBank = ledger.accounts.find((a: any) => a.accountCode === '1-1120');
    const legEq = ledger.accounts.find((a: any) => a.accountCode === '3-1100');
    expect(legBank).toMatchObject({ openingBalance: 500_000, endingBalance: 500_000 });
    expect(legEq).toMatchObject({ openingBalance: 500_000, endingBalance: 500_000 });
    expect(ledger.trialBalanceSummary.isBalanced).toBe(true);
    expect(ledger.trialBalanceSummary.isEndingBalanced).toBe(true);

    // Total kas & bank di Buku Besar = 1.200.000 awal, 1.100.000 akhir.
    const isCash = (code: string) => code.startsWith('1101') || code.startsWith('1-11');
    const ledgerOpeningCash = ledger.accounts.filter((a: any) => isCash(a.accountCode)).reduce((s: number, a: any) => s + a.openingBalance, 0);
    const ledgerEndingCash = ledger.accounts.filter((a: any) => isCash(a.accountCode)).reduce((s: number, a: any) => s + a.endingBalance, 0);
    expect(ledgerOpeningCash).toBe(1_200_000);
    expect(ledgerEndingCash).toBe(1_100_000);

    // Neraca Lajur seimbang di tahun ke-2 (2097) dan menyertakan akun historis.
    expect(ws.balanced).toEqual({ tb: true, adj: true, adjusted: true, final: true });
    expect(ws.rows.some((r: any) => r.code === '1-1120' && r.posDebit === 500_000)).toBe(true);
    expect(ws.rows.some((r: any) => r.code === '3-1100' && r.posCredit === 500_000)).toBe(true);
    expect(ws.surplus).toBe(-150_000);

    // Laporan Keuangan: Aktivitas, Posisi Keuangan, dan Arus Kas cocok persis dengan Buku Besar & Neraca Lajur.
    expect(fin.statementOfActivities.totalRevenue).toBe(0);
    expect(fin.statementOfActivities.totalExpense).toBe(150_000);
    expect(fin.statementOfActivities.surplusDeficit).toBe(-150_000);

    expect(fin.statementOfFinancialPosition.isBalanced).toBe(true);
    expect(fin.statementOfFinancialPosition.totalAssets).toBe(1_100_000);
    expect(fin.statementOfFinancialPosition.totalLiabilities).toBe(50_000);
    expect(fin.statementOfFinancialPosition.netAssets.unrestricted.beginningBalance).toBe(1_200_000);
    expect(fin.statementOfFinancialPosition.netAssets.totalNetAssets).toBe(1_050_000);

    const rec = fin.directCashFlowStatement.reconciliation;
    expect(rec.beginningCashBalance).toBe(ledgerOpeningCash);
    expect(rec.endingCashBalance).toBe(ledgerEndingCash);
    expect(rec.actualCashChange).toBe(-100_000);
    expect(rec.classifiedCashChange).toBe(-100_000);
    expect(rec.unclassifiedCashChange).toBe(0);
    expect(rec.unclassifiedCount).toBe(0);
    expect(rec.isReconciled).toBe(true);
  });

  it('2. Arus Kas mendeteksi mutasi kas yang sengaja memakai akun lawan tak terklasifikasi tanpa menggeser saldo awal', async () => {
    await prisma.chartOfAccount.create({
      data: {
        code: suspenseCode,
        name: 'Akun Penampung Uji Arus Kas',
        type: 'ASSET',
        normalBalance: 'DEBIT',
        isActive: true,
      },
    });
    const jUnclassified = await createJournal({
      suffix: '2097-UNCL',
      entryDate: new Date('2097-01-22T03:00:00.000Z'),
      fiscalPeriodId: jan2097Id,
      businessUnitId: unitAId,
      sourceType: 'MANUAL_JOURNAL',
      description: 'Mutasi kas uji sengaja tidak masuk klasifikasi',
      lines: [
        { accountCode: suspenseCode, debit: 75_000, credit: 0 },
        { accountCode: bankOutCoa, debit: 0, credit: 75_000 },
      ],
    });
    unclassifiedJournalNumber = jUnclassified.journalNumber;

    const q = `fiscalPeriodId=${jan2097Id}&businessUnitId=${unitAId}`;
    const [ledgerRes, finRes] = await Promise.all([
      request(app).get(`/api/v1/accounting/ledger?${q}`).set(auth()),
      request(app).get(`/api/v1/reports/financial?${q}`).set(auth()),
    ]);
    expect(ledgerRes.status).toBe(200);
    expect(finRes.status).toBe(200);

    const isCash = (code: string) => code.startsWith('1101') || code.startsWith('1-11');
    const ledgerOpeningCash = ledgerRes.body.data.accounts.filter((a: any) => isCash(a.accountCode)).reduce((s: number, a: any) => s + a.openingBalance, 0);
    const ledgerEndingCash = ledgerRes.body.data.accounts.filter((a: any) => isCash(a.accountCode)).reduce((s: number, a: any) => s + a.endingBalance, 0);

    const rec = finRes.body.data.directCashFlowStatement.reconciliation;
    // Saldo awal kas TIDAK boleh tergeser; harus tetap 1.200.000 persis seperti Buku Besar.
    expect(rec.beginningCashBalance).toBe(1_200_000);
    expect(rec.beginningCashBalance).toBe(ledgerOpeningCash);
    // Saldo akhir kas = 1.025.000 persis seperti Buku Besar.
    expect(rec.endingCashBalance).toBe(1_025_000);
    expect(rec.endingCashBalance).toBe(ledgerEndingCash);
    // Perubahan kas aktual (-175.000) vs terklasifikasi (-100.000) -> selisih tak terklasifikasi (-75.000) terdeteksi!
    expect(rec.actualCashChange).toBe(-175_000);
    expect(rec.classifiedCashChange).toBe(-100_000);
    expect(rec.unclassifiedCashChange).toBe(-75_000);
    expect(rec.unclassifiedCount).toBe(1);
    expect(rec.isReconciled).toBe(false);
    expect(rec.unclassifiedJournals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          journalNumber: unclassifiedJournalNumber,
          netCashChange: -75_000,
          counterpartAccounts: [suspenseCode],
        }),
      ])
    );
  });

  it('3. Buku Bank dan BKU mengurutkan transaksi pada hari Jakarta yang sama berdasarkan nomor jurnal', async () => {
    const [bbRes, bkuRes] = await Promise.all([
      request(app).get(`/api/v1/accounting/bank-book?bankAccountId=${bankOutId}&month=2097-01`).set(auth()),
      request(app).get('/api/v1/accounting/cash-book?month=2097-01&scope=PENGELUARAN').set(auth()),
    ]);
    expect(bbRes.status).toBe(200);
    expect(bkuRes.status).toBe(200);

    const bbSameDay = bbRes.body.data.entries.filter((e: any) => e.date === '2097-01-15').map((e: any) => e.journalNumber);
    expect(bbSameDay).toEqual([`JRN-${tag}-2097-03`, `JRN-${tag}-2097-04`]);

    const bkuSameDay = bkuRes.body.data.rows.filter((r: any) => r.date === '2097-01-15').map((r: any) => r.journalNumber);
    expect(bkuSameDay).toEqual([`JRN-${tag}-2097-03`, `JRN-${tag}-2097-04`]);
  });
});
