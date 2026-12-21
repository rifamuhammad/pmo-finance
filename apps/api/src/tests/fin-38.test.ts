import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { syncCoreRoles } from '../modules/master/syncRoles.js';

/**
 * FIN-38 Master Unit Bisnis: Super Admin menambah, mengubah, menonaktifkan, dan mengaktifkan unit.
 * Tidak ada hapus unit. Unit nonaktif tidak muncul di pilihan form baru dan ditolak saat membuat data baru.
 * Butuh database yang sudah di-seed dengan prisma/seed.ts. Tes keamanan mengikuti security.md bagian 13.
 */
describe('FIN-38 Master Unit Bisnis', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/master/business-units';
  const tag = Date.now().toString(36).toUpperCase().slice(-5);
  const CODE = `UJI-${tag}`;

  let adminToken = '';
  let gmToken = '';
  let staffToken = '';
  let unitId = '';
  let testUserEmail = '';

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function loginAs(email: string, password = PASSWORD): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  beforeAll(async () => {
    await syncCoreRoles(prisma);
    adminToken = await loginAs('admin@pmoutama.demo.id');
    gmToken = await loginAs('gm@pmoutama.demo.id');
    staffToken = await loginAs('staf.tci@pmoutama.demo.id');
  });

  afterAll(async () => {
    const unit = await prisma.businessUnit.findUnique({ where: { code: CODE } });
    if (!unit) return;
    const users = await prisma.user.findMany({ where: { businessUnitId: unit.id }, select: { id: true } });
    await prisma.notification.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { businessUnitId: unit.id } });
    await prisma.productService.deleteMany({ where: { businessUnitId: unit.id } });
    await prisma.auditLog.deleteMany({ where: { entityId: unit.id } });
    await prisma.businessUnit.delete({ where: { id: unit.id } });
  });

  describe('Akses', () => {
    it('tanpa login 401', async () => {
      expect((await request(app).get(BASE)).status).toBe(401);
      expect((await request(app).post(BASE).send({})).status).toBe(401);
    });

    it('hanya Super Admin yang bisa menambah, mengubah, menonaktifkan', async () => {
      const body = { code: `X-${tag}`, name: 'Unit Tidak Boleh', type: 'COST_CENTER', managerName: 'Siapa Saja' };
      for (const token of [gmToken, staffToken]) {
        expect((await request(app).post(BASE).set(auth(token)).send(body)).status).toBe(403);
      }
      const tci = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } });
      expect((await request(app).put(`${BASE}/${tci.id}`).set(auth(gmToken)).send({ name: 'Ganti' })).status).toBe(403);
      expect((await request(app).post(`${BASE}/${tci.id}/deactivate`).set(auth(gmToken)).send({ reason: 'Coba nonaktif' })).status).toBe(403);
      expect(await prisma.businessUnit.count({ where: { code: `X-${tag}` } })).toBe(0);
    });

    it('daftar unit nonaktif hanya untuk pemegang admin:view', async () => {
      expect((await request(app).get(`${BASE}?includeInactive=true`).set(auth(staffToken))).status).toBe(403);
      expect((await request(app).get(`${BASE}?includeInactive=true`).set(auth(gmToken))).status).toBe(200);
    });

    it('tidak ada endpoint hapus unit', async () => {
      const tci = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } });
      expect((await request(app).delete(`${BASE}/${tci.id}`).set(auth(adminToken))).status).toBe(404);
      expect(await prisma.businessUnit.count({ where: { id: tci.id } })).toBe(1);
    });
  });

  describe('Tambah dan ubah', () => {
    it('validasi input: jenis, format kode, field liar', async () => {
      const ok = { code: CODE, name: 'Unit Uji FIN-38', type: 'COST_CENTER', managerName: 'Penanggung Jawab Uji' };
      expect((await request(app).post(BASE).set(auth(adminToken)).send({ ...ok, type: 'LAINNYA' })).status).toBe(400);
      expect((await request(app).post(BASE).set(auth(adminToken)).send({ ...ok, code: 'kode spasi' })).status).toBe(400);
      expect((await request(app).post(BASE).set(auth(adminToken)).send({ ...ok, isActive: false })).status).toBe(400);
    });

    it('Super Admin menambah unit, kode jadi huruf besar, tercatat di audit log', async () => {
      const res = await request(app)
        .post(BASE)
        .set(auth(adminToken))
        .send({ code: CODE.toLowerCase(), name: 'Unit Uji FIN-38', type: 'COST_CENTER', managerName: 'Penanggung Jawab Uji' });
      expect(res.status).toBe(201);
      expect(res.body.data.code).toBe(CODE);
      expect(res.body.data.isActive).toBe(true);
      unitId = res.body.data.id;
      expect(await prisma.auditLog.count({ where: { entityId: unitId, action: 'BUSINESS_UNIT_CREATED' } })).toBe(1);
    });

    it('kode yang sudah dipakai ditolak 409', async () => {
      const res = await request(app).post(BASE).set(auth(adminToken)).send({ code: 'BU-TCI', name: 'Duplikat', type: 'REVENUE_CENTER', managerName: 'Siapa' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('BUSINESS_UNIT_CODE_EXISTS');
    });

    it('ubah nama, jenis, penanggung jawab; kode tidak bisa diubah', async () => {
      const res = await request(app).put(`${BASE}/${unitId}`).set(auth(adminToken)).send({ name: 'Unit Uji FIN-38 Baru', type: 'REVENUE_CENTER', managerName: 'PJ Baru' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ name: 'Unit Uji FIN-38 Baru', type: 'REVENUE_CENTER', managerName: 'PJ Baru', code: CODE });
      expect((await request(app).put(`${BASE}/${unitId}`).set(auth(adminToken)).send({ code: 'GANTI' })).status).toBe(400);
      expect((await request(app).put(`${BASE}/${unitId}`).set(auth(adminToken)).send({})).status).toBe(400);
      expect((await request(app).put(`${BASE}/tidak-ada`).set(auth(adminToken)).send({ name: 'Apa Saja' })).status).toBe(404);
    });
  });

  describe('Nonaktifkan dan pilihan form baru', () => {
    it('staf unit yang dibuat saat unit aktif', async () => {
      testUserEmail = `staf.${tag.toLowerCase()}@uji.demo.id`;
      const res = await request(app)
        .post('/api/v1/master/users')
        .set(auth(adminToken))
        .send({ email: testUserEmail, fullName: 'Staf Unit Uji', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: unitId });
      expect(res.status).toBe(201);
    });

    it('nonaktifkan butuh alasan, unit hilang dari daftar pilihan tapi tetap ada di master', async () => {
      expect((await request(app).post(`${BASE}/${unitId}/deactivate`).set(auth(adminToken)).send({})).status).toBe(400);
      const res = await request(app).post(`${BASE}/${unitId}/deactivate`).set(auth(adminToken)).send({ reason: 'Unit uji ditutup' });
      expect(res.status).toBe(200);
      expect(res.body.data.isActive).toBe(false);
      expect(res.body.data.usage.activeUsers).toBe(1);
      expect((await request(app).post(`${BASE}/${unitId}/deactivate`).set(auth(adminToken)).send({ reason: 'Unit uji ditutup' })).status).toBe(409);

      const picker = await request(app).get(BASE).set(auth(staffToken));
      expect(picker.status).toBe(200);
      expect(picker.body.data.some((u: any) => u.id === unitId)).toBe(false);
      expect(picker.body.data.every((u: any) => u.isActive)).toBe(true);

      const master = await request(app).get(`${BASE}?includeInactive=true`).set(auth(adminToken));
      const row = master.body.data.find((u: any) => u.id === unitId);
      expect(row).toMatchObject({ isActive: false, usage: { activeUsers: 1 } });
      expect(await prisma.auditLog.count({ where: { entityId: unitId, action: 'BUSINESS_UNIT_DEACTIVATED' } })).toBe(1);
    });

    it('unit nonaktif ditolak saat membuat data baru', async () => {
      const prod = await request(app)
        .post('/api/v1/revenue/products')
        .set(auth(adminToken))
        .send({ name: 'Layanan Uji', category: 'Uji', businessUnitId: unitId, unitPrice: 1000 });
      expect(prod.status).toBe(409);
      expect(prod.body.error.code).toBe('BUSINESS_UNIT_INACTIVE');

      const user = await request(app)
        .post('/api/v1/master/users')
        .set(auth(adminToken))
        .send({ email: `lain.${tag.toLowerCase()}@uji.demo.id`, fullName: 'Staf Lain', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: unitId });
      expect(user.status).toBe(400);
      expect(user.body.error.code).toBe('BUSINESS_UNIT_INVALID');

      const staffInactive = await loginAs(testUserEmail);
      const daily = await request(app)
        .post('/api/v1/revenue/daily-revenues')
        .set(auth(staffInactive))
        .send({
          revenueType: 'EKSTERNAL',
          paymentDate: new Date().toISOString().slice(0, 10),
          payerName: 'Peserta',
          activityTitle: 'Uji unit nonaktif',
          rincianLabel: 'Uji',
          lines: [{ source: 'QRIS', amount: '1000' }],
        });
      expect(daily.status).toBe(400);
      expect(daily.body.error.code).toBe('BUSINESS_UNIT_INVALID');
    });

    it('unit bisa diaktifkan lagi dan kembali muncul di pilihan', async () => {
      const res = await request(app).post(`${BASE}/${unitId}/activate`).set(auth(adminToken)).send({ reason: 'Unit uji dibuka lagi' });
      expect(res.status).toBe(200);
      expect(res.body.data.isActive).toBe(true);
      const picker = await request(app).get(BASE).set(auth(staffToken));
      expect(picker.body.data.some((u: any) => u.id === unitId)).toBe(true);
    });
  });
});
