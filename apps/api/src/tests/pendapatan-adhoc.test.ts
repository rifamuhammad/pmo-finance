import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';

/**
 * Pendapatan adhoc: layanan di luar DRAUK/RAB dicatat langsung di Buku Harian tanpa layanan Tarif Layanan.
 * Rincian diketik, Akun COA dipilih dari akun pendapatan resmi (12 digit berawalan 4). Hanya Eksternal.
 * Realisasinya ikut Eksternal unit dan dipisah sebagai Adhoc di Laporan Periodik.
 */
describe('Pendapatan adhoc (di luar DRAUK)', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/revenue/daily-revenues';
  const REPORT = '/api/v1/revenue/reports/periodic';
  const today = new Date().toISOString().slice(0, 10);
  // Tanggal lampau yang sepi supaya selisih laporan hanya dari catatan uji.
  const REPORT_DAY = '2024-03-15';
  const COA = '420301090100';
  const tag = Date.now().toString(36);

  let staffTciToken = '';
  let gmToken = '';
  let unitTciId = '';
  let customerId = '';
  const createdPayments: string[] = [];
  const createdInvoices: string[] = [];

  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  function adhocBody(extra: Record<string, unknown> = {}) {
    return {
      revenueType: 'EKSTERNAL',
      paymentDate: today,
      payerName: 'Panitia Seminar',
      activityTitle: 'Sewa aula tambahan seminar',
      rincianLabel: `Sewa Aula Tambahan ${tag}`,
      isAdhoc: true,
      adhocAccountCode: COA,
      lines: [{ source: 'TRANSFER', amount: '750000.00' }],
      ...extra,
    };
  }

  async function createAdhoc(extra: Record<string, unknown> = {}) {
    const res = await request(app).post(BASE).set(auth(staffTciToken)).send(adhocBody(extra));
    expect(res.status).toBe(201);
    createdPayments.push(res.body.data.id);
    return res.body.data;
  }

  beforeAll(async () => {
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    gmToken = await loginAs('gm@pmoutama.demo.id');
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    customerId = (await prisma.customer.findFirstOrThrow({ where: { dataComplete: true, taxCollectorProfile: { not: 'INTERNAL_UT' } }, select: { id: true } })).id;
  });

  afterAll(async () => {
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdPayments } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: [...createdPayments, ...lines.map((l) => l.id)] } } });
    await prisma.payment.deleteMany({ where: { id: { in: createdPayments } } });
    await prisma.invoiceInstallment.deleteMany({ where: { customerInvoiceId: { in: createdInvoices } } });
    await prisma.customerInvoiceLine.deleteMany({ where: { customerInvoiceId: { in: createdInvoices } } });
    await prisma.customerInvoice.deleteMany({ where: { id: { in: createdInvoices } } });
  });

  it('daftar Akun COA adhoc hanya akun pendapatan resmi 12 digit berawalan 4', async () => {
    const res = await request(app).get(`${BASE}/adhoc-coa-options`).set(auth(staffTciToken));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    for (const c of res.body.data) expect(c.code).toMatch(/^4\d{11}$/);
    expect(res.body.data.map((c: any) => c.code)).toContain(COA);
    expect((await request(app).get(`${BASE}/adhoc-coa-options`).set(auth(gmToken))).status).toBe(403);
  });

  it('Staf Unit mencatat adhoc: tanpa layanan, rincian diketik, COA dari pilihan', async () => {
    const d = await createAdhoc();
    expect(d.isAdhoc).toBe(true);
    expect(d.productServiceId).toBeNull();
    expect(d.rincianLabel).toBe(`Sewa Aula Tambahan ${tag}`);
    expect(d.revenueAccountCode).toBe(COA);
    expect(d.status).toBe('DRAFT');
  });

  it('isian adhoc yang salah ditolak 400', async () => {
    const bad = async (extra: Record<string, unknown>) =>
      (await request(app).post(BASE).set(auth(staffTciToken)).send(adhocBody(extra))).status;
    expect(await bad({ adhocAccountCode: undefined })).toBe(400); // COA wajib
    expect(await bad({ adhocAccountCode: '4-1100' })).toBe(400); // akun lama
    expect(await bad({ adhocAccountCode: '120307020100' })).toBe(400); // bukan akun pendapatan
    expect(await bad({ adhocAccountCode: '429999999999' })).toBe(400); // tidak ada di master
    expect(await bad({ revenueType: 'INTERNAL_UT' })).toBe(400); // hanya Eksternal
    const prod = await prisma.productService.findFirst({ where: { businessUnitId: unitTciId, isActive: true }, select: { id: true } });
    if (prod) expect(await bad({ productServiceId: prod.id })).toBe(400); // adhoc tidak memakai layanan
  });

  it('ubah Draft tetap adhoc; setelah invoice tertaut tetap adhoc dan COA ikut invoice', async () => {
    const d = await createAdhoc();
    const put = await request(app)
      .put(`${BASE}/${d.id}`)
      .set(auth(staffTciToken))
      .send(adhocBody({ rincianLabel: `Sewa Proyektor ${tag}` }));
    expect(put.status).toBe(200);
    expect(put.body.data.isAdhoc).toBe(true);
    expect(put.body.data.rincianLabel).toBe(`Sewa Proyektor ${tag}`);

    const inv = await prisma.customerInvoice.create({
      data: {
        docNumber: `UJI-ADHOC-${tag}`,
        customerId,
        businessUnitId: unitTciId,
        dueDate: new Date('2026-12-31T00:00:00.000Z'),
        subtotal: '750000.00',
        taxAmount: '0.00',
        totalAmount: '750000.00',
        balanceDue: '750000.00',
        status: 'PENDING_APPROVAL',
        approvalStatus: 'PENDING_APPROVAL',
        revenueAccountCode: COA,
        taxScheme: 'BEBAS_PAJAK',
        createdById: 'uji',
        createdByName: 'Uji',
      },
    });
    createdInvoices.push(inv.id);
    const linked = await request(app).post(`${BASE}/${d.id}/link-invoice`).set(auth(staffTciToken)).send({ customerInvoiceId: inv.id });
    expect(linked.status).toBe(200);
    expect(linked.body.data.isAdhoc).toBe(true);
    expect(linked.body.data.revenueAccountCode).toBe(COA);
    expect(linked.body.data.taxScheme).toBe('BEBAS_PAJAK');
  });

  it('catatan biasa tanpa layanan tetap bukan adhoc', async () => {
    const res = await request(app)
      .post(BASE)
      .set(auth(staffTciToken))
      .send({ ...adhocBody(), isAdhoc: undefined, adhocAccountCode: undefined });
    expect(res.status).toBe(201);
    createdPayments.push(res.body.data.id);
    expect(res.body.data.isAdhoc).toBe(false);
  });

  it('Laporan Periodik: adhoc Final ikut Eksternal unit dan tampil terpisah', async () => {
    const q = `period=DAILY&date=${REPORT_DAY}&businessUnitId=${unitTciId}`;
    const before = await request(app).get(`${REPORT}?${q}`).set(auth(gmToken));
    expect(before.status).toBe(200);

    const d = await createAdhoc({ paymentDate: REPORT_DAY });
    await prisma.payment.update({ where: { id: d.id }, data: { approvalStatus: 'APPROVED', status: 'CONFIRMED' } });

    const after = await request(app).get(`${REPORT}?${q}`).set(auth(gmToken));
    expect(after.status).toBe(200);
    const delta = (k: 'eksternal' | 'adhoc' | 'internalUt') => Number(after.body.data.totals[k]) - Number(before.body.data.totals[k]);
    expect(delta('eksternal')).toBe(750000);
    expect(delta('adhoc')).toBe(750000);
    expect(delta('internalUt')).toBe(0);
    const unit = after.body.data.perUnit.find((u: any) => u.unitId === unitTciId);
    expect(Number(unit.adhoc)).toBeGreaterThanOrEqual(750000);
    expect(Number(unit.adhoc)).toBeLessThanOrEqual(Number(unit.eksternal));
  });
});
