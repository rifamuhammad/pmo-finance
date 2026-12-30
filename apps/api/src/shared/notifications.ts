import type { PrismaClient } from '@prisma/client';

export type NotificationTone = 'action' | 'warning' | 'success' | 'danger' | 'neutral';
export type NotificationWorkspace = 'PENERIMAAN' | 'PENGELUARAN' | 'AKUNTANSI' | 'SISTEM';

export interface NotificationUserContext {
  userId: string;
  roleCode: string;
  permissions?: string[];
}

export interface PushNotificationInput {
  userId?: string | null;
  roleCode?: string | null;
  title: string;
  message: string;
  category:
    | 'APPROVAL_REQUIRED'
    | 'APPROVAL_REMINDER'
    | 'APPROVAL_RESUBMIT'
    | 'APPROVAL_APPROVED'
    | 'REVISION_REQUIRED'
    | 'TAX_VERIFICATION'
    | 'PROCUREMENT_READY'
    | 'PAYMENT_DISBURSED'
    | 'COMPLIANCE_ALERT'
    | 'SYSTEM_INFO';
  severity?: 'INFO' | 'WARNING' | 'CRITICAL';
  targetUrl: string;
  entityType: string;
  entityId: string;
  supersedePending?: boolean;
}

export interface FormattedNotification {
  id: string;
  userId: string | null;
  roleCode: string | null;
  title: string;
  message: string;
  badgeLabel: string;
  tone: NotificationTone;
  workspace: NotificationWorkspace;
  needsAction: boolean;
  category: string;
  severity: string;
  targetUrl: string;
  entityType: string;
  entityId: string;
  isRead: boolean;
  createdAt: Date | string;
}

/**
 * Strip academic degrees & role tags in parentheses so notifications read like real human prose.
 * Example: "Siti Rahmawati, SE, Ak (Finance Manager)" -> "Siti Rahmawati"
 */
export function shortActorName(fullName?: string | null): string {
  const raw = String(fullName || '').trim();
  if (!raw) return 'Tim PMO';
  const noParens = raw.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const beforeComma = noParens.split(',')[0].trim();
  const noPrefix = beforeComma.replace(/^(Ir\.|Dr\.|dr\.|Prof\.|H\.|Hj\.)\s+/i, '').trim();
  return noPrefix || raw;
}

export function shortUnitCode(unitCode?: string | null): string {
  const code = String(unitCode || '').trim();
  if (!code) return '';
  if (code === 'BU-KLINIK') return 'Klinik';
  return code.replace(/^BU-/i, '');
}

export function formatIdrCompact(amount: unknown): string {
  const num = Math.round(Number(amount || 0));
  return `Rp ${num.toLocaleString('id-ID')}`;
}

export function compactParts(parts: Array<string | null | undefined>): string {
  return parts
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .join(' · ');
}

/**
 * Strict role-based audience filter across all 10 ERP roles.
 * - GM_PMO receives only GM-level escalations (Budget, Strategic PR >= 25jt) + personal notifications (no daily Kwitansi spam).
 * - FINANCE_MANAGER receives Finance-level operational approvals (Expense, PR < 25jt, SPJ, Cashier Discrepancy) + personal.
 * - BENDAHARA receives Penerimaan approvals (Invoice, Kwitansi, Tanda Terima) since FIN-37 + personal.
 * - SUPER_ADMIN monitors Bendahara, Finance + GM queues in addition to personal/system alerts (with isolated per-user read state).
 * - All other roles receive only their personal notifications (userId), exact roleCode notifications, or global system broadcasts.
 */
export function buildNotificationAudienceWhere(user: NotificationUserContext): Record<string, unknown> {
  const notifOr: Array<Record<string, unknown>> = [
    { userId: user.userId },
    { userId: null, roleCode: user.roleCode },
    { userId: null, roleCode: null },
  ];

  if (user.roleCode === 'SUPER_ADMIN') {
    notifOr.push({ userId: null, roleCode: 'BENDAHARA' });
    notifOr.push({ userId: null, roleCode: 'FINANCE_MANAGER' });
    notifOr.push({ userId: null, roleCode: 'GM_PMO' });
  }

  return { OR: notifOr };
}

/**
 * Push a clean notification. When `supersedePending` is true, any previous unread
 * pending/reminder notifications for the same entity & target role are automatically
 * marked read so approvers never see duplicate stacked cards for 1 document.
 */
