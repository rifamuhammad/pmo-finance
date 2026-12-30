import { prisma } from '../../shared/prisma.js';

// KSU mengelola rekap seluruh PMO. Peran pusat tidak diberi unit oleh Manajemen Akses.
export const HONOR_UNITS = ['KSU', 'BU-PUSAT'];
const centralRoles = ['BENDAHARA', 'FINANCE_MANAGER', 'GM_PMO', 'TAX_OFFICER', 'ACCOUNTING', 'AUDITOR', 'SUPER_ADMIN'];
const viewPermissions = ['costrequest:view', 'procurement:view', 'procurement:approve', 'procurement:finalize', 'accounting:view', 'accounting:manage', 'expense:view'];

export function honorariumAccess(user: {
  roleCode: string;
  isActive: boolean;
  businessUnit: { code: string; isActive: boolean } | null;
  role: { permissions: string[] };
}) {
  const { businessUnit: unit, roleCode, role } = user;
  const has = (permission: string) => role.permissions.includes('*') || role.permissions.includes(permission);
  const ksu = unit && unit.isActive && HONOR_UNITS.includes(unit.code);
  const central = centralRoles.includes(roleCode) && (!unit || !!ksu);
  const secretariat = !!ksu && (roleCode === 'UNIT_MANAGER' || has('costrequest:create'));
  const view = user.isActive && (central || secretariat) && viewPermissions.some(has);
  const manage = view && ['FINANCE_MANAGER', 'SUPER_ADMIN'].includes(roleCode) && has('procurement:approve');
  const employees = view && (manage || roleCode === 'BENDAHARA' || secretariat);
  return { view, employees, manage };
}

export async function currentHonorariumAccess(actor: NonNullable<Express.Request['user']>) {
  const current = await prisma.user.findUnique({
    where: { id: actor.userId },
    select: {
      roleCode: true, businessUnitId: true, isActive: true,
      businessUnit: { select: { code: true, isActive: true } },
      role: { select: { permissions: true } },
    },
  });
  if (!current || current.roleCode !== actor.roleCode || current.businessUnitId !== (actor.businessUnitId ?? null)) {
    return { view: false, employees: false, manage: false };
  }
  return honorariumAccess(current);
}
