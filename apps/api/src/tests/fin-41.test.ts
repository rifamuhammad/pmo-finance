import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { storageRoot, validateDataUrl, MAX_UPLOAD_BYTES } from '../shared/file-upload.js';

/**
 * FIN-41 Upload Bukti: komponen lampiran bersama. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 * Tes keamanan mengikuti security.md bagian 9 dan 13.
 */
describe('FIN-41 Upload Bukti', () => {
  const PASSWORD = 'DemoErp!2026';
  const API = '/api/v1/reports/attachments';
  const tokens: Record<string, string> = {};
  const auth = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });
  const tag = Date.now();

  const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    'base64'
  );
  const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  const dataUrl = (mime: string, buf: Buffer) => `data:${mime};base64,${buf.toString('base64')}`;

  const ids = { budget: '', line: '', pr: '', expenseIts: '' };
  const createdAttachmentIds: string[] = [];
  const createdPaymentIds: string[] = [];

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  const upload = (role: string, body: Record<string, unknown>) => request(app).post(API).set(auth(role)).send(body);

  beforeAll(async () => {
    for (const [role, email] of Object.entries({
      procurement: 'procurement@pmoutama.demo.id',
      bendahara: 'bendahara@pmoutama.demo.id',
      unitManager: 'unit.manager@pmoutama.demo.id',
      staff: 'staf.tci@pmoutama.demo.id',
      admin: 'admin@pmoutama.demo.id',
    })) {
      tokens[role] = await loginAs(email);
    }

    const tci = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } });
    const its = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } });
    const period = await prisma.fiscalPeriod.findFirstOrThrow();
    const fund = await prisma.fundSource.findFirstOrThrow();
    const ccTci = await prisma.costCenter.findFirstOrThrow({ where: { businessUnitId: tci.id } });
    const ccIts = (await prisma.costCenter.findFirst({ where: { businessUnitId: its.id } })) ?? ccTci;
    const user = await prisma.user.findUniqueOrThrow({ where: { email: 'procurement@pmoutama.demo.id' } });

    const budget = await prisma.budget.create({
      data: {
        docNumber: `UJI-FIN41-BGT-${tag}`,
        title: 'Anggaran uji FIN-41',
        businessUnitId: tci.id,
        fiscalPeriodId: period.id,
        fundSourceId: fund.id,
        createdById: user.id,
        createdByName: user.fullName,
      },
    });
    ids.budget = budget.id;
    const line = await prisma.budgetLine.create({
      data: {
        budgetId: budget.id,
        costCenterId: ccTci.id,
        accountCode: '520101010100',
        category: 'OPERASIONAL',
        description: 'Baris uji FIN-41',
        allocatedAmount: '10000000.00',
      },
    });
    ids.line = line.id;
    ids.pr = (
      await prisma.purchaseRequest.create({
        data: {
          docNumber: `UJI-FIN41-PR-${tag}`,
          title: 'PR uji lampiran',
          businessUnitId: tci.id,
          costCenterId: ccTci.id,
          budgetLineId: line.id,
          purpose: 'Uji FIN-41',
          estimatedTotal: '1000000.00',
          requestedById: user.id,
          requestedByName: user.fullName,
        },
      })
    ).id;
    ids.expenseIts = (
      await prisma.expense.create({
        data: {
          docNumber: `UJI-FIN41-EXP-${tag}`,
          title: 'Pengeluaran uji unit ITS',
          businessUnitId: its.id,
          costCenterId: ccIts.id,
          budgetLineId: line.id,
          fundSourceId: fund.id,
          category: 'OPERASIONAL',
          recipientName: 'Vendor Uji',
          transactionDate: new Date(),
          subtotal: '500000.00',
          totalAmount: '500000.00',
          description: 'Uji FIN-41',
          createdById: user.id,
          createdByName: user.fullName,
        },
      })
    ).id;
  });

  afterAll(async () => {
    const atts = await prisma.fileAttachment.findMany({
      where: { OR: [{ id: { in: createdAttachmentIds } }, { entityId: { in: [ids.pr, ids.expenseIts] } }] },
    });
    for (const a of atts) fs.rmSync(path.join(storageRoot(), 'attachments', a.storageKey), { force: true });
    await prisma.fileAttachment.deleteMany({ where: { id: { in: atts.map((a) => a.id) } } });
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdPaymentIds } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: lines.map((l) => l.id) } } });
    await prisma.payment.deleteMany({ where: { id: { in: createdPaymentIds } } });
    await prisma.expense.deleteMany({ where: { id: ids.expenseIts } });
    await prisma.purchaseRequest.deleteMany({ where: { id: ids.pr } });
    await prisma.budgetLine.deleteMany({ where: { id: ids.line } });
    await prisma.budget.deleteMany({ where: { id: ids.budget } });
  });

  describe('Jenis dan ukuran file', () => {
    const base = () => ({ module: 'PURCHASE_REQUEST', entityId: ids.pr, documentType: 'SUPPORTING_DOC', fileName: 'uji.png' });

    it('file di luar jenis yang diizinkan ditolak, termasuk yang menyamar dengan tipe gambar', async () => {
      const cases: Array<[string, Buffer, string]> = [
        ['text/csv', Buffer.from('a,b\n1,2\n'), 'UNSUPPORTED_PROOF_TYPE'],
        ['image/png', Buffer.from('bukan gambar sama sekali'), 'UNSUPPORTED_PROOF_TYPE'],
        ['image/jpeg', Buffer.from('MZ\x90\x00 program windows'), 'UNSUPPORTED_PROOF_TYPE'],
        ['image/png', PDF_BYTES, 'FILE_TYPE_MISMATCH'],
      ];
      for (const [mime, buf, code] of cases) {
        const res = await upload('procurement', { ...base(), dataUrl: dataUrl(mime, buf) });
        expect(res.status, `${mime} -> ${code}`).toBe(400);
        expect(res.body.error.code).toBe(code);
      }
      expect(await prisma.fileAttachment.count({ where: { entityId: ids.pr } })).toBe(0);
    });

    it('file lebih dari 4 MB ditolak', async () => {
      // Komponen upload menolak isi di atas 4 MB.
      const justOver = Buffer.concat([PDF_BYTES, Buffer.alloc(MAX_UPLOAD_BYTES)]);
      expect(() => validateDataUrl(dataUrl('application/pdf', justOver))).toThrow(/4 MB/);
      const atLimit = Buffer.concat([PDF_BYTES, Buffer.alloc(MAX_UPLOAD_BYTES - PDF_BYTES.length)]);
      expect(validateDataUrl(dataUrl('application/pdf', atLimit)).mimeType).toBe('application/pdf');

      // Lewat API, permintaan sebesar itu sudah dihentikan batas body JSON global (5 MB) sebelum endpoint.
      // Catatan FIN-43: error handler global membalasnya 500, bukan 413. Yang dipastikan di sini: tidak tersimpan.
      const res = await upload('procurement', { ...base(), dataUrl: dataUrl('application/pdf', justOver) });
      expect(res.status).not.toBe(201);
      expect(await prisma.fileAttachment.count({ where: { entityId: ids.pr } })).toBe(0);
    });

    it('PNG dan PDF asli diterima dan tersimpan sebagai file', async () => {
      const png = await upload('procurement', { ...base(), dataUrl: dataUrl('image/png', PNG_BYTES) });
      expect(png.status).toBe(201);
      expect(png.body.data.mimeType).toBe('image/png');
      createdAttachmentIds.push(png.body.data.id);
      const pdf = await upload('procurement', { ...base(), documentType: 'QUOTATION', fileName: 'penawaran.pdf', dataUrl: dataUrl('application/pdf', PDF_BYTES) });
      expect(pdf.status).toBe(201);
      createdAttachmentIds.push(pdf.body.data.id);

      const row = await prisma.fileAttachment.findUniqueOrThrow({ where: { id: png.body.data.id } });
      const onDisk = path.join(storageRoot(), 'attachments', row.storageKey);
      expect(fs.readFileSync(onDisk).equals(PNG_BYTES)).toBe(true);
      expect(row.storageKey).not.toContain('uji.png');

      const audit = await prisma.auditLog.findFirst({ where: { action: 'ATTACHMENT_UPLOADED', entityId: row.id } });
      expect(audit).toBeTruthy();
      expect(JSON.stringify(audit)).not.toContain(PNG_BYTES.toString('base64'));
    });
  });

  describe('Akses', () => {
    it('tanpa login ditolak 401', async () => {
      expect((await request(app).post(API).send({})).status).toBe(401);
      expect((await request(app).get(API).query({ module: 'PURCHASE_REQUEST', entityId: ids.pr })).status).toBe(401);
    });

    it('permission mengikuti dokumennya: Bendahara bisa melihat PR tapi tidak mengunggah, Staf Unit tidak bisa keduanya', async () => {
      const body = { module: 'PURCHASE_REQUEST', entityId: ids.pr, dataUrl: dataUrl('image/png', PNG_BYTES) };
      expect((await upload('bendahara', body)).status).toBe(403);
      expect((await upload('staff', body)).status).toBe(403);
      const list = await request(app).get(API).query({ module: 'PURCHASE_REQUEST', entityId: ids.pr }).set(auth('bendahara'));
      expect(list.status).toBe(200);
      expect(list.body.data.length).toBeGreaterThanOrEqual(2);
      expect((await request(app).get(API).query({ module: 'PURCHASE_REQUEST', entityId: ids.pr }).set(auth('staff'))).status).toBe(403);
    });

    it('unduh file lewat endpoint yang dicek, dengan header aman', async () => {
      const id = createdAttachmentIds[0];
      const res = await request(app).get(`${API}/${id}/file`).set(auth('bendahara')).buffer(true).parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('image/png');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect((res.body as Buffer).equals(PNG_BYTES)).toBe(true);
      expect((await request(app).get(`${API}/${id}/file`).set(auth('staff'))).status).toBe(403);
    });

    it('Manajer Unit tidak bisa membuka lampiran Pengeluaran unit lain (404)', async () => {
      const own = await upload('bendahara', {
        module: 'EXPENSE',
        entityId: ids.expenseIts,
        documentType: 'PAYMENT_PROOF',
        dataUrl: dataUrl('application/pdf', PDF_BYTES),
      });
      expect(own.status).toBe(201);
      createdAttachmentIds.push(own.body.data.id);
      expect((await request(app).get(API).query({ module: 'EXPENSE', entityId: ids.expenseIts }).set(auth('unitManager'))).status).toBe(404);
      expect((await request(app).get(`${API}/${own.body.data.id}/file`).set(auth('unitManager'))).status).toBe(404);
    });

    it('target tidak dikenal, field liar, jenis lampiran salah, dan dokumen tidak ada ditolak', async () => {
      const png = dataUrl('image/png', PNG_BYTES);
      expect((await upload('procurement', { module: 'REVENUE_PAYMENT', entityId: ids.pr, dataUrl: png })).status).toBe(400);
      expect((await upload('procurement', { module: 'PURCHASE_REQUEST', entityId: ids.pr, dataUrl: png, storageKey: '../../x' })).status).toBe(400);
      expect((await upload('procurement', { module: 'PURCHASE_REQUEST', entityId: ids.pr, documentType: 'PAYMENT_PROOF', dataUrl: png })).status).toBe(400);
      expect((await upload('procurement', { module: 'PURCHASE_REQUEST', entityId: 'tidak-ada', dataUrl: png })).status).toBe(404);
    });

    it('bukti pembayaran pendapatan tidak bisa dibuka lewat endpoint lampiran umum', async () => {
      const att = await prisma.fileAttachment.create({
        data: {
          displayName: 'bukti.png',
          storageKey: `proof-uji-${tag}.png`,
          mimeType: 'image/png',
          sizeBytes: 10,
          module: 'REVENUE_PAYMENT',
          entityId: ids.pr,
          documentType: 'PAYMENT_PROOF',
          uploadedById: 'x',
          uploadedByName: 'x',
        },
      });
      createdAttachmentIds.push(att.id);
      expect((await request(app).get(`${API}/${att.id}/file`).set(auth('admin'))).status).toBe(404);
    });

    it('hapus lampiran menghapus file dan tercatat di audit log', async () => {
      const id = createdAttachmentIds[1];
      const row = await prisma.fileAttachment.findUniqueOrThrow({ where: { id } });
      expect((await request(app).delete(`${API}/${id}`).set(auth('bendahara'))).status).toBe(403);
      const res = await request(app).delete(`${API}/${id}`).set(auth('procurement'));
      expect(res.status).toBe(200);
      expect(await prisma.fileAttachment.count({ where: { id } })).toBe(0);
      expect(fs.existsSync(path.join(storageRoot(), 'attachments', row.storageKey))).toBe(false);
      expect(await prisma.auditLog.count({ where: { action: 'ATTACHMENT_DELETED', entityId: id } })).toBe(1);
    });

    it('daftar target hanya untuk admin', async () => {
      expect((await request(app).get(`${API}/targets`).set(auth('procurement'))).status).toBe(403);
      const res = await request(app).get(`${API}/targets`).set(auth('admin'));
      expect(res.status).toBe(200);
      expect(res.body.data.map((t: any) => t.module)).toEqual(expect.arrayContaining(['PURCHASE_REQUEST', 'PURCHASE_ORDER', 'EXPENSE']));
    });
  });

  describe('Bukti pembayaran pendapatan memakai komponen yang sama', () => {
    it('bukti Pendapatan Harian yang isinya bukan gambar ditolak', async () => {
      const draft = await request(app)
        .post('/api/v1/revenue/daily-revenues')
        .set(auth('staff'))
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: new Date().toISOString().slice(0, 10),
          payerName: 'Uji FIN-41',
          activityTitle: 'Uji bukti',
          rincianLabel: 'Uji',
          lines: [
            { source: 'TRANSFER', amount: '100000' },
            { source: 'TUNAI', amount: '50000' },
          ],
        });
      expect(draft.status).toBe(201);
      createdPaymentIds.push(draft.body.data.id);
      const res = await request(app)
        .post(`/api/v1/revenue/daily-revenues/${draft.body.data.id}/lines/TRANSFER/proof`)
        .set(auth('staff'))
        .send({ dataUrl: dataUrl('image/png', Buffer.from('<script>alert(1)</script>')), fileName: 'x.png' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('UNSUPPORTED_PROOF_TYPE');
    });

    it('file bukti sumber yang dibuang dari Draft ikut terhapus dari penyimpanan', async () => {
      const id = createdPaymentIds[0];
      const up = await request(app)
        .post(`/api/v1/revenue/daily-revenues/${id}/lines/TUNAI/proof`)
        .set(auth('staff'))
        .send({ dataUrl: dataUrl('image/png', PNG_BYTES), fileName: 'tunai.png' });
      expect(up.status).toBe(201);
      const att = await prisma.fileAttachment.findUniqueOrThrow({ where: { id: up.body.data.proof.id } });
      const onDisk = path.join(storageRoot(), 'payment-proofs', att.storageKey);
      expect(fs.existsSync(onDisk)).toBe(true);

      const put = await request(app)
        .put(`/api/v1/revenue/daily-revenues/${id}`)
        .set(auth('staff'))
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: new Date().toISOString().slice(0, 10),
          payerName: 'Uji FIN-41',
          activityTitle: 'Uji bukti',
          rincianLabel: 'Uji',
          lines: [{ source: 'TRANSFER', amount: '150000' }],
        });
      expect(put.status).toBe(200);
      expect(fs.existsSync(onDisk)).toBe(false);
    });
  });
});
