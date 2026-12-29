import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * Fitur 3 Akuntansi: Audit Block Grant historis, proteksi anti-ganda & periode tertutup,
 * serta bukti kecocokan 1 sampel dana masuk lintas Rekening Koran -> Jurnal -> Buku Bank -> BKU.
 * Konfigurasi env hanya dipasang sementara di dalam tes lalu dikembalikan persis seperti semula.
 */
describe('Audit & Posting Historis Jurnal Block Grant', () => {
  const tag = `BGA${Date.now().toString(36)}${randomUUID().slice(0, 6)}`.toUpperCase();
  const password = `BgAudit!${tag}`;
  const email = (k: string) => `bgaudit.${k}.${tag.toLowerCase()}@test.local`;
  const month = '2098-04';
  const tokens: Record<string, string> = {};

  let unitId = '';
  let menkeuId = '';
  let bendaharaId = '';
  let bankId = '';
  let importId = '';
  let lineId = '';
  let periodId = '';
  let grantId = '';
  let manualJournalId = '';
  const origCredit = process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA;
  const origBasis = process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS;

  const auth = (k: 'menkeu' | 'bendahara') => ({ Authorization: `Bearer ${tokens[k]}` });

  beforeAll(async () => {
    const unit = await prisma.businessUnit.findFirstOrThrow({ where: { isActive: true }, orderBy: { code: 'asc' } });
    unitId = unit.id;

    for (const [k, roleCode] of [['menkeu', 'FINANCE_MANAGER'], ['bendahara', 'BENDAHARA']] as const) {
      const u = await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} ${tag}`, passwordHash: hashPassword(password), roleCode, isDemoData: false },
      });
      if (k === 'menkeu') menkeuId = u.id;
      else bendaharaId = u.id;
      const login = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      tokens[k] = login.body.data.token;
    }

    const bank = await prisma.bankAccount.create({
      data: {
        domain: 'PENGELUARAN',
        code: `BG-BNK-${tag}`,
        bankName: `Bank Tes BG ${tag}`,
        accountNumberMasked: '000-88-****-7711',
        accountHolder: 'PMO Tes BG',
        glAccountCode: '110102010300',
        businessUnitId: unitId,
        isActive: true,
      },
    });
    bankId = bank.id;

    const period = await prisma.fiscalPeriod.create({
      data: {
        code: `FP-${month}`,
        name: `April 2098 ${tag}`,
        startDate: new Date('2098-04-01T00:00:00.000Z'),
        endDate: new Date('2098-04-30T23:59:59.000Z'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    periodId = period.id;

    const grant = await prisma.blockGrant.create({
      data: {
        code: `BG-2098-${tag.slice(-4)}`,
        fiscalYear: 2098,
        stage: 'Triwulan 2 Tes',
        receivedDate: new Date('2098-04-08T00:00:00.000Z'),
        amount: new Prisma.Decimal('250000000.00'),
        bankAccountId: bankId,
        status: 'DISETUJUI',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        reconciledById: bendaharaId,
        reconciledByName: `Tes bendahara ${tag}`,
        reconciledAt: new Date('2098-04-09T03:00:00.000Z'),
        approvedById: menkeuId,
        approvedByName: `Tes menkeu ${tag}`,
        approvedAt: new Date('2098-04-10T03:00:00.000Z'),
      },
    });
    grantId = grant.id;

    const imp = await prisma.bankStatementImport.create({
      data: {
        importNumber: `IMP-${tag}`,
        bankAccountId: bankId,
        periodLabel: 'April 2098',
        fileName: 'bg-tes.xlsx',
        totalLines: 1,
        status: 'FINALIZED',
        importedById: bendaharaId,
        importedByName: `Tes bendahara ${tag}`,
        lines: {
          create: [
            {
              bankAccountId: bankId,
              transactionDate: new Date('2098-04-08T03:00:00.000Z'),
              description: `Transfer Block Grant ${grant.code}`,
              referenceNo: `REF-BG-${tag}`,
              direction: 'CREDIT',
              amount: new Prisma.Decimal('250000000.00'),
              matchStatus: 'MATCHED',
              matchedEntityType: 'BlockGrant',
              matchedEntityId: grantId,
              matchedDocNumber: grant.code,
              fingerprint: `FP-BG-${tag}`,
            },
          ],
        },
      },
      include: { lines: true },
    });
    importId = imp.id;
    lineId = imp.lines[0].id;
  });

  afterAll(async () => {
    if (origCredit === undefined) delete process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA;
    else process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA = origCredit;
    if (origBasis === undefined) delete process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS;
    else process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS = origBasis;

    const journals = await prisma.journalEntry.findMany({
      where: { OR: [{ sourceId: grantId }, ...(manualJournalId ? [{ id: manualJournalId }] : [])] },
      select: { id: true },
    });
    await prisma.journalLine.deleteMany({ where: { journalEntryId: { in: journals.map((j) => j.id) } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journals.map((j) => j.id) } } });
    await prisma.auditLog.deleteMany({ where: { entityId: grantId } });
    if (importId) await prisma.bankStatementImport.deleteMany({ where: { id: importId } });
    if (grantId) await prisma.blockGrant.deleteMany({ where: { id: grantId } });
    if (bankId) await prisma.bankAccount.deleteMany({ where: { id: bankId } });
    if (periodId) await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { id: { in: [menkeuId, bendaharaId].filter(Boolean) } } });
  });

  it('1. melaporkan status belum dikonfigurasi dan menolak backfill bila env belum diisi', async () => {
    delete process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA;
    delete process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS;

    const auditRes = await request(app).get('/api/v1/block-grants/journal-audit').set(auth('menkeu'));
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.data.config.configured).toBe(false);
    const item = auditRes.body.data.grants.find((g: any) => g.id === grantId);
    expect(item).toMatchObject({ auditStatus: 'NOT_CONFIGURED' });

    const postRes = await request(app).post(`/api/v1/block-grants/${grantId}/post-journal`).set(auth('menkeu')).send({});
    expect(postRes.status).toBe(409);
    expect(postRes.body.error.code).toBe('BLOCK_GRANT_JOURNAL_CONFIG');
  });

  it('2. mendeteksi kemungkinan jurnal manual ganda dan menolak posting otomatis tanpa konfirmasi', async () => {
    process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA = '320101010100';
    process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS = 'STATEMENT_DATE';

    const manual = await prisma.journalEntry.create({
      data: {
        journalNumber: `JRN-MAN-${tag}`,
        idempotencyKey: `JRN-MAN-${tag}`,
        entryDate: new Date('2098-04-08T04:00:00.000Z'),
        fiscalPeriodId: periodId,
        businessUnitId: unitId,
        sourceType: 'MANUAL_JOURNAL',
        sourceDocNumber: `MAN-${tag}`,
        status: 'POSTED',
        createdById: menkeuId,
        createdByName: `Tes menkeu ${tag}`,
        totalDebit: new Prisma.Decimal('250000000.00'),
        totalCredit: new Prisma.Decimal('250000000.00'),
        description: 'Jurnal manual Block Grant historis',
        lines: {
          create: [
            { accountCode: '110102010300', description: 'Bank', debit: new Prisma.Decimal('250000000.00'), credit: new Prisma.Decimal('0') },
            { accountCode: '320101010100', description: 'Aset neto', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('250000000.00') },
          ],
        },
      },
    });
    manualJournalId = manual.id;

    const auditRes = await request(app).get('/api/v1/block-grants/journal-audit').set(auth('menkeu'));
    expect(auditRes.status).toBe(200);
    const item = auditRes.body.data.grants.find((g: any) => g.id === grantId);
    expect(item.auditStatus).toBe('MANUAL_JOURNAL_DETECTED');
    expect(item.possibleManualJournals.map((j: any) => j.journalNumber)).toContain(`JRN-MAN-${tag}`);

    const blocked = await request(app).post(`/api/v1/block-grants/${grantId}/post-journal`).set(auth('menkeu')).send({});
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('MANUAL_JOURNAL_EXISTS');

    // Hapus jurnal manual tiruan agar uji posting bersih di langkah berikut.
    await prisma.journalLine.deleteMany({ where: { journalEntryId: manualJournalId } });
    await prisma.journalEntry.delete({ where: { id: manualJournalId } });
    manualJournalId = '';
  });

  it('3. menolak posting jika periode target ditutup, lalu setelah dibuka cocok 100% lintas Rekening Koran, Jurnal, Buku Bank, dan BKU', async () => {
    process.env.BLOCK_GRANT_JOURNAL_CREDIT_COA = '320101010100';
    process.env.BLOCK_GRANT_JOURNAL_DATE_BASIS = 'STATEMENT_DATE';

    // Tutup periode sementara -> harus terdeteksi PERIOD_BLOCKED dan ditolak.
    await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'CLOSED', isClosed: true } });
    const closedAudit = await request(app).get('/api/v1/block-grants/journal-audit').set(auth('menkeu'));
    expect(closedAudit.body.data.grants.find((g: any) => g.id === grantId).auditStatus).toBe('PERIOD_BLOCKED');
    const closedPost = await request(app).post(`/api/v1/block-grants/${grantId}/post-journal`).set(auth('menkeu')).send({});
    expect(closedPost.status).toBe(409);

    // Buka periode kembali -> READY_TO_POST -> posting 1 jurnal -> idempoten saat dipanggil ulang.
    await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'OPEN', isClosed: false } });
    const readyAudit = await request(app).get('/api/v1/block-grants/journal-audit').set(auth('menkeu'));
    expect(readyAudit.body.data.grants.find((g: any) => g.id === grantId).auditStatus).toBe('READY_TO_POST');

    // Bendahara tidak boleh melakukan backfill jurnal historis (khusus Manager Keuangan / accounting:manage).
    expect((await request(app).post(`/api/v1/block-grants/${grantId}/post-journal`).set(auth('bendahara')).send({})).status).toBe(403);

    const posted = await request(app).post(`/api/v1/block-grants/${grantId}/post-journal`).set(auth('menkeu')).send({});
    expect(posted.status).toBe(200);
    expect(posted.body.data.alreadyPosted).toBe(false);
    expect(posted.body.data.journalNumbers).toHaveLength(1);
    const jrnNumber = posted.body.data.journalNumbers[0];

    // Panggilan ulang tidak menggandakan jurnal.
    const retry = await request(app).post(`/api/v1/block-grants/${grantId}/post-journal`).set(auth('menkeu')).send({});
    expect(retry.status).toBe(200);
    expect(retry.body.data.alreadyPosted).toBe(true);
    expect(retry.body.data.journalNumbers).toEqual([jrnNumber]);

    // Verifikasi kecocokan 1 sampel lintas Rekening Koran -> Jurnal -> Buku Bank -> BKU!
    const [bbRes, bkuRes, postAudit] = await Promise.all([
      request(app).get(`/api/v1/accounting/bank-book?bankAccountId=${bankId}&month=${month}`).set(auth('menkeu')),
      request(app).get(`/api/v1/accounting/cash-book?month=${month}&scope=PENGELUARAN`).set(auth('menkeu')),
      request(app).get('/api/v1/block-grants/journal-audit').set(auth('menkeu')),
    ]);
    expect(bbRes.status).toBe(200);
    expect(bkuRes.status).toBe(200);
    expect(postAudit.body.data.grants.find((g: any) => g.id === grantId).auditStatus).toBe('POSTED');

    // Buku Bank: mutasi masuk 250.000.000 cocok dengan nomor jurnal & unpostedGrants kosong.
    expect(bbRes.body.data.totalDebit).toBe('250000000.00');
    expect(bbRes.body.data.closingBalance).toBe('250000000.00');
    expect(bbRes.body.data.reconciliation.unpostedGrants).toEqual([]);
    expect(bbRes.body.data.entries.find((e: any) => e.journalNumber === jrnNumber)).toMatchObject({
      date: '2098-04-08',
      debit: '250000000.00',
    });

    // BKU Pengeluaran: memuat jurnal yang sama dengan kas masuk 250.000.000.
    expect(bkuRes.body.data.rows.find((r: any) => r.journalNumber === jrnNumber)).toMatchObject({
      date: '2098-04-08',
      cashIn: '250000000.00',
    });

    // Pastikan tepat 1 jurnal tersimpan untuk lineId ini.
    const jCount = await prisma.journalEntry.count({ where: { idempotencyKey: `BLOCK_GRANT_RECEIPT_${grantId}_${lineId}` } });
    expect(jCount).toBe(1);
  });
});
