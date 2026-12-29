import { PrismaClient } from '@prisma/client';

/**
 * Daftar role dan permission (FIN-37).
 *
 * File ini satu-satunya sumber role inti. `prisma/seed.ts` dan `syncCoreRoles` membaca dari sini.
 * Saat server start, permission role inti di database ditimpa sesuai file ini, jadi perubahan
 * hak akses role inti dilakukan di sini, bukan lewat UI admin.
 */

/** Role yang terikat ke satu unit bisnis. Data mereka selalu difilter `businessUnitId` dari token. */
export const UNIT_SCOPED_ROLES: readonly string[] = ['UNIT_MANAGER', 'STAFF_UNIT'];

export function isUnitScopedRole(roleCode: string | null | undefined): boolean {
  return !!roleCode && UNIT_SCOPED_ROLES.includes(roleCode);
}

/** Role lama yang dilebur ke STAFF_UNIT (keputusan 8 Desember 2026). */
export const RETIRED_ROLES: readonly string[] = ['REVENUE_OPERATOR', 'CASHIER'];
export const RETIRED_ROLE_SUCCESSOR = 'STAFF_UNIT';

/**
 * Peta permission Iterasi 1 (docs/iterasi-1/security.md bagian 4.2), diturunkan dari use case FIN-17 dan FIN-18.
 * Untuk enam aktor use case, pemegang permission di peta ini persis seperti yang tertulis di sini.
 * Role di luar use case (SUPER_ADMIN, ACCOUNTING, TAX_OFFICER, AUDITOR) tidak diatur oleh peta ini.
 */
export const ITERASI_1_PERMISSION_MAP: Record<string, readonly string[]> = {
  // FIN-22, FIN-23 Block Grant
  'blockgrant:view': ['BENDAHARA', 'GM_PMO', 'FINANCE_MANAGER'],
  'blockgrant:create': ['BENDAHARA'],
  'blockgrant:reconcile': ['BENDAHARA'],
  'blockgrant:approve': ['GM_PMO'],
  // FIN-24 Alokasi Budget Unit
  'allocation:view': ['BENDAHARA', 'UNIT_MANAGER'],
  'allocation:create': ['BENDAHARA'],
  // FIN-25 Pengajuan Cost
  'costrequest:view': ['STAFF_UNIT', 'UNIT_MANAGER'],
  'costrequest:create': ['STAFF_UNIT'],
  'costrequest:submit': ['STAFF_UNIT'],
  'costrequest:approve': ['UNIT_MANAGER'],
  // FIN-26 Pengadaan
  'procurement:view': ['PROCUREMENT', 'FINANCE_MANAGER', 'GM_PMO', 'BENDAHARA'],
  'procurement:create': ['PROCUREMENT'],
  'procurement:submit': ['PROCUREMENT'],
  'procurement:approve': ['FINANCE_MANAGER', 'GM_PMO'],
  'procurement:finalize': ['BENDAHARA'],
  // FIN-27, FIN-28 Pengeluaran
  'expense:create': ['BENDAHARA'],
  'expense:view': ['BENDAHARA', 'GM_PMO', 'FINANCE_MANAGER', 'UNIT_MANAGER'],
  'expense:export': ['BENDAHARA', 'GM_PMO', 'FINANCE_MANAGER', 'UNIT_MANAGER'],
  // FIN-29 Target Pendapatan
  'revenuetarget:create': ['GM_PMO'],
  // FIN-36: target dilihat di laporan oleh 4 role; Manager Unit hanya unitnya sendiri (keputusan Nafis 10 Des 2026).
  'revenuetarget:view': ['GM_PMO', 'BENDAHARA', 'FINANCE_MANAGER', 'UNIT_MANAGER'],
  // FIN-30 Input Pendapatan Harian
  'revenue:create': ['STAFF_UNIT'],
  'revenue:submit': ['STAFF_UNIT'],
  // FIN-31, FIN-40 Rekening Koran
  'bankstatement:import': ['BENDAHARA'],
  'accounting:bank:view': ['BENDAHARA'],
  'revenuerecap:view': ['BENDAHARA'],
  // FIN-32 Rekonsiliasi
  'revenue:reconcile': ['BENDAHARA'],
  // FIN-33 Selisih
  'discrepancy:create': ['BENDAHARA', 'UNIT_MANAGER'],
  // FIN-34 Verifikasi
  'revenue:verify': ['UNIT_MANAGER'],
  'revenue:finalize': ['BENDAHARA'],
  // FIN-35 Piutang
  'receivable:view': ['FINANCE_MANAGER'],
  'receivable:remind': ['FINANCE_MANAGER'],
  // FIN-36 Laporan
  'revenuereport:view': ['BENDAHARA', 'FINANCE_MANAGER', 'GM_PMO', 'UNIT_MANAGER'],
};

