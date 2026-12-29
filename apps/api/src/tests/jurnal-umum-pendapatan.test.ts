import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';
import { prisma } from '../shared/prisma.js';
import { createOrGetBalancedJournal } from '../shared/accounting-engine.js';

/**
 * Pembukuan > Jurnal Umum Pendapatan menampilkan semua jurnal dari alur Pendapatan,
 * termasuk pelunasan invoice dari Buku Harian, penyesuaian rekonsiliasi, pembatalan, dan refund.
 * Jurnal modul lain (mis. Pengeluaran) tidak ikut.
 */
describe('Jurnal Umum Pendapatan', () => {
  const PASSWORD = 'DemoErp!2026';
  const tag = Date.now().toString(36).toUpperCase();
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const REVENUE_TYPES = ['DAILY_REVENUE_SETTLEMENT', 'DAILY_REVENUE_RECON_ADJ', 'PAYMENT_VOID', 'REFUND', 'DIRECT_RECEIPT'];
  const createdJournalIds: string[] = [];
  let bendaharaToken = '';

  beforeAll(async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'bendahara@pmoutama.demo.id', password: PASSWORD });
    expect(res.status).toBe(200);
    bendaharaToken = res.body.data.token;
    const unit = await prisma.businessUnit.findUniqueOrThrow({ where: { code: 'BU-TCI' } });
    const bendahara = await prisma.user.findUniqueOrThrow({ where: { email: 'bendahara@pmoutama.demo.id' } });
    const [debitCoa, creditCoa] = await prisma.chartOfAccount.findMany({
      where: { isActive: true, isControlAccount: false },
      orderBy: { code: 'asc' },
      take: 2,
    });
    for (const sourceType of [...REVENUE_TYPES, 'EXPENSE']) {
      const j = await createOrGetBalancedJournal({
        entryDate: now,
        businessUnitId: unit.id,
        sourceType,
        sourceId: null,
        sourceDocNumber: `UJI-JU-${tag}-${sourceType}`,
        idempotencyKey: `UJI_JU_${tag}_${sourceType}`,
        description: `Uji jurnal umum ${sourceType}`,
        createdById: bendahara.id,
        createdByName: bendahara.fullName,
        lines: [
          { accountCode: debitCoa.code, description: 'uji', debit: '1000.00', credit: '0.00' },
          { accountCode: creditCoa.code, description: 'uji', debit: '0.00', credit: '1000.00' },
        ],
      });
      createdJournalIds.push(j.id);
    }
  });

  afterAll(async () => {
    await prisma.journalEntry.deleteMany({ where: { id: { in: createdJournalIds } } });
  });

  it('menampilkan jurnal pelunasan BH, penyesuaian rekonsiliasi, pembatalan, dan refund; jurnal Pengeluaran tidak', async () => {
    const res = await request(app)
      .get(`/api/v1/revenue/tax-recap?month=${ym}&includeJournals=true`)
      .set({ Authorization: `Bearer ${bendaharaToken}` });
    expect(res.status).toBe(200);
    const docs = new Set<string>(res.body.data.journals.map((j: any) => j.sourceDocNumber));
    for (const t of REVENUE_TYPES) expect(docs.has(`UJI-JU-${tag}-${t}`)).toBe(true);
    expect(docs.has(`UJI-JU-${tag}-EXPENSE`)).toBe(false);
  });
});
