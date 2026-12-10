import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';
import { isUnitScoped, productionSecretProblems, rateLimit } from '../shared/guards.js';

/**
 * FIN-43 pengaman bersama: logout mencabut token, modul di luar Iterasi 1 dikunci per role,
 * kunci production wajib diisi, akun demo hanya tampil di mode demo, dan batas jumlah request.
 */
describe('FIN-43 pengaman bersama', () => {
  const tag = `K${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toLowerCase();
  const password = `Fin43!${tag}`;
  const email = (k: string) => `fin43.${k}.${tag}@test.local`;
  const token: Record<string, string> = {};
  const login = async (k: string) => (await request(app).post('/api/v1/auth/login').send({ email: email(k), password })).body.data.token as string;

  beforeAll(async () => {
    const unit = await prisma.businessUnit.findFirstOrThrow({ orderBy: { code: 'asc' } });
    const roles: [string, string, string | null][] = [
      ['staf', 'STAFF_UNIT', unit.id],
      ['fm', 'FINANCE_MANAGER', null],
      ['auditor', 'AUDITOR', null],
    ];
    for (const [k, roleCode, businessUnitId] of roles) {
      await prisma.role.upsert({ where: { code: roleCode }, update: {}, create: { code: roleCode, name: roleCode, description: 'Tes FIN-43', permissions: ['costrequest:view'] } });
      await prisma.user.create({ data: { email: email(k), fullName: `Tes ${k} FIN-43`, passwordHash: hashPassword(password), roleCode, businessUnitId, isDemoData: false } });
      token[k] = await login(k);
    }
  });

  afterAll(async () => {
    const users = await prisma.user.findMany({ where: { email: { endsWith: `.${tag}@test.local` } }, select: { id: true } });
    await prisma.revokedToken.deleteMany({ where: { userId: { in: users.map((u) => u.id) } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: users.map((u) => u.id) } } });
    await prisma.user.deleteMany({ where: { id: { in: users.map((u) => u.id) } } });
  });

  it('1. logout mencabut token: token lama ditolak 401, login baru tetap jalan', async () => {
    const t = await login('fm');
    const auth = { Authorization: `Bearer ${t}` };
    expect((await request(app).get('/api/v1/auth/me').set(auth)).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/logout').set(auth)).status).toBe(200);
    const after = await request(app).get('/api/v1/auth/me').set(auth);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('TOKEN_REVOKED');
    // Sesi lain milik user yang sama tidak ikut mati.
    expect((await request(app).get('/api/v1/auth/me').set({ Authorization: `Bearer ${token.fm}` })).status).toBe(200);
  });

  it('2. Aset, Penggajian, dan Petty Cash ditolak untuk Staf Unit', async () => {
    const staf = { Authorization: `Bearer ${token.staf}` };
    for (const path of ['/api/v1/assets', '/api/v1/hris/employees', '/api/v1/petty-cash/summary']) {
      const res = await request(app).get(path).set(staf);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code, path).toBe('FORBIDDEN_MODULE');
    }
  });

  it('3. Manager Keuangan boleh membuka, Auditor hanya membaca', async () => {
    expect((await request(app).get('/api/v1/assets').set({ Authorization: `Bearer ${token.fm}` })).status).toBe(200);
    const aud = { Authorization: `Bearer ${token.auditor}` };
    expect((await request(app).get('/api/v1/hris/employees').set(aud)).status).toBe(200);
    const write = await request(app).post('/api/v1/hris/payroll/calculate').set(aud).send({});
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe('AUDITOR_READ_ONLY');
  });

  it('4. daftar akun demo kosong kalau DEMO_MODE tidak dinyalakan', async () => {
    const prev = process.env.DEMO_MODE;
    delete process.env.DEMO_MODE;
    const res = await request(app).get('/api/v1/auth/demo-accounts');
    expect(res.body.data).toEqual([]);
    process.env.DEMO_MODE = 'true';
    const on = await request(app).get('/api/v1/auth/demo-accounts');
    expect(on.body.data.length).toBeGreaterThan(0);
    if (prev === undefined) delete process.env.DEMO_MODE;
    else process.env.DEMO_MODE = prev;
  });

  it('5. production menolak kunci kosong, pendek, nilai contoh, dan mode demo', () => {
    expect(productionSecretProblems({ NODE_ENV: 'development' })).toEqual([]);
    expect(productionSecretProblems({ NODE_ENV: 'production' })).toHaveLength(2);
    expect(productionSecretProblems({ NODE_ENV: 'production', JWT_SECRET: 'pendek', WEBHOOK_SHARED_SECRET: 'dev-only-webhook-hmac-secret-2026' })).toHaveLength(2);
    const strong = 'x'.repeat(40);
    expect(productionSecretProblems({ NODE_ENV: 'production', JWT_SECRET: strong, WEBHOOK_SHARED_SECRET: strong })).toEqual([]);
    expect(productionSecretProblems({ NODE_ENV: 'production', JWT_SECRET: strong, WEBHOOK_SHARED_SECRET: strong, DEMO_MODE: 'true' })).toHaveLength(1);
  });

  it('6. pembatas request menolak dengan 429 setelah batas', () => {
    const limiter = rateLimit({ name: 't', windowMs: 60_000, max: 2, key: () => 'k', message: 'batas' });
    const errs: unknown[] = [];
    const res = { setHeader: () => undefined } as never;
    for (let i = 0; i < 3; i++) limiter({} as never, res, (e?: unknown) => errs.push(e));
    expect(errs[0]).toBeUndefined();
    expect(errs[1]).toBeUndefined();
    expect((errs[2] as { statusCode: number }).statusCode).toBe(429);
  });

  it('7. Staf dan Manager Unit dibatasi ke unitnya, role pusat tidak', () => {
    const u = (roleCode: string, businessUnitId: string | null) => ({ roleCode, businessUnitId, permissions: [] }) as never;
    expect(isUnitScoped(u('STAFF_UNIT', 'a'))).toBe(true);
    expect(isUnitScoped(u('UNIT_MANAGER', 'a'))).toBe(true);
    expect(isUnitScoped(u('BENDAHARA', 'a'))).toBe(false);
    expect(isUnitScoped(u('GM_PMO', null))).toBe(false);
  });
});
