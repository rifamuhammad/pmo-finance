/**
 * Tugas perjalanan dinas untuk Antrean Tugas Pengeluaran (FIN-55, costrequest/antrean.ts).
 * Satu baris per perjalanan yang menunggu user ini. Siapa yang boleh mengerjakan memakai aturan tombol yang sama
 * dengan halaman detail (actionsOf), jadi antrean dan halaman tidak pernah berbeda pendapat.
 */
import { prisma } from '../../shared/prisma.js';
import { isUnitScoped } from '../../shared/guards.js';
import { hasPermission } from '../costrequest/flow.js';
import { PJ, actionsOf, lihatBiaya, tautanPerjadin, todayJakarta } from './routes.js';

type User = NonNullable<Express.Request['user']>;

export interface TugasPerjadin {
  kind: 'PERJADIN';
  id: string;
  docNumber: string;
  title: string;
  unit: string | null;
  amount: number;
  status: string;
  action: string;
  since: Date;
  link: string;
}

const STATUS_TUGAS: string[] = [
  PJ.DITOLAK,
  PJ.DIAJUKAN,
  PJ.MENUNGGU_KEUANGAN,
  PJ.MENUNGGU_GM,
  PJ.MENUNGGU_PENCAIRAN,
  PJ.BERJALAN,
  PJ.SPJ_DIKEMBALIKAN,
  PJ.SPJ_MENUNGGU_KEUANGAN,
  PJ.SPJ_MENUNGGU_GM,
  PJ.SPJ_DIAJUKAN,
];

type Baris = { status: string; createdById: string; caraBayar: string; tanggalKembali: Date };

/** Kalimat tugas untuk user ini, atau null kalau perjalanan ini bukan gilirannya. */
function tugasUntuk(pj: Baris, user: User, hariIni: string): string | null {
  const a = actionsOf(pj, user);
  if (pj.status === PJ.DITOLAK) return a.canSubmit ? 'Perbaiki lalu ajukan ulang' : null;
  if (a.canUnitDecide) return 'Susun rincian, lalu setujui atau tolak';
  if (a.canFmDecide) return 'Periksa sebagai Manager Keuangan';
  if (a.canGmDecide) return 'Sahkan sebagai GM PMO';
  if (a.canCair) return pj.caraBayar === 'UANG_MUKA' ? 'Catat uang muka' : 'Catat talangan';
  if (a.canSpjFmDecide) return 'Periksa kelebihan biaya SPJ (Manager Keuangan)';
  if (a.canSpjGmDecide) return 'Sahkan kelebihan biaya SPJ (GM PMO)';
  if (a.canSettle) return 'Cek SPJ, lalu selesaikan';
  if (a.canSpj && pj.status === PJ.SPJ_DIKEMBALIKAN) return 'Lengkapi SPJ sesuai catatan Bendahara';
  // SPJ baru jadi tugas setelah pelaksana pulang.
  if (a.canSpj && pj.tanggalKembali.toISOString().slice(0, 10) <= hariIni) return 'Kirim SPJ';
  return null;
}

export async function tugasPerjadin(user: User): Promise<TugasPerjadin[]> {
  if (!['costrequest:view', 'procurement:view'].some((p) => hasPermission(user, p))) return [];
  const rows = await prisma.perjadin.findMany({
    where: { ...(isUnitScoped(user) ? { businessUnitId: user.businessUnitId! } : {}), status: { in: STATUS_TUGAS } },
    select: { id: true, docNumber: true, kotaTujuan: true, status: true, createdById: true, caraBayar: true, totalAmount: true, tanggalKembali: true, updatedAt: true, businessUnit: { select: { code: true } } },
    orderBy: { updatedAt: 'asc' },
  });
  const hariIni = todayJakarta();
  const tugas: TugasPerjadin[] = [];
  for (const pj of rows) {
    const action = tugasUntuk(pj, user, hariIni);
    if (!action) continue;
    tugas.push({
      kind: 'PERJADIN',
      id: pj.id,
      docNumber: pj.docNumber,
      title: `Perjalanan dinas ke ${pj.kotaTujuan}`,
      unit: pj.businessUnit.code,
      // Pengaju belum boleh melihat nominal sebelum disahkan GM PMO.
      amount: lihatBiaya(pj, user) ? Number(pj.totalAmount) : 0,
      status: pj.status,
      action,
      since: pj.updatedAt,
      link: tautanPerjadin(pj.id, pj.status),
    });
  }
  return tugas;
}
