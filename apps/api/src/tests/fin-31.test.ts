import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { makeRekonsiliasiCocok, cleanupRekonsiliasiCocok } from './support/rekonsiliasi-cocok.js';

/**
 * FIN-31 Pemeriksaan Rekening dan Rekap Pembayaran.
 * Butuh database yang sudah di-seed dengan prisma/seed.ts. Tes keamanan mengikuti security.md bagian 13.
 */
describe('FIN-31 Pemeriksaan Rekening dan Rekap Pembayaran', () => {
  const PASSWORD = 'DemoErp!2026';
  const DAILY = '/api/v1/revenue/daily-revenues';
  const RECAP = '/api/v1/revenue/recap/daily-sources';
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  // Tanggal lampau yang tetap, supaya tidak bergantung pada jam saat tes berjalan.
  const DAY = '2026-11-03';

  const tokens: Record<string, string> = {};
  let unitTciId = '';
  const createdIds: string[] = [];
  const auth = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  async function createDraft(lines: Array<{ source: string; amount: string }>) {
    const res = await request(app)
      .post(DAILY)
      .set(auth('staff'))
      .send({
        revenueType: 'EKSTERNAL',
        paymentDate: DAY,
        payerName: 'Peserta Uji Rekap',
        activityTitle: 'Pendapatan harian uji rekap',
        rincianLabel: 'Pelatihan',
        lines,
      });
    expect(res.status).toBe(201);
    createdIds.push(res.body.data.id);
    return res.body.data.id as string;
  }

  async function submit(id: string, sources: string[]) {
    for (const s of sources) {
      const up = await request(app).post(`${DAILY}/${id}/lines/${s}/proof`).set(auth('staff')).send({ dataUrl: PNG, fileName: `${s}.png` });
      expect(up.status).toBe(201);
    }
    await linkTestInvoice(tokens.staff, id);
    const res = await request(app).post(`${DAILY}/${id}/submit`).set(auth('staff')).send({});
    expect(res.status).toBe(200);
  }

  const recap = (query: Record<string, string>, role = 'bendahara') =>
    request(app).get(RECAP).query(query).set(auth(role));

  beforeAll(async () => {
    tokens.staff = await loginAs('staf.tci@pmoutama.demo.id');
    tokens.unitManager = await loginAs('unit.manager@pmoutama.demo.id');
    tokens.bendahara = await loginAs('bendahara@pmoutama.demo.id');
    tokens.finance = await loginAs('finance@pmoutama.demo.id');
    tokens.gm = await loginAs('gm@pmoutama.demo.id');
    tokens.accounting = await loginAs('accounting@pmoutama.demo.id');
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
  });

  afterAll(cleanupRekonsiliasiCocok);

  afterAll(cleanupTestInvoices);

  afterAll(async () => {
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: createdIds } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: lines.map((l) => l.id) } } });
    await prisma.payment.deleteMany({ where: { id: { in: createdIds } } });
  });

  describe('Akses rekap', () => {
    it('tanpa login ditolak 401', async () => {
      expect((await request(app).get(RECAP).query({ from: DAY, to: DAY })).status).toBe(401);
    });

    it('hanya Bendahara yang bisa melihat rekap dan export', async () => {
      for (const role of ['staff', 'unitManager', 'finance', 'gm', 'accounting']) {
        expect((await recap({ from: DAY, to: DAY }, role)).status).toBe(403);
      }
      expect((await recap({ from: DAY, to: DAY })).status).toBe(200);
      const xlsx = await request(app).get(`${RECAP}/export.xlsx`).query({ from: DAY, to: DAY }).set(auth('staff'));
      expect(xlsx.status).toBe(403);
    });

    it('query tidak valid ditolak 400', async () => {
      expect((await recap({ from: '2026-13-01', to: DAY })).status).toBe(400);
      expect((await recap({ from: DAY, to: '2026-11-01' })).status).toBe(400);
      expect((await recap({ from: '2024-01-01', to: '2026-01-01' })).status).toBe(400);
      expect((await recap({ from: DAY, to: DAY, scope: 'SEMUA' })).status).toBe(400);
      expect((await recap({ from: DAY, to: DAY, extra: '1' })).status).toBe(400);
      expect((await recap({ to: DAY })).status).toBe(400);
    });
  });

  describe('Upload mutasi rekening', () => {
    it('selain Bendahara ditolak 403, termasuk Accounting yang dulu bisa', async () => {
      for (const path of ['/parse-csv', '/parse-file', '/preview', '/import']) {
        for (const role of ['accounting', 'finance', 'gm', 'staff']) {
          const res = await request(app).post(`/api/v1/reconciliation${path}`).set(auth(role)).send({});
          expect(res.status, `${role} ${path}`).toBe(403);
        }
        const own = await request(app).post(`/api/v1/reconciliation${path}`).set(auth('bendahara')).send({});
        expect(own.status, `bendahara ${path}`).not.toBe(403);
      }
    });
  });

  describe('Isi rekap', () => {
    it('total per sumber sama dengan jumlah input harian unit pada tanggal yang sama', async () => {
      const q = { from: DAY, to: DAY, businessUnitId: unitTciId };
      const before = (await recap(q)).body.data;
      const beforeAll = (await recap({ ...q, scope: 'ALL' })).body.data;
      const beforeFinal = (await recap({ ...q, scope: 'FINAL' })).body.data;

      const a = await createDraft([
        { source: 'TRANSFER', amount: '1000000' },
        { source: 'TUNAI', amount: '250000.50' },
      ]);
      await submit(a, ['TRANSFER', 'TUNAI']);
      const b = await createDraft([
        { source: 'QRIS', amount: '75000.25' },
        { source: 'TUNAI', amount: '100000' },
      ]);
      await submit(b, ['QRIS', 'TUNAI']);
      // Draft belum dikirim: tidak dihitung di cakupan bawaan.
      await createDraft([{ source: 'DEBIT', amount: '500000' }]);
      // Dibatalkan: tidak pernah dihitung.
      const voided = await createDraft([{ source: 'KREDIT', amount: '900000' }]);
      await submit(voided, ['KREDIT']);
      await prisma.payment.update({ where: { id: voided }, data: { status: 'VOID' } });

      const res = await recap(q);
      expect(res.status).toBe(200);
      const after = res.body.data;
      const delta = (src: string) => Math.round((Number(after.totals.perSource[src]) - Number(before.totals.perSource[src])) * 100);

      expect(delta('TRANSFER')).toBe(100000000);
      expect(delta('TUNAI')).toBe(35000050);
      expect(delta('QRIS')).toBe(7500025);
      expect(delta('DEBIT')).toBe(0);
      expect(delta('KREDIT')).toBe(0);
      expect(after.totals.count - before.totals.count).toBe(2);

      const row = after.rows.find((r: any) => r.date === DAY);
      expect(row).toBeTruthy();
      const rowSum = Object.values(row.perSource).reduce((s: number, v: any) => s + Math.round(Number(v) * 100), 0);
      expect(rowSum).toBe(Math.round(Number(row.total) * 100));
      expect(after.perUnit.map((u: any) => u.unitCode)).toEqual(['BU-TCI']);

      const all = (await recap({ ...q, scope: 'ALL' })).body.data;
      expect(Math.round((Number(all.totals.perSource.DEBIT) - Number(beforeAll.totals.perSource.DEBIT)) * 100)).toBe(50000000);

      // Belum ada yang difinalisasi, jadi cakupan Final tidak berubah.
      const finalOnly = (await recap({ ...q, scope: 'FINAL' })).body.data;
      expect(finalOnly.totals.total).toBe(beforeFinal.totals.total);
    });

    it('rekap ikut Final setelah verifikasi dua level', async () => {
      const q = { from: DAY, to: DAY, businessUnitId: unitTciId, scope: 'FINAL' };
      const before = (await recap(q)).body.data;
      const id = await createDraft([{ source: 'QRIS', amount: '125000' }]);
      await submit(id, ['QRIS']);
      expect((await request(app).post(`${DAILY}/${id}/verify`).set(auth('unitManager')).send({})).status).toBe(200);
      await makeRekonsiliasiCocok(id); // FIN-32: finalisasi butuh rekonsiliasi Cocok
      expect((await request(app).post(`${DAILY}/${id}/finalize`).set(auth('bendahara')).send({})).status).toBe(200);
      const after = (await recap(q)).body.data;
      expect(Math.round((Number(after.totals.perSource.QRIS) - Number(before.totals.perSource.QRIS)) * 100)).toBe(12500000);
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id } });
      if (payment.journalEntryId) {
        await prisma.payment.update({ where: { id }, data: { journalEntryId: null } });
        await prisma.journalEntry.delete({ where: { id: payment.journalEntryId } });
      }
    });

    it('export menghasilkan file xlsx', async () => {
      const res = await request(app)
        .get(`${RECAP}/export.xlsx`)
        .query({ from: DAY, to: DAY })
        .set(auth('bendahara'))
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('spreadsheetml');
      expect((res.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    });
  });
});
