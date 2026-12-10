import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-22 Block Grant: tes keamanan sesuai docs/iterasi-1/security.md bagian 13.
 *
 * Role BENDAHARA baru dibuat di FIN-37. Supaya tes ini tidak bergantung ke FIN-37,
 * tes membuat dua role sementara dengan permission yang sama seperti peta di security.md:
 *   - pengelola (meniru Bendahara): blockgrant:view, blockgrant:create
 *   - pembaca  (meniru GM PMO / Manager Keuangan): blockgrant:view
 * Role dan user sementara dihapus lagi setelah tes selesai.
 */
describe('FIN-22 Block Grant', () => {
  const tag = `T${Date.now().toString(36).toUpperCase()}`;
  const password = `Fin22!${tag}`;
  const editorRole = `TEST_BG_EDITOR_${tag}`;
  const viewerRole = `TEST_BG_VIEWER_${tag}`;
  const editorEmail = `fin22.editor.${tag.toLowerCase()}@test.local`;
  const viewerEmail = `fin22.viewer.${tag.toLowerCase()}@test.local`;
  const fiscalYear = 2090; // tahun khusus tes supaya tidak bercampur dengan data nyata

  let editorToken = '';
  let viewerToken = '';
  let outsiderToken = '';
  let bankAccountId = '';
  let blockGrantId = '';

  async function login(email: string, pwd: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: pwd });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  const validBody = () => ({
    fiscalYear,
    stage: 'Tahap 1',
    receivedDate: '2090-01-15',
    amount: '1500000000.00',
    bankAccountId,
    description: 'Dana block grant tes',
  });

  beforeAll(async () => {
    await prisma.role.createMany({
      data: [
        { code: editorRole, name: 'Tes Pengelola Block Grant', description: 'Role sementara tes FIN-22', permissions: ['blockgrant:view', 'blockgrant:create'] },
        { code: viewerRole, name: 'Tes Pembaca Block Grant', description: 'Role sementara tes FIN-22', permissions: ['blockgrant:view'] },
      ],
    });
    await prisma.user.createMany({
      data: [
        { email: editorEmail, fullName: 'Tes Bendahara FIN-22', passwordHash: hashPassword(password), roleCode: editorRole, isDemoData: false },
        { email: viewerEmail, fullName: 'Tes Pembaca FIN-22', passwordHash: hashPassword(password), roleCode: viewerRole, isDemoData: false },
      ],
    });

    const bank = await prisma.bankAccount.findFirst({ where: { isActive: true }, select: { id: true } });
    expect(bank, 'Butuh minimal satu rekening bank aktif dari seed').toBeTruthy();
    bankAccountId = bank!.id;

    editorToken = await login(editorEmail, password);
    viewerToken = await login(viewerEmail, password);
    // Role yang tidak ada di "Akun yang berwenang" FIN-22.
    outsiderToken = await login('procurement@pmoutama.demo.id', 'DemoErp!2026');
  });

  afterAll(async () => {
    const grants = await prisma.blockGrant.findMany({ where: { fiscalYear }, select: { id: true } });
    await prisma.auditLog.deleteMany({ where: { entityType: 'BlockGrant', entityId: { in: grants.map((g) => g.id) } } });
    await prisma.blockGrant.deleteMany({ where: { fiscalYear } });
    await prisma.auditLog.deleteMany({ where: { entityCode: { in: [editorEmail, viewerEmail] } } });
    await prisma.user.deleteMany({ where: { email: { in: [editorEmail, viewerEmail] } } });
    await prisma.role.deleteMany({ where: { code: { in: [editorRole, viewerRole] } } });
    await prisma.$disconnect();
  });

  it('1. tanpa login ditolak 401', async () => {
    const res = await request(app).get('/api/v1/block-grants');
    expect(res.status).toBe(401);
  });

  it('2. pengelola bisa input block grant, status Draft dan nomor otomatis', async () => {
    const res = await request(app).post('/api/v1/block-grants').set('Authorization', `Bearer ${editorToken}`).send(validBody());
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.code).toMatch(/^BG-2090-\d{3}$/);
    expect(res.body.data.amount).toBe(1500000000);
    expect(res.body.data.createdByName).toBe('Tes Bendahara FIN-22');
    blockGrantId = res.body.data.id;

    const second = await request(app).post('/api/v1/block-grants').set('Authorization', `Bearer ${editorToken}`).send({ ...validBody(), stage: 'Tahap 2' });
    expect(second.status).toBe(201);
    expect(second.body.data.code).not.toBe(res.body.data.code);
  });

  it('3. role di luar akun berwenang ditolak 403 untuk lihat dan input', async () => {
    const list = await request(app).get('/api/v1/block-grants').set('Authorization', `Bearer ${outsiderToken}`);
    expect(list.status).toBe(403);
    const create = await request(app).post('/api/v1/block-grants').set('Authorization', `Bearer ${outsiderToken}`).send(validBody());
    expect(create.status).toBe(403);
  });

  it('4. pembaca bisa melihat daftar dan detail, tapi tidak bisa input, ubah, atau ajukan', async () => {
    const list = await request(app).get(`/api/v1/block-grants?fiscalYear=${fiscalYear}`).set('Authorization', `Bearer ${viewerToken}`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThanOrEqual(2);
    expect(list.body.meta.summary.byYear[0].fiscalYear).toBe(fiscalYear);

    const detail = await request(app).get(`/api/v1/block-grants/${blockGrantId}`).set('Authorization', `Bearer ${viewerToken}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.history.length).toBeGreaterThanOrEqual(1);

    const create = await request(app).post('/api/v1/block-grants').set('Authorization', `Bearer ${viewerToken}`).send(validBody());
    expect(create.status).toBe(403);
    const patch = await request(app).patch(`/api/v1/block-grants/${blockGrantId}`).set('Authorization', `Bearer ${viewerToken}`).send({ stage: 'Ubah' });
    expect(patch.status).toBe(403);
    const submit = await request(app).post(`/api/v1/block-grants/${blockGrantId}/submit`).set('Authorization', `Bearer ${viewerToken}`);
    expect(submit.status).toBe(403);
  });

  it('5. input liar ditolak: field status, nominal negatif, nol, dan desimal lebih dari 2', async () => {
    const auth = { Authorization: `Bearer ${editorToken}` };
    const withStatus = await request(app).post('/api/v1/block-grants').set(auth).send({ ...validBody(), status: 'DISETUJUI' });
    expect(withStatus.status).toBe(400);
    const withCreator = await request(app).post('/api/v1/block-grants').set(auth).send({ ...validBody(), createdById: 'orang-lain' });
    expect(withCreator.status).toBe(400);
    for (const amount of ['-1000', '0', '100.123', 'abc']) {
      const res = await request(app).post('/api/v1/block-grants').set(auth).send({ ...validBody(), amount });
      expect(res.status, `nominal ${amount}`).toBe(400);
    }
    const badDate = await request(app).post('/api/v1/block-grants').set(auth).send({ ...validBody(), receivedDate: '2090-13-45' });
    expect(badDate.status).toBe(400);
    const badId = await request(app).get('/api/v1/block-grants/bukan-uuid').set(auth);
    expect(badId.status).toBe(400);
  });

  it('6. ubah data tercatat di audit log dengan data sebelum dan sesudah', async () => {
    const res = await request(app)
      .patch(`/api/v1/block-grants/${blockGrantId}`)
      .set('Authorization', `Bearer ${editorToken}`)
      .send({ amount: '1750000000.00', description: 'Revisi nominal' });
    expect(res.status).toBe(200);
    expect(res.body.data.amount).toBe(1750000000);

    const log = await prisma.auditLog.findFirst({
      where: { entityId: blockGrantId, action: 'BLOCK_GRANT_UPDATED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log).toBeTruthy();
    expect((log!.beforeData as any).amount).toBe('1500000000.00');
    expect((log!.afterData as any).amount).toBe('1750000000.00');
  });

  it('7. status: ajukan hanya dari Draft, dan tahun anggaran tidak bisa diubah', async () => {
    const auth = { Authorization: `Bearer ${editorToken}` };
    const yearChange = await request(app).patch(`/api/v1/block-grants/${blockGrantId}`).set(auth).send({ fiscalYear: 2091 });
    expect(yearChange.status).toBe(400);

    const submit = await request(app).post(`/api/v1/block-grants/${blockGrantId}/submit`).set(auth);
    expect(submit.status).toBe(200);
    expect(submit.body.data.status).toBe('MENUNGGU_REKONSILIASI');
    expect(submit.body.data.canSubmit).toBe(false);

    const again = await request(app).post(`/api/v1/block-grants/${blockGrantId}/submit`).set(auth);
    expect(again.status).toBe(409);

    // Usulan FIN-22: masih boleh diubah selama Menunggu Rekonsiliasi.
    const stillEditable = await request(app).patch(`/api/v1/block-grants/${blockGrantId}`).set(auth).send({ stage: 'Tahap 1 (revisi)' });
    expect(stillEditable.status).toBe(200);

    // Setelah rekonsiliasi dimulai (FIN-23), data terkunci. Disimulasikan langsung di database.
    await prisma.blockGrant.update({ where: { id: blockGrantId }, data: { status: 'SESUAI' } });
    const locked = await request(app).patch(`/api/v1/block-grants/${blockGrantId}`).set(auth).send({ stage: 'Coba ubah' });
    expect(locked.status).toBe(409);
  });

  it('rekening penerima harus rekening aktif yang terdaftar', async () => {
    const res = await request(app)
      .post('/api/v1/block-grants')
      .set('Authorization', `Bearer ${editorToken}`)
      .send({ ...validBody(), bankAccountId: '00000000-0000-4000-8000-000000000000' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BANK_ACCOUNT_INVALID');
  });
});
