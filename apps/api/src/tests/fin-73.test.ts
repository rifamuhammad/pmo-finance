import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';

/**
 * FIN-73 (CR-15) Dashboard Perlu Tindakan Staf Unit.
 * Hanya Staf Unit (revenue:create), selalu unit sendiri dari token, kartu tindakan berisi jumlah.
 */
describe('FIN-73 Ringkasan Pencatatan Staf Unit', () => {
  const PASSWORD = 'DemoErp!2026';
  const URL = '/api/v1/revenue/staff-dashboard';
  const BASE = '/api/v1/revenue/daily-revenues';
  const today = new Date().toISOString().slice(0, 10);
  const tag = Date.now().toString(36);

  let staffTciToken = '';
  let staffItsToken = '';
  let gmToken = '';
  const created: string[] = [];
  const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }
  async function draft(token: string, extra: Record<string, unknown> = {}) {
    const res = await request(app)
      .post(BASE)
      .set(auth(token))
      .send({
        revenueType: 'EKSTERNAL',
        paymentDate: today,
        payerName: `Uji Dashboard ${tag}`,
        activityTitle: 'Uji dashboard staf unit',
        rincianLabel: 'Uji',
        lines: [{ source: 'TRANSFER', amount: '125000.00' }],
        ...extra,
      });
    expect(res.status).toBe(201);
    created.push(res.body.data.id);
    return res.body.data;
  }

  beforeAll(async () => {
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    staffItsToken = await loginAs('staf.its@pmoutama.demo.id');
    gmToken = await loginAs('gm@pmoutama.demo.id');
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { id: { in: created } } });
  });

  it('hanya Staf Unit; role lain 403, tanpa login 401, query liar 400', async () => {
    expect((await request(app).get(URL)).status).toBe(401);
    expect((await request(app).get(URL).set(auth(gmToken))).status).toBe(403);
    expect((await request(app).get(`${URL}?businessUnitId=x`).set(auth(staffTciToken))).status).toBe(400);
    const res = await request(app).get(URL).set(auth(staffTciToken));
    expect(res.status).toBe(200);
    expect(res.body.data.unit.code).toBe('BU-TCI');
    for (const k of ['counts', 'rows', 'summary', 'recentKwitansi']) expect(res.body.data).toHaveProperty(k);
    expect(Object.keys(res.body.data.counts.byCategory)).toEqual(['BUKU_HARIAN', 'INVOICE', 'REKON']);
    // Baris tabel tanpa nominal; nominal hanya di ringkasan bulan ini.
    for (const r of res.body.data.rows) {
      expect(r).not.toHaveProperty('amount');
      expect(['bad', 'warn', 'info']).toContain(r.tone);
    }
    expect(res.body.data.summary.items.map((i: any) => i.key)).toEqual(['DRAFT', 'WAIT_INVOICE', 'WAIT_TREASURER', 'APPROVED']);
  });

  it('Draft, Draft dikembalikan, Draft lama, dan bukti bayar kurang terhitung untuk unit sendiri saja', async () => {
    const before = (await request(app).get(URL).set(auth(staffTciToken))).body.data;

    const fresh = await draft(staffTciToken);
    const back = await draft(staffTciToken);
    await prisma.payment.update({ where: { id: back.id }, data: { rejectionReason: 'Bukti transfer tidak terbaca', rejectedByName: 'Bendahara' } });
    const old = await draft(staffTciToken);
    await prisma.payment.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 5 * 86_400_000) } });

    // Semua baris unit sendiri tampil (tidak dibatasi 5), jenisnya sesuai keadaan catatan.
    const after = (await request(app).get(URL).set(auth(staffTciToken))).body.data;
    const typeOf = (id: string, cat = 'BUKU_HARIAN') => after.rows.filter((r: any) => r.id === id && r.category === cat).map((r: any) => r.type);
    expect(typeOf(fresh.id)).toEqual(['DRAFT']);
    expect(typeOf(back.id)).toEqual(['RETURNED']);
    expect(after.rows.find((r: any) => r.id === back.id && r.type === 'RETURNED').note).toContain('Bukti transfer tidak terbaca');
    expect(typeOf(old.id)).toEqual(['STALE_DRAFT']);
    for (const id of [fresh.id, back.id, old.id]) expect(typeOf(id, 'REKON')).toEqual(['PROOF_MISSING']);
    const draftSummary = (d: any) => d.summary.items.find((i: any) => i.key === 'DRAFT');
    expect(draftSummary(after).count - draftSummary(before).count).toBeGreaterThanOrEqual(3);
    expect(Number(draftSummary(after).amount) - Number(draftSummary(before).amount)).toBeGreaterThanOrEqual(375000);

    // Unit lain tidak ikut melihat catatan unit ini.
    const its = (await request(app).get(URL).set(auth(staffItsToken))).body.data;
    expect(its.unit.code).toBe('BU-ITS');
    const itsIds = its.rows.map((r: any) => r.id);
    for (const id of [fresh.id, back.id, old.id]) expect(itsIds).not.toContain(id);
  });
});