/** Enam aktor use case Iterasi 1. Pemegang permission di ITERASI_1_PERMISSION_MAP diatur ketat untuk role ini. */
export const ITERASI_1_ACTOR_ROLES: readonly string[] = [
  'GM_PMO',
  'FINANCE_MANAGER',
  'UNIT_MANAGER',
  'PROCUREMENT',
  'BENDAHARA',
  'STAFF_UNIT',
];

type RoleMeta = {
  name: string;
  description: string;
  approvalLimit: string;
  /** Permission modul lama yang masih dipakai endpoint sekarang. Nama yang ada di peta Iterasi 1 diabaikan. */
  legacyPermissions: string[];
};

const ROLE_META: Record<string, RoleMeta> = {
  SUPER_ADMIN: {
    name: 'Super Admin / System Administrator',
    description: 'Pengelola master data, role, dan akun pengguna untuk administrasi sistem. Tidak dipakai sebagai penyetuju di alur Iterasi 1.',
    approvalLimit: '0.00',
    legacyPermissions: ['*'],
  },
  GM_PMO: {
    name: 'General Manager PMO UTama',
    description:
      'Pimpinan PMO UTama. Menyetujui block grant dan pengadaan, menetapkan target pendapatan, melihat target vs realisasi dan laporan periodik.',
    approvalLimit: '5000000000.00',
    legacyPermissions: [
      'dashboard:view',
      'approval:view',
      'approval:action',
      'budget:view',
      'budget:create',
      'budget:submit',
      'budget:approve',
      'expense:approve',
      'revenue:view',
      'payment:view',
      'cashier:view',
      'reconciliation:view',
      'accounting:view',
      'accounting:manage',
      'accounting:post',
      'report:view',
      'report:export',
      'strategy:view',
      'strategy:manage',
      'audit:view',
      'admin:view',
    ],
  },
  FINANCE_MANAGER: {
    name: 'Manajer Keuangan',
    description:
      'Atasan Bendahara di divisi Finance. Menyetujui pengadaan, melihat laporan periodik, dan memantau piutang. Hak bayar, rekonsiliasi, dan finalisasi pendapatan dipegang Bendahara.',
    approvalLimit: '250000000.00',
    legacyPermissions: [
      'dashboard:view',
      'approval:view',
      'approval:action',
      'budget:view',
      'budget:create',
      'budget:submit',
      'budget:approve',
      'expense:approve',
      'revenue:view',
      'payment:view',
      'cashier:view',
      'reconciliation:view',
      'accounting:view',
      'accounting:manage',
      'accounting:post',
      'report:view',
      'report:export',
      'strategy:view',
      'strategy:manage',
      'audit:view',
      'admin:view',
    ],
  },
  BENDAHARA: {
    name: 'Bendahara',
    description:
      'Divisi Finance, atasannya Manajer Keuangan. Mengelola block grant, alokasi budget unit, pembayaran pengeluaran, import rekening koran, rekonsiliasi, pencatatan selisih, dan finalisasi pendapatan.',
    approvalLimit: '0.00',
    legacyPermissions: [
      'dashboard:view',
      'approval:view',
      'budget:view',
      'expense:pay',
      'revenue:view',
      'payment:view',
      'payment:approve',
      'cashier:view',
      'reconciliation:view',
      'reconciliation:manage',
      'report:view',
      'report:export',
    ],
  },
  UNIT_MANAGER: {
    name: 'Manajer Unit',
    description:
      'Kepala unit bisnis, terikat ke satu unit. Menyetujui pengajuan cost unitnya, memberi penjelasan selisih, dan memverifikasi pendapatan unitnya.',
    approvalLimit: '10000000.00',
    legacyPermissions: [
      'dashboard:view',
      'approval:view',
      'budget:view',
      'budget:create',
      'budget:submit',
      'revenue:view',
      'payment:view',
      'report:view',
    ],
  },
  STAFF_UNIT: {
    name: 'Staf Unit',
    description:
      'Staf operasional unit bisnis, terikat ke satu unit. Menginput pendapatan harian beserta bukti pembayaran dan membuat pengajuan cost unitnya. Menggantikan Operator Penerimaan dan Petugas Kasir.',
    approvalLimit: '0.00',
    legacyPermissions: [
      'dashboard:view',
      'revenue:view',
      'payment:view',
      'payment:create',
      'cashier:view',
      'cashier:operate',
      'report:view',
    ],
  },
  PROCUREMENT: {
    name: 'Purchasing / Staf Pengadaan',
    description: 'Membuat dan mengajukan pengadaan barang atau jasa, termasuk komparasi vendor, PO, dan penerimaan barang.',
    approvalLimit: '15000000.00',
    legacyPermissions: ['dashboard:view', 'budget:view', 'report:view'],
  },
  ACCOUNTING: {
    name: 'Accounting / Staf Akuntansi',
    description:
      'Pencatatan faktur vendor (AP), buku besar (GL), jurnal penyesuaian double-entry, analisis umur piutang & utang (AR/AP Aging), penyusutan aset tetap, dan penutupan buku.',
    approvalLimit: '0.00',
    legacyPermissions: [
      'dashboard:view',
      'budget:view',
      'procurement:view',
      'expense:view',
      'revenue:view',
      'payment:view',
      'reconciliation:view',
      'reconciliation:manage',
      'accounting:view',
      'accounting:manage',
      'accounting:post',
      'report:view',
      'report:export',
      'audit:view',
    ],
  },
  TAX_OFFICER: {
    name: 'Staf Pajak / Tax Compliance',
    description:
      'Pengecekan faktur PPN masukan (AP) & keluaran (AR), bukti potong PPh 21/23/Final, pembukuan akun kewajiban pajak, dan SPT masa.',
    approvalLimit: '0.00',
    legacyPermissions: [
      'dashboard:view',
      'procurement:view',
      'expense:view',
      'revenue:view',
      'payment:view',
      'accounting:view',
      'accounting:manage',
      'report:view',
      'report:export',
    ],
  },
  AUDITOR: {
    name: 'Internal Auditor / SPI PTNBH UT',
    description:
      'Pengawas independen Satuan Pengawas Internal (SPI) PTNBH Universitas Terbuka. Akses 100% Read-Only untuk memantau transparansi keuangan dan kepatuhan SOP lintas role.',
    approvalLimit: '0.00',
    legacyPermissions: [
      'dashboard:view',
      'approval:view',
      'budget:view',
      'procurement:view',
      'expense:view',
      'revenue:view',
      'payment:view',
      'cashier:view',
      'reconciliation:view',
      'accounting:view',
      'report:view',
      'report:export',
      'strategy:view',
      'audit:view',
      'admin:view',
    ],
  },
};

