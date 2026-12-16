import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { makeRekonsiliasiCocok, cleanupRekonsiliasiCocok } from './support/rekonsiliasi-cocok.js';

/**
 * FIN-30 Input Pendapatan Harian. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 * Tes keamanan mengikuti docs/iterasi-1/security.md bagian 13.
 */
describe('FIN-30 Input Pendapatan Harian', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/revenue/daily-revenues';
  const today = new Date().toISOString().slice(0, 10);
  // PNG 1x1 piksel
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

  let staffTciToken = '';
  let staffItsToken = '';
  let unitManagerToken = '';
  let bendaharaToken = '';
  let financeToken = '';
  let unitTciId = '';
  const createdIds: string[] = [];

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  function body(overrides: Record<string, unknown> = {}) {
    return {
      revenueType: 'EKSTERNAL',
      paymentDate: today,
      payerName: 'Tamu Pelatihan',
      activityTitle: 'Pendapatan harian pelatihan',
      rincianLabel: 'Pelatihan',
      lines: [
        { source: 'TRANSFER', amount: '1000000.00' },
        { source: 'TUNAI', amount: '250000.50' },
      ],
      ...overrides,
    };
  }

  async function createDraft(token: string, overrides: Record<string, unknown> = {}) {
    const res = await request(app).post(BASE).set('Authorization', `Bearer ${token}`).send(body(overrides));
    expect(res.status).toBe(201);
    createdIds.push(res.body.data.id);
    return res.body.data;
  }

  async function uploadProof(token: string, id: string, source: string) {
    return request(app)
      .post(`${BASE}/${id}/lines/${source}/proof`)
      .set('Authorization', `Bearer ${token}`)
      .send({ dataUrl: PNG, fileName: `bukti-${source}.png` });
  }

  beforeAll(async () => {
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    staffItsToken = await loginAs('staf.its@pmoutama.demo.id');
    unitManagerToken = await loginAs('unit.manager@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    financeToken = await loginAs('finance@pmoutama.demo.id');
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
  });

  afterAll(cleanupRekonsiliasiCocok);

  afterAll(cleanupTestInvoices);

  afterAll(async () => {
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdIds } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: lines.map((l) => l.id) } } });
    const journals = await prisma.payment.findMany({ where: { id: { in: createdIds } }, select: { journalEntryId: true } });
    await prisma.payment.deleteMany({ where: { id: { in: createdIds } } });
    const journalIds = journals.map((j) => j.journalEntryId).filter((x): x is string => !!x);
    if (journalIds.length) await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
  });

  describe('Akses', () => {
    it('tanpa login ditolak 401', async () => {
      expect((await request(app).get(BASE)).status).toBe(401);
      expect((await request(app).post(BASE).send(body())).status).toBe(401);
    });

    it('Bendahara, Manager Unit, dan Manager Keuangan tidak bisa input pendapatan harian (403)', async () => {
      for (const token of [bendaharaToken, unitManagerToken, financeToken]) {
        const res = await request(app).post(BASE).set('Authorization', `Bearer ${token}`).send(body());
        expect(res.status).toBe(403);
      }
    });
  });

  describe('Input oleh Staff Unit', () => {
    it('membuat Draft dengan unit dari token, total dari rincian sumber', async () => {
      const data = await createDraft(staffTciToken);
      expect(data.status).toBe('DRAFT');
      expect(data.businessUnitId).toBe(unitTciId);
      expect(data.revenueType).toBe('EKSTERNAL');
      expect(data.grossAmount).toBe('1250000.50');
      expect(data.method).toBe('MULTI');
      expect(data.receiptNumber).toMatch(/BH/);
      expect(data.lines.map((l: any) => l.source).sort()).toEqual(['TRANSFER', 'TUNAI']);

      const audit = await prisma.auditLog.count({ where: { action: 'DAILY_REVENUE_CREATED', entityId: data.id } });
      expect(audit).toBe(1);
    });

    it('Internal UT memakai profil pajak Internal UT', async () => {
      const data = await createDraft(staffTciToken, { revenueType: 'INTERNAL_UT', lines: [{ source: 'QRIS', amount: '500000' }] });
      const row = await prisma.payment.findUniqueOrThrow({ where: { id: data.id } });
      expect(row.taxCollectorProfile).toBe('INTERNAL_UT');
      expect(row.subCategory).toBe('Internal UT');
      expect(row.method).toBe('QRIS');
    });

    it('menolak businessUnitId dan status dari body (field liar)', async () => {
      for (const extra of [{ businessUnitId: unitTciId }, { status: 'APPROVED' }, { approvalStatus: 'APPROVED' }]) {
        const res = await request(app).post(BASE).set('Authorization', `Bearer ${staffTciToken}`).send(body(extra));
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('menolak nominal negatif, nol, lebih dari 2 desimal, sumber ganda, sumber tidak dikenal, dan tanggal masa depan', async () => {
      const invalid = [
        { lines: [{ source: 'TRANSFER', amount: '-1000' }] },
        { lines: [{ source: 'TRANSFER', amount: '0' }] },
        { lines: [{ source: 'TRANSFER', amount: '10.123' }] },
        { lines: [{ source: 'TRANSFER', amount: '1000' }, { source: 'TRANSFER', amount: '2000' }] },
        { lines: [{ source: 'EDC_CARD', amount: '1000' }] },
        { lines: [] },
        { paymentDate: '2999-01-01' },
        { paymentDate: '2026-02-30' },
        { revenueType: 'LAINNYA' },
      ];
      for (const o of invalid) {
        const res = await request(app).post(BASE).set('Authorization', `Bearer ${staffTciToken}`).send(body(o));
        expect({ o, status: res.status }).toEqual({ o, status: 400 });
      }
    });
  });

  describe('Pembatasan unit', () => {
    it('Staff Unit lain tidak bisa membuka, mengubah, mengunggah bukti, atau mengirim (404)', async () => {
      const draft = await createDraft(staffTciToken);
      const auth = { Authorization: `Bearer ${staffItsToken}` };
      expect((await request(app).get(`${BASE}/${draft.id}`).set(auth)).status).toBe(404);
      expect((await request(app).put(`${BASE}/${draft.id}`).set(auth).send(body())).status).toBe(404);
      expect((await uploadProof(staffItsToken, draft.id, 'TRANSFER')).status).toBe(404);
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(auth).send({})).status).toBe(404);
      expect((await request(app).get(`${BASE}/${draft.id}/lines/TRANSFER/proof`).set(auth)).status).toBe(404);
    });

    it('daftar hanya berisi unit sendiri walaupun query businessUnitId diisi', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app)
        .get(`${BASE}?businessUnitId=${unitTciId}&pageSize=100`)
        .set('Authorization', `Bearer ${staffItsToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.some((r: any) => r.id === draft.id)).toBe(false);

      const own = await request(app).get(`${BASE}?pageSize=100`).set('Authorization', `Bearer ${staffTciToken}`);
      expect(own.body.data.some((r: any) => r.id === draft.id)).toBe(true);
    });

    it('Bendahara melihat semua unit', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app).get(`${BASE}/${draft.id}`).set('Authorization', `Bearer ${bendaharaToken}`);
      expect(res.status).toBe(200);
    });
  });

  describe('Bukti bayar dan kirim', () => {
    it('Kirim ditolak kalau ada sumber tanpa bukti, termasuk Tunai', async () => {
      const draft = await createDraft(staffTciToken);
      expect((await uploadProof(staffTciToken, draft.id, 'TRANSFER')).status).toBe(201);

      const res = await request(app).post(`${BASE}/${draft.id}/submit`).set('Authorization', `Bearer ${staffTciToken}`).send({});
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PROOF_REQUIRED');
      expect(res.body.error.details.missingSources).toEqual(['TUNAI']);
    });

    it('menolak file yang bukan gambar atau PDF', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app)
        .post(`${BASE}/${draft.id}/lines/TRANSFER/proof`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ dataUrl: 'data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=' });
      expect(res.status).toBe(400);
    });

    it('Manager Unit tidak bisa mengirim (403)', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app).post(`${BASE}/${draft.id}/submit`).set('Authorization', `Bearer ${unitManagerToken}`).send({});
      expect(res.status).toBe(403);
    });

    it('semua bukti lengkap: Kirim berhasil, lalu ubah, unggah, dan kirim ulang ditolak', async () => {
      const draft = await createDraft(staffTciToken);
      expect((await uploadProof(staffTciToken, draft.id, 'TRANSFER')).status).toBe(201);
      expect((await uploadProof(staffTciToken, draft.id, 'TUNAI')).status).toBe(201);

      const proof = await request(app).get(`${BASE}/${draft.id}/lines/TUNAI/proof`).set('Authorization', `Bearer ${staffTciToken}`);
      expect(proof.status).toBe(200);
      expect(proof.headers['content-type']).toContain('image/png');

      await linkTestInvoice(staffTciToken, draft.id);
      const sent = await request(app).post(`${BASE}/${draft.id}/submit`).set('Authorization', `Bearer ${staffTciToken}`).send({});
      expect(sent.status).toBe(200);
      expect(sent.body.data.status).toBe('PENDING_APPROVAL');

      // Alur Staf Unit: catatan yang sudah berinvoice langsung ke Bendahara, bukan ke Manager Unit.
      const manager = await prisma.user.findUniqueOrThrow({ where: { email: 'unit.manager@pmoutama.demo.id' } });
      expect(await prisma.notification.count({ where: { entityId: draft.id, roleCode: 'BENDAHARA' } })).toBeGreaterThan(0);
      expect(await prisma.notification.count({ where: { entityId: draft.id, userId: manager.id } })).toBe(0);

      const auth = { Authorization: `Bearer ${staffTciToken}` };
      expect((await request(app).put(`${BASE}/${draft.id}`).set(auth).send(body())).status).toBe(409);
      expect((await uploadProof(staffTciToken, draft.id, 'TRANSFER')).status).toBe(409);
      expect((await request(app).post(`${BASE}/${draft.id}/submit`).set(auth).send({})).status).toBe(409);
    });
  });

  describe('Ubah Draft', () => {
    it('menghitung ulang total dan menghapus bukti sumber yang dibuang', async () => {
      const draft = await createDraft(staffTciToken);
      expect((await uploadProof(staffTciToken, draft.id, 'TUNAI')).status).toBe(201);
      const tunaiLineId = draft.lines.find((l: any) => l.source === 'TUNAI').id;

      const res = await request(app)
        .put(`${BASE}/${draft.id}`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send(body({ lines: [{ source: 'TRANSFER', amount: '700000' }, { source: 'DEBIT', amount: '300000' }] }));
      expect(res.status).toBe(200);
      expect(res.body.data.grossAmount).toBe('1000000.00');
      expect(res.body.data.lines.map((l: any) => l.source).sort()).toEqual(['DEBIT', 'TRANSFER']);
      expect(await prisma.fileAttachment.count({ where: { entityId: tunaiLineId } })).toBe(0);

      const audit = await prisma.auditLog.findFirst({ where: { action: 'DAILY_REVENUE_UPDATED', entityId: draft.id } });
      expect(audit?.beforeData).toBeTruthy();
      expect(audit?.afterData).toBeTruthy();
    });
  });

  describe('Kode lama', () => {
    it('Buku Harian lewat /direct-receipts ditolak dan diarahkan ke alur baru', async () => {
      const res = await request(app)
        .post('/api/v1/revenue/direct-receipts')
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({
          businessUnitId: unitTciId,
          receiptType: 'LANGSUNG',
          payerName: 'Tamu',
          activityTitle: 'Uji jalur lama',
          rincianLabel: 'Kamar',
          grossAmount: 100000,
          referenceNo: 'REF-LAMA',
        });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('USE_DAILY_REVENUE');
    });

    it('Kwitansi tidak bisa diterbitkan dari Draft', async () => {
      const draft = await createDraft(staffTciToken);
      const res = await request(app)
        .post(`/api/v1/revenue/payments/${draft.id}/issue-receipt`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PAYMENT_DRAFT');
    });

    it('finalisasi Bendahara memecah jurnal: Tunai ke Kas, sisanya ke Bank', async () => {
      const draft = await createDraft(staffTciToken, { revenueType: 'INTERNAL_UT' });
      await uploadProof(staffTciToken, draft.id, 'TRANSFER');
      await uploadProof(staffTciToken, draft.id, 'TUNAI');
      await linkTestInvoice(staffTciToken, draft.id);
      const sent = await request(app).post(`${BASE}/${draft.id}/submit`).set('Authorization', `Bearer ${staffTciToken}`).send({});
      expect(sent.status).toBe(200);

      // FIN-34: Manager Unit verifikasi, lalu Bendahara finalisasi (jurnal diposting saat Final).
      const verified = await request(app).post(`${BASE}/${draft.id}/verify`).set('Authorization', `Bearer ${unitManagerToken}`).send({});
      expect(verified.status).toBe(200);
      await makeRekonsiliasiCocok(draft.id); // FIN-32: finalisasi butuh rekonsiliasi Cocok
      const approved = await request(app).post(`${BASE}/${draft.id}/finalize`).set('Authorization', `Bearer ${bendaharaToken}`).send({});
      expect(approved.body.error ?? null).toBeNull();
      expect(approved.status).toBe(200);

      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: draft.id } });
      expect(payment.journalEntryId).toBeTruthy();
      const lines = await prisma.journalLine.findMany({ where: { journalEntryId: payment.journalEntryId! } });
      const debits = lines.filter((l) => Number(l.debit) > 0);
      const cash = debits.find((l) => l.description.includes('[Tunai]'));
      expect(cash).toBeTruthy();
      expect(cash!.debit.toFixed(2)).toBe('250000.50');
      const totalDebit = debits.reduce((s, l) => s + Number(l.debit), 0);
      const totalCredit = lines.reduce((s, l) => s + Number(l.credit), 0);
      expect(totalDebit.toFixed(2)).toBe(totalCredit.toFixed(2));
    });
  });

  describe('Penyimpanan bersamaan', () => {
    it('beberapa Draft yang disimpan bersamaan tetap berhasil dengan nomor BH berbeda', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => request(app).post(BASE).set('Authorization', `Bearer ${staffTciToken}`).send(body()))
      );
      for (const r of results) {
        expect(r.status).toBe(201);
        createdIds.push(r.body.data.id);
      }
      const numbers = results.map((r) => r.body.data.receiptNumber);
      expect(new Set(numbers).size).toBe(numbers.length);
    });
  });

  describe('Import CSV', () => {
    it('setiap baris menjadi Draft dengan sumber dan jenis dari file', async () => {
      const csv = [
        'Tanggal,Nama,Kegiatan,Rincian,Nominal,COA,Skema,NoInv,Ref,Sumber,Jenis',
        `${today},Tamu A,Menginap,Kamar,350000,,,,,QRIS,EKSTERNAL`,
        `${today},Unit UT,Rapat,Ruang,500000,,,,,TRANSFER,INTERNAL_UT`,
      ].join('\n');
      const res = await request(app)
        .post(`${BASE}/import-csv`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ rawContent: csv });
      expect(res.status).toBe(201);
      expect(res.body.data.importedCount).toBe(2);

      const rows = await prisma.payment.findMany({ where: { receiptNumber: { in: res.body.data.receipts } }, include: { sourceLines: true } });
      createdIds.push(...rows.map((r) => r.id));
      expect(rows.every((r) => r.approvalStatus === 'DRAFT' && r.businessUnitId === unitTciId)).toBe(true);
      expect(rows.map((r) => r.revenueType).sort()).toEqual(['EKSTERNAL', 'INTERNAL_UT']);
    });

    it('satu baris rusak membuat seluruh import ditolak', async () => {
      const before = await prisma.payment.count({ where: { businessUnitId: unitTciId, approvalStatus: 'DRAFT' } });
      const csv = [`${today},Tamu A,Menginap,Kamar,350000`, `${today},Tamu B,Menginap,Kamar,-5000`].join('\n');
      const res = await request(app)
        .post(`${BASE}/import-csv`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({ rawContent: csv });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_CSV_ROWS');
      const after = await prisma.payment.count({ where: { businessUnitId: unitTciId, approvalStatus: 'DRAFT' } });
      expect(after).toBe(before);
    });

    it('Bendahara tidak bisa import (403)', async () => {
      const res = await request(app)
        .post(`${BASE}/import-csv`)
        .set('Authorization', `Bearer ${bendaharaToken}`)
        .send({ rawContent: `${today},Tamu,Menginap,Kamar,1000` });
      expect(res.status).toBe(403);
    });
  });
});
