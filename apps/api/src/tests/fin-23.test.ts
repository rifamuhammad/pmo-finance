import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-23 Rekonsiliasi Block Grant: tes keamanan dan alur sesuai docs/iterasi-1/security.md bagian 13.
 * Tes membuat rekening bank, batch mutasi, role, dan user sementara sendiri, lalu menghapusnya lagi.
 *   - bendahara: blockgrant:view, create, reconcile, reconciliation:view, reconciliation:manage
 *   - gm:        blockgrant:view, approve, reconciliation:view
 *   - rangkap:   reconcile dan approve sekaligus, untuk menguji pemisahan tugas
 */
describe('FIN-23 Rekonsiliasi Block Grant', () => {
  const tag = `T${Date.now().toString(36).toUpperCase()}`;
  const password = `Fin23!${tag}`;
  const fiscalYear = 2091;
  const roles = {
    bendahara: { code: `TEST_BGR_BENDAHARA_${tag}`, perms: ['blockgrant:view', 'blockgrant:create', 'blockgrant:reconcile', 'reconciliation:view', 'reconciliation:manage'] },
    gm: { code: `TEST_BGR_GM_${tag}`, perms: ['blockgrant:view', 'blockgrant:approve', 'reconciliation:view'] },
    rangkap: { code: `TEST_BGR_RANGKAP_${tag}`, perms: ['blockgrant:view', 'blockgrant:create', 'blockgrant:reconcile', 'blockgrant:approve'] },
  };
  const email = (k: string) => `fin23.${k}.${tag.toLowerCase()}@test.local`;

  const token: Record<string, string> = {};
  let outsiderToken = '';
  let bankAccountId = '';
  let otherBankAccountId = '';
  let importId = '';
  let finalizedImportId = '';
  const line: Record<string, string> = {};

  async function login(e: string, pwd: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email: e, password: pwd });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
  }
  const as = (k: string) => ({ Authorization: `Bearer ${k === 'outsider' ? outsiderToken : token[k]}` });

  /** Rekening koran tes dianggap diunggah dari baris block grant (BlockGrantStatement). */
  async function link(blockGrantId: string, imports: string[]) {
    await prisma.blockGrantStatement.createMany({ data: imports.map((importId) => ({ blockGrantId, importId, linkedById: 'test', linkedByName: 'Tes' })) });
  }

  async function createBlockGrant(k: string, amount: string, stage: string, account = bankAccountId, imports?: string[]) {
    const res = await request(app)
      .post('/api/v1/block-grants')
      .set(as(k))
      .send({ fiscalYear, stage, receivedDate: '2091-02-10', amount, bankAccountId: account });
    expect(res.status).toBe(201);
    const submit = await request(app).post(`/api/v1/block-grants/${res.body.data.id}/submit`).set(as(k));
    expect(submit.status).toBe(200);
    await link(res.body.data.id, imports ?? (account === bankAccountId ? [importId, finalizedImportId] : []));
    return res.body.data.id as string;
  }

  async function addLine(key: string, impId: string, account: string, direction: 'CREDIT' | 'DEBIT', amount: string, date: string) {
    const l = await prisma.bankStatementLine.create({
      data: {
        importId: impId,
        bankAccountId: account,
        transactionDate: new Date(`${date}T00:00:00.000Z`),
        description: `Mutasi tes ${key}`,
        referenceNo: `REF-${tag}-${key}`,
        direction,
        amount: new Prisma.Decimal(amount),
        fingerprint: `fin23-${tag}-${key}`,
      },
    });
    line[key] = l.id;
  }

  beforeAll(async () => {
    for (const r of Object.values(roles)) {
      await prisma.role.create({ data: { code: r.code, name: r.code, description: 'Role sementara tes FIN-23', permissions: r.perms } });
    }
    for (const [k, r] of Object.entries(roles)) {
      await prisma.user.create({
        data: { email: email(k), fullName: `Tes ${k} FIN-23`, passwordHash: hashPassword(password), roleCode: r.code, isDemoData: false },
      });
      token[k] = await login(email(k), password);
    }
    outsiderToken = await login('procurement@pmoutama.demo.id', 'DemoErp!2026');

    const unit = await prisma.businessUnit.findFirstOrThrow({ select: { id: true } });
    const mk = (suffix: string) =>
      prisma.bankAccount.create({
        data: {
          domain: 'PENGELUARAN',
          code: `TST-${tag}-${suffix}`,
          bankName: `Bank Tes ${suffix}`,
          accountNumberMasked: '000-****-0000',
          accountHolder: 'PMO Tes FIN-23',
          businessUnitId: unit.id,
        },
      });
    bankAccountId = (await mk('A')).id;
    otherBankAccountId = (await mk('B')).id;

    const mkImport = (suffix: string, status: string) =>
      prisma.bankStatementImport.create({
        data: {
          importNumber: `IMP-${tag}-${suffix}`,
          bankAccountId,
          periodLabel: 'Februari 2091',
          fileName: 'tes.xlsx',
          totalLines: 0,
          status,
          importedById: 'test',
          importedByName: 'Tes',
        },
      });
    importId = (await mkImport('1', 'RECONCILING')).id;
    finalizedImportId = (await mkImport('2', 'FINALIZED')).id;

    await addLine('pas', importId, bankAccountId, 'CREDIT', '1000000000.00', '2091-02-11');
    await addLine('jauh', importId, bankAccountId, 'CREDIT', '1000000000.00', '2091-06-30');
    await addLine('sebagian1', importId, bankAccountId, 'CREDIT', '300000000.00', '2091-02-12');
    await addLine('sebagian2', importId, bankAccountId, 'CREDIT', '200000000.00', '2091-02-13');
    await addLine('keluar', importId, bankAccountId, 'DEBIT', '1000000000.00', '2091-02-11');
    await addLine('final', finalizedImportId, bankAccountId, 'CREDIT', '1000000000.00', '2091-02-11');
    const otherImport = await prisma.bankStatementImport.create({
      data: { importNumber: `IMP-${tag}-3`, bankAccountId: otherBankAccountId, periodLabel: 'Februari 2091', fileName: 'tes.xlsx', totalLines: 0, importedById: 'test', importedByName: 'Tes' },
    });
    await addLine('rekeninglain', otherImport.id, otherBankAccountId, 'CREDIT', '1000000000.00', '2091-02-11');
  });

  afterAll(async () => {
    const grants = await prisma.blockGrant.findMany({ where: { fiscalYear }, select: { id: true } });
    const ids = grants.map((g) => g.id);
    await prisma.notification.deleteMany({ where: { entityType: 'BlockGrant', entityId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: ids } }, { entityId: { in: Object.values(line) } }] } });
    await prisma.bankStatementImport.deleteMany({ where: { importNumber: { startsWith: `IMP-${tag}` } } });
    await prisma.blockGrant.deleteMany({ where: { fiscalYear } });
    await prisma.bankAccount.deleteMany({ where: { code: { startsWith: `TST-${tag}` } } });
    const emails = Object.keys(roles).map(email);
    await prisma.auditLog.deleteMany({ where: { entityCode: { in: emails } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.role.deleteMany({ where: { code: { in: Object.values(roles).map((r) => r.code) } } });
    await prisma.$disconnect();
  });

  let bgId = '';

  it('1. tanpa login ditolak 401', async () => {
    const res = await request(app).get('/api/v1/block-grants/reconciliation/queue');
    expect(res.status).toBe(401);
  });

  it('2. block grant yang diajukan masuk antrean rekonsiliasi, dengan saran otomatis', async () => {
    bgId = await createBlockGrant('bendahara', '1000000000.00', 'Tahap 1');
    const queue = await request(app).get(`/api/v1/block-grants/reconciliation/queue?bankAccountId=${bankAccountId}`).set(as('gm'));
    expect(queue.status).toBe(200);
    expect(queue.body.data.map((r: any) => r.id)).toContain(bgId);
    expect((await request(app).get('/api/v1/block-grants/reconciliation/queue?scope=semua').set(as('gm'))).status).toBe(400);

    const cand = await request(app).get(`/api/v1/block-grants/${bgId}/reconciliation/candidates`).set(as('bendahara'));
    expect(cand.status).toBe(200);
    const ids = cand.body.data.candidates.map((c: any) => c.id);
    expect(ids[0]).toBe(line.pas); // nominal sama dan tanggal paling dekat
    expect(cand.body.data.candidates[0].suggested).toBe(true);
    expect(cand.body.data.candidates.find((c: any) => c.id === line.jauh).suggested).toBe(false); // lebih dari 45 hari
    expect(ids).not.toContain(line.keluar); // uang keluar
    expect(ids).not.toContain(line.final); // batch sudah difinalisasi
    expect(ids).not.toContain(line.rekeninglain); // rekening lain
  });

  it('3. role tanpa izin ditolak 403', async () => {
    expect((await request(app).get('/api/v1/block-grants/reconciliation/queue').set(as('outsider'))).status).toBe(403);
    expect((await request(app).post(`/api/v1/block-grants/${bgId}/reconcile`).set(as('gm')).send({ lineIds: [line.pas] })).status).toBe(403);
    expect((await request(app).post(`/api/v1/block-grants/${bgId}/approve`).set(as('bendahara'))).status).toBe(403);
    expect((await request(app).get(`/api/v1/block-grants/${bgId}/reconciliation/candidates`).set(as('gm'))).status).toBe(403);
  });

  it('4. input liar dan mutasi yang tidak sah ditolak', async () => {
    const auth = as('bendahara');
    const url = `/api/v1/block-grants/${bgId}/reconcile`;
    expect((await request(app).post(url).set(auth).send({ lineIds: [] })).status).toBe(400);
    expect((await request(app).post(url).set(auth).send({ lineIds: [line.pas], status: 'DISETUJUI' })).status).toBe(400);
    expect((await request(app).post(url).set(auth).send({ lineIds: [line.pas, line.pas] })).status).toBe(400);
    expect((await request(app).post(url).set(auth).send({ lineIds: [line.keluar] })).body.error.code).toBe('NOT_INCOMING');
    expect((await request(app).post(url).set(auth).send({ lineIds: [line.rekeninglain] })).body.error.code).toBe('WRONG_BANK_ACCOUNT');
    expect((await request(app).post(url).set(auth).send({ lineIds: [line.final] })).status).toBe(409);
    const mismatch = await request(app).post(url).set(auth).send({ lineIds: [line.sebagian1] });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe('AMOUNT_MISMATCH');
    // Tidak cocok: tetap belum cocok, dengan saran mengubah dana atau menambah mutasi.
    expect(mismatch.body.error.message).toContain('kurang Rp 700.000.000');
    expect(mismatch.body.error.message).toContain('Ubah dana block grant atau tambah mutasi rekening untuk memenuhi transaksi ini.');
  });

  it('5. ajukan ke GM sebelum Sesuai ditolak, lalu cocokkan dengan nominal sama menjadi Sesuai', async () => {
    expect((await request(app).post(`/api/v1/block-grants/${bgId}/request-approval`).set(as('bendahara'))).status).toBe(409);

    const res = await request(app).post(`/api/v1/block-grants/${bgId}/reconcile`).set(as('bendahara')).send({ lineIds: [line.pas] });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('SESUAI');
    expect(res.body.data.matchedLines.map((l: any) => l.id)).toEqual([line.pas]);

    const l = await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: line.pas } });
    expect(l.matchStatus).toBe('MATCHED');
    expect(l.matchedEntityType).toBe('BlockGrant');
    const imp = await prisma.bankStatementImport.findUniqueOrThrow({ where: { id: importId } });
    expect(imp.matchedCount).toBe(1);

    // Data yang sudah Sesuai tidak bisa diubah.
    expect((await request(app).patch(`/api/v1/block-grants/${bgId}`).set(as('bendahara')).send({ stage: 'Ubah' })).status).toBe(409);
  });

  it('6. satu mutasi tidak bisa dipakai dua kali, dan tidak bisa diubah dari tombol Cocokkan biasa', async () => {
    const other = await createBlockGrant('bendahara', '1000000000.00', 'Tahap 1B');
    const reuse = await request(app).post(`/api/v1/block-grants/${other}/reconcile`).set(as('bendahara')).send({ lineIds: [line.pas] });
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.code).toBe('LINE_ALREADY_MATCHED');

    const generic = await request(app)
      .post(`/api/v1/reconciliation/lines/${line.pas}/match`)
      .set(as('bendahara'))
      .send({ matchStatus: 'UNMATCHED' });
    expect(generic.status).toBe(409);
    expect(generic.body.error.code).toBe('MANAGED_BY_BLOCK_GRANT');
  });

  it('7. batalkan pencocokan saat Sesuai melepas mutasi, lalu cocokkan ulang dengan dua mutasi', async () => {
    const undo = await request(app).post(`/api/v1/block-grants/${bgId}/unreconcile`).set(as('bendahara'));
    expect(undo.status).toBe(200);
    expect(undo.body.data.status).toBe('MENUNGGU_REKONSILIASI');
    expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: line.pas } })).matchStatus).toBe('UNMATCHED');

    const again = await request(app).post(`/api/v1/block-grants/${bgId}/reconcile`).set(as('bendahara')).send({ lineIds: [line.pas] });
    expect(again.status).toBe(200);
  });

  it('8. Belum Sesuai: catatan wajib, data boleh diperbaiki, lalu bisa dicocokkan dengan beberapa mutasi', async () => {
    const bg2 = await createBlockGrant('bendahara', '600000000.00', 'Tahap 2');
    const url = `/api/v1/block-grants/${bg2}/mismatch`;
    expect((await request(app).post(url).set(as('bendahara')).send({ note: 'ok' })).status).toBe(400);
    const res = await request(app).post(url).set(as('bendahara')).send({ note: 'Baru masuk Rp 500 juta, menunggu konfirmasi PUSLAKEU' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('BELUM_SESUAI');
    expect(res.body.data.mismatchNote).toContain('PUSLAKEU');

    // GM PMO dan Manager Keuangan diberi tahu. Ditandai ulang tidak menumpuk peringatan.
    const again = await request(app).post(url).set(as('bendahara')).send({ note: 'Sudah kirim surat ke PUSLAKEU, menunggu jawaban' });
    expect(again.status).toBe(200);
    const alerts = await prisma.notification.findMany({ where: { entityType: 'BlockGrant', entityId: bg2, category: 'COMPLIANCE_ALERT' } });
    const unread = alerts.filter((n) => !n.isRead);
    expect(unread.map((n) => n.roleCode).sort()).toEqual(['FINANCE_MANAGER', 'GM_PMO']);
    expect(unread.every((n) => n.message.includes('menunggu jawaban'))).toBe(true);
    expect(unread.every((n) => n.targetUrl === '/pengeluaran/block-grant')).toBe(true);

    // Muncul di daftar notifikasi pimpinan sebagai Pengeluaran yang perlu ditinjau.
    const adminToken = await login('admin@pmoutama.demo.id', 'DemoErp!2026');
    const list = await request(app).get('/api/v1/reports/notifications').set({ Authorization: `Bearer ${adminToken}` });
    const card = list.body.data.find((n: any) => n.entityId === bg2 && n.roleCode === 'GM_PMO');
    expect(card.workspace).toBe('PENGELUARAN');
    expect(card.needsAction).toBe(true);

    // PUSLAKEU mengonfirmasi nominal yang benar 500 juta, Bendahara memperbaiki data.
    const fix = await request(app).patch(`/api/v1/block-grants/${bg2}`).set(as('bendahara')).send({ amount: '500000000.00' });
    expect(fix.status).toBe(200);

    const ok = await request(app).post(`/api/v1/block-grants/${bg2}/reconcile`).set(as('bendahara')).send({ lineIds: [line.sebagian1, line.sebagian2] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('SESUAI');
    expect(ok.body.data.mismatchNote).toBeNull();
    // Setelah cocok, peringatan Belum Sesuai otomatis selesai.
    const open = await prisma.notification.count({ where: { entityType: 'BlockGrant', entityId: bg2, category: 'COMPLIANCE_ALERT', isRead: false } });
    expect(open).toBe(0);
  });

  it('9. ajukan ke GM PMO mengirim notifikasi, GM mengembalikan dengan catatan dan mutasi dilepas', async () => {
    const reqApproval = await request(app).post(`/api/v1/block-grants/${bgId}/request-approval`).set(as('bendahara'));
    expect(reqApproval.status).toBe(200);
    expect(reqApproval.body.data.status).toBe('MENUNGGU_APPROVAL_GM');
    const notif = await prisma.notification.findFirst({ where: { entityId: bgId, roleCode: 'GM_PMO', category: 'APPROVAL_REQUIRED' } });
    expect(notif).toBeTruthy();
    // Istilah untuk GM PMO: Konfirmasi, bukan Persetujuan (FIN-46).
    const adminToken = await login('admin@pmoutama.demo.id', 'DemoErp!2026');
    const list = await request(app).get('/api/v1/reports/notifications').set({ Authorization: `Bearer ${adminToken}` });
    const card = list.body.data.find((n: any) => n.entityId === bgId && n.roleCode === 'GM_PMO');
    expect(card.badgeLabel).toBe('Perlu Konfirmasi');
    expect(card.title).toContain('Konfirmasi block grant');

    expect((await request(app).post(`/api/v1/block-grants/${bgId}/return`).set(as('gm')).send({ note: '' })).status).toBe(400);
    const ret = await request(app).post(`/api/v1/block-grants/${bgId}/return`).set(as('gm')).send({ note: 'Lampirkan bukti transfer dari UT dulu' });
    expect(ret.status).toBe(200);
    expect(ret.body.data.status).toBe('MENUNGGU_REKONSILIASI');
    expect(ret.body.data.returnNote).toContain('bukti transfer');
    expect(ret.body.data.matchedLines).toEqual([]);
    expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: line.pas } })).matchStatus).toBe('UNMATCHED');
  });

  it('10. GM PMO menyetujui, status Disetujui dan data terkunci', async () => {
    expect((await request(app).post(`/api/v1/block-grants/${bgId}/reconcile`).set(as('bendahara')).send({ lineIds: [line.pas] })).status).toBe(200);
    expect((await request(app).post(`/api/v1/block-grants/${bgId}/request-approval`).set(as('bendahara'))).status).toBe(200);

    const approve = await request(app).post(`/api/v1/block-grants/${bgId}/approve`).set(as('gm'));
    expect(approve.status).toBe(200);
    expect(approve.body.data.status).toBe('DISETUJUI');
    expect(approve.body.data.approvedByName).toBe('Tes gm FIN-23');
    const mine = await request(app).get('/api/v1/reports/notifications').set(as('bendahara'));
    const done = mine.body.data.find((n: any) => n.entityId === bgId && n.category === 'APPROVAL_APPROVED');
    expect(done.badgeLabel).toBe('Dikonfirmasi');
    expect(done.title).toContain('dikonfirmasi');

    expect((await request(app).post(`/api/v1/block-grants/${bgId}/approve`).set(as('gm'))).status).toBe(409);
    expect((await request(app).post(`/api/v1/block-grants/${bgId}/unreconcile`).set(as('bendahara'))).status).toBe(409);
    expect((await request(app).patch(`/api/v1/block-grants/${bgId}`).set(as('bendahara')).send({ stage: 'Ubah' })).status).toBe(409);

    const queue = await request(app).get(`/api/v1/block-grants/reconciliation/queue?bankAccountId=${bankAccountId}`).set(as('gm'));
    expect(queue.body.data.map((r: any) => r.id)).not.toContain(bgId);
    const all = await request(app).get(`/api/v1/block-grants/reconciliation/queue?bankAccountId=${bankAccountId}&scope=all`).set(as('gm'));
    expect(all.body.data.find((r: any) => r.id === bgId)?.status).toBe('DISETUJUI');
  });

  it('11. pemisahan tugas: yang merekonsiliasi tidak boleh menyetujui sendiri', async () => {
    const res = await request(app)
      .post('/api/v1/block-grants')
      .set(as('rangkap'))
      .send({ fiscalYear, stage: 'Tahap SoD', receivedDate: '2091-02-10', amount: '1000000000.00', bankAccountId });
    const id = res.body.data.id;
    await request(app).post(`/api/v1/block-grants/${id}/submit`).set(as('rangkap'));
    await link(id, [importId]);
    expect((await request(app).post(`/api/v1/block-grants/${id}/reconcile`).set(as('rangkap')).send({ lineIds: [line.jauh] })).status).toBe(200);
    expect((await request(app).post(`/api/v1/block-grants/${id}/request-approval`).set(as('rangkap'))).status).toBe(200);

    const self = await request(app).post(`/api/v1/block-grants/${id}/approve`).set(as('rangkap'));
    expect(self.status).toBe(403);
    expect(self.body.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    expect(self.body.error.message).toContain('konfirmasinya harus dilakukan GM PMO dengan akun lain');
    const selfReturn = await request(app).post(`/api/v1/block-grants/${id}/return`).set(as('rangkap')).send({ note: 'Kembalikan sendiri' });
    expect(selfReturn.status).toBe(403);
  });

  it('12. setiap aksi tercatat di audit log', async () => {
    const actions = (await prisma.auditLog.findMany({ where: { entityId: bgId }, select: { action: true } })).map((a) => a.action);
    for (const a of ['BLOCK_GRANT_RECONCILED', 'BLOCK_GRANT_UNRECONCILED', 'BLOCK_GRANT_APPROVAL_REQUESTED', 'BLOCK_GRANT_RETURNED', 'BLOCK_GRANT_APPROVED']) {
      expect(actions, a).toContain(a);
    }
  });

  it('13. rekonsiliasi bulanan: dana block grant ditandai menunggu, dan bulan tidak bisa dikunci sebelum dicocokkan', async () => {
    const unit = await prisma.businessUnit.findFirstOrThrow({ select: { id: true } });
    const accC = await prisma.bankAccount.create({
      data: { domain: 'PENGELUARAN', code: `TST-${tag}-C`, bankName: 'Bank Tes C', accountNumberMasked: '000-****-0000', accountHolder: 'PMO Tes FIN-23', businessUnitId: unit.id },
    });
    const impC = await prisma.bankStatementImport.create({
      data: { importNumber: `IMP-${tag}-C`, bankAccountId: accC.id, periodLabel: 'Maret 2091', fileName: 'tes.xlsx', totalLines: 0, importedById: 'test', importedByName: 'Tes' },
    });
    await addLine('c-dana', impC.id, accC.id, 'CREDIT', '500000000.00', '2091-03-05');
    await addLine('c-bayar', impC.id, accC.id, 'DEBIT', '25000.00', '2091-03-06');
    // Uang masuk lain (misalnya bunga) dengan nominal berbeda bukan dana block grant: tidak ditandai sebagai block grant,
    // tapi tetap harus dicatat (Catatan Khusus) sebelum bulan dikunci.
    await addLine('c-bunga', impC.id, accC.id, 'CREDIT', '1875000.00', '2091-03-07');
    const id = await createBlockGrant('bendahara', '500000000.00', 'Triwulan tes C', accC.id, [impC.id]);
    const code = (await prisma.blockGrant.findUniqueOrThrow({ where: { id }, select: { code: true } })).code;

    const linesOf = async () => {
      const res = await request(app).get('/api/v1/reconciliation/imports').set(as('bendahara'));
      expect(res.status).toBe(200);
      const imp = res.body.data.find((i: { id: string }) => i.id === impC.id);
      return Object.fromEntries(imp.lines.map((l: { id: string; awaitingBlockGrant: string[] }) => [l.id, l.awaitingBlockGrant]));
    };
    let flags = await linesOf();
    expect(flags[line['c-dana']]).toEqual([code]);
    expect(flags[line['c-bayar']]).toEqual([]);
    expect(flags[line['c-bunga']]).toEqual([]);

    const blocked = await request(app).post(`/api/v1/reconciliation/imports/${impC.id}/finalize`).set(as('bendahara'));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('BLOCK_GRANT_NOT_MATCHED');
    expect(blocked.body.error.message).toContain(code);

    const rec = await request(app).post(`/api/v1/block-grants/${id}/reconcile`).set(as('bendahara')).send({ lineIds: [line['c-dana']] });
    expect(rec.status).toBe(200);
    flags = await linesOf();
    expect(flags[line['c-dana']]).toEqual([]);

    // Rekening Pengeluaran: mutasi lain yang belum cocok tetap menahan kunci bulan.
    const stillOpen = await request(app).post(`/api/v1/reconciliation/imports/${impC.id}/finalize`).set(as('bendahara'));
    expect(stillOpen.status).toBe(409);
    expect(stillOpen.body.error.code).toBe('LINES_NOT_RECONCILED');
    for (const k of ['c-bayar', 'c-bunga']) {
      const m = await request(app)
        .post(`/api/v1/reconciliation/lines/${line[k]}/match`)
        .set(as('bendahara'))
        .send({ matchStatus: 'EXCEPTION', exceptionNote: k === 'c-bunga' ? 'Bunga jasa giro (tes)' : 'Biaya bank (tes)' });
      expect(m.status).toBe(200);
    }

    const ok = await request(app).post(`/api/v1/reconciliation/imports/${impC.id}/finalize`).set(as('bendahara'));
    expect(ok.status).toBe(200);

    await prisma.notification.deleteMany({ where: { entityType: 'BankStatementImport', entityId: impC.id } });
    await prisma.auditLog.deleteMany({ where: { entityId: impC.id } });
  });
  it('memposting jurnal per mutasi secara atomik jika aturan Block Grant dikonfigurasi', async () => {
    const createdPeriods: string[] = [];
    const id = await createBlockGrant('bendahara', '500000000.00', 'Tahap jurnal');
    const journalCredit = '320101010100'; // Akun fixture, bukan keputusan COA operasional.
    try {
      await prisma.bankAccount.update({ where: { id: bankAccountId }, data: { glAccountCode: '110102010300' } });
      await addLine('januari-jurnal', importId, bankAccountId, 'CREDIT', '200000000.00', '2096-01-31');
      await addLine('februari-jurnal', importId, bankAccountId, 'CREDIT', '300000000.00', '2096-02-01');
      expect((await request(app).post(`/api/v1/block-grants/${id}/reconcile`).set(as('bendahara'))
        .send({ lineIds: [line['januari-jurnal'], line['februari-jurnal']] })).status).toBe(200);
      expect((await request(app).post(`/api/v1/block-grants/${id}/request-approval`).set(as('bendahara'))).status).toBe(200);

      for (const month of ['01', '02']) {
        const closed = month === '02';
        const period = await prisma.fiscalPeriod.create({ data: {
          code: 'FP-2096-' + month,
          name: 'Periode tes jurnal Block Grant ' + month,
          startDate: new Date(`2096-${month}-01`),
          endDate: new Date(`2096-${month}-${closed ? '29' : '31'}T23:59:59Z`),
          status: closed ? 'CLOSED' : 'OPEN',
          isClosed: closed,
        } });
        createdPeriods.push(period.id);
      }
      vi.stubEnv('BLOCK_GRANT_JOURNAL_CREDIT_COA', journalCredit);
      vi.stubEnv('BLOCK_GRANT_JOURNAL_DATE_BASIS', 'STATEMENT_DATE');
      const approve = () => request(app).post(`/api/v1/block-grants/${id}/approve`).set(as('gm'));
      const blocked = await approve();
      expect(blocked.body.error.code).toBe('FISCAL_PERIOD_CLOSED');
      expect((await prisma.blockGrant.findUniqueOrThrow({ where: { id } })).status).toBe('MENUNGGU_APPROVAL_GM');
      expect(await prisma.journalEntry.count({ where: { sourceId: id } })).toBe(0);

      await prisma.fiscalPeriod.update({ where: { id: createdPeriods[1] }, data: { status: 'OPEN', isClosed: false } });
      expect((await approve()).status).toBe(200);
      expect((await approve()).status).toBe(409);
      const posted = await prisma.journalEntry.findMany({ where: { sourceId: id, sourceType: 'BLOCK_GRANT_RECEIPT' }, include: { lines: true }, orderBy: { entryDate: 'asc' } });
      expect(posted.map((journal) => journal.fiscalPeriodId)).toEqual(createdPeriods);
      expect(posted.map((journal) => journal.totalDebit.toFixed(2))).toEqual(['200000000.00', '300000000.00']);
      for (const journal of posted) {
        expect(journal.lines.find((item) => item.accountCode === journalCredit)?.credit.toFixed(2)).toBe(journal.totalDebit.toFixed(2));
        expect(journal.lines.find((item) => item.accountCode === '110102010300')?.debit.toFixed(2)).toBe(journal.totalDebit.toFixed(2));
      }
    } finally {
      vi.unstubAllEnvs();
      await prisma.journalEntry.deleteMany({ where: { sourceId: id, sourceType: 'BLOCK_GRANT_RECEIPT' } });
      await prisma.fiscalPeriod.deleteMany({ where: { id: { in: createdPeriods } } });
    }
  });

});
