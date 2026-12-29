import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { threeWayForPayment } from '../modules/reconciliation/three-way.js';

/**
 * Penyesuaian Buku Harian untuk Staf Unit: dokumen pendukung (lebih dari satu, nama manual) dan
 * Lengkapi Invoice (invoice ditautkan ke catatan harian, COA dan skema pajak ikut invoice).
 */
describe('FIN-30 Buku Harian Staf Unit: dokumen pendukung dan Lengkapi Invoice', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/revenue/daily-revenues';
  const today = new Date().toISOString().slice(0, 10);
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const tag = Date.now().toString(36);

  let staffTciToken = '';
  let staffItsToken = '';
  let bendaharaToken = '';
  let unitTciId = '';
  let unitItsId = '';
  let customerId = '';
  const createdPayments: string[] = [];
  const createdInvoices: string[] = [];
  const createdCustomers: string[] = [];

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  async function createDraft(token: string, paymentStage?: 'UANG_MUKA' | 'TERMIN' | 'PELUNASAN') {
    const res = await request(app)
      .post(BASE)
      .set('Authorization', `Bearer ${token}`)
      .send({
        revenueType: 'EKSTERNAL',
        paymentDate: today,
        payerName: 'Tamu Wisma',
        activityTitle: 'Menginap rombongan',
        rincianLabel: 'Kamar Wisma',
        ...(paymentStage ? { paymentStage } : {}),
        lines: [{ source: 'TUNAI', amount: '550000.00' }],
      });
    expect(res.status).toBe(201);
    createdPayments.push(res.body.data.id);
    return res.body.data;
  }

  async function makeInvoice(unitId: string, opts: { approvalStatus?: string; status?: string; coa?: string; taxScheme?: string } = {}) {
    const inv = await prisma.customerInvoice.create({
      data: {
        docNumber: `UJI-BHSTAF-${tag}-${createdInvoices.length + 1}`,
        customerId,
        businessUnitId: unitId,
        dueDate: new Date('2026-12-31T00:00:00.000Z'),
        subtotal: '550000.00',
        taxAmount: '0.00',
        totalAmount: '550000.00',
        balanceDue: '550000.00',
        status: opts.status ?? 'PENDING_APPROVAL',
        approvalStatus: opts.approvalStatus ?? 'PENDING_APPROVAL',
        revenueAccountCode: opts.coa ?? '420301090100',
        taxScheme: opts.taxScheme ?? 'BEBAS_PAJAK',
        createdById: 'uji',
        createdByName: 'Uji',
      },
    });
    createdInvoices.push(inv.id);
    return inv;
  }

  beforeAll(async () => {
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    staffItsToken = await loginAs('staf.its@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    unitItsId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } })).id;
    customerId = (await prisma.customer.findFirstOrThrow({ where: { dataComplete: true, taxCollectorProfile: { not: 'INTERNAL_UT' } }, select: { id: true } })).id;
  });

  afterAll(cleanupTestInvoices);

  afterAll(async () => {
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdPayments } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: [...createdPayments, ...lines.map((l) => l.id)] } } });
    await prisma.payment.deleteMany({ where: { id: { in: createdPayments } } });
    await prisma.customerInvoiceLine.deleteMany({ where: { customerInvoiceId: { in: createdInvoices } } });
    await prisma.notification.deleteMany({ where: { entityId: { in: [...createdInvoices, ...createdPayments] } } });
    await prisma.journalEntry.deleteMany({ where: { sourceId: { in: createdInvoices } } });
    await prisma.customerInvoice.deleteMany({ where: { id: { in: createdInvoices } } });
    await prisma.customer.deleteMany({ where: { id: { in: createdCustomers } } });
  });

  describe('Dokumen pendukung', () => {
    it('Staf Unit bisa menambah lebih dari satu dokumen dengan nama manual, tampil di detail', async () => {
      const draft = await createDraft(staffTciToken);
      for (const name of ['Surat Tugas', 'Daftar Hadir']) {
        const res = await request(app)
          .post(`${BASE}/${draft.id}/documents`)
          .set('Authorization', `Bearer ${staffTciToken}`)
          .send({ name, dataUrl: PNG, fileName: 'scan.png' });
        expect(res.status).toBe(201);
        expect(res.body.data.name).toBe(`${name}.png`);
      }
      const detail = await request(app).get(`${BASE}/${draft.id}`).set('Authorization', `Bearer ${staffTciToken}`);
      expect(detail.status).toBe(200);
      expect(detail.body.data.documents.map((d: any) => d.name)).toEqual(['Surat Tugas.png', 'Daftar Hadir.png']);

      const file = await request(app)
        .get(`${BASE}/${draft.id}/documents/${detail.body.data.documents[0].id}`)
        .set('Authorization', `Bearer ${bendaharaToken}`);
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toBe('image/png');
      expect(file.headers['x-content-type-options']).toBe('nosniff');

      const audit = await prisma.auditLog.count({ where: { action: 'DAILY_REVENUE_DOCUMENT_UPLOADED', entityId: draft.id } });
      expect(audit).toBe(2);
    });

    it('nama dokumen wajib, field liar ditolak, file palsu ditolak', async () => {
      const draft = await createDraft(staffTciToken);
      const url = `${BASE}/${draft.id}/documents`;
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      expect((await request(app).post(url).set(auth).send({ name: '', dataUrl: PNG })).status).toBe(400);
      expect((await request(app).post(url).set(auth).send({ name: 'Surat', dataUrl: PNG, entityId: 'x' })).status).toBe(400);
      const fake = `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
      expect((await request(app).post(url).set(auth).send({ name: 'Surat', dataUrl: fake })).status).toBe(400);
    });

    it('unit lain tidak bisa melihat, menambah, atau menghapus dokumen (404)', async () => {
      const draft = await createDraft(staffTciToken);
      const up = await request(app)
        .post(`${BASE}/${draft.id}/documents`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ name: 'Surat Tugas', dataUrl: PNG });
      const docId = up.body.data.id;
      const other = { Authorization: `Bearer ${staffItsToken}` };
      expect((await request(app).get(`${BASE}/${draft.id}/documents/${docId}`).set(other)).status).toBe(404);
      expect((await request(app).post(`${BASE}/${draft.id}/documents`).set(other).send({ name: 'Lain', dataUrl: PNG })).status).toBe(404);
      expect((await request(app).delete(`${BASE}/${draft.id}/documents/${docId}`).set(other)).status).toBe(404);
    });

    it('Bendahara tidak bisa menambah dokumen (403); Staf Unit bisa menghapus selama Draft', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app)
        .post(`${BASE}/${draft.id}/documents`)
        .set('Authorization', `Bearer ${bendaharaToken}`)
        .send({ name: 'Surat', dataUrl: PNG });
      expect(res.status).toBe(403);

      const up = await request(app)
        .post(`${BASE}/${draft.id}/documents`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ name: 'Surat Tugas', dataUrl: PNG });
      const del = await request(app).delete(`${BASE}/${draft.id}/documents/${up.body.data.id}`).set('Authorization', `Bearer ${staffTciToken}`);
      expect(del.status).toBe(200);
      expect(await prisma.fileAttachment.count({ where: { id: up.body.data.id } })).toBe(0);
    });

    it('setelah dikirim, dokumen tidak bisa ditambah atau dihapus (409)', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const up = await request(app).post(`${BASE}/${draft.id}/documents`).set(auth).send({ name: 'Surat Tugas', dataUrl: PNG });
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(auth).send({ dataUrl: PNG });
      await linkTestInvoice(staffTciToken, draft.id);
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(auth).send({})).status).toBe(200);
      expect((await request(app).post(`${BASE}/${draft.id}/documents`).set(auth).send({ name: 'Baru', dataUrl: PNG })).status).toBe(409);
      expect((await request(app).delete(`${BASE}/${draft.id}/documents/${up.body.data.id}`).set(auth)).status).toBe(409);
    });
  });

  describe('Rincian dari Tarif Layanan', () => {
    it('Staf Unit hanya melihat layanan aktif unitnya, dengan Akun COA', async () => {
      const res = await request(app).get(`${BASE}/service-options?businessUnitId=${unitItsId}`).set('Authorization', `Bearer ${staffTciToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThan(0);
      const ids = res.body.data.map((o: any) => o.id);
      const own = await prisma.productService.findMany({ where: { businessUnitId: unitTciId, isActive: true }, select: { id: true } });
      expect(ids.sort()).toEqual(own.map((o) => o.id).sort());
      expect(res.body.data[0].revenueAccountCode).toBeTruthy();
      expect((await request(app).get(`${BASE}/service-options`).set('Authorization', `Bearer ${bendaharaToken}`)).status).toBe(403);
    });

    it('layanan yang dipilih tersimpan, rincian dan Akun COA ikut layanan; layanan unit lain ditolak', async () => {
      const svc = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: unitTciId, isActive: true } });
      const body = {
        revenueType: 'EKSTERNAL',
        paymentDate: today,
        payerName: 'Peserta Pelatihan',
        activityTitle: 'Pelatihan reguler',
        rincianLabel: 'teks bebas diabaikan',
        productServiceId: svc.id,
        lines: [{ source: 'TUNAI', amount: '100000.00' }],
      };
      const res = await request(app).post(BASE).set('Authorization', `Bearer ${staffTciToken}`).send(body);
      expect(res.status).toBe(201);
      createdPayments.push(res.body.data.id);
      expect(res.body.data).toMatchObject({ productServiceId: svc.id, serviceSku: svc.sku, rincianLabel: svc.name, revenueAccountCode: svc.revenueAccountCode });

      const other = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: unitItsId, isActive: true } });
      const bad = await request(app).post(BASE).set('Authorization', `Bearer ${staffTciToken}`).send({ ...body, productServiceId: other.id });
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('PRODUCT_UNIT_MISMATCH');
    });
  });

  describe('Lengkapi Invoice', () => {
    it('catatan baru belum lengkap invoice; setelah ditautkan COA dan skema pajak ikut invoice', async () => {
      const draft = await createDraft(staffTciToken);
      expect(draft.invoiceCompleted).toBe(false);
      expect(draft.customerInvoiceId).toBeNull();

      const inv = await makeInvoice(unitTciId, { coa: '420301090100', taxScheme: 'BEBAS_PAJAK' });
      const res = await request(app)
        .post(`${BASE}/${draft.id}/link-invoice`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ customerInvoiceId: inv.id });
      expect(res.status).toBe(200);
      expect(res.body.data.invoiceCompleted).toBe(true);
      expect(res.body.data.customerInvoiceId).toBe(inv.id);
      expect(res.body.data.invoiceDocNumber).toBe(inv.docNumber);
      expect(res.body.data.revenueAccountCode).toBe('420301090100');
      expect(res.body.data.taxScheme).toBe('BEBAS_PAJAK');
      expect(res.body.data.status).toBe('DRAFT');

      const audit = await prisma.auditLog.count({ where: { action: 'DAILY_REVENUE_INVOICE_LINKED', entityId: draft.id } });
      expect(audit).toBe(1);
    });

    it('mengubah Draft tanpa mengirim customerInvoiceId tidak melepas invoice', async () => {
      const draft = await createDraft(staffTciToken);
      const inv = await makeInvoice(unitTciId);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: inv.id });
      const put = await request(app)
        .put(`${BASE}/${draft.id}`)
        .set(auth)
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: today,
          payerName: 'Tamu Wisma Ubah',
          activityTitle: 'Menginap rombongan',
          rincianLabel: 'Kamar Wisma',
          lines: [{ source: 'TUNAI', amount: '550000.00' }],
        });
      expect(put.status).toBe(200);
      expect(put.body.data.customerInvoiceId).toBe(inv.id);
      expect(put.body.data.revenueAccountCode).toBe('420301090100');
    });

    it('invoice unit lain, invoice batal, dan invoice kedua ditolak', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const itsInv = await makeInvoice(unitItsId);
      expect((await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: itsInv.id })).status).toBe(400);
      const voidInv = await makeInvoice(unitTciId, { status: 'VOID', approvalStatus: 'APPROVED' });
      expect((await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: voidInv.id })).status).toBe(400);

      const first = await makeInvoice(unitTciId);
      expect((await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: first.id })).status).toBe(200);
      const second = await makeInvoice(unitTciId);
      const res = await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: second.id });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVOICE_ALREADY_LINKED');
    });

    it('Staf unit lain 404, Bendahara 403, field liar 400', async () => {
      const draft = await createDraft(staffTciToken);
      const inv = await makeInvoice(unitTciId);
      const url = `${BASE}/${draft.id}/link-invoice`;
      expect((await request(app).post(url).set('Authorization', `Bearer ${staffItsToken}`).send({ customerInvoiceId: inv.id })).status).toBe(404);
      expect((await request(app).post(url).set('Authorization', `Bearer ${bendaharaToken}`).send({ customerInvoiceId: inv.id })).status).toBe(403);
      expect(
        (await request(app).post(url).set('Authorization', `Bearer ${staffTciToken}`).send({ customerInvoiceId: inv.id, revenueAccountCode: '1' })).status
      ).toBe(400);
    });
  });
  describe('Kirim, hapus Draft, tabel Buku Harian', () => {
    it('Draft tampil di tabel Buku Harian (/revenue/buku-harian)', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app)
        .get('/api/v1/revenue/buku-harian')
        .query({ month: today.slice(0, 7) })
        .set('Authorization', `Bearer ${staffTciToken}`);
      expect(res.status).toBe(200);
      const row = res.body.data.rows.find((r: any) => r.id === draft.id);
      expect(row?.approvalStatus).toBe('DRAFT');
    });

    it('Kirim tanpa invoice menunggu Lengkapi Invoice; setelah dilengkapi langsung ke Bendahara tanpa Manager Unit', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(auth).send({ dataUrl: PNG });
      const sent = await request(app).post(`${BASE}/${draft.id}/submit`).set(auth).send({});
      expect(sent.status).toBe(200);
      expect(sent.body.data.status).toBe('PENDING_APPROVAL');
      expect(sent.body.data.invoiceCompleted).toBe(false);
      // Belum ada invoice: tidak ada notifikasi, Bendahara belum bisa finalisasi atau mengembalikan.
      expect(await prisma.notification.count({ where: { entityId: draft.id } })).toBe(0);
      const early = await request(app).post(`${BASE}/${draft.id}/finalize`).set({ Authorization: `Bearer ${bendaharaToken}` }).send({});
      expect(early.status).toBe(409);
      const earlyReturn = await request(app)
        .post(`${BASE}/${draft.id}/return-by-treasurer`)
        .set({ Authorization: `Bearer ${bendaharaToken}` })
        .send({ reason: 'Coba kembalikan' });
      expect(earlyReturn.status).toBe(409);

      const inv = await makeInvoice(unitTciId, { status: 'ISSUED', approvalStatus: 'APPROVED' });
      const linked = await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: inv.id });
      expect(linked.status).toBe(200);
      expect(linked.body.data.status).toBe('PENDING_APPROVAL');
      expect(await prisma.notification.count({ where: { entityId: draft.id, roleCode: 'BENDAHARA' } })).toBeGreaterThan(0);

      // Bendahara bisa mengembalikan tanpa menunggu Manager Unit.
      const back = await request(app)
        .post(`${BASE}/${draft.id}/return-by-treasurer`)
        .set({ Authorization: `Bearer ${bendaharaToken}` })
        .send({ reason: 'Nominal perlu dicek' });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(back.body.data.status).toBe('DRAFT');
    });

    it('catatan terkirim yang belum dilengkapi invoice masih bisa dihapus', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(auth).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(auth).send({})).status).toBe(200);
      expect((await request(app).delete(`${BASE}/${draft.id}`).set(auth)).status).toBe(200);
    });

    it('Draft tanpa invoice bisa dihapus beserta bukti dan dokumennya', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(auth).send({ dataUrl: PNG });
      await request(app).post(`${BASE}/${draft.id}/documents`).set(auth).send({ name: 'Surat Tugas', dataUrl: PNG });
      const lineIds = (await prisma.paymentSourceLine.findMany({ where: { paymentId: draft.id } })).map((l) => l.id);

      expect((await request(app).delete(`${BASE}/${draft.id}`).set({ Authorization: `Bearer ${staffItsToken}` })).status).toBe(404);
      expect((await request(app).delete(`${BASE}/${draft.id}`).set({ Authorization: `Bearer ${bendaharaToken}` })).status).toBe(403);

      const res = await request(app).delete(`${BASE}/${draft.id}`).set(auth);
      expect(res.status).toBe(200);
      expect(await prisma.payment.count({ where: { id: draft.id } })).toBe(0);
      expect(await prisma.fileAttachment.count({ where: { entityId: { in: [draft.id, ...lineIds] } } })).toBe(0);
      expect(await prisma.auditLog.count({ where: { action: 'DAILY_REVENUE_DELETED', entityId: draft.id } })).toBe(1);
    });

    it('setelah invoice dilengkapi, Draft tidak bisa dihapus (409)', async () => {
      const draft = await createDraft(staffTciToken);
      const inv = await makeInvoice(unitTciId);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: inv.id });
      const res = await request(app).delete(`${BASE}/${draft.id}`).set(auth);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVOICE_LINKED');
    });

    it('daftar bisa difilter per invoice untuk Cek Bukti dari invoice', async () => {
      const draft = await createDraft(staffTciToken);
      const inv = await makeInvoice(unitTciId);
      await request(app).post(`${BASE}/${draft.id}/link-invoice`).set({ Authorization: `Bearer ${staffTciToken}` }).send({ customerInvoiceId: inv.id });
      const res = await request(app).get(BASE).query({ customerInvoiceId: inv.id }).set({ Authorization: `Bearer ${staffTciToken}` });
      expect(res.status).toBe(200);
      expect(res.body.data.map((r: any) => r.id)).toEqual([draft.id]);
      // Masih Draft, jadi Bendahara belum melihatnya.
      const bend = await request(app).get(BASE).query({ customerInvoiceId: inv.id }).set({ Authorization: `Bearer ${bendaharaToken}` });
      expect(bend.body.data).toEqual([]);
    });
  });

  describe('Kwitansi dan pelanggan manual', () => {
    it('Opsi B: catatan Menunggu Bendahara langsung bisa direkon, invoice ikut disetujui saat Finalisasi', async () => {
      const draft = await createDraft(staffTciToken);
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const bend = { Authorization: `Bearer ${bendaharaToken}` };
      const inv = await makeInvoice(unitTciId); // PENDING_APPROVAL, belum disetujui
      expect((await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(staff).send({ customerInvoiceId: inv.id })).status).toBe(200);
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(staff).send({})).status).toBe(200);

      // Tanpa verifikasi Manajer Unit, Bendahara bisa memeriksa Tunai.
      const lineId = (await prisma.paymentSourceLine.findFirstOrThrow({ where: { paymentId: draft.id } })).id;
      const cash = await request(app).post(`/api/v1/reconciliation/three-way/source-lines/${lineId}/cash-check`).set(bend).send({ result: 'COCOK' });
      expect(cash.status).toBe(200);
      expect(
        (await request(app).post('/api/v1/reports/attachments').set(bend).send({ module: 'FAKTUR_PAJAK', entityId: inv.id, documentType: 'FAKTUR_PAJAK', fileName: 'faktur.png', dataUrl: PNG })).status
      ).toBe(201);
      const faktur = await request(app)
        .put(`/api/v1/reconciliation/three-way/invoices/${inv.id}/faktur`)
        .set(bend)
        .send({ nomorFaktur: `0100${Date.now()}`.slice(0, 16), tanggalFaktur: today, dpp: '0.00', ppn: '0.00' }); // fixture tanpa baris, DPP invoice 0
      expect(faktur.status).toBe(200);

      const fin = await request(app).post(`${BASE}/${draft.id}/finalize`).set(bend).send({});
      expect(fin.status).toBe(200);
      const after = await prisma.customerInvoice.findUniqueOrThrow({ where: { id: inv.id } });
      expect(after.approvalStatus).toBe('APPROVED');
      expect(after.status).toBe('PAID');
      expect(after.approvedByName).toBeTruthy();
      expect(await prisma.auditLog.count({ where: { entityId: inv.id, action: 'OFFICIAL_INVOICE_APPROVED' } })).toBe(1);
    });

    it('Satu invoice dibayar bertahap sesuai jadwal: DP lalu pelunasan lewat dua Buku Harian', async () => {
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const bend = { Authorization: `Bearer ${bendaharaToken}` };
      const inv = await makeInvoice(unitTciId, { approvalStatus: 'APPROVED', status: 'ISSUED' });
      await prisma.customerInvoice.update({
        where: { id: inv.id },
        data: { subtotal: '1100000.00', totalAmount: '1100000.00', balanceDue: '1100000.00' },
      });
      // Jadwal: DP 550.000, Pelunasan sisa (dihitung server).
      const sched = await request(app)
        .put(`/api/v1/revenue/customer-invoices/${inv.id}/installments`)
        .set(staff)
        .send({ installments: [{ stage: 'UANG_MUKA', amount: 550000, dueDate: today }, { stage: 'PELUNASAN', dueDate: today }] });
      expect(sched.status, JSON.stringify(sched.body)).toBe(200);
      expect(sched.body.data.schedule.map((r: any) => [r.label, r.amount])).toEqual([
        ['DP', '550000.00'],
        ['Pelunasan', '550000.00'],
      ]);

      // DP 550.000: Buku Harian berjenis DP membayar item DP.
      const dp = await createDraft(staffTciToken, 'UANG_MUKA');
      const dpLink = await request(app).post(`${BASE}/${dp.id}/link-invoice`).set(staff).send({ customerInvoiceId: inv.id });
      expect(dpLink.status, JSON.stringify(dpLink.body)).toBe(200);
      expect(dpLink.body.data.installmentLabel).toBe('DP');

      // DP kedua ditolak: item DP sudah dipakai catatan lain.
      const dp2 = await createDraft(staffTciToken, 'UANG_MUKA');
      const blocked = await request(app).post(`${BASE}/${dp2.id}/link-invoice`).set(staff).send({ customerInvoiceId: inv.id });
      expect(blocked.status).toBe(409);
      expect(blocked.body.error.code).toBe('INSTALLMENT_NOT_AVAILABLE');

      // Item yang sedang diproses dikunci: nominal DP tidak bisa diubah lewat jadwal.
      const locked = await request(app)
        .put(`/api/v1/revenue/customer-invoices/${inv.id}/installments`)
        .set(staff)
        .send({ installments: [{ id: dpLink.body.data.invoiceInstallmentId, stage: 'UANG_MUKA', amount: 500000, dueDate: today }, { stage: 'PELUNASAN', dueDate: today }] });
      expect(locked.status).toBe(409);
      expect(locked.body.error.code).toBe('INSTALLMENT_LOCKED');

      // Pelunasan boleh ditautkan walau DP belum Final: itemnya berbeda.
      const lunas = await createDraft(staffTciToken, 'PELUNASAN');
      const linked = await request(app).post(`${BASE}/${lunas.id}/link-invoice`).set(staff).send({ customerInvoiceId: inv.id });
      expect(linked.status, JSON.stringify(linked.body)).toBe(200);
      expect(linked.body.data.installmentLabel).toBe('Pelunasan');

      await request(app).post(`${BASE}/${dp.id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${dp.id}/submit`).set(staff).send({})).status).toBe(200);
      const dpLine = (await prisma.paymentSourceLine.findFirstOrThrow({ where: { paymentId: dp.id } })).id;
      expect((await request(app).post(`/api/v1/reconciliation/three-way/source-lines/${dpLine}/cash-check`).set(bend).send({ result: 'COCOK' })).status).toBe(200);
      expect(
        (await request(app).post('/api/v1/reports/attachments').set(bend).send({ module: 'FAKTUR_PAJAK', entityId: inv.id, documentType: 'FAKTUR_PAJAK', fileName: 'faktur.png', dataUrl: PNG })).status
      ).toBe(201);
      const faktur = await request(app)
        .put(`/api/v1/reconciliation/three-way/invoices/${inv.id}/faktur`)
        .set(bend)
        .send({ nomorFaktur: `0200${Date.now()}`.slice(0, 16), tanggalFaktur: today, dpp: '0.00', ppn: '0.00' });
      expect(faktur.status).toBe(200);
      const fin = await request(app).post(`${BASE}/${dp.id}/finalize`).set(bend).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);
      let after = await prisma.customerInvoice.findUniqueOrThrow({ where: { id: inv.id } });
      expect(after.status).toBe('PARTIALLY_PAID');
      expect(after.balanceDue.toFixed(2)).toBe('550000.00');

      // Pelunasan 550.000 (sudah tertaut sejak awal) diproses setelah DP Final.
      await request(app).post(`${BASE}/${lunas.id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${lunas.id}/submit`).set(staff).send({})).status).toBe(200);
      const lunasLine = (await prisma.paymentSourceLine.findFirstOrThrow({ where: { paymentId: lunas.id } })).id;
      expect((await request(app).post(`/api/v1/reconciliation/three-way/source-lines/${lunasLine}/cash-check`).set(bend).send({ result: 'COCOK' })).status).toBe(200);
      const fin2 = await request(app).post(`${BASE}/${lunas.id}/finalize`).set(bend).send({});
      expect(fin2.status, JSON.stringify(fin2.body)).toBe(200);
      after = await prisma.customerInvoice.findUniqueOrThrow({ where: { id: inv.id } });
      expect(after.status).toBe('PAID');
      expect(after.balanceDue.toFixed(2)).toBe('0.00');
    });

    it('Bendahara memilih invoice lain saat Periksa dari daftar invoice unit yang sama', async () => {
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const bend = { Authorization: `Bearer ${bendaharaToken}` };
      const first = await makeInvoice(unitTciId, { approvalStatus: 'APPROVED', status: 'ISSUED' });
      const second = await makeInvoice(unitTciId, { approvalStatus: 'APPROVED', status: 'ISSUED' });
      const other = await makeInvoice(unitItsId, { approvalStatus: 'APPROVED', status: 'ISSUED' });
      const draft = await createDraft(staffTciToken);
      expect((await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(staff).send({ customerInvoiceId: first.id })).status).toBe(200);
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(staff).send({})).status).toBe(200);

      const cands = await request(app).get(`/api/v1/reconciliation/three-way/payments/${draft.id}/invoice-candidates`).set(bend);
      expect(cands.status).toBe(200);
      const ids = cands.body.data.map((c: any) => c.id);
      expect(ids).toContain(first.id);
      expect(ids).toContain(second.id);
      expect(ids).not.toContain(other.id);
      expect(cands.body.data.find((c: any) => c.id === first.id).current).toBe(true);

      const changed = await request(app).put(`/api/v1/reconciliation/three-way/payments/${draft.id}/invoice`).set(bend).send({ customerInvoiceId: second.id });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect(changed.body.data.invoice.id).toBe(second.id);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: draft.id } })).customerInvoiceId).toBe(second.id);

      // Staf Unit tidak bisa memakai endpoint Bendahara.
      expect((await request(app).put(`/api/v1/reconciliation/three-way/payments/${draft.id}/invoice`).set(staff).send({ customerInvoiceId: first.id })).status).toBe(403);
    });

    it('Nominal Buku Harian melebihi sisa tagihan invoice ditolak', async () => {
      const inv = await makeInvoice(unitTciId, { approvalStatus: 'APPROVED', status: 'PARTIALLY_PAID' });
      await prisma.customerInvoice.update({ where: { id: inv.id }, data: { paidAmount: '450000.00', balanceDue: '100000.00' } });
      const draft = await createDraft(staffTciToken);
      const res = await request(app)
        .post(`${BASE}/${draft.id}/link-invoice`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ customerInvoiceId: inv.id });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('AMOUNT_EXCEEDS_BALANCE');
    });

    it('Bendahara belum melihat Draft dan catatan yang belum dilengkapi invoice', async () => {
      const draft = await createDraft(staffTciToken);
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const bend = { Authorization: `Bearer ${bendaharaToken}` };
      const visible = async () => {
        const res = await request(app).get(BASE).query({ pageSize: 100 }).set(bend);
        expect(res.status).toBe(200);
        return res.body.data.some((r: any) => r.id === draft.id);
      };
      expect(await visible()).toBe(false);

      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(staff).send({})).status).toBe(200);
      expect(await visible()).toBe(false);

      await linkTestInvoice(staffTciToken, draft.id);
      expect(await visible()).toBe(true);
    });

    it('Pembayaran invoice hanya bisa dicatat sekali selama belum diputuskan Bendahara', async () => {
      const inv = await makeInvoice(unitTciId, { status: 'ISSUED', approvalStatus: 'APPROVED' });
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const body = (key: string) => ({
        customerInvoiceId: inv.id,
        method: 'BANK_TRANSFER',
        grossAmount: 100000,
        referenceNo: 'TRF-UJI',
        idempotencyKey: `UJI-PAY-${inv.id}-${key}`,
      });
      const first = await request(app).post('/api/v1/revenue/payments').set(auth).send(body('a'));
      expect(first.status).toBe(201);
      createdPayments.push(first.body.data.payment.id);

      const second = await request(app).post('/api/v1/revenue/payments').set(auth).send(body('b'));
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe('PAYMENT_ALREADY_PENDING');
      expect(await prisma.payment.count({ where: { customerInvoiceId: inv.id } })).toBe(1);
    });

    it('Kwitansi pendapatan harian ditolak sebelum Final, lalu terbit dengan nomor sendiri sesuai tahap bayar', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const inv = await makeInvoice(unitTciId, { status: 'ISSUED', approvalStatus: 'APPROVED' });
      await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: inv.id });
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(auth).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(auth).send({})).status).toBe(200);

      const res = await request(app).post(`/api/v1/revenue/payments/${draft.id}/issue-receipt`).set(auth).send({ receiptType: 'KUITANSI' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('RECEIPT_NOT_SETTLED');

      // Final sebagai DP (invoice belum lunas): Kwitansi Uang Muka terbit, tahap bayar tidak berubah.
      await prisma.payment.update({ where: { id: draft.id }, data: { approvalStatus: 'APPROVED', status: 'CONFIRMED', paymentStage: 'UANG_MUKA' } });
      const ok = await request(app).post(`/api/v1/revenue/payments/${draft.id}/issue-receipt`).set(auth).send({ receiptType: 'KUITANSI' });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const after = await prisma.payment.findUniqueOrThrow({ where: { id: draft.id } });
      // Nomor BH tetap, Kwitansi punya nomor sendiri.
      expect(after.receiptNumber).toBe(draft.receiptNumber);
      expect(after.receiptType).toBe('LANGSUNG');
      expect(after.kwitansiType).toBe('KUITANSI_UM');
      expect(after.kwitansiNumber).toContain('/KU-UM/');
      expect(after.paymentStage).toBe('UANG_MUKA');

      const again = await request(app).post(`/api/v1/revenue/payments/${draft.id}/issue-receipt`).set(auth).send({});
      expect(again.status).toBe(409);
    });

    it('Termin yang melunasi invoice terbit sebagai Kwitansi biasa (KU), bukan Kwitansi Uang Muka', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const inv = await makeInvoice(unitTciId, { status: 'ISSUED', approvalStatus: 'APPROVED' });
      await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(auth).send({ customerInvoiceId: inv.id });
      // Termin terakhir sudah dijurnal: sisa tagihan invoice 0.
      await prisma.customerInvoice.update({ where: { id: inv.id }, data: { balanceDue: '0', paidAmount: inv.totalAmount, status: 'PAID' } });
      await prisma.payment.update({ where: { id: draft.id }, data: { approvalStatus: 'APPROVED', status: 'CONFIRMED', paymentStage: 'TERMIN' } });
      const ok = await request(app).post(`/api/v1/revenue/payments/${draft.id}/issue-receipt`).set(auth).send({});
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const after = await prisma.payment.findUniqueOrThrow({ where: { id: draft.id } });
      expect(after.kwitansiType).toBe('KUITANSI');
      expect(after.kwitansiNumber).toMatch(/\/KU\/PMO\//);
      expect(after.paymentStage).toBe('TERMIN');
    });

    it('invoice bisa dibuat dengan pelanggan baru yang diketik manual, nama sama tidak dobel', async () => {
      const product = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: unitTciId, isActive: true } });
      const name = `Pelanggan Manual ${tag}`;
      const payload = (newCustomer: any, customerId?: string) => ({
        ...(customerId ? { customerId } : {}),
        ...(newCustomer ? { newCustomer } : {}),
        businessUnitId: unitTciId,
        activityTitle: 'Sewa ruang rapat',
        autoFitTax: true,
        lines: [{ productServiceId: product.id, description: product.name, quantity: 1, duration: 1, unitPrice: 100000 }],
      });
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const a = await request(app).post('/api/v1/revenue/invoices').set(auth).send(payload({ name, category: 'PERORANGAN', organizationType: 'INDIVIDUAL' }));
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      createdInvoices.push(a.body.data.id);
      const b = await request(app).post('/api/v1/revenue/invoices').set(auth).send(payload({ name: name.toUpperCase(), category: 'PERORANGAN' }));
      expect(b.status).toBe(201);
      createdInvoices.push(b.body.data.id);
      const custs = await prisma.customer.findMany({ where: { name: { equals: name, mode: 'insensitive' } } });
      expect(custs).toHaveLength(1);
      expect(a.body.data.customerId).toBe(custs[0].id);
      expect(b.body.data.customerId).toBe(custs[0].id);
      createdCustomers.push(custs[0].id);

      expect((await request(app).post('/api/v1/revenue/invoices').set(auth).send(payload(null))).status).toBe(400);
      expect((await request(app).post('/api/v1/revenue/invoices').set(auth).send(payload({ name: 'X', category: 'BISNIS' }))).status).toBe(400);
      // Kategori wajib untuk pelanggan manual.
      expect((await request(app).post('/api/v1/revenue/invoices').set(auth).send(payload({ name: `Tanpa Kategori ${tag}` }))).status).toBe(400);
      expect((await request(app).post('/api/v1/revenue/invoices').set(auth).send(payload({ name, category: 'PERORANGAN' }, customerId))).status).toBe(400);
      expect(custs[0].category).toBe('PERORANGAN');
      expect(custs[0].dataComplete).toBe(true);
    });

    it('jumlah baris invoice harus bilangan bulat, satuan maksimal 5 kata', async () => {
      const product = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: unitTciId, isActive: true } });
      const auth = { Authorization: `Bearer ${staffTciToken}` };
      const body = (line: Record<string, unknown>) => ({
        customerId,
        businessUnitId: unitTciId,
        activityTitle: 'Pelatihan',
        activityDate: today,
        autoFitTax: true,
        lines: [{ productServiceId: product.id, description: product.name, unitPrice: 100000, ...line }],
      });
      expect((await request(app).post('/api/v1/revenue/invoices').set(auth).send(body({ quantity: 1.5, durationUnit: 'PAX' }))).status).toBe(400);
      expect(
        (await request(app).post('/api/v1/revenue/invoices').set(auth).send(body({ quantity: 2, durationUnit: 'satu dua tiga empat lima enam' }))).status
      ).toBe(400);
      const ok = await request(app)
        .post('/api/v1/revenue/invoices')
        .set(auth)
        .send(body({ quantity: 2, quantityUnit: 'Peserta', duration: 3, durationUnit: 'Hari Kerja Efektif' }));
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      createdInvoices.push(ok.body.data.id);
      const line = await prisma.customerInvoiceLine.findFirstOrThrow({ where: { customerInvoiceId: ok.body.data.id } });
      expect(line.quantityUnit).toBe('Peserta');
      expect(line.durationUnit).toBe('Hari Kerja Efektif');
      expect(Number(line.quantity)).toBe(2);
      expect(Number(line.duration)).toBe(3);
      expect(Number(line.lineTotal)).toBe(600000);
    });

    it('invoice dibuat dengan jadwal DP, Termin, Pelunasan; rekon membandingkan nominal dengan item jadwal', async () => {
      const product = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: unitTciId, isActive: true } });
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const body = (installments: unknown) => ({
        customerId,
        businessUnitId: unitTciId,
        activityTitle: 'Kontrak pelatihan bertahap',
        taxScheme: 'BEBAS_PAJAK',
        taxInclusive: true,
        installments,
        lines: [{ productServiceId: product.id, description: product.name, quantity: 1, durationUnit: 'PKT', unitPrice: 1000000 }],
      });
      // DP + termin melebihi total ditolak.
      const over = await request(app)
        .post('/api/v1/revenue/invoices')
        .set(staff)
        .send(body([{ stage: 'UANG_MUKA', amount: 600000, dueDate: today }, { stage: 'TERMIN', amount: 600000, dueDate: today }, { stage: 'PELUNASAN', dueDate: today }]));
      expect(over.status).toBe(400);
      expect(over.body.error.code).toBe('SCHEDULE_EXCEEDS_TOTAL');
      // Pelunasan harus item terakhir.
      const order = await request(app)
        .post('/api/v1/revenue/invoices')
        .set(staff)
        .send(body([{ stage: 'PELUNASAN', dueDate: today }, { stage: 'TERMIN', amount: 100000, dueDate: today }]));
      expect(order.status).toBe(400);

      const ok = await request(app)
        .post('/api/v1/revenue/invoices')
        .set(staff)
        .send(body([{ stage: 'UANG_MUKA', amount: 200000, dueDate: today }, { stage: 'TERMIN', amount: 300000, dueDate: today }, { stage: 'PELUNASAN', dueDate: today }]));
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      createdInvoices.push(ok.body.data.id);
      const items = await prisma.invoiceInstallment.findMany({ where: { customerInvoiceId: ok.body.data.id }, orderBy: { seq: 'asc' } });
      expect(items.map((i) => [i.stage, i.terminNo, i.amount.toFixed(2)])).toEqual([
        ['UANG_MUKA', null, '200000.00'],
        ['TERMIN', 1, '300000.00'],
        ['PELUNASAN', null, '500000.00'],
      ]);

      // Buku Harian Termin 550.000 membayar Termin 1 (300.000): rekon Selisih dengan alasan item jadwal.
      const termin = await createDraft(staffTciToken, 'TERMIN');
      const link = await request(app).post(`${BASE}/${termin.id}/link-invoice`).set(staff).send({ customerInvoiceId: ok.body.data.id });
      expect(link.status, JSON.stringify(link.body)).toBe(200);
      expect(link.body.data.installmentLabel).toBe('Termin 1');
      expect(link.body.data.installmentAmount).toBe('300000.00');
      const recon = await threeWayForPayment(prisma, termin.id);
      expect(recon?.invoice.status).toBe('SELISIH');
      expect(recon?.invoice.expectedAmount).toBe('300000.00');
      expect(recon?.reasons.join(' ')).toContain('Termin 1');

      // Jenis pembayaran tidak cocok dengan item yang dipilih: ditolak untuk Staf Unit.
      const dp = await createDraft(staffTciToken, 'UANG_MUKA');
      const wrong = await request(app)
        .post(`${BASE}/${dp.id}/link-invoice`)
        .set(staff)
        .send({ customerInvoiceId: ok.body.data.id, invoiceInstallmentId: items[2].id });
      expect(wrong.status).toBe(400);
      expect(wrong.body.error.code).toBe('INSTALLMENT_STAGE_MISMATCH');
    });

    it('pelanggan Bisnis baru: Buku Harian tertahan di Lengkapi Data Pelanggan sampai datanya dilengkapi', async () => {
      const product = await prisma.productService.findFirstOrThrow({ where: { businessUnitId: unitTciId, isActive: true } });
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const treasurer = { Authorization: `Bearer ${bendaharaToken}` };
      const name = `PT Bisnis Baru ${tag}`;
      const invRes = await request(app)
        .post('/api/v1/revenue/invoices')
        .set(staff)
        .send({
          newCustomer: { name, category: 'BISNIS', organizationType: 'CORPORATE' },
          businessUnitId: unitTciId,
          activityTitle: 'Pelatihan karyawan',
          autoFitTax: true,
          lines: [{ productServiceId: product.id, description: product.name, quantity: 1, durationUnit: 'PKT', unitPrice: 550000 }],
        });
      expect(invRes.status, JSON.stringify(invRes.body)).toBe(201);
      createdInvoices.push(invRes.body.data.id);
      const cust = await prisma.customer.findUniqueOrThrow({ where: { id: invRes.body.data.customerId } });
      createdCustomers.push(cust.id);
      expect(cust.category).toBe('BISNIS');
      expect(cust.dataComplete).toBe(false);
      // Invoice pelanggan Bisnis baru belum diserahkan ke Bendahara sampai data pelanggan dilengkapi.
      expect(invRes.body.data.customerDataPending).toBe(true);
      expect(await prisma.notification.count({ where: { entityId: invRes.body.data.id, roleCode: 'BENDAHARA' } })).toBe(0);
      const invListTreasurer = await request(app).get('/api/v1/revenue/customer-invoices').set(treasurer);
      expect(invListTreasurer.status).toBe(200);
      expect(invListTreasurer.body.data.some((i: any) => i.id === invRes.body.data.id)).toBe(false);
      expect((await request(app).post(`/api/v1/revenue/customer-invoices/${invRes.body.data.id}/approve`).set(treasurer).send({})).status).toBe(409);
      // Nominal invoice mengikuti nominal Buku Harian supaya bisa ditautkan.
      await prisma.customerInvoice.update({ where: { id: invRes.body.data.id }, data: { balanceDue: '550000.00', totalAmount: '550000.00' } });

      const draft = await createDraft(staffTciToken);
      await request(app).post(`${BASE}/${draft.id}/lines/TUNAI/proof`).set(staff).send({ dataUrl: PNG });
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(staff).send({})).status).toBe(200);
      const linked = await request(app).post(`${BASE}/${draft.id}/link-invoice`).set(staff).send({ customerInvoiceId: invRes.body.data.id });
      expect(linked.status, JSON.stringify(linked.body)).toBe(200);
      expect(linked.body.data.customerDataPending).toBe(true);
      expect(linked.body.data.invoiceCustomerId).toBe(cust.id);

      // Belum terkirim: tanpa notifikasi Bendahara, tidak tampil di daftar Bendahara, tidak bisa difinalisasi.
      expect(await prisma.notification.count({ where: { entityId: draft.id, roleCode: 'BENDAHARA' } })).toBe(0);
      const list = await request(app).get(BASE).query({ customerInvoiceId: invRes.body.data.id }).set(treasurer);
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body.data)).not.toContain(draft.id);
      expect((await request(app).post(`${BASE}/${draft.id}/finalize`).set(treasurer).send({})).status).toBe(409);
      const bh = await request(app).get('/api/v1/revenue/buku-harian').query({ month: today.slice(0, 7) }).set(staff);
      expect(bh.body.data.rows.find((r: any) => r.id === draft.id)?.customerDataPending).toBe(true);

      // Data belum lengkap: masih tertahan.
      const partial = await request(app).put(`/api/v1/revenue/customers/${cust.id}`).set(staff).send({ contactPerson: 'Budi' });
      expect(partial.status).toBe(200);
      expect(partial.body.data.releasedRevenueCount).toBe(0);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: draft.id } })).customerDataPending).toBe(true);

      // Kontak lengkap tapi tanpa NPWP: masih tertahan, NPWP wajib untuk Bisnis.
      const contact = { contactPerson: 'Budi', email: 'keuangan@bisnisbaru.co.id', phone: '0812345678', address: 'Jl. Merdeka No. 1, Jakarta' };
      const noNpwp = await request(app).put(`/api/v1/revenue/customers/${cust.id}`).set(staff).send(contact);
      expect(noNpwp.status).toBe(200);
      expect(noNpwp.body.data.dataComplete).toBe(false);
      expect(noNpwp.body.data.releasedRevenueCount).toBe(0);
      expect((await request(app).put(`/api/v1/revenue/customers/${cust.id}`).set(staff).send({ taxIdNpwp: '123' })).status).toBe(400);

      // Dilengkapi Staf Unit: catatan terkirim ke Bendahara.
      const done = await request(app)
        .put(`/api/v1/revenue/customers/${cust.id}`)
        .set(staff)
        .send({ ...contact, taxIdNpwp: '01.234.567.8-901.000' });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body.data.dataComplete).toBe(true);
      expect(done.body.data.releasedRevenueCount).toBe(1);
      expect(done.body.data.releasedInvoiceCount).toBe(1);
      expect((await prisma.payment.findUniqueOrThrow({ where: { id: draft.id } })).customerDataPending).toBe(false);
      expect(await prisma.notification.count({ where: { entityId: draft.id, roleCode: 'BENDAHARA' } })).toBeGreaterThan(0);
      expect(await prisma.notification.count({ where: { entityId: invRes.body.data.id, roleCode: 'BENDAHARA' } })).toBeGreaterThan(0);
      const invListAfter = await request(app).get('/api/v1/revenue/customer-invoices').set(treasurer);
      expect(invListAfter.body.data.some((i: any) => i.id === invRes.body.data.id)).toBe(true);
    });

    it('nama pembayar Buku Harian dari Master Pelanggan atau diketik manual dan tersimpan ke master', async () => {
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const base = {
        revenueType: 'EKSTERNAL',
        paymentDate: today,
        activityTitle: 'Pelatihan staf',
        rincianLabel: 'Pelatihan',
        lines: [{ source: 'TUNAI', amount: '250000.00' }],
      };
      const name = `Pembayar Manual ${tag}`;
      const manual = await request(app)
        .post(BASE)
        .set(staff)
        .send({ ...base, payerName: name, newCustomer: { name, category: 'BISNIS', organizationType: 'CORPORATE' } });
      expect(manual.status, JSON.stringify(manual.body)).toBe(201);
      createdPayments.push(manual.body.data.id);
      const cust = await prisma.customer.findFirstOrThrow({ where: { name } });
      createdCustomers.push(cust.id);
      expect(cust.category).toBe('BISNIS');
      expect(cust.dataComplete).toBe(false);
      expect(manual.body.data.customerId).toBe(cust.id);

      // Dari master: nama pembayar mengikuti nama pelanggan di master.
      const master = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
      const picked = await request(app).post(BASE).set(staff).send({ ...base, payerName: 'nama lain', customerId });
      expect(picked.status).toBe(201);
      createdPayments.push(picked.body.data.id);
      expect(picked.body.data.payerName).toBe(master.name);

      // Buku Harian membawa customerId supaya Lengkapi Invoice memakai pelanggan yang sama.
      const bh = await request(app).get('/api/v1/revenue/buku-harian').query({ month: today.slice(0, 7) }).set(staff);
      expect(bh.body.data.rows.find((r: any) => r.id === manual.body.data.id)?.customerId).toBe(cust.id);

      const both = await request(app).post(BASE).set(staff).send({ ...base, payerName: name, customerId, newCustomer: { name, category: 'PERORANGAN' } });
      expect(both.status).toBe(400);
    });

    it('Staf Unit bisa menambah pelanggan di master dengan kategori, Perorangan selalu bertipe INDIVIDUAL', async () => {
      const staff = { Authorization: `Bearer ${staffTciToken}` };
      const res = await request(app)
        .post('/api/v1/revenue/customers')
        .set(staff)
        .send({
          name: `Ibu Sari ${tag}`,
          category: 'PERORANGAN',
          organizationType: 'CORPORATE',
          contactPerson: 'Sari',
          email: 'sari@example.com',
          phone: '0812000111',
          address: 'Jl. Kenanga 5, Tangerang',
        });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      createdCustomers.push(res.body.data.id);
      expect(res.body.data.category).toBe('PERORANGAN');
      expect(res.body.data.organizationType).toBe('INDIVIDUAL');
      expect(res.body.data.dataComplete).toBe(true);

      // Bisnis wajib NPWP.
      const bisnis = {
        name: `CV Maju ${tag}`,
        category: 'BISNIS',
        organizationType: 'CORPORATE',
        contactPerson: 'Andi',
        email: 'andi@majucv.co.id',
        phone: '0812000222',
        address: 'Jl. Melati 7, Bogor',
      };
      expect((await request(app).post('/api/v1/revenue/customers').set(staff).send(bisnis)).status).toBe(400);
      const ok = await request(app).post('/api/v1/revenue/customers').set(staff).send({ ...bisnis, taxIdNpwp: '02.345.678.9-012.000' });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      createdCustomers.push(ok.body.data.id);
      // NPWP pelanggan Bisnis yang sudah lengkap tidak boleh dikosongkan.
      expect((await request(app).put(`/api/v1/revenue/customers/${ok.body.data.id}`).set(staff).send({ taxIdNpwp: null })).status).toBe(400);
    });
  });
});