export async function pushNotification(tx: any, params: PushNotificationInput) {
  if (params.supersedePending) {
    const supersedeWhere: Record<string, unknown> = {
      entityType: params.entityType,
      entityId: params.entityId,
      isRead: false,
    };
    if (params.roleCode) {
      supersedeWhere.roleCode = params.roleCode;
    } else if (params.userId) {
      supersedeWhere.userId = params.userId;
    }
    await tx.notification.updateMany({
      where: supersedeWhere,
      data: { isRead: true },
    });
  }

  return tx.notification.create({
    data: {
      userId: params.userId ?? null,
      roleCode: params.roleCode ?? null,
      title: params.title,
      message: params.message,
      category: params.category,
      severity: params.severity || 'INFO',
      targetUrl: params.targetUrl,
      entityType: params.entityType,
      entityId: params.entityId,
      isRead: false,
    },
  });
}

/**
 * Mark all open notifications for a document as resolved once approved/rejected/voided/paid.
 */
export async function resolveEntityNotifications(
  tx: any,
  entityType: string,
  entityId: string,
  roleCode?: string
) {
  const where: Record<string, unknown> = {
    entityType,
    entityId,
    isRead: false,
  };
  if (roleCode) {
    where.roleCode = roleCode;
  }
  await tx.notification.updateMany({
    where,
    data: { isRead: true },
  });
}

function inferWorkspace(n: { targetUrl: string; entityType: string; category: string }): NotificationWorkspace {
  const url = String(n.targetUrl || '');
  if (url.startsWith('/revenue') || url.startsWith('/penerimaan')) return 'PENERIMAAN';
  if (['Payment', 'CustomerInvoice', 'CashierSession', 'RevenueDiscrepancy'].includes(n.entityType)) return 'PENERIMAAN';
  if (
    url.startsWith('/laporan') ||
    url.startsWith('/accounting') ||
    ['FiscalPeriod', 'JournalEntry', 'LpjPackageVersion'].includes(n.entityType)
  ) {
    return 'AKUNTANSI';
  }
  if (
    url.startsWith('/pengeluaran') ||
    url.startsWith('/budgets') ||
    url.startsWith('/procurement') ||
    url.startsWith('/petty-cash') ||
    url.startsWith('/approvals') ||
    url.startsWith('/assets') ||
    url.startsWith('/hris') ||
    [
      'Budget',
      'PurchaseRequest',
      'Expense',
      'PettyCashSubmission',
      'BlockGrant',
      'CostRequest',
      'Honorarium',
      'Perjadin',
      'TaxRemittance',
    ].includes(n.entityType)
  ) {
    return 'PENGELUARAN';
  }
  return 'SISTEM';
}

function normalizeTargetUrl(n: { targetUrl: string; title: string; entityType: string }): string {
  const url = String(n.targetUrl || '/dashboard');
  if (n.entityType === 'Payment' && url.startsWith('/revenue?tab=buku_harian')) {
    const isOfficialKwitansi = /\/KU(-UM)?\//i.test(n.title) || /Kwitansi/i.test(n.title);
    if (isOfficialKwitansi) {
      return url.replace('tab=buku_harian', 'tab=kwitansi');
    }
  }
  return url;
}

