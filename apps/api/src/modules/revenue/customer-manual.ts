import { z } from 'zod';
import { prisma } from '../../shared/prisma.js';
import { recordAuditLog } from '../../shared/audit.js';
import { resolveCustomerCategory } from './customer-category.js';

/** Pelanggan baru yang diketik manual: nama dan kategori (Bisnis beserta jenisnya, atau Perorangan). */
export const newCustomerSchema = z
  .object({
    name: z.string().trim().min(3, 'Nama pelanggan baru minimal 3 huruf.').max(200),
    category: z.enum(['BISNIS', 'PERORANGAN'], { required_error: 'Pilih kategori pelanggan: Bisnis atau Perorangan.' }),
    organizationType: z.enum(['CORPORATE', 'GOVERNMENT', 'SOE_BUMN', 'INDIVIDUAL', 'INTERNAL_UT']).default('INDIVIDUAL'),
  })
  .strict();

/**
 * Pelanggan yang belum tercatat bisa diketik manual (invoice dan nama pembayar pendapatan harian) dan langsung tersimpan di master.
 * Kalau namanya sudah ada di master (tanpa beda huruf besar kecil), pelanggan itu yang dipakai supaya tidak dobel.
 * Pelanggan Bisnis baru belum lengkap datanya: Staf Unit melengkapinya dulu sebelum Buku Harian terkirim ke Bendahara.
 */
export async function findOrCreateManualCustomer(req: any, raw: { name: string; category: 'BISNIS' | 'PERORANGAN'; organizationType: string }) {
  const name = raw.name.trim().replace(/\s+/g, ' ');
  const existing = await prisma.customer.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
  if (existing) return existing;
  const input = resolveCustomerCategory(raw.category, raw.organizationType);
  const profile =
    input.organizationType === 'GOVERNMENT'
      ? 'FP_020_INSTANSI'
      : input.organizationType === 'SOE_BUMN'
        ? 'FP_030_BUMN'
        : input.organizationType === 'INTERNAL_UT'
          ? 'INTERNAL_UT'
          : 'FP_040_UMUM';
  for (let attempt = 0; ; attempt += 1) {
    const codes = await prisma.customer.findMany({ select: { code: true } });
    const maxSeq = codes.reduce((m, c) => Math.max(m, Number(String(c.code).match(/(\d+)$/)?.[1] ?? 0)), 0);
    const code = `CUST-${String(maxSeq + 1 + attempt).padStart(4, '0')}`;
    try {
      const created = await prisma.customer.create({
        data: {
          code,
          name,
          category: input.category,
          dataComplete: input.category === 'PERORANGAN',
          organizationType: input.organizationType,
          taxCollectorProfile: profile,
          contactPerson: name,
          email: '',
          phone: '',
          address: '-',
          isDemoData: false,
        },
      });
      await recordAuditLog({
        actorId: req.user!.userId,
        actorName: req.user!.fullName,
        actorRole: req.user!.roleCode,
        action: 'CUSTOMER_CREATED',
        module: 'REVENUE',
        entityType: 'Customer',
        entityId: created.id,
        entityCode: created.code,
        summary: `Pelanggan baru ${created.code} (${created.name}) diinput manual`,
        afterData: { code: created.code, name: created.name, category: created.category, organizationType: created.organizationType },
        requestId: req.requestId,
      });
      return created;
    } catch (err: any) {
      if (err?.code !== 'P2002' || attempt >= 3) throw err;
    }
  }
}
