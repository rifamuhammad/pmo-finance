import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { makeRekonsiliasiCocok, cleanupRekonsiliasiCocok } from './support/rekonsiliasi-cocok.js';

/**
 * FIN-35 Piutang. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 * Tes keamanan mengikuti security.md bagian 13.
 */
describe('FIN-35 Piutang', () => {
  const PASSWORD = 'DemoErp!2026';
  const API = '/api/v1/revenue/receivables';
  const DAILY = '/api/v1/revenue/daily-revenues';
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const tag = crypto.randomBytes(4).toString('hex');
  const tokens: Record<string, string> = {};
  const auth = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });
  const created = { invoices: [] as string[], payments: [] as string[] };
  let unitTciId = '';

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  async function makeInvoice(total: string, dueDate = '2026-10-01', taxCollectorProfile = 'FP_040_UMUM') {
    const customer = await prisma.customer.findFirstOrThrow();
    const inv = await prisma.customerInvoice.create({
      data: {
        docNumber: `UJI-FIN35-${tag}-${created.invoices.length + 1}`,
        customerId: customer.id,
        businessUnitId: unitTciId,
        dueDate: new Date(`${dueDate}T00:00:00.000Z`),
        subtotal: total,
        taxAmount: '0',
        totalAmount: total,
        balanceDue: total,
        taxCollectorProfile,
        status: 'ISSUED',
        approvalStatus: 'APPROVED',
        createdById: 'uji',
        createdByName: 'Uji',
      },
    });
    created.invoices.push(inv.id);
    return inv;
  }

  beforeAll(async () => {
    for (const [role, email] of Object.entries({
      finance: 'finance@pmoutama.demo.id',
      bendahara: 'bendahara@pmoutama.demo.id',
      staff: 'staf.tci@pmoutama.demo.id',
      unitManager: 'unit.manager@pmoutama.demo.id',
      gm: 'gm@pmoutama.demo.id',
    })) {
      tokens[role] = await loginAs(email);
    }
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
  });

  afterAll(cleanupRekonsiliasiCocok);

  afterAll(async () => {
    const payments = await prisma.payment.findMany({ where: { id: { in: created.payments } }, select: { journalEntryId: true } });
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: created.payments } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: lines.map((l) => l.id) } } });
    await prisma.payment.deleteMany({ where: { id: { in: created.payments } } });
    const journalIds = payments.map((p) => p.journalEntryId).filter((x): x is string => !!x);
    if (journalIds.length) await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.notification.deleteMany({ where: { entityId: { in: created.invoices } } });
    await prisma.customerInvoice.deleteMany({ where: { id: { in: created.invoices } } });
  });

  describe('Akses hanya Manajer Keuangan', () => {
    it('tanpa login 401; peran lain 403 untuk daftar piutang, aging, export, dan pengingat', async () => {
      expect((await request(app).get(API)).status).toBe(401);
      for (const role of ['bendahara', 'staff', 'unitManager', 'gm']) {
        expect((await request(app).get(API).set(auth(role))).status, role).toBe(403);
        expect((await request(app).get('/api/v1/revenue/aging').set(auth(role))).status, role).toBe(403);
        expect((await request(app).get('/api/v1/revenue/aging/export.xlsx').set(auth(role))).status, role).toBe(403);
        expect((await request(app).post(`${API}/x/remind`).set(auth(role)).send({})).status, role).toBe(403);
      }
      expect((await request(app).get(API).set(auth('finance'))).status).toBe(200);
      expect((await request(app).get('/api/v1/revenue/aging').set(auth('finance'))).status).toBe(200);
    });

    it('query dan body liar ditolak 400', async () => {
      expect((await request(app).get(API).query({ hack: '1' }).set(auth('finance'))).status).toBe(400);
      const inv = await makeInvoice('100000.00');
      expect((await request(app).post(`${API}/${inv.id}/remind`).set(auth('finance')).send({ note: 'x', userId: 'y' })).status).toBe(400);
    });
  });

  describe('Pengingat penagihan', () => {
    it('Manajer Keuangan mengirim pengingat ke Staf Unit dan Manajer Unit pemilik invoice, dengan jeda', async () => {
      const inv = await makeInvoice('250000.00');
      const r = await request(app).post(`${API}/${inv.id}/remind`).set(auth('finance')).send({ note: 'Mohon ditagih minggu ini' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data.recipients).toBeGreaterThan(0);
      const recipients = await prisma.notification.findMany({ where: { entityId: inv.id }, select: { userId: true } });
      const users = await prisma.user.findMany({ where: { id: { in: recipients.map((n) => n.userId!) } }, select: { roleCode: true, businessUnitId: true } });
      expect(users.every((u) => ['STAFF_UNIT', 'UNIT_MANAGER'].includes(u.roleCode) && u.businessUnitId === unitTciId)).toBe(true);
      expect((await request(app).post(`${API}/${inv.id}/remind`).set(auth('finance')).send({})).status).toBe(429);
      expect(await prisma.auditLog.count({ where: { action: 'RECEIVABLE_REMINDED', entityId: inv.id } })).toBe(1);
      const row = (await request(app).get(API).set(auth('finance'))).body.data.find((d: any) => d.id === inv.id);
      expect(row.collectionReminderCount).toBe(1);
    });
  });

  describe('Internal UT bukan piutang', () => {
    it('invoice Internal UT tidak muncul di daftar piutang, aging, dan Dashboard Penerimaan, serta tidak bisa diingatkan', async () => {
      const internal = await makeInvoice('400000.00', '2026-10-01', 'INTERNAL_UT');
      const external = await makeInvoice('150000.00');

      const all = (await request(app).get(API).query({ status: 'ALL' }).set(auth('finance'))).body.data.map((d: any) => d.id);
      expect(all).toContain(external.id);
      expect(all).not.toContain(internal.id);

      const aging = await request(app).get('/api/v1/revenue/aging').set(auth('finance'));
      expect(aging.status).toBe(200);
      expect(JSON.stringify(aging.body)).not.toContain(internal.docNumber);
      expect(JSON.stringify(aging.body)).toContain(external.docNumber);

      const arAging = await request(app).get('/api/v1/accounting/ar-ap-aging').set(auth('finance'));
      expect(arAging.status).toBe(200);
      expect(JSON.stringify(arAging.body)).not.toContain(internal.docNumber);
      expect(JSON.stringify(arAging.body)).toContain(external.docNumber);

      const dash = await request(app).get('/api/v1/revenue/dashboard').set(auth('finance'));
      expect(dash.status, JSON.stringify(dash.body)).toBe(200);
      expect(JSON.stringify(dash.body)).not.toContain(internal.docNumber);

      const r = await request(app).post(`${API}/${internal.id}/remind`).set(auth('finance')).send({});
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('INTERNAL_UT_NOT_RECEIVABLE');
      expect(await prisma.notification.count({ where: { entityId: internal.id } })).toBe(0);
    });
  });

  describe('Pelunasan lewat pendapatan harian', () => {
    it('piutang yang dilunasi berpindah ke status Lunas', async () => {
      const inv = await makeInvoice('300000.00');
      let open = (await request(app).get(API).query({ status: 'OPEN' }).set(auth('finance'))).body.data;
      expect(open.find((d: any) => d.id === inv.id)?.statusLabel).toBe('Belum Lunas');
      expect(open.find((d: any) => d.id === inv.id)?.daysOverdue).toBeGreaterThan(0);

      // Staf Unit input pendapatan harian bertaut invoice, Manajer Unit verifikasi, Bendahara finalisasi.
      const day = new Date().toISOString().slice(0, 10);
      const d = await request(app)
        .post(DAILY)
        .set(auth('staff'))
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: day,
          payerName: 'Pelanggan Uji FIN-35',
          activityTitle: 'Pelunasan piutang',
          rincianLabel: 'Uji',
          lines: [{ source: 'TRANSFER', amount: '300000' }],
          customerInvoiceId: inv.id,
        });
      expect(d.status, JSON.stringify(d.body)).toBe(201);
      const id = d.body.data.id;
      created.payments.push(id);
      expect((await request(app).post(`${DAILY}/${id}/lines/TRANSFER/proof`).set(auth('staff')).send({ dataUrl: PNG, fileName: 'b.png' })).status).toBe(201);
      expect((await request(app).post(`${DAILY}/${id}/submit`).set(auth('staff')).send({})).status).toBe(200);
      expect((await request(app).post(`${DAILY}/${id}/verify`).set(auth('unitManager')).send({})).status).toBe(200);
      // Rekonsiliasi Cocok disiapkan; invoice tetap yang sama (helper membuat invoice uji lain, jadi tautan dikembalikan).
      await makeRekonsiliasiCocok(id);
      const helperInvoice = (await prisma.payment.findUniqueOrThrow({ where: { id } })).customerInvoiceId!;
      const faktur = await prisma.fakturPajak.update({ where: { customerInvoiceId: helperInvoice }, data: { customerInvoiceId: inv.id } });
      await prisma.customerInvoice.update({ where: { id: inv.id }, data: { dppPpn: faktur.dpp, ppnAmount: faktur.ppn } });
      await prisma.payment.update({ where: { id }, data: { customerInvoiceId: inv.id } });
      const fin = await request(app).post(`${DAILY}/${id}/finalize`).set(auth('bendahara')).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);

      open = (await request(app).get(API).query({ status: 'OPEN' }).set(auth('finance'))).body.data;
      expect(open.map((x: any) => x.id)).not.toContain(inv.id);
      const paid = (await request(app).get(API).query({ status: 'PAID' }).set(auth('finance'))).body.data;
      const row = paid.find((x: any) => x.id === inv.id);
      expect(row.statusLabel).toBe('Lunas');
      expect(row.balanceDue).toBe('0.00');
      expect(row.settlements[0].receiptNumber).toBe(d.body.data.receiptNumber);
      expect(row.paidAt).toBeTruthy();
      // Invoice lunas tidak bisa diingatkan lagi.
      expect((await request(app).post(`${API}/${inv.id}/remind`).set(auth('finance')).send({})).status).toBe(409);
    });
  });
});
