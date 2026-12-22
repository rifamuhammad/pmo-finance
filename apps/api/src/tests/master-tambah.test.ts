import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';

/** Master Pengeluaran: Purchasing menambah vendor, Akuntansi menambah akun COA. */
describe('Master Pengeluaran: tambah vendor dan akun', () => {
  const tag = Date.now().toString().slice(-8);
  const npwp = `99.${tag}.0-000.000`;
  const coaCode = `59${tag}`;
  const tokens: Record<string, string> = {};
  const login = async (email: string) => (await request(app).post('/api/v1/auth/login').send({ email, password: 'DemoErp!2026' })).body.data.token as string;
  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const vendor = {
    name: `Vendor Tes ${tag}`,
    legalName: `PT Vendor Tes ${tag}`,
    taxIdNpwp: npwp,
    category: 'Alat tulis kantor',
    contactName: 'Budi',
    email: `vendor${tag}@contoh.id`,
    phone: '081234567890',
    address: 'Jl. Cabe Raya, Pondok Cabe',
    bankName: 'BTN',
    bankAccountNo: '0012345678',
    bankAccountHolder: `PT Vendor Tes ${tag}`,
  };

  beforeAll(async () => {
    tokens.purchasing = await login('procurement@pmoutama.demo.id');
    tokens.akuntansi = await login('accounting@pmoutama.demo.id');
    tokens.staf = await login('staf.its@pmoutama.demo.id');
  });

  afterAll(async () => {
    await prisma.vendor.deleteMany({ where: { taxIdNpwp: npwp } });
    await prisma.chartOfAccount.deleteMany({ where: { code: { in: [coaCode, `${coaCode}1`] } } });
  });

  it('1. Purchasing menambah vendor, kodenya VND berurutan', async () => {
    const r = await request(app).post('/api/v1/procurement/vendors').set(as('purchasing')).send(vendor);
    expect(r.status).toBe(201);
    expect(r.body.data.code).toMatch(/^VND-\d{4}$/);
    expect(r.body.data.status).toBe('ACTIVE');
    expect(r.body.data.isPkp).toBe(true);
  });

  it('2. NPWP yang sama ditolak, field liar ditolak, staf tidak boleh menambah', async () => {
    expect((await request(app).post('/api/v1/procurement/vendors').set(as('purchasing')).send(vendor)).status).toBe(409);
    const liar = await request(app).post('/api/v1/procurement/vendors').set(as('purchasing')).send({ ...vendor, taxIdNpwp: `${npwp}9`, code: 'VND-9999' });
    expect(liar.status).toBe(400);
    expect((await request(app).post('/api/v1/procurement/vendors').set(as('staf')).send({ ...vendor, taxIdNpwp: `${npwp}8` })).status).toBe(403);
  });

  it('3. Akuntansi menambah akun beban dan akun anaknya', async () => {
    const r = await request(app).post('/api/v1/accounting/coa').set(as('akuntansi')).send({ code: coaCode, name: 'Beban Tes Master', type: 'EXPENSE', normalBalance: 'DEBIT' });
    expect(r.status).toBe(201);
    expect(r.body.data.parentCode).toBeNull();
    const anak = await request(app).post('/api/v1/accounting/coa').set(as('akuntansi')).send({ code: `${coaCode}1`, name: 'Beban Tes Anak', type: 'EXPENSE', normalBalance: 'DEBIT', parentCode: coaCode });
    expect(anak.status).toBe(201);
    const list = await request(app).get('/api/v1/accounting/coa').set(as('akuntansi'));
    expect(list.body.data.accounts.some((a: { code: string }) => a.code === coaCode)).toBe(true);
  });

  it('4. Kode dobel, kode bukan angka, induk tidak ada, dan tanpa izin ditolak', async () => {
    const base = { name: 'Beban Tes', type: 'EXPENSE', normalBalance: 'DEBIT' };
    expect((await request(app).post('/api/v1/accounting/coa').set(as('akuntansi')).send({ ...base, code: coaCode })).status).toBe(409);
    expect((await request(app).post('/api/v1/accounting/coa').set(as('akuntansi')).send({ ...base, code: '52-ABC' })).status).toBe(400);
    expect((await request(app).post('/api/v1/accounting/coa').set(as('akuntansi')).send({ ...base, code: `${coaCode}2`, parentCode: '111111111111111' })).status).toBe(400);
    expect((await request(app).post('/api/v1/accounting/coa').set(as('staf')).send({ ...base, code: `${coaCode}3` })).status).toBe(403);
    expect((await request(app).post('/api/v1/accounting/coa').set(as('purchasing')).send({ ...base, code: `${coaCode}3` })).status).toBe(403);
  });
});