function cleanLegacyTitleAndMessage(n: {
  title: string;
  message: string;
  category: string;
  severity: string;
  entityType: string;
}): {
  title: string;
  message: string;
  badgeLabel: string;
  tone: NotificationTone;
  needsAction: boolean;
} {
  let title = String(n.title || '').trim();
  let message = String(n.message || '').trim();
  const cat = String(n.category || '');

  let badgeLabel = 'Info';
  let tone: NotificationTone = 'neutral';
  let needsAction = false;

  // 1. Determine crisp badge, tone, and needsAction
  const remindMatch = title.match(/Pengingat Approval .*?\((\d+x)\):\s*(.+)/i);
  const newApprovalMatch = title.match(/^Approval\s+(.+?)\s+(?:Baru|Pembayaran|Terbit Ulang):\s*(.+)/i);
  const approvedMatch = title.match(/^(.+?)\s+Disetujui:\s*(.+)/i);
  const revisionMatch = title.match(/^Revisi\s+(.+?)\s+Diperlukan:\s*(.+)/i);
  const resubmitMatch = title.match(/^Pengajuan Ulang\s+(.+?):\s*(.+)/i);

  if (cat === 'APPROVAL_REMINDER' || remindMatch) {
    const countMatch =
      title.match(/(\d+)x/i) ||
      message.match(/\((\d+)x\)/i) ||
      message.match(/ke-(\d+)/i);
    badgeLabel = countMatch ? `Pengingat ${countMatch[1]}x` : 'Pengingat';
    tone = 'warning';
    needsAction = true;
    if (remindMatch) {
      const kind = title.includes('Invoice')
        ? 'Invoice'
        : title.includes('Uang Muka')
          ? 'Kwitansi DP'
          : title.includes('Catatan')
            ? 'Buku Harian'
            : 'Kwitansi';
      title = `${kind} ${remindMatch[2].trim()}`;
    }
  } else if (cat === 'APPROVAL_RESUBMIT' || resubmitMatch) {
    badgeLabel = 'Diajukan Ulang';
    tone = 'action';
    needsAction = true;
    if (resubmitMatch) {
      title = `${resubmitMatch[1].trim()} ${resubmitMatch[2].trim()}`;
    }
  } else if (cat === 'REVISION_REQUIRED' || revisionMatch) {
    badgeLabel = 'Perlu Revisi';
    tone = 'danger';
    needsAction = true;
    if (revisionMatch) {
      title = `${revisionMatch[1].trim()} ${revisionMatch[2].trim()}`;
    }
  } else if (cat === 'APPROVAL_APPROVED' || approvedMatch) {
    badgeLabel = 'Disetujui';
    tone = 'success';
    needsAction = false;
    if (approvedMatch) {
      title = `${approvedMatch[1].trim()} ${approvedMatch[2].trim()}`;
    }
  } else if (cat === 'TAX_VERIFICATION') {
    badgeLabel = 'Verifikasi Pajak';
    tone = 'action';
    needsAction = true;
  } else if (cat === 'PROCUREMENT_READY') {
    badgeLabel = 'Siap Proses PO';
    tone = 'action';
    needsAction = true;
  } else if (cat === 'PAYMENT_DISBURSED') {
    badgeLabel = 'Dicairkan';
    tone = 'success';
    needsAction = false;
  } else if (cat === 'COMPLIANCE_ALERT') {
    badgeLabel = 'Perlu Tinjauan';
    tone = 'warning';
    needsAction = true;
  } else if (cat === 'APPROVAL_REQUIRED' || cat === 'APPROVAL_PENERIMAAN' || newApprovalMatch) {
    badgeLabel = 'Perlu Persetujuan';
    tone = 'action';
    needsAction = true;
    if (newApprovalMatch) {
      title = `${newApprovalMatch[1].trim()} ${newApprovalMatch[2].trim()}`;
    }
  } else if (cat === 'SYSTEM_INFO') {
    badgeLabel = 'Info';
    tone = 'neutral';
    needsAction = false;
  }

  // Block grant memakai istilah Konfirmasi, bukan Persetujuan (FIN-46).
  if (n.entityType === 'BlockGrant') {
    if (badgeLabel === 'Perlu Persetujuan') badgeLabel = 'Perlu Konfirmasi';
    else if (badgeLabel === 'Disetujui') badgeLabel = 'Dikonfirmasi';
  }

  // 2. Clean up verbose legacy message phrasing (strip degrees, role brackets, repeated doc no, boilerplate)
  message = message
    .replace(/\s*\((Finance Manager|Operator Penerimaan|GM PMO|Unit Manager|Petugas Kasir|Procurement Officer|Accounting Officer|Tax Officer|Internal Auditor|Super Admin|Manager Divisi [^)]+|Manajer Keuangan|Manajer Unit[^)]*|Staf Unit[^)]*|Bendahara)\)/gi, '')
    .replace(/,\s*(SE|Ak|M\.Kom|MBA|CPA|CIA|BKP|S\.Kom)(?=[\s.,]|$)/g, '')
    .replace(/\bBU-KLINIK\b/g, 'Klinik')
    .replace(/\bBU-(MICE|ITS|TCI)\b/g, '$1')
    .replace(/\s*Menunggu persetujuan sebelum dicetak\s*&\s*diposting\.?/gi, '')
    .replace(/\s*Jurnal telah diposting ke BKU\s*&\s*tombol Cetak kini aktif\.?/gi, ' · Siap dicetak.')
    .replace(/\s*Jurnal telah diposting dan tombol Cetak Invoice kini aktif\.?/gi, ' · Siap dicetak.')
    .replace(/\s*agar dapat segera dicetak\.?/gi, '')
    .replace(/\s+telah menyetujui\s+/gi, ' menyetujui ')
    .replace(/\s+mengajukan penerbitan\s+/gi, ' mengajukan ')
    .replace(/\s+sebesar\s+/gi, ' · ')
    .replace(/\s*\(\s*([^()]+?)\s+-\s+([^()]+?)\s*\)\s*/g, ' · $1 · $2 ')
    .replace(/,\s*(Rp\s[\d.]+)/g, ' · $1')
    .replace(/\s*·\s*·\s*/g, ' · ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Remove duplicated doc number inside message when it is already shown in title
  const docCodeMatch = title.match(/(No\.\d+\/[A-Z-]+\/[A-Z]+\/\d{2}-\d{4}|(?:BDG|PR|PO|EXP|GUP|TUP|SFT|IMP-BNK|FP)-[A-Z0-9-]+)/i);
  if (docCodeMatch) {
    const escaped = docCodeMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    message = message
      .replace(new RegExp(`(Kwitansi Uang Muka|Kwitansi|Invoice|Catatan Buku Harian|Tanda Terima)?\\s*${escaped}\\s*`, 'gi'), ' ')
      .replace(/\s*\(\s*([^()]{2,80})\s*\)\.?/g, ' · $1')
      .replace(/\s*\.\s*·/g, ' ·')
      .replace(/\s+·\s*/g, ' · ')
      .replace(/\s*·\s*·\s*/g, ' · ')
      .replace(/\s{2,}/g, ' ')
      .replace(/^·\s*/, '')
      .trim();
  }

  // Natural Indonesian phrasing for legacy approved / submitted rows
  message = message
    .replace(/^([A-Za-z.\s]+?)\s+menyetujui\s*·\s*/i, 'Disetujui $1 · ')
    .replace(/^([A-Za-z.\s]+?)\s+mengajukan\s*·\s*/i, 'Diajukan $1 · ')
    .replace(/(Rp\s[\d.]+)\.$/, '$1')
    .trim();

  return { title, message, badgeLabel, tone, needsAction };
}