function buildPermissions(code: string, meta: RoleMeta): string[] {
  if (!ITERASI_1_ACTOR_ROLES.includes(code)) return [...meta.legacyPermissions];
  const legacy = meta.legacyPermissions.filter((p) => !(p in ITERASI_1_PERMISSION_MAP));
  const iterasi1 = Object.entries(ITERASI_1_PERMISSION_MAP)
    .filter(([, roles]) => roles.includes(code))
    .map(([permission]) => permission);
  return Array.from(new Set([...legacy, ...iterasi1]));
}

export const CORE_ROLES_PERMISSIONS: Record<
  string,
  { name: string; description: string; approvalLimit: string; permissions: string[] }
> = Object.fromEntries(
  Object.entries(ROLE_META).map(([code, meta]) => [
    code,
    {
      name: meta.name,
      description: meta.description,
      approvalLimit: meta.approvalLimit,
      permissions: buildPermissions(code, meta),
    },
  ])
);

export const CORE_ROLE_CODES: readonly string[] = Object.keys(CORE_ROLES_PERMISSIONS);

/**
 * Pindahkan user dari role lama ke STAFF_UNIT lalu hapus role lama.
 * User tanpa unit dinonaktifkan karena STAFF_UNIT wajib terikat ke satu unit. Admin mengisi unitnya lalu mengaktifkan lagi.
 */
