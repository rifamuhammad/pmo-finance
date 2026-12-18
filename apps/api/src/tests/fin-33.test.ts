import crypto from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { linkTestInvoice, cleanupTestInvoices } from './support/daily-invoice.js';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';

/**
 * FIN-33 Pencatatan Selisih. Butuh database yang sudah di-seed dengan prisma/seed.ts.
 * Tes keamanan mengikuti security.md bagian 13.
 */
describe('FIN-33 Pencatatan Selisih', () => {
  const PASSWORD = 'DemoErp!2026';
  const DAILY = '/api/v1/revenue/daily-revenues';
  const SLS = '/api/v1/revenue/discrepancies';
  const TW = '/api/v1/reconciliation/three-way';
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const DAY = '2026-11-18';
  const tag = crypto.randomBytes(4).toString('hex');

  const tokens: Record<string, string> = {};
  const auth = (role: string) => ({ Authorization: `Bearer ${tokens[role]}` });
  const created = { payments: [] as string[], invoices: [] as string[], imports: [] as string[] };
  let unitTciId = '';
  let unitItsId = '';
  let bankAccountId = '';
  let importId = '';
  let itsManagerId = '';

  async function loginAs(email: string): Promise<string> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(res.status).toBe(200);
    return res.body.data.token;
  }

  async function makeInvoice(total: string, dpp: string, ppn: string, withFaktur = true) {
    const customer = await prisma.customer.findFirstOrThrow();
    const n = created.invoices.length + 1;
    const inv = await prisma.customerInvoice.create({
      data: {
        docNumber: `UJI-FIN33-${tag}-${n}`,
        customerId: customer.id,
        businessUnitId: unitTciId,
        dueDate: new Date('2026-12-31T00:00:00.000Z'),
        subtotal: total,
        dppPpn: dpp,
        ppnAmount: ppn,
        taxAmount: ppn,
        totalAmount: total,
        balanceDue: total,
        status: 'ISSUED',
        approvalStatus: 'APPROVED',
        createdById: 'uji',
        createdByName: 'Uji',
        ...(withFaktur
          ? {
              fakturPajak: {
                create: {
                  nomorFaktur: `0100033${parseInt(tag, 16).toString().padStart(10, '0').slice(-8)}${n}`,
                  tanggalFaktur: new Date(`${DAY}T00:00:00.000Z`),
                  dpp,
                  ppn,
                  createdById: 'uji',
                  createdByName: 'Uji',
                  updatedById: 'uji',
                  updatedByName: 'Uji',
                },
              },
            }
          : {}),
      },
    });
    created.invoices.push(inv.id);
    return inv;
  }

  async function bankLine(amount: string, ref: string) {
    return prisma.bankStatementLine.create({
      data: {
        importId,
        bankAccountId,
        transactionDate: new Date(`${DAY}T00:00:00.000Z`),
        description: `Mutasi uji ${ref}`,
        referenceNo: ref,
        direction: 'CREDIT',
        amount,
        fingerprint: `uji-fin33-${tag}-${ref}`,
      },
    });
  }

  const linesBody = (lines: Array<{ source: string; amount: string }>, customerInvoiceId: string) => ({
    revenueType: 'EKSTERNAL',
    paymentDate: DAY,
    payerName: 'Pelanggan Uji FIN-33',
    activityTitle: 'Pendapatan uji selisih',
    rincianLabel: 'Uji',
    lines,
    customerInvoiceId,
  });

  async function submitAndVerify(id: string, sources: string[]) {
    for (const s of sources) {
      expect((await request(app).post(`${DAILY}/${id}/lines/${s}/proof`).set(auth('staff')).send({ dataUrl: PNG, fileName: 'b.png' })).status).toBe(201);
    }
    await linkTestInvoice(tokens.staff, id);
    expect((await request(app).post(`${DAILY}/${id}/submit`).set(auth('staff')).send({})).status).toBe(200);
    const v = await request(app).post(`${DAILY}/${id}/verify`).set(auth('unitManager')).send({});
    expect(v.status, JSON.stringify(v.body)).toBe(200);
  }

  async function verifiedRevenue(lines: Array<{ source: string; amount: string }>, customerInvoiceId: string) {
    const res = await request(app).post(DAILY).set(auth('staff')).send(linesBody(lines, customerInvoiceId));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    created.payments.push(res.body.data.id);
    await submitAndVerify(res.body.data.id, lines.map((l) => l.source));
    return res.body.data as { id: string; receiptNumber: string };
  }

  const rowOf = async (paymentId: string) =>
    (await request(app).get(TW).query({ from: DAY, to: DAY, businessUnitId: unitTciId }).set(auth('bendahara'))).body.data.rows.find(
      (r: any) => r.paymentId === paymentId
    );
  const matchFirstBank = async (paymentId: string, bankLineId: string) => {
    const src = (await rowOf(paymentId)).sources.find((s: any) => s.kind === 'BANK');
    const m = await request(app).post(`${TW}/source-lines/${src.id}/bank-match`).set(auth('bendahara')).send({ bankLineId });
    expect(m.status).toBe(200);
    return src.id as string;
  };

  beforeAll(async () => {
    for (const [role, email] of Object.entries({
      staff: 'staf.tci@pmoutama.demo.id',
      unitManager: 'unit.manager@pmoutama.demo.id',
      bendahara: 'bendahara@pmoutama.demo.id',
      finance: 'finance@pmoutama.demo.id',
    })) {
      tokens[role] = await loginAs(email);
    }
    unitTciId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } })).id;
    unitItsId = (await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-ITS' } })).id;
    bankAccountId = (await prisma.bankAccount.findFirstOrThrow({ where: { domain: 'PENERIMAAN', isActive: true } })).id;
    importId = (
      await prisma.bankStatementImport.create({
        data: {
          importNumber: `UJI-FIN33-${tag}`,
          bankAccountId,
          periodLabel: 'November 2026',
          fileName: 'uji.csv',
          totalLines: 0,
          importedById: 'uji',
          importedByName: 'Uji',
        },
      })
    ).id;
    created.imports.push(importId);

    // Manager Unit ITS sementara untuk menguji batas unit.
    const tciManager = await prisma.user.findUniqueOrThrow({ where: { email: 'unit.manager@pmoutama.demo.id' } });
    const its = await prisma.user.create({
      data: {
        email: `uji.fin33.${tag}@pmoutama.demo.id`,
        fullName: 'Manajer Unit ITS Uji',
        passwordHash: tciManager.passwordHash,
        roleCode: 'UNIT_MANAGER',
        businessUnitId: unitItsId,
        isActive: true,
      } as any,
    });
    itsManagerId = its.id;
    tokens.itsManager = await loginAs(its.email);
  });

  afterAll(cleanupTestInvoices);

  afterAll(async () => {
    const payments = await prisma.payment.findMany({ where: { id: { in: created.payments } }, select: { id: true, journalEntryId: true } });
    const lines = await prisma.paymentSourceLine.findMany({ where: { paymentId: { in: created.payments } }, select: { id: true } });
    const disc = await prisma.revenueDiscrepancy.findMany({ where: { paymentId: { in: created.payments } }, select: { id: true } });
    await prisma.fileAttachment.deleteMany({ where: { entityId: { in: [...lines.map((l) => l.id), ...disc.map((d) => d.id)] } } });
    await prisma.bankStatementImport.deleteMany({ where: { id: { in: created.imports } } });
    const adj = await prisma.journalEntry.findMany({ where: { sourceType: 'DAILY_REVENUE_RECON_ADJ', sourceId: { in: created.payments } }, select: { id: true } });
    await prisma.payment.deleteMany({ where: { id: { in: created.payments } } });
    const journalIds = [...payments.map((p) => p.journalEntryId).filter((x): x is string => !!x), ...adj.map((a) => a.id)];
    if (journalIds.length) await prisma.journalEntry.deleteMany({ where: { id: { in: journalIds } } });
    await prisma.customerInvoice.deleteMany({ where: { id: { in: created.invoices } } });
    await prisma.notification.deleteMany({ where: { userId: itsManagerId } });
    await prisma.user.deleteMany({ where: { id: itsManagerId } });
  });

  describe('Akses', () => {
    it('tanpa login 401; Staf Unit dan Manajer Keuangan 403; Manager Unit tidak bisa mencatat selisih', async () => {
      expect((await request(app).get(SLS)).status).toBe(401);
      expect((await request(app).get(SLS).set(auth('staff'))).status).toBe(403);
      expect((await request(app).get(SLS).set(auth('finance'))).status).toBe(403);
      expect((await request(app).post(SLS).set(auth('unitManager')).send({ paymentId: 'x', amount: '1', cause: 'Uji selisih' })).status).toBe(403);
    });
  });

  describe('Alur selisih dan koreksi', () => {
    let rev: { id: string; receiptNumber: string };
    let discId = '';
    let bendaharaAttId = '';

    it('Bendahara mencatat selisih (nominal, penyebab, bukti) dan dikirim ke Manager Unit', async () => {
      const inv = await makeInvoice('600000.00', '540540.54', '59459.46');
      // Staf Unit salah ketik: tercatat 650.000, bank menerima 600.000.
      const res = await request(app).post(DAILY).set(auth('staff')).send(linesBody([{ source: 'TRANSFER', amount: '650000' }], inv.id));
      expect(res.status).toBe(201);
      rev = res.body.data;
      created.payments.push(rev.id);
      await submitAndVerify(rev.id, ['TRANSFER']);
      const bank = await bankLine('600000.00', `TRF-${tag}`);
      await matchFirstBank(rev.id, bank.id);
      const recon = await rowOf(rev.id);
      expect(recon.result).toBe('SELISIH');
      // BH 650.000 vs invoice 600.000 (+50.000) dan mutasi 600.000 (-50.000): satu salah catat, tidak dobel.
      expect(recon.discrepancyAmount).toEqual({ invoice: '50000.00', bank: '50000.00', total: '50000.00' });

      expect((await request(app).post(SLS).set(auth('bendahara')).send({ paymentId: rev.id, amount: '50000', cause: 'Nominal kurang', hack: 1 })).status).toBe(400);
      // Nominal dari klien diabaikan; server memakai nominal selisih otomatis.
      const c = await request(app).post(SLS).set(auth('bendahara')).send({ paymentId: rev.id, amount: '1', cause: 'Transfer masuk 600.000, tercatat 650.000' });
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      expect(Number(c.body.data.amount)).toBe(50000);
      expect(c.body.data.status).toBe('SELISIH');
      expect(c.body.data.reasons.length).toBeGreaterThan(0);
      discId = c.body.data.id;
      expect((await request(app).post(SLS).set(auth('bendahara')).send({ paymentId: rev.id, amount: '50000', cause: 'Dobel catat' })).status).toBe(409);

      const up = await request(app)
        .post('/api/v1/reports/attachments')
        .set(auth('bendahara'))
        .send({ module: 'REVENUE_DISCREPANCY', entityId: discId, documentType: 'BUKTI_BENDAHARA', fileName: 'mutasi.png', dataUrl: PNG });
      expect(up.status).toBe(201);
      bendaharaAttId = up.body.data.id;

      const tciManagerId = (await prisma.user.findUniqueOrThrow({ where: { email: 'unit.manager@pmoutama.demo.id' } })).id;
      expect(await prisma.notification.count({ where: { entityId: discId, userId: tciManagerId } })).toBeGreaterThan(0);
      expect(await prisma.notification.count({ where: { entityId: discId, userId: itsManagerId } })).toBe(0);
      expect((await rowOf(rev.id)).discrepancy.status).toBe('SELISIH');
    });

    it('Manager Unit hanya melihat selisih unitnya sendiri', async () => {
      const list = await request(app).get(SLS).set(auth('unitManager'));
      expect(list.status).toBe(200);
      expect(list.body.data.map((d: any) => d.id)).toContain(discId);
      const other = await request(app).get(SLS).set(auth('itsManager'));
      expect(other.body.data.map((d: any) => d.id)).not.toContain(discId);
      expect((await request(app).get(`${SLS}/${discId}`).set(auth('itsManager'))).status).toBe(404);
      expect((await request(app).post(`${SLS}/${discId}/respond`).set(auth('itsManager')).send({ explanation: 'Bukan unit saya', returnForCorrection: false })).status).toBe(404);
    });

    it('Bendahara tidak bisa menerima selisih sebelum Manager Unit menjawab', async () => {
      const r = await request(app).post(`${SLS}/${discId}/accept`).set(auth('bendahara')).send({ note: 'Diterima saja' });
      expect(r.status).toBe(409);
    });

    it('lampiran selisih hanya dikelola pemiliknya: Bendahara untuk Bukti Bendahara, Manager Unit untuk Bukti Unit', async () => {
      const ATT = '/api/v1/reports/attachments';
      const upload = (who: string, documentType: string) =>
        request(app).post(ATT).set(auth(who)).send({ module: 'REVENUE_DISCREPANCY', entityId: discId, documentType, fileName: 'bukti.png', dataUrl: PNG });
      expect((await upload('unitManager', 'BUKTI_BENDAHARA')).status).toBe(403);
      expect((await upload('bendahara', 'BUKTI_UNIT')).status).toBe(403);
      const unitUp = await upload('unitManager', 'BUKTI_UNIT');
      expect(unitUp.status, JSON.stringify(unitUp.body)).toBe(201);

      // Tidak bisa saling hapus.
      expect((await request(app).delete(`${ATT}/${bendaharaAttId}`).set(auth('unitManager'))).status).toBe(403);
      expect((await request(app).delete(`${ATT}/${unitUp.body.data.id}`).set(auth('bendahara'))).status).toBe(403);

      // Tetap bisa saling melihat.
      const seen = await request(app).get(`${ATT}?module=REVENUE_DISCREPANCY&entityId=${discId}`).set(auth('bendahara'));
      expect(seen.body.data.map((a: any) => a.documentType).sort()).toEqual(['BUKTI_BENDAHARA', 'BUKTI_UNIT']);
    });

    it('selisih yang dikoreksi Manager Unit muncul lagi di rekonsiliasi Bendahara', async () => {
      const r = await request(app)
        .post(`${SLS}/${discId}/respond`)
        .set(auth('unitManager'))
        .send({ explanation: 'Staf salah ketik nominal, seharusnya 600.000', returnForCorrection: true });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.data.status).toBe('DIKONFIRMASI_MU');
      // Setelah dijawab, lampiran selisih tidak bisa diubah lagi.
      expect((await request(app).delete(`/api/v1/reports/attachments/${bendaharaAttId}`).set(auth('bendahara'))).status).toBe(403);
      const draft = await request(app).get(`${DAILY}/${rev.id}`).set(auth('staff'));
      expect(draft.body.data.status).toBe('DRAFT');
      expect(draft.body.data.returnReason).toContain('Koreksi selisih');
      // Pendapatan tidak tampil di rekonsiliasi selama Draft.
      expect(await rowOf(rev.id)).toBeUndefined();

      // Staf Unit memperbaiki, kirim ulang; Manager Unit verifikasi ulang.
      const inv = (await prisma.payment.findUniqueOrThrow({ where: { id: rev.id } })).customerInvoiceId!;
      const put = await request(app).put(`${DAILY}/${rev.id}`).set(auth('staff')).send(linesBody([{ source: 'TRANSFER', amount: '600000' }], inv));
      expect(put.status).toBe(200);
      expect((await request(app).post(`${DAILY}/${rev.id}/submit`).set(auth('staff')).send({})).status).toBe(200);
      expect((await request(app).post(`${DAILY}/${rev.id}/verify`).set(auth('unitManager')).send({})).status).toBe(200);

      const d = await request(app).get(`${SLS}/${discId}`).set(auth('bendahara'));
      expect(d.body.data.status).toBe('DIKOREKSI');
      const row = await rowOf(rev.id);
      expect(row).toBeTruthy();
      expect(row.discrepancy.status).toBe('DIKOREKSI');
      expect(row.result).toBe('COCOK');
      const fin = await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);
      expect(await prisma.journalEntry.count({ where: { sourceType: 'DAILY_REVENUE_RECON_ADJ', sourceId: rev.id } })).toBe(0);

      const actions = (await prisma.auditLog.findMany({ where: { entityId: discId }, select: { action: true } })).map((a) => a.action);
      expect(actions).toEqual(expect.arrayContaining(['DISCREPANCY_CREATED', 'DISCREPANCY_CONFIRMED_BY_UNIT', 'DISCREPANCY_CORRECTED']));
    });
  });

  describe('Potongan MDR', () => {
    it('Bendahara mencatat MDR: sumber jadi Cocok dan potongan dijurnal ke beban admin bank', async () => {
      const inv = await makeInvoice('1000000.00', '900900.90', '99099.10');
      const rev = await verifiedRevenue([{ source: 'QRIS', amount: '1000000' }], inv.id);
      const bank = await bankLine('993000.00', `QR-${tag}`);
      const srcId = await matchFirstBank(rev.id, bank.id);
      expect((await rowOf(rev.id)).result).toBe('SELISIH');

      expect((await request(app).post(`${TW}/source-lines/${srcId}/mdr`).set(auth('bendahara')).send({ feeAmount: '5000' })).status).toBe(400);
      expect((await request(app).post(`${TW}/source-lines/${srcId}/mdr`).set(auth('unitManager')).send({ feeAmount: '7000' })).status).toBe(403);
      const m = await request(app).post(`${TW}/source-lines/${srcId}/mdr`).set(auth('bendahara')).send({ feeAmount: '7000' });
      expect(m.status, JSON.stringify(m.body)).toBe(200);
      expect(m.body.data.sources[0].status).toBe('COCOK');
      expect(m.body.data.result).toBe('COCOK');

      const fin = await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);
      const adj = await prisma.journalEntry.findFirstOrThrow({ where: { sourceType: 'DAILY_REVENUE_RECON_ADJ', sourceId: rev.id }, include: { lines: true } });
      const fee = adj.lines.find((l) => l.accountCode === '590101010300');
      expect(Number(fee?.debit)).toBe(7000);
      expect(adj.lines.reduce((s, l) => s + Number(l.debit), 0)).toBe(adj.lines.reduce((s, l) => s + Number(l.credit), 0));
    });
  });

  describe('Jalan keluar: Final dengan selisih', () => {
    it('Bendahara menerima selisih yang tidak bisa diselesaikan; Final dan selisih dijurnal', async () => {
      const inv = await makeInvoice('400000.00', '360360.36', '39639.64');
      const rev = await verifiedRevenue([{ source: 'TRANSFER', amount: '400000' }], inv.id);
      const bank = await bankLine('398500.00', `TRK-${tag}`);
      await matchFirstBank(rev.id, bank.id);

      const c = await request(app).post(SLS).set(auth('bendahara')).send({ paymentId: rev.id, amount: '1500', cause: 'Transfer kurang 1.500, biaya transfer pembayar' });
      expect(c.status).toBe(201);
      const r = await request(app)
        .post(`${SLS}/${c.body.data.id}/respond`)
        .set(auth('unitManager'))
        .send({ explanation: 'Pembayar sudah tidak bisa dihubungi', returnForCorrection: false });
      expect(r.status).toBe(200);
      expect((await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({})).status).toBe(409);

      expect((await request(app).post(`${SLS}/${c.body.data.id}/accept`).set(auth('unitManager')).send({ note: 'Coba terima' })).status).toBe(403);
      expect((await request(app).post(`${SLS}/${c.body.data.id}/accept`).set(auth('bendahara')).send({ note: 'ok' })).status).toBe(400);
      const a = await request(app).post(`${SLS}/${c.body.data.id}/accept`).set(auth('bendahara')).send({ note: 'Selisih kecil, tidak bisa ditagih lagi' });
      expect(a.status).toBe(200);
      expect(a.body.data.status).toBe('BELUM_TERVERIFIKASI');

      const fin = await request(app).post(`${DAILY}/${rev.id}/finalize`).set(auth('bendahara')).send({});
      expect(fin.status, JSON.stringify(fin.body)).toBe(200);
      const adj = await prisma.journalEntry.findFirstOrThrow({ where: { sourceType: 'DAILY_REVENUE_RECON_ADJ', sourceId: rev.id }, include: { lines: true } });
      expect(Number(adj.lines.find((l) => l.accountCode === '590101010300')?.debit)).toBe(1500);
      expect(Number(adj.lines.find((l) => l.accountCode === '110102010100')?.credit)).toBe(1500);
    });
  });
});
