import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-43 Keamanan, bagian modul Pengeluaran.
 * Setiap endpoint Pengeluaran wajib menolak user yang sudah login tapi tidak punya izin (403),
 * dan menolak request tanpa login (401). Menyembunyikan menu tidak cukup.
 *
 * Daftar endpoint dibaca langsung dari router aplikasi, jadi endpoint baru otomatis ikut diperiksa.
 * Endpoint baru tanpa cek izin membuat tes ini, dan CI, gagal.
 */

/** Prefix modul Pengeluaran yang diperiksa. */
const PENGELUARAN_PREFIXES = ['/api/v1/budgets', '/api/v1/block-grants', '/api/v1/cost-requests', '/api/v1/expense-reports', '/api/v1/reconciliation'];

/**
 * Endpoint yang memang terbuka untuk semua user yang sudah login. Setiap pengecualian wajib punya alasan.
 * Kosongkan daftar ini kalau bisa.
 */
const OPEN_TO_ANY_USER: Record<string, string> = {};

type Layer = { route?: { path: string; methods: Record<string, boolean> }; name?: string; regexp?: RegExp; handle?: { stack?: Layer[] } };

function mountPath(layer: Layer) {
  const src = layer.regexp?.source ?? '';
  if (src === '^\\/?(?=\\/|$)' || src === '^\\/?$') return '';
  return src.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
}

function listRoutes(stack: Layer[], prefix = '', out: { method: string; path: string }[] = []) {
  for (const layer of stack) {
    if (layer.route) {
      for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: `${prefix}${layer.route.path}` });
    } else if (layer.name === 'router' && layer.handle?.stack) {
      listRoutes(layer.handle.stack, prefix + mountPath(layer), out);
    }
  }
  return out;
}

const routes = listRoutes((app as unknown as { _router: { stack: Layer[] } })._router.stack).filter((r) =>
  PENGELUARAN_PREFIXES.some((p) => r.path === p || r.path.startsWith(`${p}/`))
);
/** Isi parameter URL dengan nilai yang tidak ada. Cek izin harus menolak sebelum data dicari. */
const concrete = (path: string) => path.replace(/:[A-Za-z]+/g, 'tidak-ada');
const key = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

describe('FIN-43 Setiap endpoint Pengeluaran menolak user tanpa izin', () => {
  const tag = `Z${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin43!${tag}`;
  const roleCode = `TEST_TANPA_IZIN_${tag}`;
  const email = `fin43.tanpaizin.${tag.toLowerCase()}@test.local`;
  let token = '';

  beforeAll(async () => {
    await prisma.role.create({ data: { code: roleCode, name: roleCode, description: 'Role sementara tes FIN-43, tanpa izin apa pun', permissions: [] } });
    await prisma.user.create({ data: { email, fullName: 'Tes tanpa izin FIN-43', passwordHash: hashPassword(password), roleCode, isDemoData: false } });
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    token = res.body.data.token;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email } });
    await prisma.role.deleteMany({ where: { code: roleCode } });
  });

  it('daftar endpoint terbaca dari router', () => {
    expect(routes.length).toBeGreaterThan(40);
    for (const k of Object.keys(OPEN_TO_ANY_USER)) expect(routes.map(key)).toContain(k);
  });

  it('tanpa login: semua endpoint menjawab 401', async () => {
    const leaks: string[] = [];
    for (const r of routes) {
      const res = await (request(app) as any)[r.method.toLowerCase()](concrete(r.path)).send({});
      if (res.status !== 401) leaks.push(`${key(r)} -> ${res.status}`);
    }
    expect(leaks).toEqual([]);
  });

  it('login tanpa izin: semua endpoint menjawab 403', async () => {
    const leaks: string[] = [];
    for (const r of routes) {
      if (OPEN_TO_ANY_USER[key(r)]) continue;
      const res = await (request(app) as any)[r.method.toLowerCase()](concrete(r.path)).set('Authorization', `Bearer ${token}`).send({});
      if (res.status !== 403) leaks.push(`${key(r)} -> ${res.status}`);
    }
    expect(leaks).toEqual([]);
  });
});
