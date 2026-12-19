/**
 * Dokumen yang belum sampai ke tahap role lain tidak ditampilkan ke role itu.
 * Draft (semua dokumen) dan catatan harian yang belum dilengkapi invoice masih milik Staf Unit,
 * jadi Bendahara, Manajer Unit, dan role lain belum melihatnya.
 */
export function notYetForReviewerWhere(roleCode: string | null | undefined): Record<string, unknown> {
  if (roleCode === 'STAFF_UNIT') return {};
  return {
    NOT: [
      { approvalStatus: 'DRAFT' },
      { revenueType: { not: null }, approvalStatus: 'PENDING_APPROVAL', customerInvoiceId: null },
      // Lengkapi Data Pelanggan: pelanggan Bisnis baru belum dilengkapi Staf Unit.
      { revenueType: { not: null }, approvalStatus: 'PENDING_APPROVAL', customerDataPending: true },
    ],
  };
}

export function invoiceNotYetForReviewerWhere(roleCode: string | null | undefined): Record<string, unknown> {
  if (roleCode === 'STAFF_UNIT') return {};
  return { NOT: { approvalStatus: 'DRAFT' } };
}

/**
 * Catatan harian yang sudah sampai di Bendahara: invoice sudah dilengkapi (alur sekarang)
 * dan data pelanggannya lengkap, atau sudah Terverifikasi Manajer Unit (catatan lama). Hanya catatan ini yang bisa direkonsiliasi,
 * dicatat selisihnya, dan difinalisasi.
 */
export const READY_FOR_TREASURER_WHERE = {
  OR: [
    { approvalStatus: 'UNIT_VERIFIED' },
    { approvalStatus: 'PENDING_APPROVAL', customerInvoiceId: { not: null }, customerDataPending: false },
  ],
};

export function isReadyForTreasurerPayment(p: { approvalStatus: string; customerInvoiceId?: string | null; customerDataPending?: boolean }): boolean {
  return p.approvalStatus === 'UNIT_VERIFIED' || (p.approvalStatus === 'PENDING_APPROVAL' && Boolean(p.customerInvoiceId) && !p.customerDataPending);
}
