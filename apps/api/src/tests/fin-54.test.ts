import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { Prisma } from '@prisma/client';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { hashPassword } from '../shared/security.js';

/**
 * FIN-54 Buku Pajak Pengeluaran.
 * PPh yang dipotong saat membayar vendor direkap per masa dan jenis. Bendahara mencatat setor,
 * jurnalnya debit Utang PPh dan kredit Bank, lalu masa itu berstatus disetor dan tidak bisa disetor dua kali.
 * Data dibuat sementara oleh tes lalu dihapus lagi.
 */
describe('FIN-54 Buku Pajak', () => {
  const tag = `P${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const password = `Fin54!${tag}`;
  const email = (k: string) => `fin54.${k}.${tag.toLowerCase()}@test.local`;
  const roleCode = `TEST_PAJAK_${tag}`;
  const roleNone = `TEST_PAJAK_NONE_${tag}`;
  // Masa pajak khusus tes supaya tidak tercampur data tes lain.
  const period = '2026-10';
  // FIN-58: jurnal setor masuk periode bulan tanggal setornya, jadi bulan itu dibuka selama tes lalu dikembalikan.
  const payMonth = 'FP-2026-11';
  let payMonthBefore: { status: string; isClosed: boolean } | null = null;
  const token: Record<string, string> = {};
  let budgetId = '';
  let crId = '';
  let bankId = '';
  let bankGl = '';
  let remittanceId = '';

  beforeAll(async () => {
    const cc = await prisma.costCenter.findFirstOrThrow({ where: { isActive: true }, orderBy: { code: 'asc' } });
    await prisma.role.create({ data: { code: roleCode, name: roleCode, description: 'Tes FIN-54', permissions: ['procurement:finalize', 'report:view'] } });
    await prisma.role.create({ data: { code: roleNone, name: roleNone, description: 'Tes FIN-54 tanpa izin', permissions: ['costrequest:view'] } });
    for (const [k, r] of [['bendahara', roleCode], ['staf', roleNone]] as const) {
      await prisma.user.create({ data: { email: email(k), fullName: `Tes ${k} FIN-54`, passwordHash: hashPassword(password), roleCode: r, isDemoData: false } });
      token[k] = (await request(app).post('/api/v1/auth/login').send({ email: email(k), password })).body.data.token;
    }
    const pm = await prisma.fiscalPeriod.findUnique({ where: { code: payMonth } });
    if (pm) {
      payMonthBefore = { status: pm.status, isClosed: pm.isClosed };
      await prisma.fiscalPeriod.update({ where: { id: pm.id }, data: { status: 'OPEN', isClosed: false } });
    }
    const fiscal = await prisma.fiscalPeriod.findFirstOrThrow({ where: { code: 'FY-2026' } });
    const fund = await prisma.fundSource.create({ data: { code: `FS-T54-${tag}`, name: 'Dana tes FIN-54', type: 'BLOCK_GRANT' } });
    const b = await prisma.budget.create({
      data: {
        docNumber: `DRAUK-T54-${tag}`,
        title: 'DRAUK tes FIN-54',
        businessUnitId: cc.businessUnitId,
        fiscalPeriodId: fiscal.id,
        fundSourceId: fund.id,
        isDrauk: true,
        status: 'APPROVED',
        totalAllocated: new Prisma.Decimal(5_000_000),
        createdById: 'test',
        createdByName: 'Tes FIN-54',
        isDemoData: false,
        lines: { create: [{ costCenterId: cc.id, accountCode: '520201010100', category: 'OPEX', description: 'Pos tes', allocatedAmount: new Prisma.Decimal(5_000_000) }] },
      },
      include: { lines: true },
    });
    budgetId = b.id;
    const bank = await prisma.bankAccount.findFirstOrThrow({ where: { isActive: true } });
    bankId = bank.id;
    bankGl = bank.glAccountCode;
    // Sudah dibayar: total Rp 1.110.000 termasuk PPN, DPP Rp 1.000.000, PPh 23 2% = Rp 20.000.
    crId = (
      await prisma.costRequest.create({
        data: {
          docNumber: `PGJ-T54-${tag}`,
          businessUnitId: cc.businessUnitId,
          budgetId,
          title: 'Jasa servis AC',
          status: 'SELESAI',
          totalAmount: new Prisma.Decimal(1_110_000),
          ppnIncluded: true,
          pphType: 'PPH23',
          pphRate: new Prisma.Decimal(2),
          paidAt: new Date(`${period}-15T03:00:00.000Z`),
          createdById: 'test',
          createdByName: 'Tes FIN-54',
          items: { create: [{ budgetLineId: b.lines[0].id, name: 'Servis AC', costType: 'VARIABLE', quantity: new Prisma.Decimal(1), unitPrice: new Prisma.Decimal(1_110_000), totalAmount: new Prisma.Decimal(1_110_000) }] },
        },
      })
    ).id;
  });

  afterAll(async () => {
    const rem = await prisma.taxRemittance.findMany({ where: { reference: { startsWith: `NTPN${tag}` } }, select: { id: true } });
    const ids = rem.map((r) => r.id);
    const journals = await prisma.journalEntry.findMany({ where: { sourceType: 'TAX_REMITTANCE', sourceId: { in: ids } }, select: { id: true } });
    await prisma.journalLine.deleteMany({ where: { journalEntryId: { in: journals.map((j) => j.id) } } });
    await prisma.journalEntry.deleteMany({ where: { id: { in: journals.map((j) => j.id) } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.taxRemittance.deleteMany({ where: { id: { in: ids } } });
    await prisma.costRequest.deleteMany({ where: { id: crId } });
    await prisma.budget.deleteMany({ where: { id: budgetId } });
    await prisma.fundSource.deleteMany({ where: { code: `FS-T54-${tag}` } });
    await prisma.user.deleteMany({ where: { email: { startsWith: 'fin54.', endsWith: `.${tag.toLowerCase()}@test.local` } } });
    await prisma.role.deleteMany({ where: { code: { in: [roleCode, roleNone] } } });
    if (payMonthBefore) await prisma.fiscalPeriod.update({ where: { code: payMonth }, data: payMonthBefore });
  });

  const masaOf = (body: any) => body.data.masa.find((m: any) => m.period === period && m.pphType === 'PPH23');

  it('1. rekap menampilkan PPh dipotong per masa dan jenis, belum disetor', async () => {
    const res = await request(app).get('/api/v1/buku-pajak?year=2026').set({ Authorization: `Bearer ${token.bendahara}` });
    expect(res.status).toBe(200);
    const row = res.body.data.rows.find((r: any) => r.id === crId);
    expect(row).toMatchObject({ period, pphType: 'PPH23', dpp: 1_000_000, ppn: 110_000, pph: 20_000, rate: 2, accountCode: '210201010300' });
    expect(masaOf(res.body)).toMatchObject({ status: 'BELUM_DISETOR' });
    expect(masaOf(res.body).outstanding).toBeGreaterThanOrEqual(20_000);
    expect(res.body.data.canRemit).toBe(true);
  });

  it('2. Bendahara mencatat setor, jurnal debit Utang PPh dan kredit Bank, masa jadi disetor', async () => {
    const before = masaOf((await request(app).get('/api/v1/buku-pajak?year=2026').set({ Authorization: `Bearer ${token.bendahara}` })).body);
    const res = await request(app)
      .post('/api/v1/buku-pajak/setor')
      .set({ Authorization: `Bearer ${token.bendahara}` })
      .send({ period, pphType: 'PPH23', paidAt: '2026-11-05', reference: `NTPN${tag}`, bankAccountId: bankId });
    expect(res.status).toBe(201);
    expect(res.body.data.amount).toBe(before.outstanding);
    remittanceId = res.body.data.id;

    const journals = await prisma.journalEntry.findMany({ where: { sourceType: 'TAX_REMITTANCE', sourceId: remittanceId }, include: { lines: true } });
    expect(journals.length).toBeGreaterThan(0);
    const lines = journals.flatMap((j) => j.lines);
    const debit = lines.filter((l) => l.accountCode === '210201010300').reduce((s, l) => s + Number(l.debit), 0);
    const credit = lines.filter((l) => l.accountCode === bankGl).reduce((s, l) => s + Number(l.credit), 0);
    expect(debit).toBe(before.outstanding);
    expect(credit).toBe(before.outstanding);

    const after = masaOf((await request(app).get('/api/v1/buku-pajak?year=2026').set({ Authorization: `Bearer ${token.bendahara}` })).body);
    expect(after).toMatchObject({ status: 'DISETOR', outstanding: 0 });
    expect(after.remittances.map((t: any) => t.reference)).toContain(`NTPN${tag}`);
  });

  it('3. masa yang sudah disetor tidak bisa disetor lagi, dan tanggal setor divalidasi', async () => {
    const send = (b: object) => request(app).post('/api/v1/buku-pajak/setor').set({ Authorization: `Bearer ${token.bendahara}` }).send({ period, pphType: 'PPH23', paidAt: '2026-11-06', reference: `NTPN${tag}X`, bankAccountId: bankId, ...b });
    expect((await send({})).body.error?.code).toBe('NOTHING_TO_REMIT');
    expect((await send({ paidAt: '2026-01-20' })).body.error?.code).toBe('BEFORE_PERIOD');
  });

  it('4. akun tanpa izin ditolak', async () => {
    expect((await request(app).get('/api/v1/buku-pajak').set({ Authorization: `Bearer ${token.staf}` })).status).toBe(403);
    expect((await request(app).post('/api/v1/buku-pajak/setor').set({ Authorization: `Bearer ${token.staf}` }).send({})).status).toBe(403);
  });
});
