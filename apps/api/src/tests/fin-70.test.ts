import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { solvePtnbhAmountForNet, customerWithheldTax, utRemitFromAmounts, computePtnbhRevenueTax } from '../modules/revenue/tax-engine.js';
import { threeWayForPayment } from '../modules/reconciliation/three-way.js';

/**
 * FIN-70 (CR-12): invoice dari nominal diterima (hitung mundur pajak) dan bukti potong wajib.
 * Buku Harian mencatat uang bersih; invoice dihitung mundur supaya tagihan neto sama dengan uang itu.
 */
describe('FIN-70 Invoice dari nominal diterima dan bukti potong wajib', () => {
  const PASSWORD = 'DemoErp!2026';
  const DAILY = '/api/v1/revenue/daily-revenues';
  const today = new Date().toISOString().slice(0, 10);
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

  let staff: Record<string, string> = {};
  let bend: Record<string, string> = {};
  let unitTciId = '';
  let customerId = '';
  const createdPayments: string[] = [];
  const createdInvoices: string[] = [];

  async function loginAs(email: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return { Authorization: `Bearer ${res.body.data.token}` };
  }

  async function createInvoice(body: Record<string, unknown>) {
    const res = await request(app)
      .post('/api/v1/revenue/invoices')
      .set(staff)
      .send({
        customerId,
        businessUnitId: unitTciId,
        activityTitle: 'Pelatihan korporasi FIN-70',
        taxScheme: 'PPN12_PPH23',
        taxInclusive: false,
        taxCollectorProfile: 'BADAN_POTONG_PPH',
        lines: [{ description: 'Pelatihan', quantity: 1, duration: 1, unitPrice: 0 }],
        ...body,
      });
    if (res.status === 201) createdInvoices.push(res.body.data.id);
    return res;
  }

  beforeAll(async () => {
    staff = await loginAs('staf.tci@pmoutama.demo.id');
    bend = await loginAs('bendahara@pmoutama.demo.id');
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    customerId = (await prisma.customer.findFirstOrThrow({ where: { dataComplete: true, taxCollectorProfile: { not: 'INTERNAL_UT' } }, select: { id: true } })).id;
  });

  afterAll(async () => {
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdPayments } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: [...createdPayments, ...createdInvoices, ...lines.map((l) => l.id)] } } });
    await prisma.journalEntry.deleteMany({ where: { sourceId: { in: [...createdPayments, ...createdInvoices] } } });
    await prisma.payment.deleteMany({ where: { id: { in: createdPayments } } });
    await prisma.fakturPajak.deleteMany({ where: { customerInvoiceId: { in: createdInvoices } } });
    await prisma.invoiceInstallment.deleteMany({ where: { customerInvoiceId: { in: createdInvoices } } });
    await prisma.customerInvoiceLine.deleteMany({ where: { customerInvoiceId: { in: createdInvoices } } });
    await prisma.notification.deleteMany({ where: { entityId: { in: [...createdInvoices, ...createdPayments] } } });
    await prisma.customerInvoice.deleteMany({ where: { id: { in: createdInvoices } } });
  });

  describe('Hitung mundur', () => {
    it('nominal diterima Rp1.090.000 (PPN exclude + PPh 23 dipotong) kembali ke harga Rp1.000.000', () => {
      const r = solvePtnbhAmountForNet({ targetNet: 1090000, taxScheme: 'PPN12_PPH23', taxInclusive: false, taxCollectorProfile: 'BADAN_POTONG_PPH' });
      expect(r.amountAfterDiscount).toBe(1000000);
      expect(r.tax.ppnAmount).toBe(110000);
      expect(r.tax.pph23Amount).toBe(20000);
      expect(r.tax.netReceivableAmount).toBe(1090000);
      expect(r.roundingAmount).toBe(0);
    });

    it('nominal yang tidak bisa dicapai persis memakai pembulatan Rp1, tagihan tetap sama dengan nominal diterima', () => {
      let found = 0;
      for (let t = 100000; t < 100100; t++) {
        const r = solvePtnbhAmountForNet({ targetNet: t, taxScheme: 'PPN12_PMK131', taxInclusive: false, taxCollectorProfile: 'FP_040_UMUM' });
        expect(r.tax.netReceivableAmount + r.roundingAmount).toBe(t);
        expect(Math.abs(r.roundingAmount)).toBeLessThanOrEqual(1);
        if (r.roundingAmount !== 0) found += 1;
      }
      expect(found).toBeGreaterThan(0);
    });

    it('laporan pajak memakai PPN tersimpan: kasus pembulatan Rp1.110.005 tetap PPN 110.000 seperti invoice', () => {
      const r = solvePtnbhAmountForNet({ targetNet: 1110005, taxScheme: 'PPN12_PMK131', taxInclusive: false, taxCollectorProfile: 'FP_040_UMUM' });
      expect(r.roundingAmount).toBe(1);
      expect(r.tax.ppnAmount).toBe(110000);
      // Hitung ulang dari bruto (cara lama laporan) memberi 110.001.
      const recomputed = computePtnbhRevenueTax({ amountAfterDiscount: 1110005, taxScheme: 'PPN12_PMK131', taxInclusive: true, taxCollectorProfile: 'FP_040_UMUM' });
      expect(recomputed.utRemitPpn).toBe(110001);
      const remit = utRemitFromAmounts({ taxScheme: 'PPN12_PMK131', taxCollectorProfile: 'FP_040_UMUM', ppnAmount: 110000, pph42Amount: 0, pph23Rate15Amount: 0, pph21Amount: 0, pb1Amount: 0 });
      expect(remit.utRemitPpn).toBe(110000);
      // PPN dipungut BUMN: bukan disetor UT.
      expect(utRemitFromAmounts({ taxScheme: 'PPN12_PMK131', taxCollectorProfile: 'FP_030_BUMN', ppnAmount: 110000, pph42Amount: 0, pph23Rate15Amount: 0, pph21Amount: 0, pb1Amount: 0 }).utRemitPpn).toBe(0);
    });

    it('pajak dipotong pelanggan: PPh untuk Badan Potong PPh, PPN dan PPh untuk BUMN, nol untuk umum', () => {
      const base = { taxScheme: 'PPN12_PPH23', ppnAmount: 110000, pph23Amount: 20000 };
      expect(customerWithheldTax({ ...base, taxCollectorProfile: 'BADAN_POTONG_PPH' })).toEqual({ ppn: 0, pph: 20000, total: 20000 });
      expect(customerWithheldTax({ ...base, taxCollectorProfile: 'FP_030_BUMN' })).toEqual({ ppn: 110000, pph: 20000, total: 130000 });
      expect(customerWithheldTax({ ...base, taxCollectorProfile: 'FP_040_UMUM' }).total).toBe(0);
    });
  });

  describe('Buat invoice', () => {
    it('dasar Nominal Diterima: tagihan neto sama dengan nominal diterima, harga baris dari hitung mundur', async () => {
      const res = await createInvoice({ amountBasis: 'DITERIMA', receivedAmount: 1090000 });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.totalAmount).toBe(1090000);
      expect(res.body.data.nilaiJual).toBe(1000000);
      expect(res.body.data.ppnAmount).toBe(110000);
      expect(res.body.data.pph23Amount).toBe(20000);
      expect(res.body.data.amountBasis).toBe('DITERIMA');
      expect(Number(res.body.data.lines[0].unitPrice)).toBe(1000000);
    });

    it('pembulatan tersimpan dan ikut tagihan', async () => {
      // Cari nominal yang perlu pembulatan untuk PPN exclude tanpa potongan.
      let target = 0;
      for (let t = 200000; t < 200100 && !target; t++) {
        if (solvePtnbhAmountForNet({ targetNet: t, taxScheme: 'PPN12_PMK131', taxInclusive: false, taxCollectorProfile: 'FP_040_UMUM' }).roundingAmount !== 0) target = t;
      }
      const res = await createInvoice({ amountBasis: 'DITERIMA', receivedAmount: target, taxScheme: 'PPN12_PMK131', taxCollectorProfile: 'FP_040_UMUM' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.data.totalAmount).toBe(target);
      expect(Math.abs(res.body.data.roundingAmount)).toBe(1);
      const saved = await prisma.customerInvoice.findUniqueOrThrow({ where: { id: res.body.data.id } });
      expect(Number(saved.balanceDue)).toBe(target);
    });

    it('dasar Nominal Diterima wajib nominal dan hanya satu baris', async () => {
      expect((await createInvoice({ amountBasis: 'DITERIMA' })).body.error.code).toBe('RECEIVED_AMOUNT_REQUIRED');
      const two = await createInvoice({
        amountBasis: 'DITERIMA',
        receivedAmount: 500000,
        lines: [
          { description: 'Sesi A', quantity: 1, duration: 1, unitPrice: 0 },
          { description: 'Sesi B', quantity: 1, duration: 1, unitPrice: 0 },
        ],
      });
      expect(two.body.error.code).toBe('RECEIVED_SINGLE_LINE');
    });

    it('dasar Harga tetap seperti sebelumnya: PPN ditambahkan di atas harga', async () => {
      const res = await createInvoice({ lines: [{ description: 'Pelatihan', quantity: 1, duration: 1, unitPrice: 1000000 }] });
      expect(res.status).toBe(201);
      expect(res.body.data.totalAmount).toBe(1090000);
      expect(res.body.data.amountBasis).toBe('HARGA');
    });

    it('pratinjau pajak menghitung mundur dari nominal diterima', async () => {
      const res = await request(app)
        .post('/api/v1/revenue/tax-preview')
        .set(staff)
        .send({ subtotal: 0, taxScheme: 'PPN12_PPH23', taxInclusive: false, taxCollectorProfile: 'BADAN_POTONG_PPH', receivedAmount: 1090000 });
      expect(res.status).toBe(200);
      expect(res.body.data.amountAfterDiscount).toBe(1000000);
      expect(res.body.data.netReceivableAmount).toBe(1090000);
      expect(res.body.data.roundingAmount).toBe(0);
    });
  });

  describe('Bukti potong wajib', () => {
    it('pendapatan dengan PPh dipotong pelanggan belum bisa Final sebelum bukti potong diunggah', async () => {
      const inv = await createInvoice({ amountBasis: 'DITERIMA', receivedAmount: 1090000 });
      expect(inv.status).toBe(201);
      const invId = inv.body.data.id;

      const draft = await request(app)
        .post(DAILY)
        .set(staff)
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: today,
          payerName: 'PT Uji Potong',
          activityTitle: 'Pelatihan korporasi FIN-70',
          rincianLabel: 'Pelatihan',
          lines: [{ source: 'TUNAI', amount: '1090000.00' }],
        });
      expect(draft.status, JSON.stringify(draft.body)).toBe(201);
      const id = draft.body.data.id;
      createdPayments.push(id);
      expect((await request(app).post(`${DAILY}/${id}/link-invoice`).set(staff).send({ customerInvoiceId: invId })).status).toBe(200);
      await request(app).post(`${DAILY}/${id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${DAILY}/${id}/submit`).set(staff).send({})).status).toBe(200);

      const lineId = (await prisma.paymentSourceLine.findFirstOrThrow({ where: { paymentId: id } })).id;
      expect((await request(app).post(`/api/v1/reconciliation/three-way/source-lines/${lineId}/cash-check`).set(bend).send({ result: 'COCOK' })).status).toBe(200);
      expect(
        (await request(app).post('/api/v1/reports/attachments').set(bend).send({ module: 'FAKTUR_PAJAK', entityId: invId, documentType: 'FAKTUR_PAJAK', fileName: 'faktur.png', dataUrl: PNG })).status
      ).toBe(201);
      const saved = await prisma.customerInvoice.findUniqueOrThrow({ where: { id: invId } });
      const faktur = await request(app)
        .put(`/api/v1/reconciliation/three-way/invoices/${invId}/faktur`)
        .set(bend)
        .send({ nomorFaktur: `0107${Date.now()}`.slice(0, 16), tanggalFaktur: today, dpp: String(saved.dppPpn), ppn: String(saved.ppnAmount) });
      expect(faktur.status, JSON.stringify(faktur.body)).toBe(200);

      // Rincian pajak Buku Harian mengikuti invoice: uang bersih tidak dipajaki lagi.
      const bh = await prisma.payment.findUniqueOrThrow({ where: { id } });
      expect(Number(bh.grossAmount)).toBe(1090000);
      expect(Number(bh.nilaiJual)).toBe(1000000);
      expect(Number(bh.ppnAmount)).toBe(110000);
      expect(Number(bh.pph23Amount)).toBe(20000);
      expect(Number(bh.brutoDocumentAmount)).toBe(1110000); // 1.090.000 + PPh 23 yang dipotong pelanggan
      expect(bh.taxInclusive).toBe(false);
      expect(bh.taxCollectorProfile).toBe('BADAN_POTONG_PPH');

      // Semua cocok kecuali bukti potong: Belum Lengkap, finalisasi ditolak.
      let row = await threeWayForPayment(prisma, id);
      expect(row!.invoice.status).toBe('COCOK');
      expect(row!.buktiPotong).toMatchObject({ required: true, status: 'BELUM_ADA', withheldPph: '20000.00' });
      expect(row!.result).toBe('BELUM_LENGKAP');
      expect(row!.reasons.join(' ')).toContain('Bukti potong');
      const blocked = await request(app).post(`${DAILY}/${id}/finalize`).set(bend).send({});
      expect(blocked.status).toBe(409);

      // Staf Unit tidak bisa mengunggah bukti potong; Bendahara bisa.
      const att = { module: 'BUKTI_POTONG', entityId: id, documentType: 'BUKTI_POTONG', fileName: 'bupot.png', dataUrl: PNG };
      expect((await request(app).post('/api/v1/reports/attachments').set(staff).send(att)).status).toBe(403);
      expect((await request(app).post('/api/v1/reports/attachments').set(bend).send(att)).status).toBe(201);

      row = await threeWayForPayment(prisma, id);
      expect(row!.buktiPotong.status).toBe('COCOK');
      expect(row!.result).toBe('COCOK');
      const fin = await request(app).post(`${DAILY}/${id}/finalize`).set(bend).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);

      // Setelah Final bukti potong terkunci.
      const again = await request(app).post('/api/v1/reports/attachments').set(bend).send(att);
      expect(again.status).toBe(403);
    });

    it('invoice tanpa pajak dipotong pelanggan tidak meminta bukti potong', async () => {
      const inv = await createInvoice({ amountBasis: 'DITERIMA', receivedAmount: 500000, taxCollectorProfile: 'FP_040_UMUM' });
      const row = { buktiPotong: customerWithheldTax(await prisma.customerInvoice.findUniqueOrThrow({ where: { id: inv.body.data.id } })) };
      expect(row.buktiPotong.total).toBe(0);
    });
  });
});