/**
 * Fetch normalized, deduplicated, per-user read-aware notifications + exact unread count.
 */
export async function getUserNotifications(
  prisma: PrismaClient,
  user: NotificationUserContext,
  limit = 30
): Promise<{ items: FormattedNotification[]; unreadCount: number; actionCount: number }> {
  const audienceWhere = buildNotificationAudienceWhere(user);

  const rawList = await prisma.notification.findMany({
    where: audienceWhere,
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: {
      reads: {
        where: { userId: user.userId },
        select: { id: true },
      },
    },
  });

  // Pair daily-revenue Payment notifications with their linked CustomerInvoice so one transaction does not stack 2 identical cards.
  const paymentEntityIds = [
    ...new Set(rawList.filter((r) => r.entityType === 'Payment' && r.entityId).map((r) => r.entityId)),
  ];
  const pairedInvoiceKeys = new Set<string>();
  if (paymentEntityIds.length > 0) {
    const linkedPayments = await prisma.payment.findMany({
      where: { id: { in: paymentEntityIds }, customerInvoiceId: { not: null } },
      select: { id: true, customerInvoiceId: true },
    });
    const invoiceByPaymentId = new Map<string, string>();
    for (const lp of linkedPayments) {
      if (lp.customerInvoiceId) invoiceByPaymentId.set(lp.id, lp.customerInvoiceId);
    }
    for (const row of rawList) {
      if (row.entityType !== 'Payment') continue;
      const invId = invoiceByPaymentId.get(row.entityId);
      if (!invId) continue;
      pairedInvoiceKeys.add(`${invId}:${row.roleCode || ''}:${row.userId || ''}:${row.category}:${Boolean(row.isRead)}`);
    }
  }

  // Collapse duplicate role-broadcast pending/reminder cards (newest wins) AND collapse already-resolved multi-stage history to max 1 row per entity.
  const seenRoleEntity = new Set<string>();
  const seenEntity = new Set<string>();
  const formatted: FormattedNotification[] = [];

  for (const row of rawList) {
    if (
      row.entityType === 'CustomerInvoice' &&
      pairedInvoiceKeys.has(`${row.entityId}:${row.roleCode || ''}:${row.userId || ''}:${row.category}:${Boolean(row.isRead)}`)
    ) {
      continue;
    }

    const isGloballyResolved = Boolean(row.isRead);
    const isRead = Boolean(isGloballyResolved || (row.reads && row.reads.length > 0));
    const parsed = cleanLegacyTitleAndMessage(row);
    const entityKey = row.entityType && row.entityId ? `${row.entityType}:${row.entityId}` : '';

    // Skip older resolved history rows when a newer active or resolved card already exists for the exact same document.
    if (isGloballyResolved && entityKey && seenEntity.has(entityKey)) {
      continue;
    }

    const isRoleActionCard = row.userId === null && parsed.needsAction && Boolean(entityKey);
    if (isRoleActionCard) {
      const dedupeKey = `${entityKey}:${row.roleCode || 'ALL'}`;
      if (seenRoleEntity.has(dedupeKey)) {
        continue;
      }
      seenRoleEntity.add(dedupeKey);
    }

    if (entityKey) {
      seenEntity.add(entityKey);
    }

    // If a role-broadcast approval/reminder item was already resolved (approved/rejected/voided -> row.isRead === true),
    // display it calmly as "Selesai" so historical items never look like urgent pending tasks.
    const isResolvedRoleAction = isRoleActionCard && isGloballyResolved;
    const finalNeedsAction = isResolvedRoleAction ? false : parsed.needsAction;
    const finalBadgeLabel = isResolvedRoleAction ? 'Selesai' : parsed.badgeLabel;
    const finalTone: NotificationTone = isResolvedRoleAction ? 'neutral' : parsed.tone;

    formatted.push({
      id: row.id,
      userId: row.userId,
      roleCode: row.roleCode,
      title: parsed.title,
      message: parsed.message,
      badgeLabel: finalBadgeLabel,
      tone: finalTone,
      workspace: inferWorkspace(row),
      needsAction: finalNeedsAction,
      category: row.category,
      severity: row.severity,
      targetUrl: normalizeTargetUrl(row),
      entityType: row.entityType,
      entityId: row.entityId,
      isRead,
      createdAt: row.createdAt,
    });
  }

  const unreadCount = formatted.filter((n) => !n.isRead).length;
  const actionCount = formatted.filter((n) => n.needsAction).length;

  return {
    items: formatted.slice(0, limit),
    unreadCount,
    actionCount,
  };
}