async function retireLegacyRoles(prismaClient: PrismaClient): Promise<void> {
  const affected = await prismaClient.user.findMany({
    where: { roleCode: { in: [...RETIRED_ROLES] } },
    select: { id: true, email: true, roleCode: true, businessUnitId: true, isActive: true },
  });
  const retiredRoleRows = await prismaClient.role.findMany({
    where: { code: { in: [...RETIRED_ROLES] } },
    select: { id: true, code: true },
  });
  if (affected.length === 0 && retiredRoleRows.length === 0) return;

  await prismaClient.$transaction(async (tx) => {
    for (const user of affected) {
      const deactivate = !user.businessUnitId;
      const updated = await tx.user.update({
        where: { id: user.id },
        data: { roleCode: RETIRED_ROLE_SUCCESSOR, ...(deactivate ? { isActive: false } : {}) },
        select: { id: true, email: true, roleCode: true, businessUnitId: true, isActive: true },
      });
      await tx.auditLog.create({
        data: {
          actorName: 'SYSTEM',
          actorRole: 'SYSTEM',
          action: 'USER_ROLE_MIGRATED',
          module: 'ADMIN',
          entityType: 'User',
          entityId: user.id,
          entityCode: user.email,
          summary: deactivate
            ? `Peran ${user.roleCode} dilebur ke ${RETIRED_ROLE_SUCCESSOR}. Akun dinonaktifkan sampai unit bisnis diisi.`
            : `Peran ${user.roleCode} dilebur ke ${RETIRED_ROLE_SUCCESSOR}.`,
          beforeData: user,
          afterData: updated,
        },
      });
    }
    for (const role of retiredRoleRows) {
      await tx.role.delete({ where: { id: role.id } });
      await tx.auditLog.create({
        data: {
          actorName: 'SYSTEM',
          actorRole: 'SYSTEM',
          action: 'ROLE_RETIRED',
          module: 'ADMIN',
          entityType: 'Role',
          entityId: role.id,
          entityCode: role.code,
          summary: `Role ${role.code} dihapus, dilebur ke ${RETIRED_ROLE_SUCCESSOR}.`,
        },
      });
    }
  });
  console.info(`[RBAC Sync] ${affected.length} user dipindah ke ${RETIRED_ROLE_SUCCESSOR}, ${retiredRoleRows.length} role lama dihapus.`);
}

export async function syncCoreRoles(prismaClient: PrismaClient): Promise<void> {
  try {
    for (const [code, meta] of Object.entries(CORE_ROLES_PERMISSIONS)) {
      await prismaClient.role.upsert({
        where: { code },
        create: {
          code,
          name: meta.name,
          description: meta.description,
          approvalLimit: meta.approvalLimit,
          permissions: meta.permissions,
        },
        // Kode adalah acuan: permission role inti ditimpa, bukan digabung, supaya hak yang dicabut benar-benar hilang.
        update: { name: meta.name, description: meta.description, permissions: meta.permissions },
      });
    }
    await retireLegacyRoles(prismaClient);
  } catch (err: any) {
    // Log warning without failing server startup if DB is offline during build
    console.warn('[RBAC Sync] Core roles auto-sync deferred:', err.message);
  }
}
