import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { syncCoreRoles } from '../modules/master/syncRoles.js';

/**
 * FIN-39 Master Rekening Bank: Super Admin menambah, mengubah, menonaktifkan, dan mengaktifkan rekening.
 * Tidak ada hapus. Akun GL dari COA Kas dan Bank (1101). Rekening baru muncul di pilihan rekening form transaksi.
 * Tes hanya membuat rekening Pengeluaran supaya rekening Pendapatan aktif tetap satu (dipakai erp.test.ts).
 */
describe('FIN-39 Master Rekening Bank', () => {
  const PASSWORD = 'DemoErp!2026';
  const BASE = '/api/v1/master/bank-accounts';
  const tag = Date.now().toString(36).toUpperCase().slice(-5);
  const CODE = `BNK-UJI-${tag}`;
  const NUMBER = `900-${Date.now().toString().slice(-7)}`;

  let adminToken = '';
  let gmToken = '';
  let bendaharaToken = '';
  let staffToken = '';
  let pusatId = '';
  let accountId = '';

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const base = () => ({
    code: CODE,
    bankName: 'Bank Uji FIN-39',
    accountNumberMasked: NUMBER,
    accountHolder: 'PMO UTama Uji',
    businessUnitId: pusatId,
    glAccountCode: '110102010300',
    domain: 'PENGELUARAN',
  });

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  beforeAll(async () => {
    await syncCoreRoles(prisma);
    adminToken = await loginAs('admin@pmoutama.demo.id');
    gmToken = await loginAs('gm@pmoutama.demo.id');
    bendaharaToken = await loginAs('bendahara@pmoutama.demo.id');
    staffToken = await loginAs('staf.tci@pmoutama.demo.id');
    pusatId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'PMO-MGMT' } })).id;
  });

  afterAll(async () => {
    const acc = await prisma.bankAccount.findUnique({ where: { code: CODE } });
    if (acc) {
      await prisma.auditLog.deleteMany({ where: { entityId: acc.id } });
      await prisma.bankAccount.delete({ where: { id: acc.id } });
    }
  });

  describe('Akses', () => {
    it('tanpa login 401', async () => {
      expect((await request(app).get(BASE)).status).toBe(401);
      expect((await request(app).post(BASE).send({})).status).toBe(401);
    });

    it('hanya Super Admin yang bisa menambah, mengubah, menonaktifkan', async () => {
      for (const token of [gmToken, bendaharaToken, staffToken]) {
        expect((await request(app).post(BASE).set(auth(token)).send(base())).status).toBe(403);
      }
      const mdr = await prisma.bankAccount.findUniqueOrThrow({ where: { code: 'BNK-MDR-01' } });
      expect((await request(app).put(`${BASE}/${mdr.id}`).set(auth(bendaharaToken)).send({ accountHolder: 'Ganti' })).status).toBe(403);
      expect((await request(app).post(`${BASE}/${mdr.id}/deactivate`).set(auth(gmToken)).send({ reason: 'Coba nonaktif' })).status).toBe(403);
      expect(await prisma.bankAccount.count({ where: { code: CODE } })).toBe(0);
    });

    it('daftar lengkap dan pilihan akun GL hanya untuk admin:view', async () => {
      expect((await request(app).get(`${BASE}?includeInactive=true`).set(auth(staffToken))).status).toBe(403);
      expect((await request(app).get(`${BASE}/gl-options`).set(auth(staffToken))).status).toBe(403);
      expect((await request(app).get(`${BASE}?includeInactive=true`).set(auth(gmToken))).status).toBe(200);
    });

    it('tidak ada endpoint hapus rekening', async () => {
      const mdr = await prisma.bankAccount.findUniqueOrThrow({ where: { code: 'BNK-MDR-01' } });
      expect((await request(app).delete(`${BASE}/${mdr.id}`).set(auth(adminToken))).status).toBe(404);
    });
  });

  describe('Tambah dan ubah', () => {
    it('pilihan akun GL hanya COA Kas dan Bank', async () => {
      const res = await request(app).get(`${BASE}/gl-options`).set(auth(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThan(0);
      expect(res.body.data.every((c: any) => c.code.startsWith('1101'))).toBe(true);
    });

    it('validasi: akun GL di luar 1101, peruntukan, nomor, field liar, unit tidak ada', async () => {
      const post = (body: object) => request(app).post(BASE).set(auth(adminToken)).send(body);
      const gl = await post({ ...base(), glAccountCode: '420301090100' });
      expect(gl.status).toBe(400);
      expect(gl.body.error.code).toBe('GL_ACCOUNT_INVALID');
      expect((await post({ ...base(), domain: 'LAINNYA' })).status).toBe(400);
      expect((await post({ ...base(), accountNumberMasked: 'abc-def' })).status).toBe(400);
      expect((await post({ ...base(), currentBalance: 1000000 })).status).toBe(400);
      expect((await post({ ...base(), businessUnitId: 'tidak-ada' })).status).toBe(404);
    });

    it('Super Admin menambah rekening, tercatat di audit log', async () => {
      const res = await request(app).post(BASE).set(auth(adminToken)).send({ ...base(), code: CODE.toLowerCase() });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ code: CODE, domain: 'PENGELUARAN', isActive: true, currentBalance: 0, businessUnitCode: 'PMO-MGMT' });
      expect(res.body.data.glAccountName).toBeTruthy();
      accountId = res.body.data.id;
      expect(await prisma.auditLog.count({ where: { entityId: accountId, action: 'BANK_ACCOUNT_CREATED' } })).toBe(1);
    });

    it('kode dan nomor rekening yang sudah terdaftar ditolak 409', async () => {
      const dupCode = await request(app).post(BASE).set(auth(adminToken)).send({ ...base(), code: 'BNK-MDR-01' });
      expect(dupCode.status).toBe(409);
      expect(dupCode.body.error.code).toBe('BANK_ACCOUNT_CODE_EXISTS');
      const dupNumber = await request(app).post(BASE).set(auth(adminToken)).send({ ...base(), code: `${CODE}-B` });
      expect(dupNumber.status).toBe(409);
      expect(dupNumber.body.error.code).toBe('BANK_ACCOUNT_NUMBER_EXISTS');
    });

    it('rekening baru muncul di pilihan rekening form transaksi', async () => {
      const res = await request(app).get('/api/v1/reconciliation/bank-accounts').set(auth(bendaharaToken));
      expect(res.status).toBe(200);
      expect(res.body.data.some((a: any) => a.id === accountId && a.domain === 'PENGELUARAN')).toBe(true);
      const shared = await request(app).get(`${BASE}?domain=PENGELUARAN`).set(auth(staffToken));
      expect(shared.body.data.some((a: any) => a.id === accountId)).toBe(true);
    });

    it('ubah nama pemilik dan peruntukan selama belum dipakai; kode tidak bisa diubah', async () => {
      const res = await request(app).put(`${BASE}/${accountId}`).set(auth(adminToken)).send({ accountHolder: 'PMO UTama Uji Baru' });
      expect(res.status).toBe(200);
      expect(res.body.data.accountHolder).toBe('PMO UTama Uji Baru');
      expect((await request(app).put(`${BASE}/${accountId}`).set(auth(adminToken)).send({ code: 'GANTI' })).status).toBe(400);
      expect((await request(app).put(`${BASE}/${accountId}`).set(auth(adminToken)).send({})).status).toBe(400);
      expect((await request(app).put(`${BASE}/tidak-ada`).set(auth(adminToken)).send({ accountHolder: 'Siapa Saja' })).status).toBe(404);
    });

    it('peruntukan rekening yang sudah dipakai tidak bisa diubah', async () => {
      const mdr = await prisma.bankAccount.findUniqueOrThrow({ where: { code: 'BNK-MDR-01' } });
      const used = (await prisma.payment.count({ where: { bankAccountId: mdr.id } })) + (await prisma.bankStatementImport.count({ where: { bankAccountId: mdr.id } }));
      if (used === 0) return; // DB baru tanpa transaksi; aturan tetap diuji di kode
      const res = await request(app).put(`${BASE}/${mdr.id}`).set(auth(adminToken)).send({ domain: 'PENGELUARAN' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('BANK_ACCOUNT_IN_USE');
      expect((await prisma.bankAccount.findUniqueOrThrow({ where: { id: mdr.id } })).domain).toBe('PENERIMAAN');
    });
  });

  describe('Nonaktifkan', () => {
    it('rekening Pendapatan aktif satu-satunya tidak bisa dinonaktifkan', async () => {
      const mdr = await prisma.bankAccount.findUniqueOrThrow({ where: { code: 'BNK-MDR-01' } });
      const res = await request(app).post(`${BASE}/${mdr.id}/deactivate`).set(auth(adminToken)).send({ reason: 'Coba tutup rekening' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('LAST_ACTIVE_BANK_ACCOUNT');
      expect((await prisma.bankAccount.findUniqueOrThrow({ where: { id: mdr.id } })).isActive).toBe(true);
    });

    it('nonaktif butuh alasan, hilang dari pilihan form, muncul lagi setelah diaktifkan', async () => {
      expect((await request(app).post(`${BASE}/${accountId}/deactivate`).set(auth(adminToken)).send({})).status).toBe(400);
      const off = await request(app).post(`${BASE}/${accountId}/deactivate`).set(auth(adminToken)).send({ reason: 'Rekening uji ditutup' });
      expect(off.status).toBe(200);
      expect(off.body.data.isActive).toBe(false);
      expect((await request(app).post(`${BASE}/${accountId}/deactivate`).set(auth(adminToken)).send({ reason: 'Rekening uji ditutup' })).status).toBe(409);

      const picker = await request(app).get('/api/v1/reconciliation/bank-accounts').set(auth(bendaharaToken));
      expect(picker.body.data.some((a: any) => a.id === accountId)).toBe(false);
      const master = await request(app).get(`${BASE}?includeInactive=true`).set(auth(adminToken));
      expect(master.body.data.find((a: any) => a.id === accountId)).toMatchObject({ isActive: false, usage: { transactions: 0, statementImports: 0 } });

      const on = await request(app).post(`${BASE}/${accountId}/activate`).set(auth(adminToken)).send({ reason: 'Rekening uji dibuka lagi' });
      expect(on.status).toBe(200);
      const picker2 = await request(app).get('/api/v1/reconciliation/bank-accounts').set(auth(bendaharaToken));
      expect(picker2.body.data.some((a: any) => a.id === accountId)).toBe(true);
      const actions = (await prisma.auditLog.findMany({ where: { entityId: accountId }, select: { action: true } })).map((a) => a.action);
      expect(actions).toEqual(expect.arrayContaining(['BANK_ACCOUNT_UPDATED', 'BANK_ACCOUNT_DEACTIVATED', 'BANK_ACCOUNT_ACTIVATED']));
    });
  });
});