export async function getUserUnreadNotificationCount(
  prisma: PrismaClient,
  user: NotificationUserContext
): Promise<number> {
  const { unreadCount } = await getUserNotifications(prisma, user, 1);
  return unreadCount;
}

/**
 * Mark a single notification read strictly for this user.
 * - Personal notifications (`userId === user.userId`): marks `isRead = true` + upserts NotificationRead.
 * - Role-broadcast notifications (`userId === null`): ONLY upserts NotificationRead so other users keep their unread state.
 * - Also marks any superseded duplicate pending notifications for the same entity as read for this user.
 */
export async function markNotificationReadForUser(
  prisma: PrismaClient,
  user: NotificationUserContext,
  notificationId: string
): Promise<boolean> {
  const audienceWhere = buildNotificationAudienceWhere(user);
  const target = await prisma.notification.findFirst({
    where: {
      id: notificationId,
      ...audienceWhere,
    },
  });

  if (!target) return false;

  // Find target + any older unread role-broadcast duplicates for the same entity
  const siblingIds = [target.id];
  if (target.userId === null && target.entityType && target.entityId) {
    const siblings = await prisma.notification.findMany({
      where: {
        entityType: target.entityType,
        entityId: target.entityId,
        userId: null,
        roleCode: target.roleCode,
        isRead: false,
      },
      select: { id: true },
    });
    for (const s of siblings) {
      if (!siblingIds.includes(s.id)) siblingIds.push(s.id);
    }
  }

  if (target.userId === user.userId) {
    await prisma.notification.update({
      where: { id: target.id },
      data: { isRead: true },
    });
  }

  await prisma.notificationRead.createMany({
    data: siblingIds.map((nid) => ({ notificationId: nid, userId: user.userId })),
    skipDuplicates: true,
  });

  return true;
}

export async function markAllNotificationsReadForUser(
  prisma: PrismaClient,
  user: NotificationUserContext
): Promise<number> {
  const audienceWhere = buildNotificationAudienceWhere(user);
  const unreadTargets = await prisma.notification.findMany({
    where: {
      isRead: false,
      ...audienceWhere,
      reads: {
        none: { userId: user.userId },
      },
    },
    select: { id: true, userId: true },
  });

  if (unreadTargets.length === 0) return 0;

  const personalIds = unreadTargets.filter((n) => n.userId === user.userId).map((n) => n.id);
  if (personalIds.length > 0) {
    await prisma.notification.updateMany({
      where: { id: { in: personalIds } },
      data: { isRead: true },
    });
  }

  await prisma.notificationRead.createMany({
    data: unreadTargets.map((n) => ({ notificationId: n.id, userId: user.userId })),
    skipDuplicates: true,
  });

  return unreadTargets.length;
}
