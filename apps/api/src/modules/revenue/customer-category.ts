import { z } from 'zod';

/** Kategori pelanggan: Bisnis atau Perorangan. */
export const customerCategorySchema = z.enum(['BISNIS', 'PERORANGAN']);

/** Perorangan selalu bertipe INDIVIDUAL, Bisnis tidak boleh bertipe INDIVIDUAL. */
export function resolveCustomerCategory(category: string | undefined, organizationType: string) {
  const cat = category ?? (organizationType === 'INDIVIDUAL' ? 'PERORANGAN' : 'BISNIS');
  const orgType = cat === 'PERORANGAN' ? 'INDIVIDUAL' : organizationType === 'INDIVIDUAL' ? 'CORPORATE' : organizationType;
  return { category: cat, organizationType: orgType };
}

/** NPWP 15 digit (format lama) atau 16 digit (NIK/NPWP baru), tanda baca diabaikan. */
export function isValidNpwp(v: string | null | undefined): boolean {
  const digits = String(v ?? '').replace(/\D/g, '');
  return digits.length === 15 || digits.length === 16;
}

/** Data pelanggan Bisnis lengkap kalau NPWP, PIC, email, telepon, dan alamat sudah terisi. Perorangan selalu lengkap. */
export function isCustomerDataComplete(c: {
  category: string;
  taxIdNpwp: string | null;
  contactPerson: string;
  email: string;
  phone: string;
  address: string;
}) {
  if (c.category === 'PERORANGAN') return true;
  return (
    isValidNpwp(c.taxIdNpwp) &&
    c.contactPerson.trim().length >= 2 &&
    z.string().email().safeParse(c.email).success &&
    c.phone.trim().length >= 6 &&
    c.address.trim().length >= 5
  );
}
