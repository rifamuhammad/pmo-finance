import { describe, it, expect } from 'vitest';
import { dueInfo } from '../modules/costrequest/jatuhTempo.js';

/**
 * FIN-51 Jatuh tempo dan umur utang vendor. Alur pengesahan dan termin diuji di fin-26.test.ts.
 */
describe('FIN-51 Jatuh tempo', () => {
  // GM mengesahkan 1 Maret 2026 pukul 23.30 WIB (16.30 UTC), jadi tanggal Jakarta-nya 1 Maret.
  const ratifiedAt = new Date('2026-03-01T16:30:00.000Z');
  const at = (ymd: string) => new Date(`${ymd}T05:00:00.000Z`);
  const info = (status: string, now: string, term = 14) => dueInfo({ status, ratifiedAt, paymentTermDays: term }, at(now));

  it('jatuh tempo = tanggal disahkan (zona Jakarta) + termin', () => {
    expect(info('MENUNGGU_BENDAHARA', '2026-03-05').dueDate).toBe('2026-03-15');
    // Pukul 00.30 WIB 2 Maret masih UTC 1 Maret, tetap dihitung 2 Maret.
    expect(dueInfo({ status: 'MENUNGGU_BENDAHARA', ratifiedAt: new Date('2026-03-01T17:30:00.000Z'), paymentTermDays: 0 }, at('2026-03-02')).dueDate).toBe('2026-03-02');
  });

  it('kelompok umur', () => {
    expect(info('MENUNGGU_BENDAHARA', '2026-03-15')).toMatchObject({ overdueDays: 0, aging: 'BELUM' });
    expect(info('MENUNGGU_BENDAHARA', '2026-03-16')).toMatchObject({ overdueDays: 1, aging: 'D1_30' });
    expect(info('MENUNGGU_BENDAHARA', '2026-04-14')).toMatchObject({ overdueDays: 30, aging: 'D1_30' });
    expect(info('MENUNGGU_BENDAHARA', '2026-04-15')).toMatchObject({ overdueDays: 31, aging: 'D31_60' });
    expect(info('MENUNGGU_BENDAHARA', '2026-05-15')).toMatchObject({ overdueDays: 61, aging: 'D60' });
  });

  it('sudah dibayar: jatuh tempo tetap tampil, umur tidak dihitung', () => {
    expect(info('SELESAI', '2026-06-01')).toEqual({ dueDate: '2026-03-15', overdueDays: null, aging: null });
  });

  it('belum disahkan GM: belum ada jatuh tempo', () => {
    expect(dueInfo({ status: 'MENUNGGU_GM', ratifiedAt: null, paymentTermDays: 14 })).toEqual({ dueDate: null, overdueDays: null, aging: null });
  });
});
