/**
 * Jadwal pembayaran invoice di form: DP (opsional), Termin 1..n, lalu Pelunasan (sisa total).
 * Nominal Pelunasan dihitung server dari total invoice; di layar hanya pratinjau.
 */
export type PaymentStage = 'UANG_MUKA' | 'TERMIN' | 'PELUNASAN';

export interface ScheduleRowForm {
  id?: string | null;
  amount: number;
  dueDate: string;
  /** Sudah dibayar atau sedang diproses Buku Harian: jenis dan nominal tidak bisa diubah. */
  locked?: boolean;
}

export interface ScheduleForm {
  dp: ScheduleRowForm | null;
  termins: ScheduleRowForm[];
  pelunasan: { id?: string | null; dueDate: string; locked?: boolean; lockedAmount?: number };
}

export function emptyScheduleForm(pelunasanDate: string): ScheduleForm {
  return { dp: null, termins: [], pelunasan: { dueDate: pelunasanDate } };
}

/** Prefill dari jenis pembayaran Buku Harian: DP atau Termin 1 sebesar nominal Buku Harian. */
export function scheduleFormFromStage(stage: string, amount: number, date: string, pelunasanDate: string): ScheduleForm {
  const form = emptyScheduleForm(pelunasanDate);
  if (stage === 'UANG_MUKA') form.dp = { amount, dueDate: date };
  if (stage === 'TERMIN') form.termins = [{ amount, dueDate: date }];
  return form;
}

/** Dari jadwal tersimpan (GET daftar invoice) ke form ubah jadwal. */
export function scheduleFormFromItems(items: Array<{ id: string | null; stage: string; amount: string | number; dueDate: string; state: string }>, fallbackDate: string): ScheduleForm {
  const form = emptyScheduleForm(fallbackDate);
  for (const it of items) {
    const row = { id: it.id, amount: Number(it.amount), dueDate: it.dueDate, locked: it.state !== 'BELUM' };
    if (it.stage === 'UANG_MUKA') form.dp = row;
    else if (it.stage === 'TERMIN') form.termins.push(row);
    else form.pelunasan = { id: it.id, dueDate: it.dueDate, locked: row.locked, lockedAmount: row.locked ? row.amount : undefined };
  }
  return form;
}

export function schedulePaidAmount(form: ScheduleForm): number {
  return (form.dp ? Number(form.dp.amount || 0) : 0) + form.termins.reduce((s, t) => s + Number(t.amount || 0), 0);
}

export function scheduleError(form: ScheduleForm, total: number): string {
  if (form.dp && !(Number(form.dp.amount) > 0)) return 'Isi nominal DP.';
  if (form.dp && !form.dp.dueDate) return 'Isi tanggal DP.';
  const badTermin = form.termins.findIndex((t) => !(Number(t.amount) > 0) || !t.dueDate);
  if (badTermin >= 0) return `Isi nominal dan tanggal Termin ${badTermin + 1}.`;
  const remainder = Math.round(total) - schedulePaidAmount(form);
  if (remainder < 0) return 'Jumlah DP dan termin melebihi total invoice.';
  if (remainder > 0 && !form.pelunasan.dueDate) return 'Isi tanggal Pelunasan.';
  if (form.dp && !form.termins.length && remainder === 0) return 'DP tidak boleh sebesar total invoice. Pilih Pelunasan.';
  return '';
}

export function schedulePayload(form: ScheduleForm) {
  const items: Array<{ id?: string; stage: PaymentStage; amount?: number; dueDate: string }> = [];
  if (form.dp) items.push({ ...(form.dp.id ? { id: form.dp.id } : {}), stage: 'UANG_MUKA', amount: Number(form.dp.amount), dueDate: form.dp.dueDate });
  for (const t of form.termins) items.push({ ...(t.id ? { id: t.id } : {}), stage: 'TERMIN', amount: Number(t.amount), dueDate: t.dueDate });
  const lastDate = form.termins[form.termins.length - 1]?.dueDate || form.dp?.dueDate || '';
  items.push({ ...(form.pelunasan.id ? { id: form.pelunasan.id } : {}), stage: 'PELUNASAN', dueDate: form.pelunasan.dueDate || lastDate });
  return items;
}
