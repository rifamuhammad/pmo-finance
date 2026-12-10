import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { makeRekonsiliasiCocok, cleanupRekonsiliasiCocok } from './support/rekonsiliasi-cocok.js';

/**
 * FIN-34 Verifikasi Pendapatan: Dikirim > Terverifikasi (Manager Unit) > Final (Bendahara).
 * Butuh database yang sudah di-seed dengan prisma/seed.ts. Tes keamanan mengikuti security.md bagian 13.
 */
describe('FIN-34 Verifikasi Pendapatan', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/revenue/daily-revenues';
  const today = new Date().toISOString().slice(0, 10);
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

  let staffTciToken = '';
  let staffItsToken = '';
  let unitManagerToken = '';
  let bendaharaToken = '';
  let financeToken = '';
  let bendaharaId = '';
  const createdIds: string[] = [];

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  /** Buat Draft dengan bukti lengkap lalu Kirim. */
  async function submitted(token = staffTciToken) {
    const res = await request(app)
      .post(BASE)
      .set(auth(token))
      .send({
        revenueType: 'EKSTERNAL',
        paymentDate: today,
        payerName: 'Peserta Workshop',
        activityTitle: 'Pendapatan harian workshop',
        rincianLabel: 'Workshop',
        lines: [{ source: 'QRIS', amount: '500000' }],
      });
    expect(res.status).toBe(201);
    const id = res.body.data.id;
    createdIds.push(id);
    const proof = await request(app).post(`${BASE}/${id}/lines/QRIS/proof`).set(auth(token)).send({ dataUrl: PNG, fileName: 'qris.png' });
    expect(proof.status).toBe(201);
    await linkTestInvoice(token, id);
    const sent = await request(app).post(`${BASE}/${id}/submit`).set(auth(token)).send({});
    expect(sent.status).toBe(200);
    return id as string;
  }

  const verify = (id: string, token: string, body: object = {}) => request(app).post(`${BASE}/${id}/verify`).set(auth(token)).send(body);
  // FIN-32: finalisasi butuh rekonsiliasi tiga sumber Cocok; data Cocok disiapkan sekali per catatan.
  const cocok = new Set<string>();
  const finalize = async (id: string, token: string, body: object = {}) => {
    if (!cocok.has(id) && (await prisma.payment.count({ where: { id } })) > 0) {
      cocok.add(id);
      await makeRekonsiliasiCocok(id);
    }
    return request(app).post(`${BASE}/${id}/finalize`).set(auth(token)).send(body);
  };

  beforeAll(async () => {
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    staffItsToken = await loginAs('staf.its@pmoutama.demo.id');
    unitManagerToken = await loginAs('unit.manager@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    financeToken = await loginAs('finance@pmoutama.demo.id');
    bendaharaId = (await prisma.user.findUniqueOrThrow({ where: { email: 'bendahara@pmoutama.demo.id' } })).id;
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
      expect((await request(app).post(`${BASE}/x/verify`).send({})).status).toBe(401);
      expect((await request(app).post(`${BASE}/x/finalize`).send({})).status).toBe(401);
    });

    it('role tanpa izin ditolak 403', async () => {
      const id = await submitted();
      expect((await verify(id, staffTciToken)).status).toBe(403);
      expect((await verify(id, bendaharaToken)).status).toBe(403);
      expect((await verify(id, financeToken)).status).toBe(403);
      expect((await finalize(id, unitManagerToken)).status).toBe(403);
      expect((await finalize(id, financeToken)).status).toBe(403);
      const ret = await request(app).post(`${BASE}/${id}/return-by-treasurer`).set(auth(unitManagerToken)).send({ reason: 'Nominal salah' });
      expect(ret.status).toBe(403);
    });

    it('Manager Unit tidak bisa memverifikasi catatan unit lain (404)', async () => {
      const id = await submitted(staffItsToken);
      const res = await verify(id, unitManagerToken);
      expect(res.status).toBe(404);
      const ret = await request(app).post(`${BASE}/${id}/return-by-unit`).set(auth(unitManagerToken)).send({ reason: 'Nominal salah' });
      expect(ret.status).toBe(404);
    });

    it('field liar di body ditolak 400', async () => {
      const id = await submitted();
      expect((await verify(id, unitManagerToken, { approvalStatus: 'APPROVED' })).status).toBe(400);
      const ret = await request(app)
        .post(`${BASE}/${id}/return-by-unit`)
        .set(auth(unitManagerToken))
        .send({ reason: 'Nominal salah', status: 'DRAFT' });
      expect(ret.status).toBe(400);
    });

    it('pembuat catatan tidak boleh memfinalisasi catatannya sendiri', async () => {
      const id = await submitted();
      expect((await verify(id, unitManagerToken)).status).toBe(200);
      await prisma.payment.update({ where: { id }, data: { receivedById: bendaharaId } });
      const res = await finalize(id, bendaharaToken);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    });
  });

  describe('Alur dua level', () => {
    it('Dikirim > Terverifikasi > Final, jurnal diposting dan data terkunci', async () => {
      const id = await submitted();

      // Bendahara tidak bisa melompati Manager Unit.
      const early = await finalize(id, bendaharaToken);
      expect(early.status).toBe(409);
      expect(early.body.error.code).toBe('INVALID_STATUS');

      const v = await verify(id, unitManagerToken);
      expect(v.status).toBe(200);
      expect(v.body.data.status).toBe('UNIT_VERIFIED');
      expect(v.body.data.unitVerifiedByName).toContain('Rendra');
      expect((await verify(id, unitManagerToken)).status).toBe(409);
      expect(await prisma.notification.count({ where: { entityId: id, roleCode: 'BENDAHARA' } })).toBeGreaterThan(0);

      const f = await finalize(id, bendaharaToken);
      expect(f.status).toBe(200);
      expect(f.body.data.status).toBe('APPROVED');
      expect(f.body.data.approvedByName).toContain('Maya');
      expect(f.body.data.journalEntryId).toBeTruthy();

      const journal = await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.body.data.journalEntryId }, include: { lines: true } });
      const debit = journal.lines.reduce((s, l) => s + Number(l.debit), 0);
      const credit = journal.lines.reduce((s, l) => s + Number(l.credit), 0);
      expect(debit.toFixed(2)).toBe(credit.toFixed(2));

      // Terkunci setelah Final.
      expect((await finalize(id, bendaharaToken)).status).toBe(409);
      const ret = await request(app).post(`${BASE}/${id}/return-by-treasurer`).set(auth(bendaharaToken)).send({ reason: 'Coba buka lagi' });
      expect(ret.status).toBe(409);
      expect(ret.body.error.code).toBe('LOCKED_FINAL');
      expect((await request(app).put(`${BASE}/${id}`).set(auth(staffTciToken)).send({})).status).toBeGreaterThanOrEqual(400);

      const actions = (await prisma.auditLog.findMany({ where: { entityId: id }, select: { action: true } })).map((a) => a.action);
      expect(actions).toEqual(expect.arrayContaining(['DAILY_REVENUE_UNIT_VERIFIED', 'DAILY_REVENUE_FINALIZED']));
    });

    it('jalur approve lama ditolak untuk catatan pendapatan harian', async () => {
      const id = await submitted();
      const res = await request(app).post(`/api/v1/revenue/payments/${id}/approve`).set(auth(bendaharaToken)).send({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('USE_DAILY_REVENUE_VERIFICATION');
      const rej = await request(app).post(`/api/v1/revenue/payments/${id}/reject`).set(auth(bendaharaToken)).send({ reason: 'Jalur lama' });
      expect(rej.status).toBe(409);
    });
  });

  describe('Pengembalian ke Draft', () => {
    it('Manager Unit mengembalikan catatan Dikirim dengan alasan, Staff Unit bisa memperbaiki dan kirim ulang', async () => {
      const id = await submitted();
      const short = await request(app).post(`${BASE}/${id}/return-by-unit`).set(auth(unitManagerToken)).send({ reason: 'x' });
      expect(short.status).toBe(400);

      const res = await request(app).post(`${BASE}/${id}/return-by-unit`).set(auth(unitManagerToken)).send({ reason: 'Bukti QRIS buram' });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('DRAFT');
      expect(res.body.data.returnReason).toBe('Bukti QRIS buram');

      const resent = await request(app).post(`${BASE}/${id}/submit`).set(auth(staffTciToken)).send({});
      expect(resent.status).toBe(200);
      expect(resent.body.data.returnReason).toBeNull();
    });

    it('Bendahara mengembalikan catatan Terverifikasi, verifikasi Manager Unit ikut dihapus', async () => {
      const id = await submitted();
      expect((await verify(id, unitManagerToken)).status).toBe(200);
      expect((await request(app).post(`${BASE}/${id}/return-by-unit`).set(auth(unitManagerToken)).send({ reason: 'Terlambat' })).status).toBe(409);

      const res = await request(app).post(`${BASE}/${id}/return-by-treasurer`).set(auth(bendaharaToken)).send({ reason: 'Nominal tidak cocok mutasi' });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('DRAFT');
      expect(res.body.data.unitVerifiedByName).toBeNull();

      const audit = await prisma.auditLog.findFirst({ where: { action: 'DAILY_REVENUE_RETURNED', entityId: id } });
      expect(audit?.beforeData).toBeTruthy();
    });
  });
});
