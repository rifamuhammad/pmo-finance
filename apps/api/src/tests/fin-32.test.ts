import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';

/**
 * FIN-32 Rekonsiliasi Tiga Sumber Data: mutasi rekening koran, invoice di sistem, dan faktur pajak.
 * Butuh database yang sudah di-seed dengan prisma/seed.ts. Tes keamanan mengikuti security.md bagian 13.
 */
describe('FIN-32 Rekonsiliasi Tiga Sumber Data', () => {
  const PASSWORD = 'DemoErp!2026';
  const DAILY = '/api/v1/revenue/daily-revenues';
  const TW = '/api/v1/reconciliation/three-way';
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const DAY = '2026-11-16';
  const NEXT_DAY = '2026-11-17';
  const tag = crypto.randomBytes(4).toString('hex');

  const tokens: Record<string, string> = {};
  const auth = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });
  const created = { payments: [] as string[], invoices: [] as string[], imports: [] as string[] };
  let unitTciId = '';
  let unitItsId = '';
  let bankAccountId = '';
  let importId = '';

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  async function makeInvoice(unitId: string, total: string, dpp: string, ppn: string) {
    const customer = await prisma.customer.findFirstOrThrow();
    const inv = await prisma.customerInvoice.create({
      data: {
        docNumber: `UJI-FIN32-${tag}-${created.invoices.length + 1}`,
        customerId: customer.id,
        businessUnitId: unitId,
        dueDate: new Date('2026-12-31T00:00:00.000Z'),
        subtotal: total,
        dppPpn: dpp,
        ppnAmount: ppn,
        taxAmount: ppn,
        totalAmount: total,
        balanceDue: total,
        status: 'ISSUED',
        approvalStatus: 'APPROVED',
        createdById: 'uji',
        createdByName: 'Uji',
      },
    });
    created.invoices.push(inv.id);
    return inv;
  }

  async function bankLine(date: string, amount: string, ref: string) {
    return prisma.bankStatementLine.create({
      data: {
        importId,
        bankAccountId,
        transactionDate: new Date(`${date}T00:00:00.000Z`),
        description: `Mutasi uji ${ref}`,
        referenceNo: ref,
        direction: 'CREDIT',
        amount,
        fingerprint: `uji-fin32-${tag}-${ref}`,
      },
    });
  }

  /** Buat pendapatan harian, unggah bukti, kirim, lalu verifikasi Manager Unit. */
  async function verifiedRevenue(lines: Array<{ source: string; amount: string }>, customerInvoiceId?: string) {
    const res = await request(app)
      .post(DAILY)
      .set(auth('staff'))
      .send({
        revenueType: 'EKSTERNAL',
        paymentDate: DAY,
        payerName: 'Pelanggan Uji FIN-32',
        activityTitle: 'Pendapatan uji rekonsiliasi',
        rincianLabel: 'Uji',
        lines,
        ...(customerInvoiceId ? { customerInvoiceId } : {}),
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.data.id as string;
    created.payments.push(id);
    for (const l of lines) {
      expect((await request(app).post(`${DAILY}/${id}/lines/${l.source}/proof`).set(auth('staff')).send({ dataUrl: PNG, fileName: 'b.png' })).status).toBe(201);
    }
    await linkTestInvoice(tokens.staff, id);
    expect((await request(app).post(`${DAILY}/${id}/submit`).set(auth('staff')).send({})).status).toBe(200);
    expect((await request(app).post(`${DAILY}/${id}/verify`).set(auth('unitManager')).send({})).status).toBe(200);
    return res.body.data;
  }

  const list = (query: Record<string, string> = {}) =>
    request(app).get(TW).query({ from: DAY, to: DAY, businessUnitId: unitTciId, ...query }).set(auth('bendahara'));
  const rowOf = async (paymentId: string) => (await list()).body.data.rows.find((r: any) => r.paymentId === paymentId);

  beforeAll(async () => {
    for (const [role, email] of Object.entries({
      staff: 'staf.tci@pmoutama.demo.id',
      unitManager: 'unit.manager@pmoutama.demo.id',
      bendahara: 'bendahara@pmoutama.demo.id',
      finance: 'finance@pmoutama.demo.id',
    })) {
      tokens[role] = await loginAs(email);
    }
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    unitItsId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } })).id;
    bankAccountId = (await prisma.bankAccount.findFirstOrThrow({ where: { domain: 'PENERIMAAN', isActive: true } })).id;
    const imp = await prisma.bankStatementImport.create({
      data: {
        importNumber: `UJI-FIN32-${tag}`,
        bankAccountId,
        periodLabel: 'November 2026',
        fileName: 'uji.csv',
        totalLines: 0,
        importedById: 'uji',
        importedByName: 'Uji',
      },
    });
    importId = imp.id;
    created.imports.push(imp.id);
  });

  afterAll(cleanupTestInvoices);

  afterAll(async () => {
    const payments = await prisma.payment.findMany({ where: { id: { in: created.payments } }, select: { journalEntryId: true } });
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: created.payments } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: [...lines.map((l) => l.id), ...created.invoices] } } });
    await prisma.bankStatementImport.deleteMany({ where: { id: { in: created.imports } } });
    await prisma.payment.deleteMany({ where: { id: { in: created.payments } } });
    const journalIds = payments.map((p) => p.journalEntryId).filter((x): x is string => !!x);
    if (journalIds.length) await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.customerInvoice.deleteMany({ where: { id: { in: created.invoices } } });
  });

  describe('Akses', () => {
    it('tanpa login 401, selain Bendahara 403', async () => {
      expect((await request(app).get(TW)).status).toBe(401);
      for (const role of ['staff', 'unitManager', 'finance']) {
        expect((await request(app).get(TW).set(auth(role))).status, role).toBe(403);
        expect((await request(app).post(`${TW}/auto-match`).set(auth(role)).send({ from: DAY, to: DAY })).status, role).toBe(403);
      }
    });

    it('field liar dan query liar ditolak 400', async () => {
      expect((await list({ hack: '1' })).status).toBe(400);
      expect((await request(app).post(`${TW}/auto-match`).set(auth('bendahara')).send({ from: DAY, to: DAY, all: true })).status).toBe(400);
    });
  });

  describe('Tautan invoice dari input Staf Unit', () => {
    it('Staf Unit hanya melihat dan menautkan invoice unitnya sendiri', async () => {
      const own = await makeInvoice(unitTciId, '500000.00', '450450.45', '49549.55');
      const other = await makeInvoice(unitItsId, '500000.00', '450450.45', '49549.55');
      const opts = await request(app).get(`${DAILY}/invoice-options`).query({ businessUnitId: unitItsId }).set(auth('staff'));
      expect(opts.status).toBe(200);
      const ids = opts.body.data.map((i: any) => i.id);
      expect(ids).toContain(own.id);
      expect(ids).not.toContain(other.id);

      const res = await request(app)
        .post(DAILY)
        .set(auth('staff'))
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: DAY,
          payerName: 'Pelanggan',
          activityTitle: 'Uji tautan',
          rincianLabel: 'Uji',
          lines: [{ source: 'TRANSFER', amount: '500000' }],
          customerInvoiceId: other.id,
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVOICE_NOT_FOUND');
    });
  });

  describe('Hasil per baris', () => {
    let matchedId = '';
    let invoiceId = '';

    it('data yang sama di ketiga sumber berstatus Cocok, lalu bisa difinalisasi sebagai pelunasan piutang', async () => {
      const inv = await makeInvoice(unitTciId, '1500000.00', '1351351.35', '148648.65');
      invoiceId = inv.id;
      const rev = await verifiedRevenue(
        [
          { source: 'QRIS', amount: '1000000' },
          { source: 'TUNAI', amount: '500000' },
        ],
        inv.id
      );
      matchedId = rev.id;
      expect(rev.customerInvoiceId).toBe(inv.id);

      // Awalnya Belum Lengkap: mutasi, faktur, dan pemeriksaan Tunai belum ada.
      let row = await rowOf(rev.id);
      expect(row.result).toBe('BELUM_LENGKAP');
      expect(row.invoice.status).toBe('COCOK');
      expect(row.faktur.status).toBe('BELUM_ADA');
      const early = await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({});
      expect(early.status).toBe(409);
      expect(early.body.error.code).toBe('RECONCILIATION_NOT_MATCHED');
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: rev.id } })).approvalStatus).toBe('UNIT_VERIFIED');

      // Mutasi yang ditandai Exception tidak boleh ikut dipasangkan, walau nominal dan tanggalnya pas.
      const excluded = await bankLine(DAY, '1000000.00', `EX-${rev.receiptNumber}`);
      await prisma.bankStatementLine.update({ where: { id: excluded.id }, data: { matchStatus: 'EXCEPTION', exceptionNote: 'Bukan pendapatan' } });

      // Mutasi QRIS cair H+1 dengan nominal persis: dicocokkan otomatis.
      const qris = await bankLine(NEXT_DAY, '1000000.00', `QR-${rev.receiptNumber}`);
      const auto = await request(app).post(`${TW}/auto-match`).set(auth('bendahara')).send({ from: DAY, to: DAY });
      expect(auto.status).toBe(200);
      expect(auto.body.data.matched).toBeGreaterThanOrEqual(1);
      expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: qris.id } })).matchedEntityType).toBe('PaymentSourceLine');
      expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: excluded.id } })).matchStatus).toBe('EXCEPTION');

      // Faktur dengan DPP salah: Selisih. Diperbaiki: Cocok.
      const fakturPath = `${TW}/invoices/${inv.id}/faktur`;
      const nomor = `010.000-26.${tag.slice(0, 8).replace(/[a-f]/g, '7')}`;
      // File faktur wajib diunggah dulu.
      const noFile = await request(app).put(fakturPath).set(auth('bendahara')).send({ nomorFaktur: nomor, tanggalFaktur: DAY, dpp: '1351351.35', ppn: '148648.65' });
      expect(noFile.status).toBe(400);
      expect(noFile.body.error.code).toBe('FAKTUR_FILE_REQUIRED');
      expect(
        (await request(app).post('/api/v1/reports/attachments').set(auth('bendahara')).send({ module: 'FAKTUR_PAJAK', entityId: inv.id, documentType: 'FAKTUR_PAJAK', fileName: 'faktur.png', dataUrl: PNG })).status
      ).toBe(201);
      expect((await request(app).put(fakturPath).set(auth('bendahara')).send({ nomorFaktur: nomor, tanggalFaktur: DAY, dpp: '1350000', ppn: '148648.65' })).status).toBe(200);
      row = await rowOf(rev.id);
      expect(row.faktur.status).toBe('SELISIH');
      expect(row.reasons.join(' ')).toContain('DPP');
      expect((await request(app).put(fakturPath).set(auth('staff')).send({ nomorFaktur: nomor, tanggalFaktur: DAY, dpp: '1', ppn: '1' })).status).toBe(403);
      expect((await request(app).put(fakturPath).set(auth('bendahara')).send({ nomorFaktur: nomor, tanggalFaktur: DAY, dpp: '1351351.35', ppn: '148648.65' })).status).toBe(200);

      // Tunai diperiksa manual Bendahara; Selisih wajib beralasan.
      const tunai = row.sources.find((s: any) => s.source === 'TUNAI');
      expect(tunai.hasProof).toBe(true);
      const noReason = await request(app).post(`${TW}/source-lines/${tunai.id}/cash-check`).set(auth('bendahara')).send({ result: 'SELISIH' });
      expect(noReason.status).toBe(400);
      expect((await request(app).post(`${TW}/source-lines/${tunai.id}/cash-check`).set(auth('bendahara')).send({ result: 'COCOK' })).status).toBe(200);

      row = await rowOf(rev.id);
      expect(row.reasons).toEqual([]);
      expect(row.result).toBe('COCOK');
      expect((await list({ result: 'COCOK' })).body.data.rows.map((r: any) => r.paymentId)).toContain(rev.id);

      // Final: jurnal pelunasan piutang, bukan pendapatan kedua kalinya.
      const fin = await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);
      const journal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: fin.body.data.journalEntryId }, include: { lines: true } });
      expect(journal.sourceType).toBe('DAILY_REVENUE_SETTLEMENT');
      const debit = journal.lines.reduce((s, l) => s + Number(l.debit), 0);
      const credit = journal.lines.reduce((s, l) => s + Number(l.credit), 0);
      expect(debit.toFixed(2)).toBe('1500000.00');
      expect(credit.toFixed(2)).toBe('1500000.00');
      expect(journal.lines.some((l) => l.description.includes('[Tunai]') && Number(l.debit) === 500000)).toBe(true);
      expect(journal.lines.some((l) => l.description.startsWith('Pelunasan piutang') && Number(l.credit) === 1500000)).toBe(true);
      const invAfter = await prisma.customerInvoice.findUniqueOrThrow({ where: { id: inv.id } });
      expect(invAfter.status).toBe('PAID');
      expect(Number(invAfter.balanceDue)).toBe(0);
      // Kwitansi Pelunasan terbit otomatis dengan nomor sendiri, nomor BH tetap.
      expect(fin.body.data.receiptNumber).toBe(rev.receiptNumber);
      expect(fin.body.data.kwitansiType).toBe('KUITANSI');
      expect(fin.body.data.kwitansiNumber).toMatch(/^No\.\d+\/KU\/PMO\//);

      // Buku Harian: catatan Final yang sumbernya sudah dicek tampil Sudah Rekon (mutasi dipasangkan ke sumber bayar).
      const bh = await request(app).get(`/api/v1/revenue/buku-harian?month=${DAY.slice(0, 7)}`).set(auth('bendahara'));
      expect(bh.status).toBe(200);
      const bhRow = bh.body.data.rows.find((r: any) => r.id === rev.id);
      expect(bhRow?.isReconciled).toBe(true);
      expect(bhRow?.reconciledBankRef).toBe(`QR-${rev.receiptNumber}`);

      const actions = (await prisma.auditLog.findMany({ where: { entityCode: { in: [rev.receiptNumber, inv.docNumber] } }, select: { action: true } })).map((a) => a.action);
      expect(actions).toEqual(expect.arrayContaining(['FAKTUR_PAJAK_CREATED', 'FAKTUR_PAJAK_UPDATED', 'THREE_WAY_CASH_CHECKED', 'DAILY_REVENUE_FINALIZED']));
    });

    it('setelah Final, rekonsiliasi terkunci', async () => {
      const row = await rowOf(matchedId);
      expect(row.locked).toBe(true);
      const tunai = row.sources.find((s: any) => s.source === 'TUNAI');
      const res = await request(app).post(`${TW}/source-lines/${tunai.id}/cash-check`).set(auth('bendahara')).send({ result: 'SELISIH', note: 'Coba ubah' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LOCKED_FINAL');
      const f = await request(app)
        .put(`${TW}/invoices/${invoiceId}/faktur`)
        .set(auth('bendahara'))
        .send({ nomorFaktur: '0100002612345678', tanggalFaktur: DAY, dpp: '1', ppn: '1' });
      expect(f.status).toBe(409);
    });

    it('data yang berbeda nominal (potongan MDR) berstatus Selisih', async () => {
      const inv = await makeInvoice(unitTciId, '800000.00', '720720.72', '79279.28');
      const rev = await verifiedRevenue([{ source: 'KREDIT', amount: '800000' }], inv.id);
      const net = await bankLine(DAY, '792000.00', `EDC-${tag}`);

      // Nominal tidak persis, jadi tidak dicocokkan otomatis.
      await request(app).post(`${TW}/auto-match`).set(auth('bendahara')).send({ from: DAY, to: DAY });
      expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: net.id } })).matchStatus).not.toBe('MATCHED');

      const kredit = (await rowOf(rev.id)).sources[0];
      const cands = await request(app).get(`${TW}/source-lines/${kredit.id}/bank-candidates`).set(auth('bendahara'));
      expect(cands.status).toBe(200);
      expect(cands.body.data.map((c: any) => c.id)).toContain(net.id);

      const m = await request(app).post(`${TW}/source-lines/${kredit.id}/bank-match`).set(auth('bendahara')).send({ bankLineId: net.id });
      expect(m.status).toBe(200);
      expect(m.body.data.result).toBe('SELISIH');
      expect(m.body.data.sources[0].status).toBe('SELISIH');
      expect(m.body.data.sources[0].bank.difference).toBe('-8000.00');
      expect((await list({ result: 'SELISIH' })).body.data.rows.map((r: any) => r.paymentId)).toContain(rev.id);

      // Mutasi yang sama tidak bisa dipakai dua kali, dan jalur pencocokan lama tidak boleh mengubahnya.
      expect((await request(app).post(`${TW}/source-lines/${kredit.id}/bank-match`).set(auth('bendahara')).send({ bankLineId: net.id })).status).toBe(409);
      const legacy = await request(app)
        .post(`/api/v1/reconciliation/lines/${net.id}/match`)
        .set(auth('bendahara'))
        .send({ matchStatus: 'UNMATCHED' });
      expect(legacy.status).toBe(409);

      const fin = await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({});
      expect(fin.status).toBe(409);
      expect(fin.body.error.code).toBe('RECONCILIATION_NOT_MATCHED');

      // Lepas pasangan: mutasi kembali bebas.
      expect((await request(app).delete(`${TW}/source-lines/${kredit.id}/bank-match`).set(auth('bendahara'))).status).toBe(200);
      expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: net.id } })).matchStatus).toBe('UNMATCHED');
    });

    it('pendapatan tanpa invoice dan faktur berstatus Belum Lengkap', async () => {
      const rev = await verifiedRevenue([{ source: 'TRANSFER', amount: '250000' }]);
      // Sejak Lengkapi Invoice, catatan tidak bisa dikirim tanpa invoice. Tautan dilepas langsung di DB
      // untuk mensimulasikan data lama yang belum punya invoice.
      await prisma.payment.update({ where: { id: rev.id }, data: { customerInvoiceId: null } });
      const row = await rowOf(rev.id);
      expect(row.result).toBe('BELUM_LENGKAP');
      expect(row.invoice.status).toBe('BELUM_ADA');
      expect(row.reasons.join(' ')).toContain('Invoice belum ditautkan');
    });

    it('Tunai tidak bisa dicocokkan ke mutasi bank, sumber bank tidak bisa diperiksa manual', async () => {
      const inv = await makeInvoice(unitTciId, '300000.00', '270270.27', '29729.73');
      const rev = await verifiedRevenue(
        [
          { source: 'TRANSFER', amount: '200000' },
          { source: 'TUNAI', amount: '100000' },
        ],
        inv.id
      );
      const row = await rowOf(rev.id);
      const tunai = row.sources.find((s: any) => s.source === 'TUNAI');
      const transfer = row.sources.find((s: any) => s.source === 'TRANSFER');
      const free = await bankLine(DAY, '100000.00', `TN-${tag}`);
      expect((await request(app).post(`${TW}/source-lines/${tunai.id}/bank-match`).set(auth('bendahara')).send({ bankLineId: free.id })).status).toBe(400);
      expect((await request(app).post(`${TW}/source-lines/${transfer.id}/cash-check`).set(auth('bendahara')).send({ result: 'COCOK' })).status).toBe(400);
    });
  });
});
