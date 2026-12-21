/**
 * Pelanggan baru yang diketik manual (invoice dan input pendapatan harian): kategori dan jenis dipilih
 * lewat satu dropdown. Perorangan selalu bertipe INDIVIDUAL; Bisnis memilih jenis organisasinya.
 */
export type CustomerKind = 'PERORANGAN' | 'CORPORATE' | 'GOVERNMENT' | 'SOE_BUMN' | 'INTERNAL_UT';

export type CustomerKindOption = { value: CustomerKind; label: string; short: string; hint: string; profile: string };

export const CUSTOMER_KIND_GROUPS: Array<{ label: string; options: CustomerKindOption[] }> = [
  {
    label: 'Perorangan',
    options: [{ value: 'PERORANGAN', label: 'Perorangan', short: 'Perorangan', hint: 'Pribadi, NPWP tidak wajib', profile: 'FP_040_UMUM' }],
  },
  {
    label: 'Bisnis',
    options: [
      { value: 'CORPORATE', label: 'Bisnis · Perusahaan', short: 'Perusahaan', hint: 'Swasta, wajib NPWP', profile: 'FP_040_UMUM' },
      { value: 'GOVERNMENT', label: 'Bisnis · Instansi Pemerintah', short: 'Instansi Pemerintah', hint: 'Kementerian, pemda, lembaga', profile: 'FP_020_INSTANSI' },
      { value: 'SOE_BUMN', label: 'Bisnis · BUMN', short: 'BUMN', hint: 'Badan usaha milik negara', profile: 'FP_030_BUMN' },
      { value: 'INTERNAL_UT', label: 'Bisnis · Internal UT', short: 'Internal UT', hint: 'Unit di lingkungan UT', profile: 'INTERNAL_UT' },
    ],
  },
];

export function customerKindPayload(kind: CustomerKind) {
  return kind === 'PERORANGAN'
    ? { category: 'PERORANGAN' as const, organizationType: 'INDIVIDUAL' }
    : { category: 'BISNIS' as const, organizationType: kind };
}

export function customerKindProfile(kind: CustomerKind | ''): string {
  for (const g of CUSTOMER_KIND_GROUPS) for (const o of g.options) if (o.value === kind) return o.profile;
  return 'FP_040_UMUM';
}
