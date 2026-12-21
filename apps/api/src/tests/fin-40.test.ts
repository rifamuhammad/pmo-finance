import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';

/**
 * FIN-40 Import Rekening Koran: peruntukan rekening (Pendapatan atau Pengeluaran) dibaca pasti dari data,
 * tidak ditebak dari nama bank. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 */
describe('FIN-40 Import Rekening Koran', () => {
  const PASSWORD = 'DemoErp!2026';
  const API = '/api/v1/reconciliation';
  const tokens: Record<string, string> = {};
  const auth = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });
  const createdAccountIds: string[] = [];
  let mandiriPengeluaranId = '';

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  function binary(req: request.Test) {
    return req.buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  }

  beforeAll(async () => {
    tokens.bendahara = await loginAs('bendahara@pmoutama.demo.id');
    tokens.accounting = await loginAs('accounting@pmoutama.demo.id');
    tokens.finance = await loginAs('finance@pmoutama.demo.id');
    const pusat = await prisma.businessUnit.findFirstOrThrow({ where: { bankAccounts: { some: {} } } });
    // Rekening Mandiri yang dipakai untuk Pengeluaran: dulu salah terbaca sebagai rekening Pendapatan.
    const acc = await prisma.bankAccount.create({
      data: {
        code: `BNK-MDR-UJI-${Date.now()}`,
        bankName: 'Bank Mandiri - Rekening Operasional',
        accountNumberMasked: '123-00-****-0001',
        accountHolder: 'PMO UTama Operasional',
        businessUnitId: pusat.id,
        glAccountCode: '110102010100',
        domain: 'PENGELUARAN',
      },
    });
    mandiriPengeluaranId = acc.id;
    createdAccountIds.push(acc.id);
  });

  afterAll(async () => {
    const imports = await prisma.bankStatementImport.findMany({ where: { bankAccountId: { in: createdAccountIds } }, select: { id: true } });
    await prisma.bankStatementLine.deleteMany({ where: { importId: { in: imports.map((i) => i.id) } } });
    await prisma.bankStatementImport.deleteMany({ where: { id: { in: imports.map((i) => i.id) } } });
    await prisma.bankAccount.deleteMany({ where: { id: { in: createdAccountIds } } });
  });

  describe('Peruntukan rekening', () => {
    it('rekening seed terbaca sesuai data: Mandiri Pendapatan, BTN Pengeluaran', async () => {
      const res = await request(app).get(`${API}/bank-accounts`).set(auth('bendahara'));
      expect(res.status).toBe(200);
      const byCode = new Map(res.body.data.map((a: any) => [a.code, a.domain]));
      expect(byCode.get('BNK-MDR-01')).toBe('PENERIMAAN');
      expect(byCode.get('BNK-BTN-01')).toBe('PENGELUARAN');
    });

    it('rekening Mandiri untuk Pengeluaran tidak lagi terbaca sebagai Pendapatan', async () => {
      const res = await request(app).get(`${API}/bank-accounts`).set(auth('bendahara'));
      const acc = res.body.data.find((a: any) => a.id === mandiriPengeluaranId);
      expect(acc.domain).toBe('PENGELUARAN');
    });

    it('template mengikuti peruntukan rekening yang dipilih', async () => {
      const acc = await prisma.bankAccount.findUniqueOrThrow({ where: { id: mandiriPengeluaranId } });
      const res = await binary(request(app).get(`${API}/template.xlsx`).query({ accountCode: acc.code, domain: 'PENERIMAAN' }).set(auth('bendahara')));
      expect(res.status).toBe(200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(res.body as any);
      const ws = wb.worksheets[0];
      // Contoh baris rekening Pengeluaran berisi debet (uang keluar), bukan kredit.
      const firstData = ws.getRow(2);
      expect(Number(firstData.getCell(4).value)).toBeGreaterThan(0);
      expect(Number(firstData.getCell(5).value || 0)).toBe(0);
    });
  });

  describe('Import dan pembacaan file', () => {
    it('file contoh terbaca dan jumlah baris sesuai', async () => {
      const tpl = await binary(request(app).get(`${API}/template.xlsx`).query({ accountCode: 'BNK-MDR-01' }).set(auth('bendahara')));
      expect(tpl.status).toBe(200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(tpl.body as any);
      const ws = wb.worksheets[0];
      let expected = 0;
      ws.eachRow((row, n) => {
        if (n > 1 && row.getCell(1).value) expected += 1;
      });
      expect(expected).toBeGreaterThan(0);

      const parsed = await request(app)
        .post(`${API}/parse-file`)
        .set(auth('bendahara'))
        .send({ fileName: 'contoh.xlsx', fileBase64: (tpl.body as Buffer).toString('base64') });
      expect(parsed.status).toBe(200);
      expect(parsed.body.data.totalRows).toBe(expected);
    });

    it('CSV BRI terbaca dan jumlah baris sesuai', async () => {
      const csv = [
        'Tanggal,Keterangan,Referensi,Debet,Kredit',
        '2026-12-01,Transfer masuk pelatihan,REF-001,0,1500000',
        '2026-12-01,Biaya administrasi,REF-002,15000,0',
        '2026-12-02,QRIS settlement,REF-003,0,742500',
      ].join('\n');
      const res = await request(app).post(`${API}/parse-csv`).set(auth('bendahara')).send({ rawContent: csv, fileName: 'bri.csv' });
      expect(res.status).toBe(200);
      expect(res.body.data.totalRows ?? res.body.data.rows.length).toBe(3);
    });

    it('selain Bendahara tidak bisa mengunggah mutasi', async () => {
      for (const role of ['accounting', 'finance']) {
        const res = await request(app).post(`${API}/parse-csv`).set(auth(role)).send({ rawContent: 'x' });
        expect(res.status).toBe(403);
      }
    });

    it('rekening Penerimaan hanya menyimpan mutasi masuk, dan tidak bisa dipasangkan dari menu Mutasi Bank', async () => {
      const pusat = await prisma.businessUnit.findFirstOrThrow({ where: { bankAccounts: { some: {} } } });
      const acc = await prisma.bankAccount.create({
        data: {
          code: `BNK-PNR-UJI-${Date.now()}`,
          bankName: 'Bank Mandiri - Penerimaan Uji',
          accountNumberMasked: '123-00-****-0002',
          accountHolder: 'PMO UTama Penerimaan',
          businessUnitId: pusat.id,
          glAccountCode: '110102010100',
          domain: 'PENERIMAAN',
        },
      });
      createdAccountIds.push(acc.id);
      const ref = `UJI-PNR-${Date.now()}`;
      const imp = await request(app)
        .post(`${API}/import`)
        .set(auth('bendahara'))
        .send({
          bankAccountId: acc.id,
          periodLabel: 'Desember 2026',
          fileName: 'mutasi-penerimaan.xlsx',
          rows: [
            { transactionDate: '2026-12-03', description: 'Transfer masuk', referenceNo: `${ref}-IN`, direction: 'CREDIT', amount: 500000 },
            { transactionDate: '2026-12-03', description: 'Biaya admin', referenceNo: `${ref}-OUT`, direction: 'DEBIT', amount: 15000 },
          ],
        });
      expect(imp.status, JSON.stringify(imp.body)).toBe(201);
      const lines = await prisma.bankStatementLine.findMany({ where: { bankAccountId: acc.id } });
      expect(lines.map((l) => l.direction)).toEqual(['CREDIT']);
      expect(lines[0].matchStatus).toBe('UNMATCHED');

      const legacy = await request(app)
        .post(`${API}/lines/${lines[0].id}/match`)
        .set(auth('bendahara'))
        .send({ matchStatus: 'MATCHED', matchedEntityType: 'Payment', matchedEntityId: lines[0].id, matchedDocNumber: 'X' });
      expect(legacy.status).toBe(409);
      expect(legacy.body.error.code).toBe('USE_THREE_WAY_RECONCILIATION');

      const exception = await request(app)
        .post(`${API}/lines/${lines[0].id}/match`)
        .set(auth('bendahara'))
        .send({ matchStatus: 'EXCEPTION', exceptionNote: 'Jasa giro bulanan' });
      expect(exception.status, JSON.stringify(exception.body)).toBe(200);
    });

    it('mutasi rekening Pengeluaran tidak dicocokkan ke pembayaran pendapatan', async () => {
      const imp = await request(app)
        .post(`${API}/import`)
        .set(auth('bendahara'))
        .send({
          bankAccountId: mandiriPengeluaranId,
          periodLabel: 'Desember 2026',
          fileName: 'mutasi-pengeluaran.xlsx',
          rows: [
            { transactionDate: '2026-12-03', description: 'Pembayaran vendor uji', referenceNo: `UJI-${Date.now()}`, direction: 'DEBIT', amount: 250000 },
          ],
        });
      expect(imp.status).toBe(201);
      const importId = imp.body.data.id ?? imp.body.data.importId;
      expect(importId).toBeTruthy();

      const res = await request(app).post(`${API}/imports/${importId}/auto-match-penerimaan`).set(auth('bendahara')).send({});
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('NOT_REVENUE_ACCOUNT');
    });
  });
});
