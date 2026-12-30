import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import {
  CORE_ROLES_PERMISSIONS,
  ITERASI_1_ACTOR_ROLES,
  ITERASI_1_PERMISSION_MAP,
  RETIRED_ROLES,
  syncCoreRoles,
} from '../modules/master/syncRoles.js';

/**
 * FIN-37 Akun dan Role. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 * Tes keamanan mengikuti docs/iterasi-1/security.md bagian 13.
 */
describe('FIN-37 Akun dan Role', () => {
  const runTag = `F37${Date.now().toString(36).toUpperCase()}`;
  const PASSWORD = 'DemoErp!2026';

  let adminToken = '';
  let gmToken = '';
  let financeToken = '';
  let bendaharaToken = '';
  let staffTciToken = '';
  let staffItsToken = '';
  let unitManagerToken = '';

  let unitTciId = '';
  let unitItsId = '';
  const createdPaymentIds: string[] = [];
  const createdUserEmails: string[] = [];

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  async function createPayment(businessUnitId: string, suffix: string): Promise<string> {
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@pmoutama.demo.id' } });
    const payment = await prisma.payment.create({
      data: {
        receiptNumber: `${runTag}-${suffix}`,
        method: 'BANK_TRANSFER',
        grossAmount: '150000.00',
        netAmount: '150000.00',
        referenceNo: `${runTag}-${suffix}`,
        idempotencyKey: `${runTag}-${suffix}`,
        receivedById: admin.id,
        receivedByName: admin.fullName,
        businessUnitId,
      },
    });
    createdPaymentIds.push(payment.id);
    return payment.id;
  }

  beforeAll(async () => {
    adminToken = await loginAs('admin@pmoutama.demo.id');
    gmToken = await loginAs('gm@pmoutama.demo.id');
    financeToken = await loginAs('finance@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    staffTciToken = await loginAs('staf.tci@pmoutama.demo.id');
    staffItsToken = await loginAs('staf.its@pmoutama.demo.id');
    unitManagerToken = await loginAs('unit.manager@pmoutama.demo.id');

    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    unitItsId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } })).id;

    await createPayment(unitTciId, 'TCI');
    await createPayment(unitItsId, 'ITS');
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { id: { in: createdPaymentIds } } });
    await prisma.user.deleteMany({ where: { email: { in: createdUserEmails } } });
  });

  describe('Peta permission', () => {
    it('setiap permission Iterasi 1 dipegang persis oleh role di peta, untuk enam aktor use case', () => {
      for (const [permission, holders] of Object.entries(ITERASI_1_PERMISSION_MAP)) {
        for (const role of ITERASI_1_ACTOR_ROLES) {
          const has = CORE_ROLES_PERMISSIONS[role].permissions.includes(permission);
          expect({ role, permission, has }).toEqual({ role, permission, has: holders.includes(role) });
        }
      }
    });

    it('hak bayar, approval pendapatan, dan rekonsiliasi pindah dari Manager Keuangan ke Bendahara', () => {
      for (const permission of ['payment:approve', 'expense:pay', 'reconciliation:manage']) {
        expect(CORE_ROLES_PERMISSIONS.BENDAHARA.permissions).toContain(permission);
        expect(CORE_ROLES_PERMISSIONS.FINANCE_MANAGER.permissions).not.toContain(permission);
        expect(CORE_ROLES_PERMISSIONS.GM_PMO.permissions).not.toContain(permission);
      }
    });

    it('REVENUE_OPERATOR dan CASHIER tidak lagi menjadi role inti', () => {
      for (const code of RETIRED_ROLES) {
        expect(CORE_ROLES_PERMISSIONS[code]).toBeUndefined();
      }
    });

    it('role di database sama dengan kode setelah sinkronisasi', async () => {
      const bendahara = await prisma.role.findUniqueOrThrow({ where: { code: 'BENDAHARA' } });
      const staff = await prisma.role.findUniqueOrThrow({ where: { code: 'STAFF_UNIT' } });
      expect([...bendahara.permissions].sort()).toEqual([...CORE_ROLES_PERMISSIONS.BENDAHARA.permissions].sort());
      expect([...staff.permissions].sort()).toEqual([...CORE_ROLES_PERMISSIONS.STAFF_UNIT.permissions].sort());
    });
  });

  describe('Sinkronisasi role saat server start', () => {
    it('permission yang dicabut dari role inti benar-benar hilang dari database', async () => {
      const original = await prisma.role.findUniqueOrThrow({ where: { code: 'FINANCE_MANAGER' } });
      await prisma.role.update({
        where: { code: 'FINANCE_MANAGER' },
        data: { permissions: [...original.permissions, 'payment:approve'] },
      });

      await syncCoreRoles(prisma);

      const after = await prisma.role.findUniqueOrThrow({ where: { code: 'FINANCE_MANAGER' } });
      expect(after.permissions).not.toContain('payment:approve');
    });

    it('user role lama dipindah ke STAFF_UNIT, yang tanpa unit dinonaktifkan, lalu role lama dihapus', async () => {
      await prisma.role.upsert({
        where: { code: 'CASHIER' },
        update: {},
        create: { code: 'CASHIER', name: 'Petugas Kasir', description: 'Role lama', permissions: ['payment:create'] },
      });
      const withUnitEmail = `${runTag.toLowerCase()}.kasir@test.local`;
      const noUnitEmail = `${runTag.toLowerCase()}.operator@test.local`;
      createdUserEmails.push(withUnitEmail, noUnitEmail);
      await prisma.user.create({
        data: { email: withUnitEmail, fullName: 'Kasir Lama', passwordHash: 'x', roleCode: 'CASHIER', businessUnitId: unitTciId },
      });
      await prisma.user.create({
        data: { email: noUnitEmail, fullName: 'Operator Lama', passwordHash: 'x', roleCode: 'CASHIER', businessUnitId: null },
      });

      await syncCoreRoles(prisma);

      const withUnit = await prisma.user.findUniqueOrThrow({ where: { email: withUnitEmail } });
      const noUnit = await prisma.user.findUniqueOrThrow({ where: { email: noUnitEmail } });
      expect(withUnit.roleCode).toBe('STAFF_UNIT');
      expect(withUnit.isActive).toBe(true);
      expect(noUnit.roleCode).toBe('STAFF_UNIT');
      expect(noUnit.isActive).toBe(false);
      expect(await prisma.role.findUnique({ where: { code: 'CASHIER' } })).toBeNull();

      const audit = await prisma.auditLog.count({ where: { action: 'USER_ROLE_MIGRATED', entityCode: { in: [withUnitEmail, noUnitEmail] } } });
      expect(audit).toBe(2);
    });
  });

  describe('Daftar pembayaran per unit (GET /revenue/payments)', () => {
    it('tanpa login ditolak 401', async () => {
      const res = await request(app).get('/api/v1/revenue/payments');
      expect(res.status).toBe(401);
    });

    it('Staff Unit hanya melihat pembayaran unitnya sendiri', async () => {
      const res = await request(app).get('/api/v1/revenue/payments').set('Authorization', `Bearer ${staffTciToken}`);
      expect(res.status).toBe(200);
      const units = new Set(res.body.data.map((p: any) => p.businessUnitId ?? p.customerInvoice?.businessUnitId));
      expect(units.has(unitItsId)).toBe(false);
      expect(res.body.data.some((p: any) => p.receiptNumber === `${runTag}-TCI`)).toBe(true);
    });

    it('Staff Unit tidak bisa membuka unit lain lewat query businessUnitId', async () => {
      const res = await request(app)
        .get(`/api/v1/revenue/payments?businessUnitId=${unitItsId}`)
        .set('Authorization', `Bearer ${staffTciToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.some((p: any) => p.receiptNumber === `${runTag}-ITS`)).toBe(false);
    });

    it('Staff Unit unit lain juga hanya melihat unitnya sendiri', async () => {
      const res = await request(app).get('/api/v1/revenue/payments').set('Authorization', `Bearer ${staffItsToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.some((p: any) => p.receiptNumber === `${runTag}-ITS`)).toBe(true);
      expect(res.body.data.some((p: any) => p.receiptNumber === `${runTag}-TCI`)).toBe(false);
    });

    it('Manager Unit dibatasi ke unitnya', async () => {
      const res = await request(app).get('/api/v1/revenue/payments').set('Authorization', `Bearer ${unitManagerToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.some((p: any) => p.receiptNumber === `${runTag}-ITS`)).toBe(false);
    });

    it('Bendahara melihat semua unit', async () => {
      const res = await request(app).get('/api/v1/revenue/payments').set('Authorization', `Bearer ${bendaharaToken}`);
      expect(res.status).toBe(200);
      const numbers = res.body.data.map((p: any) => p.receiptNumber);
      expect(numbers).toEqual(expect.arrayContaining([`${runTag}-TCI`, `${runTag}-ITS`]));
    });
  });

  describe('Hak approval pendapatan', () => {
    it('Manager Keuangan tidak lagi bisa menyetujui pendapatan (403)', async () => {
      const res = await request(app)
        .post(`/api/v1/revenue/payments/${createdPaymentIds[0]}/approve`)
        .set('Authorization', `Bearer ${financeToken}`)
        .send({});
      expect(res.status).toBe(403);
    });

    it('GM PMO tidak bisa menyetujui pendapatan (403)', async () => {
      const res = await request(app)
        .post(`/api/v1/revenue/payments/${createdPaymentIds[0]}/approve`)
        .set('Authorization', `Bearer ${gmToken}`)
        .send({});
      expect(res.status).toBe(403);
    });

    it('Staff Unit tidak bisa menyetujui pendapatan (403)', async () => {
      const res = await request(app)
        .post(`/api/v1/revenue/payments/${createdPaymentIds[0]}/approve`)
        .set('Authorization', `Bearer ${staffTciToken}`)
        .send({});
      expect(res.status).toBe(403);
    });

    it('Bendahara lolos cek permission approval (ditolak karena status, bukan karena izin)', async () => {
      const res = await request(app)
        .post(`/api/v1/revenue/payments/${createdPaymentIds[0]}/approve`)
        .set('Authorization', `Bearer ${bendaharaToken}`)
        .send({});
      // Data uji berstatus APPROVED/CONFIRMED (default skema), jadi handler menolak dengan 409, bukan 403.
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe('ALREADY_APPROVED');
    });
  });

  describe('Kelola akun (POST/PUT /master/users)', () => {
    function newEmail(label: string): string {
      const email = `${runTag.toLowerCase()}.${label}@test.local`;
      createdUserEmails.push(email);
      return email;
    }

    it('tanpa login ditolak 401', async () => {
      const res = await request(app).post('/api/v1/master/users').send({});
      expect(res.status).toBe(401);
    });

    it('role tidak berwenang (Bendahara) tidak bisa membuat akun (403)', async () => {
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${bendaharaToken}`)
        .send({ email: newEmail('forbidden'), fullName: 'Tidak Boleh', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: unitTciId });
      expect(res.status).toBe(403);
    });

    it('Staff Unit tanpa unit ditolak', async () => {
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: newEmail('nounit'), fullName: 'Staff Tanpa Unit', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: null });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BUSINESS_UNIT_REQUIRED');
    });

    it('Staff Unit dengan unit tidak dikenal ditolak', async () => {
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: newEmail('badunit'), fullName: 'Staff Unit Salah', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: 'tidak-ada' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BUSINESS_UNIT_INVALID');
    });

    it('role lama CASHIER ditolak', async () => {
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: newEmail('cashier'), fullName: 'Kasir Baru', password: PASSWORD, roleCode: 'CASHIER', businessUnitId: unitTciId });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ROLE_RETIRED');
    });

    it('field liar di body ditolak', async () => {
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: newEmail('liar'), fullName: 'Field Liar', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: unitTciId, isDemoData: true });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('Staff Unit dengan unit berhasil dibuat dan bisa login', async () => {
      const email = newEmail('staff');
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email, fullName: 'Staff Unit Baru', password: PASSWORD, roleCode: 'STAFF_UNIT', businessUnitId: unitTciId });
      expect(res.status).toBe(201);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(user.businessUnitId).toBe(unitTciId);
      await loginAs(email);
    });

    it('unit dikosongkan untuk Bendahara walaupun dikirim', async () => {
      const email = newEmail('bendahara');
      const res = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email, fullName: 'Bendahara Baru', password: PASSWORD, roleCode: 'BENDAHARA', businessUnitId: unitTciId });
      expect(res.status).toBe(201);
      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      expect(user.businessUnitId).toBeNull();
    });

    it('mengubah user menjadi Manager Unit tanpa unit ditolak', async () => {
      const email = newEmail('tomgr');
      const created = await request(app)
        .post('/api/v1/master/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email, fullName: 'Calon Manager', password: PASSWORD, roleCode: 'BENDAHARA' });
      expect(created.status).toBe(201);
      const res = await request(app)
        .put(`/api/v1/master/users/${created.body.data.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ fullName: 'Calon Manager', roleCode: 'UNIT_MANAGER', businessUnitId: null, isActive: true });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('BUSINESS_UNIT_REQUIRED');
    });

    it('role inti baru tidak bisa dihapus', async () => {
      const role = await prisma.role.findUniqueOrThrow({ where: { code: 'STAFF_UNIT' } });
      const res = await request(app).delete(`/api/v1/master/roles/${role.id}`).set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PROTECTED_ROLE');
    });

    it('daftar pengguna, role, dan matriks menu hanya bisa diakses Super Admin', async () => {
      for (const path of ['/api/v1/master/users', '/api/v1/master/roles', '/api/v1/master/menus-permissions']) {
        expect((await request(app).get(path).set('Authorization', `Bearer ${adminToken}`)).status).toBe(200);
        for (const token of [gmToken, financeToken, bendaharaToken, staffTciToken, unitManagerToken]) {
          expect((await request(app).get(path).set('Authorization', `Bearer ${token}`)).status).toBe(403);
        }
      }
    });
  });
});
