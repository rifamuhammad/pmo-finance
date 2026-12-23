import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-23 lanjutan (23 Des 2026): rekening koran diunggah dari baris block grant dan dikaitkan ke block grant itu.
 * Kandidat pencocokan hanya dari file yang terkait. File yang sama boleh dikaitkan ke block grant lain.
 * Kalau mutasi tidak memenuhi nominal, block grant tetap belum cocok dengan saran mengubah dana atau menambah mutasi.
 */
describe('FIN-23 Mutasi rekening per block grant', () => {
  const tag = `M${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Bgm!${tag}`;
  const fiscalYear = 2093;
  const roles = {
    bendahara: { code: `TEST_BGM_BEND_${tag}`, perms: ['blockgrant:view', 'blockgrant:create', 'blockgrant:reconcile', 'reconciliation:view', 'reconciliation:manage', 'bankstatement:import'] },
    // Boleh unggah mutasi tapi tidak boleh mencocokkan block grant.
    pengunggah: { code: `TEST_BGM_UPL_${tag}`, perms: ['reconciliation:view', 'reconciliation:manage', 'bankstatement:import', 'blockgrant:view'] },
  };
  const email = (k: string) => `bgm.${k}.${tag.toLowerCase()}@test.local`;
  const token: Record<string, string> = {};
  const as = (k: string) => ({ Authorization: `Bearer ${token[k]}` });
  let accountId = '';
  let otherAccountId = '';
  const bg: Record<string, string> = {};

  const row = (ref: string, date: string, amount: number, direction: 'CREDIT' | 'DEBIT' = 'CREDIT') => ({
    transactionDate: date,
    description: `Mutasi ${ref}`,
    referenceNo: `${tag}-${ref}`,
    direction,
    amount,
  });
  const fileJan = [row('TW1', '2093-01-08', 300_000_000), row('BUNGA', '2093-01-31', 1_250_000), row('BAYAR', '2093-01-15', 5_000_000, 'DEBIT')];
  const fileMar = [row('TW1B', '2093-03-02', 150_000_000)];
  const upload = (k: string, rows: object[], extra: Record<string, unknown> = {}, account = accountId) =>
    request(app)
      .post('/api/v1/reconciliation/import')
      .set(as(k))
      .send({ bankAccountId: account, periodLabel: 'Januari 2093', fileName: `koran-${tag}.xlsx`, rows, ...extra });
  const candidates = async (id: string) => {
    const res = await request(app).get(`/api/v1/block-grants/${id}/reconciliation/candidates`).set(as('bendahara'));
    expect(res.status).toBe(200);
    return res.body.data as { candidates: { id: string; referenceNo: string; amount: number }[]; mutasi: { imports: { importNumber: string }[]; uangMasukTersedia: number }; saran: string };
  };
  const createBg = async (stage: string, amount: string, account = accountId) => {
    const res = await request(app).post('/api/v1/block-grants').set(as('bendahara')).send({ fiscalYear, stage, receivedDate: '2093-01-08', amount, bankAccountId: account });
    expect(res.status).toBe(201);
    expect((await request(app).post(`/api/v1/block-grants/${res.body.data.id}/submit`).set(as('bendahara'))).status).toBe(200);
    return res.body.data.id as string;
  };

  beforeAll(async () => {
    for (const [k, r] of Object.entries(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes mutasi per block grant', permissions: r.perms } });
      await prisma.user.create({ data: { email: email(k), fullName: `Tes ${k} BGM`, passwordHash: hashPassword(password), roleCode: r.code, isDemoData: false } });
      const res = await request(app).post('/api/v1/auth/login').send({ email: email(k), password });
      expect(res.status).toBe(200);
      token[k] = res.body.data.token;
    }
    const unit = await prisma.businessUnit.findFirstOrThrow({ select: { id: true } });
    const mk = (s: string) =>
      prisma.bankAccount.create({ data: { domain: 'PENGELUARAN', code: `TST-${tag}-${s}`, bankName: `Bank Tes ${s}`, accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes', businessUnitId: unit.id } });
    accountId = (await mk('A')).id;
    otherAccountId = (await mk('B')).id;
    bg.tw1 = await createBg('Triwulan 1', '450000000.00');
    bg.tw2 = await createBg('Triwulan 2', '300000000.00');
  });

  afterAll(async () => {
    const grants = await prisma.blockGrant.findMany({ where: { fiscalYear }, select: { id: true } });
    const ids = grants.map((g) => g.id);
    await prisma.notification.deleteMany({ where: { entityType: 'BlockGrant', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    const imps = await prisma.bankStatementImport.findMany({ where: { bankAccountId: { in: [accountId, otherAccountId] } }, select: { id: true } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: imps.map((i) => i.id) } } });
    await prisma.bankStatementImport.deleteMany({ where: { id: { in: imps.map((i) => i.id) } } });
    await prisma.blockGrant.deleteMany({ where: { fiscalYear } });
    await prisma.bankAccount.deleteMany({ where: { code: { startsWith: `TST-${tag}` } } });
    const emails = Object.keys(roles).map(email);
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
    await prisma.$disconnect();
  });

  it('1. sebelum ada upload dari baris block grant, tidak ada kandidat mutasi', async () => {
    // Upload biasa dari menu Rekonsiliasi Bank tidak muncul sebagai kandidat block grant.
    const umum = await upload('bendahara', [row('UMUM', '2093-01-09', 450_000_000)]);
    expect(umum.status).toBe(201);
    expect(umum.body.data.blockGrant).toBeNull();
    const c = await candidates(bg.tw1);
    expect(c.candidates).toEqual([]);
    expect(c.mutasi.imports).toEqual([]);
    // Mutasi dari file yang tidak terkait ditolak meskipun nominalnya pas.
    const lineUmum = await prisma.bankStatementLine.findFirstOrThrow({ where: { referenceNo: `${tag}-UMUM` } });
    const res = await request(app).post(`/api/v1/block-grants/${bg.tw1}/reconcile`).set(as('bendahara')).send({ lineIds: [lineUmum.id] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('STATEMENT_NOT_LINKED');
  });

  it('2. upload dari baris block grant: izin, rekening, dan status dicek', async () => {
    expect((await upload('pengunggah', fileJan, { blockGrantId: bg.tw1 })).status).toBe(403);
    expect((await upload('bendahara', fileJan, { blockGrantId: bg.tw1 }, otherAccountId)).body.error.code).toBe('WRONG_BANK_ACCOUNT');
    expect((await upload('bendahara', fileJan, { blockGrantId: 'bukan-uuid' })).status).toBe(400);
    const pv = await request(app)
      .post('/api/v1/reconciliation/preview')
      .set(as('bendahara'))
      .send({ bankAccountId: accountId, periodLabel: 'Januari 2093', fileName: 'koran.xlsx', rows: fileJan, blockGrantId: bg.tw1 });
    expect(pv.status).toBe(200);
    expect(pv.body.data.blockGrant.id).toBe(bg.tw1);
  });

  it('3. kandidat hanya dari file yang diunggah untuk block grant itu', async () => {
    const res = await upload('bendahara', fileJan, { blockGrantId: bg.tw1 });
    expect(res.status).toBe(201);
    expect(res.body.data.linkedImports).toEqual([res.body.data.importNumber]);
    const c = await candidates(bg.tw1);
    expect(c.candidates.map((x) => x.referenceNo).sort()).toEqual([`${tag}-BUNGA`, `${tag}-TW1`]);
    expect(c.mutasi.imports.map((i) => i.importNumber)).toEqual([res.body.data.importNumber]);
    expect(c.mutasi.uangMasukTersedia).toBe(301_250_000);
    // Block grant lain belum punya file.
    expect((await candidates(bg.tw2)).candidates).toEqual([]);
  });

  it('4. file yang sama diunggah lagi untuk block grant lain: tidak ditolak duplikat, cukup dikaitkan', async () => {
    const res = await upload('bendahara', fileJan, { blockGrantId: bg.tw2 });
    expect(res.status).toBe(200);
    expect(res.body.data.importNumber).toBeNull();
    expect(res.body.data.linkedImports).toHaveLength(1);
    expect((await candidates(bg.tw2)).candidates.map((x) => x.referenceNo)).toContain(`${tag}-TW1`);
    // Diunggah ulang ke block grant yang sama: tidak dobel.
    const lagi = await upload('bendahara', fileJan, { blockGrantId: bg.tw1 });
    expect(lagi.status).toBe(200);
    expect(lagi.body.data.linkedImports).toEqual([]);
    expect(await prisma.blockGrantStatement.count({ where: { blockGrantId: bg.tw1 } })).toBe(1);
    // Tanpa block grant, file duplikat tetap ditolak seperti biasa.
    expect((await upload('bendahara', fileJan)).status).toBe(409);
  });

  it('5. dana kurang: tetap belum cocok, dengan saran ubah dana atau tambah mutasi', async () => {
    const tw1 = await prisma.bankStatementLine.findFirstOrThrow({ where: { referenceNo: `${tag}-TW1` } });
    const res = await request(app).post(`/api/v1/block-grants/${bg.tw1}/reconcile`).set(as('bendahara')).send({ lineIds: [tw1.id] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
    expect(res.body.error.message).toContain('kurang Rp 150.000.000');
    expect(res.body.error.message).toContain('Ubah dana block grant atau tambah mutasi rekening untuk memenuhi transaksi ini.');
    expect(res.body.error.details.selisih).toBe(-150_000_000);
    expect((await prisma.blockGrant.findUniqueOrThrow({ where: { id: bg.tw1 } })).status).toBe('MENUNGGU_REKONSILIASI');
    expect((await candidates(bg.tw1)).saran).toBe('Ubah dana block grant atau tambah mutasi rekening untuk memenuhi transaksi ini.');

    // Belum Sesuai: notifikasi pimpinan ikut membawa sarannya.
    const mm = await request(app).post(`/api/v1/block-grants/${bg.tw1}/mismatch`).set(as('bendahara')).send({ note: 'Dana masuk baru 300 juta dari 450 juta' });
    expect(mm.status).toBe(200);
    const notif = await prisma.notification.findFirstOrThrow({ where: { entityType: 'BlockGrant', entityId: bg.tw1, roleCode: 'GM_PMO' } });
    expect(notif.message).toContain('tambah mutasi rekening');

    const queue = await request(app).get(`/api/v1/block-grants/reconciliation/queue?bankAccountId=${accountId}`).set(as('bendahara'));
    const item = queue.body.data.find((r: { id: string }) => r.id === bg.tw1);
    expect(item.status).toBe('BELUM_SESUAI');
    expect(item.mutasi.uangMasukTersedia).toBe(301_250_000);
  });

  it('6. tambah mutasi rekening yang kurang, lalu cocok', async () => {
    const res = await upload('bendahara', fileMar, { blockGrantId: bg.tw1, periodLabel: 'Maret 2093' });
    expect(res.status).toBe(201);
    const lines = await prisma.bankStatementLine.findMany({ where: { referenceNo: { in: [`${tag}-TW1`, `${tag}-TW1B`] } } });
    const ok = await request(app).post(`/api/v1/block-grants/${bg.tw1}/reconcile`).set(as('bendahara')).send({ lineIds: lines.map((l) => l.id) });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('SESUAI');
    // Sudah cocok: tidak bisa diunggahi mutasi lagi, dan mutasinya tidak lagi jadi kandidat block grant lain.
    expect((await upload('bendahara', fileMar, { blockGrantId: bg.tw1 })).status).toBe(409);
    expect((await candidates(bg.tw2)).candidates.map((x) => x.referenceNo)).not.toContain(`${tag}-TW1`);
  });

  it('7. dana diubah sesuai yang masuk juga bisa', async () => {
    const id = await createBg('Triwulan 3', '400000000.00');
    const up = await upload('bendahara', [row('TW3', '2093-07-08', 380_000_000)], { blockGrantId: id, periodLabel: 'Juli 2093' });
    expect(up.status).toBe(201);
    const line = await prisma.bankStatementLine.findFirstOrThrow({ where: { referenceNo: `${tag}-TW3` } });
    expect((await request(app).post(`/api/v1/block-grants/${id}/reconcile`).set(as('bendahara')).send({ lineIds: [line.id] })).body.error.code).toBe('AMOUNT_MISMATCH');
    expect((await request(app).patch(`/api/v1/block-grants/${id}`).set(as('bendahara')).send({ amount: '380000000.00' })).status).toBe(200);
    expect((await request(app).post(`/api/v1/block-grants/${id}/reconcile`).set(as('bendahara')).send({ lineIds: [line.id] })).status).toBe(200);
  });
});
