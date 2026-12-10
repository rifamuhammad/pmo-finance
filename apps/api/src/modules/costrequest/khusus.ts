import type { Prisma } from '@prisma/client';

/**
 * FIN-52: pengajuan khusus (misalnya event) yang melebihi pagu pos.
 * Kekurangan ditutup dengan menggeser sisa pagu dari pos lain di DRAUK yang sama.
 */
export const shiftInclude = {
  include: { fromLine: { select: { description: true } }, toLine: { select: { description: true } } },
} satisfies Prisma.CostRequestShiftDefaultArgs;

type ShiftRow = Prisma.CostRequestShiftGetPayload<typeof shiftInclude>;

export function serializeSpecial(cr: { isSpecial: boolean; specialReason: string | null; shifts: ShiftRow[] }) {
  return {
    isSpecial: cr.isSpecial,
    specialReason: cr.specialReason,
    shifts: cr.shifts.map((x) => ({
      id: x.id,
      fromLineId: x.fromLineId,
      toLineId: x.toLineId,
      fromLine: x.fromLine.description,
      toLine: x.toLine.description,
      amount: Number(x.amount),
      appliedAt: x.appliedAt,
    })),
  };
}
