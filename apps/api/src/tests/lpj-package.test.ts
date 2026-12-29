import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * Fitur 5 Akuntansi: Paket Ekspor LPJ Bulanan.
 * - Mengambil angka dari BKU, Buku Bank, Buku Pajak, dan lampiran pada periode yang sama (1 sumber hitung).
 * - Menyimpan versi final (siapa mengesahkan, kapan, catatan, snapshot immutable).
 * - Jika bulan dibuka kembali & dikoreksi, versi lama (v1) tetap bisa diperiksa/diunduh utuh dan hasil koreksi terbit sebagai v2.
 */
describe('Paket Ekspor LPJ Bulanan', () => {
  const tag = `LPJ${Date.now().toString(36)}${randomUUID().slice(0, 6)}`.toUpperCase();
  const password = `LpjPkg!${tag}`;
  const email = (k: string) => `lpj.${k}.${tag.toLowerCase()}@test.local`;
  const roleBlocked = `TEST_LPJ_NONE_${tag}`;
  const month = '2099-05';
  const tokens: Record<string, string> = {};

  let unitId = '';
  let menkeuId = '';
  let bendaharaId = '';
  let stafId = '';
  let bankOutId = '';
  let bankOutCoa = '';
  let periodId = '';
  let attachmentId = '';
  let v1Id = '';
  let v2Id = '';
  const createdJournalIds: string[] = [];

  const auth = (k: 'menkeu' | 'bendahara' | 'staf') => ({ Authorization: `Bearer ${tokens[k]}` });

  beforeAll(async () => {
    const unit = await prisma.businessUnit.findFirstOrThrow({ where: { isActive: true }, orderBy: { code: 'asc' } });
    unitId = unit.id;

    const bankOut = await prisma.bankAccount.findFirstOrThrow({ where: { isActive: true, domain: 'PENGELUARAN' }, orderBy: { code: 'asc' } });
    bankOutId = bankOut.id;
    bankOutCoa = bankOut.glAccountCode;

    await prisma.role.create({ data: { code: roleBlocked, name: roleBlocked, description: 'Tes LPJ tanpa izin', permissions: ['costrequest:view'] } });

    for (const [k, roleCode] of [['menkeu', 'FINANCE_MANAGER'], ['bendahara', 'BENDAHARA'], ['staf', roleBlocked]] as const) {
      const u = await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} ${tag}`, passwordHash: hashPassword(password), roleCode, isDemoData: false },
      });
      if (k === 'menkeu') menkeuId = u.id;
      else if (k === 'bendahara') bendaharaId = u.id;
      else stafId = u.id;
      const login = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      tokens[k] = login.body.data.token;
    }

    const period = await prisma.fiscalPeriod.create({
      data: {
        code: `FP-${month}`,
        name: `Mei 2099 ${tag}`,
        startDate: new Date('2099-05-01T00:00:00.000Z'),
        endDate: new Date('2099-05-31T23:59:59.000Z'),
        status: 'OPEN',
        isClosed: false,
      },
    });
    periodId = period.id;

    // 1. Transaksi awal Mei 2099: beban 1.000.000 dengan PPh 23 20.000 (bank keluar 980.000) + setor PPh 23 20.000.
    const j1 = await prisma.journalEntry.create({
      data: {
        journalNumber: `JRN-${tag}-0001`,
        idempotencyKey: `JRN-${tag}-0001`,
        entryDate: new Date('2099-05-12T04:00:00.000Z'),
        fiscalPeriodId: periodId,
        businessUnitId: unitId,
        sourceType: 'COST_REQUEST_PAYMENT',
        sourceDocNumber: `PGJ-${tag}-1`,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal('1000000.00'),
        totalCredit: new Prisma.Decimal('1000000.00'),
        description: `Pembayaran jasa ${tag}`,
        lines: {
          create: [
            { accountCode: '520901050100', description: 'Beban jasa', debit: new Prisma.Decimal('1000000.00'), credit: new Prisma.Decimal('0') },
            { accountCode: bankOutCoa, description: 'Transfer vendor', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('980000.00') },
            { accountCode: '210201010300', description: 'Potong PPh 23', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('20000.00') },
          ],
        },
      },
    });
    const j2 = await prisma.journalEntry.create({
      data: {
        journalNumber: `JRN-${tag}-0002`,
        idempotencyKey: `JRN-${tag}-0002`,
        entryDate: new Date('2099-05-20T04:00:00.000Z'),
        fiscalPeriodId: periodId,
        businessUnitId: unitId,
        sourceType: 'TAX_REMITTANCE',
        sourceDocNumber: `NTPN${tag}`,
        status: 'POSTED',
        createdById: bendaharaId,
        createdByName: `Tes bendahara ${tag}`,
        totalDebit: new Prisma.Decimal('20000.00'),
        totalCredit: new Prisma.Decimal('20000.00'),
        description: `Setor PPh 23 ${tag}`,
        lines: {
          create: [
            { accountCode: '210201010300', description: 'Setor PPh 23', debit: new Prisma.Decimal('20000.00'), credit: new Prisma.Decimal('0') },
            { accountCode: bankOutCoa, description: 'Bank setor pajak', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('20000.00') },
          ],
        },
      },
    });
    createdJournalIds.push(j1.id, j2.id);

    const att = await prisma.fileAttachment.create({
      data: {
        displayName: `Bukti-Transfer-${tag}.pdf`,
        storageKey: `tes-lpj/${tag}.pdf`,
        mimeType: 'application/pdf',
        sizeBytes: 12345,
        module: 'COST_REQUEST',
        entityId: j1.id,
        documentType: 'PAYMENT_PROOF',
        uploadedById: bendaharaId,
        uploadedByName: `Tes bendahara ${tag}`,
        createdAt: new Date('2099-06-12T05:00:00.000Z'),
      },
    });
    attachmentId = att.id;
  });

  afterAll(async () => {
    await prisma.lpjCashInspection.deleteMany({ where: { month } });
    await prisma.lpjPackageVersion.deleteMany({ where: { month } });
    await prisma.auditLog.deleteMany({ where: { module: 'LPJ_PACKAGE', entityCode: { startsWith: `LPJ-${month}` } } });
    if (attachmentId) await prisma.fileAttachment.deleteMany({ where: { id: attachmentId } });
    await prisma.journalLine.deleteMany({ where: { journalEntryId: { in: createdJournalIds } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: createdJournalIds } } });
    if (periodId) await prisma.fiscalPeriod.deleteMany({ where: { id: periodId } });
    await prisma.user.deleteMany({ where: { id: { in: [menkeuId, bendaharaId, stafId].filter(Boolean) } } });
    await prisma.role.deleteMany({ where: { code: roleBlocked } });
  });

  it('1. menyusun ringkasan LPJ yang angkanya cocok persis dengan BKU, Buku Bank, Buku Pajak, dan lampiran bulan yang sama', async () => {
    const [lpjRes, bkuRes, bbRes, taxRes] = await Promise.all([
      request(app).get(`/api/v1/accounting/lpj?month=${month}`).set(auth('menkeu')),
      request(app).get(`/api/v1/accounting/cash-book?month=${month}&scope=GABUNGAN`).set(auth('menkeu')),
      request(app).get(`/api/v1/accounting/bank-book?bankAccountId=${bankOutId}&month=${month}`).set(auth('menkeu')),
      request(app).get(`/api/v1/buku-pajak/mutasi?month=${month}`).set(auth('menkeu')),
    ]);
    expect(lpjRes.status).toBe(200);
    const lpj = lpjRes.body.data;

    expect(lpj.month).toBe(month);
    expect(lpj.periodStatus).toBe('OPEN');
    expect(lpj.cashBook.opening).toBe(bkuRes.body.data.opening);
    expect(lpj.cashBook.totalOut).toBe(bkuRes.body.data.totalOut);
    expect(lpj.cashBook.closing).toBe(bkuRes.body.data.closing);

    const lpjBankOut = lpj.bankBooks.find((b: any) => b.account.id === bankOutId);
    expect(lpjBankOut).toBeTruthy();
    expect(lpjBankOut.totalCredit).toBe(bbRes.body.data.totalCredit);
    expect(lpjBankOut.closingBalance).toBe(bbRes.body.data.closingBalance);

    expect(lpj.taxBook.totalWithheld).toBe(taxRes.body.data.totalWithheld);
    expect(lpj.taxBook.totalRemitted).toBe(taxRes.body.data.totalRemitted);
    expect(lpj.taxBook.closingBalance).toBe(taxRes.body.data.closingBalance);

    expect(lpj.attachments.some((a: any) => a.id === attachmentId && a.displayName === `Bukti-Transfer-${tag}.pdf`)).toBe(true);
    expect(lpj.attachments.find((a: any) => a.id === attachmentId).journals).toEqual(['JRN-' + tag + '-0001']);
    const june = await request(app).get('/api/v1/accounting/lpj?month=2099-06').set(auth('menkeu'));
    expect(june.body.data.attachments.some((a: any) => a.id === attachmentId)).toBe(false);
    expect(june.body.data.attachmentsToReview.some((a: any) => a.id === attachmentId)).toBe(true);
    expect(lpj.versions).toEqual([]);
  });

  it('2. menolak pengesahan versi final sebelum bulan ditutup dan menolak peran selain Manager Keuangan', async () => {
    const openAttempt = await request(app).post('/api/v1/accounting/lpj/finalize').set(auth('menkeu')).send({ month, note: 'Coba sebelum tutup' });
    expect(openAttempt.status).toBe(409);
    expect(openAttempt.body.error.code).toBe('PERIOD_NOT_CLOSED');

    expect((await request(app).post('/api/v1/accounting/lpj/finalize').set(auth('bendahara')).send({ month })).status).toBe(403);
    expect((await request(app).get(`/api/v1/accounting/lpj?month=${month}`).set(auth('staf'))).status).toBe(403);
  });

  it('menolak pengesahan bulan tertutup tanpa pemeriksaan kas', async () => {
    await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'CLOSED', isClosed: true } });
    try {
      const result = await request(app).post('/api/v1/accounting/lpj/finalize').set(auth('menkeu')).send({ month });
      expect(result.status).toBe(409);
      expect(result.body.error.code).toBe('LPJ_INCOMPLETE');
      const current = await request(app).get('/api/v1/accounting/lpj?month=' + month).set(auth('menkeu'));
      expect(current.body.data.canFinalizeNow).toBe(false);
    } finally {
      await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'OPEN', isClosed: false } });
    }
  });

  it('menyimpan pecahan, memeriksa selisih dan menolak revisi usang', async () => {
    const url = '/api/v1/accounting/lpj/inspection';
    const load = () => request(app).get('/api/v1/accounting/lpj?month=' + month).set(auth('menkeu'));
    const data = (await load()).body.data;
    const counts = Object.fromEntries(data.denominations.map((item: {key: string}) => [item.key, 0]));
    counts.paper100000 = 2;
    counts.coin1000 = 3;
    const body = { month, inspectedOn: '2026-01-01', revision: 0, counts, note: 'Tes pemeriksaan' };
    expect((await request(app).put(url).set(auth('staf')).send(body)).status).toBe(403);
    body.inspectedOn = '2099-05-31';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2099-06-01'));
      const user = await prisma.user.findUniqueOrThrow({ where: { id: menkeuId } });
      const login = await request(app).post('/api/v1/auth/login').send({ email: user.email, password });
      const headers = { Authorization: 'Bearer ' + login.body.data.token };
      const save = (note: string) => request(app).put(url).set(headers).send({ ...body, note });
      expect((await save('')).status).toBe(400);
      expect((await save(body.note)).status).toBe(200);
      expect((await save(body.note)).status).toBe(409);
    } finally {
      vi.useRealTimers();
    }
    expect((await load()).body.data.inspection.total).toBe('203000.00');
  });

  it('3. menyimpan versi final v1, mendeteksi koreksi saat bulan dibuka kembali, dan menerbitkan v2 tanpa mengubah v1', async () => {
    // Tutup bulan -> sahkan v1.
    await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'CLOSED', isClosed: true } });
    const f1 = await request(app).post('/api/v1/accounting/lpj/finalize').set(auth('menkeu')).send({ month, note: 'Pengesahan LPJ awal Mei 2099' });
    expect(f1.status).toBe(201);
    expect(f1.body.data).toMatchObject({ month, version: 1, status: 'FINAL', note: 'Pengesahan LPJ awal Mei 2099' });
    expect(f1.body.data.approvedByName).toContain('menkeu');
    v1Id = f1.body.data.id;

    // Tanpa perubahan data, pengesahan ulang ditolak agar tidak menerbitkan versi kosong.
    const dup = await request(app).post('/api/v1/accounting/lpj/finalize').set(auth('menkeu')).send({ month });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('LPJ_NO_CHANGES');

    // Buka bulan kembali & catat jurnal koreksi 50.000.
    await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'OPEN', isClosed: false } });
    const jCorr = await prisma.journalEntry.create({
      data: {
        journalNumber: `JRN-${tag}-0003`,
        idempotencyKey: `JRN-${tag}-0003`,
        entryDate: new Date('2099-05-28T04:00:00.000Z'),
        fiscalPeriodId: periodId,
        businessUnitId: unitId,
        sourceType: 'ADJUSTMENT',
        entryKind: 'PENYESUAIAN',
        sourceDocNumber: `KOR-${tag}`,
        status: 'POSTED',
        createdById: menkeuId,
        createdByName: `Tes menkeu ${tag}`,
        totalDebit: new Prisma.Decimal('50000.00'),
        totalCredit: new Prisma.Decimal('50000.00'),
        description: `Koreksi biaya bank ${tag}`,
        lines: {
          create: [
            { accountCode: '590101010300', description: 'Biaya admin bank', debit: new Prisma.Decimal('50000.00'), credit: new Prisma.Decimal('0') },
            { accountCode: bankOutCoa, description: 'Koreksi bank', debit: new Prisma.Decimal('0'), credit: new Prisma.Decimal('50000.00') },
          ],
        },
      },
    });
    createdJournalIds.push(jCorr.id);

    const mid = await request(app).get(`/api/v1/accounting/lpj?month=${month}`).set(auth('menkeu'));
    expect(mid.body.data.changedSinceFinal).toBe(true);

    // Tutup kembali -> terbitkan v2.
    await prisma.fiscalPeriod.update({ where: { id: periodId }, data: { status: 'CLOSED', isClosed: true } });
    const f2 = await request(app).post('/api/v1/accounting/lpj/finalize').set(auth('menkeu')).send({ month, note: 'Revisi setelah koreksi biaya bank' });
    expect(f2.status).toBe(201);
    expect(f2.body.data).toMatchObject({ month, version: 2, status: 'FINAL', note: 'Revisi setelah koreksi biaya bank' });
    v2Id = f2.body.data.id;

    // Verifikasi versi lama v1 tetap utuh (SUPERSEDED, totalOut = 1.000.000) dan v2 memuat koreksi (1.050.000).
    const [v1Res, v2Res, listRes] = await Promise.all([
      request(app).get(`/api/v1/accounting/lpj/versions/${v1Id}`).set(auth('menkeu')),
      request(app).get(`/api/v1/accounting/lpj/versions/${v2Id}`).set(auth('menkeu')),
      request(app).get(`/api/v1/accounting/lpj?month=${month}`).set(auth('menkeu')),
    ]);
    expect(v1Res.status).toBe(200);
    expect(v2Res.status).toBe(200);
    expect(v1Res.body.data.status).toBe('SUPERSEDED');
    expect(v1Res.body.data.snapshot.inspection.total).toBe('203000.00');
    expect(v1Res.body.data.snapshot.cashBook.totalOut).toBe('1000000.00');
    expect(v2Res.body.data.status).toBe('FINAL');
    expect(v2Res.body.data.snapshot.cashBook.totalOut).toBe('1050000.00');
    expect(listRes.body.data.changedSinceFinal).toBe(false);
    expect(listRes.body.data.versions.map((v: any) => `${v.version}:${v.status}`)).toEqual(['2:FINAL', '1:SUPERSEDED']);
  });

  it('4. mengekspor paket Excel multi-sheet dari versi v1 (tetap utuh) dan v2 serta menolak revision draf usang', async () => {
    const stale = await request(app)
      .get(`/api/v1/accounting/lpj/export?month=${month}&revision=${'0'.repeat(64)}`)
      .set(auth('menkeu'));
    expect(stale.status).toBe(409);

    const fetchXlsx = async (versionId: string) => {
      const res = await request(app)
        .get(`/api/v1/accounting/lpj/export?month=${month}&versionId=${versionId}`)
        .set(auth('menkeu'))
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.body);
      return wb;
    };

    const [wb1, wb2] = await Promise.all([fetchXlsx(v1Id), fetchXlsx(v2Id)]);
    for (const wb of [wb1, wb2]) {
      expect(wb.getWorksheet('Ringkasan LPJ')).toBeTruthy();
      expect(wb.getWorksheet('BKU PMO')).toBeTruthy();
      expect(wb.getWorksheet('Buku Pajak')).toBeTruthy();
      expect(wb.getWorksheet('Block Grant')).toBeTruthy();
      expect(wb.getWorksheet('Daftar Lampiran')?.getCell('G4').value).toBe('JRN-' + tag + '-0001');
    }

    const totalOutOf = (wb: ExcelJS.Workbook) => {
      const ws = wb.getWorksheet('BKU PMO')!;
      let outVal: unknown = null;
      ws.eachRow((row) => {
        const vals = (row.values as unknown[]).slice(1);
        if (vals[1] === 'Total dan saldo akhir') outVal = vals[6];
      });
      return outVal;
    };
    expect(totalOutOf(wb1)).toBe(1_000_000);
    expect(totalOutOf(wb2)).toBe(1_050_000);
  });
});
