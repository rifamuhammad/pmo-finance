import type { Prisma } from '@prisma/client';
import { dateInJakarta, monthBounds } from './bankBook.js';

const sourceModules: Record<string, string> = {
  COST_REQUEST_PAYMENT: 'COST_REQUEST',
  HONORARIUM_PAYMENT: 'HONORARIUM',
  PERJADIN_ADVANCE: 'PERJADIN',
  PERJADIN_SETTLEMENT: 'PERJADIN',
  BLOCK_GRANT: 'BLOCK_GRANT',
  BLOCK_GRANT_RECEIPT: 'BLOCK_GRANT',
  CUSTOMER_INVOICE: 'REVENUE_INVOICE',
  DIRECT_RECEIPT: 'REVENUE_PAYMENT',
  DAILY_REVENUE_SETTLEMENT: 'REVENUE_PAYMENT',
  DAILY_REVENUE_RECON_ADJ: 'REVENUE_PAYMENT',
  TAX_REMITTANCE: 'TAX_REMITTANCE',
};

export async function lpjAttachments(db: Prisma.TransactionClient, month: string) {
  const { start, end } = monthBounds(month);
  const journals = await db.journalEntry.findMany({
    where: { entryDate: { gte: start, lt: end }, status: { in: ['POSTED', 'REVERSED'] } },
    select: { id: true, sourceType: true, sourceId: true, journalNumber: true },
    orderBy: { journalNumber: 'asc' },
  });
  const links = new Map<string, Map<string, Set<string>>>();
  function link(module: string, id: string, journal: string) {
    if (!links.has(module)) links.set(module, new Map());
    const entities = links.get(module)!;
    if (!entities.has(id)) entities.set(id, new Set());
    entities.get(id)!.add(journal);
  }
  const journalNumbers = new Map(journals.map(j => [j.id, j.journalNumber]));
  for (const j of journals) {
    const module = sourceModules[j.sourceType];
    if (!module) continue;
    link(module, j.id, j.journalNumber);
    if (j.sourceId) link(module, j.sourceId, j.journalNumber);
  }
  // PAYMENT can refer to an invoice. Resolve the payment and its proof lines via journalEntryId.
  const payments = await db.payment.findMany({
    where: { OR: [
      { journalEntryId: { in: [...journalNumbers.keys()] } },
      { id: { in: [...(links.get('REVENUE_PAYMENT')?.keys() ?? [])] } },
    ] },
    select: { id: true, journalEntryId: true, customerInvoiceId: true, sourceLines: { select: { id: true } } },
  });
  for (const payment of payments) {
    const number = payment.journalEntryId && journalNumbers.get(payment.journalEntryId);
    if (number) link('REVENUE_PAYMENT', payment.id, number);
    for (const journal of links.get('REVENUE_PAYMENT')?.get(payment.id) ?? []) {
      for (const line of payment.sourceLines) link('REVENUE_PAYMENT', line.id, journal);
      if (payment.customerInvoiceId) link('REVENUE_INVOICE', payment.customerInvoiceId, journal);
    }
  }
  const targets: Prisma.FileAttachmentWhereInput[] = [];
  for (const [module, ids] of links) {
    targets.push({ module, entityId: { in: [...ids.keys()] } });
    if (module === 'HONORARIUM') {
      for (const id of ids.keys()) targets.push({ module, entityId: { startsWith: id + ':' } });
    }
  }
  const files = await db.fileAttachment.findMany({
    where: { OR: [...targets, { createdAt: { gte: start, lt: end } }] },
    select: {
      id: true, displayName: true, module: true, entityId: true, documentType: true,
      mimeType: true, sizeBytes: true, uploadedByName: true, createdAt: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const mapped = files.map(({createdAt, ...file}) => {
    const key = file.module === 'HONORARIUM' ? file.entityId.split(':')[0] : file.entityId;
    const numbers = links.get(file.module)?.get(key);
    return { ...file, uploadedAt: dateInJakarta.format(createdAt), journals: [...(numbers ?? [])].sort() };
  });
  return {
    linked: mapped.filter(file => file.journals.length),
    review: mapped.filter(file => !file.journals.length),
  };
}
