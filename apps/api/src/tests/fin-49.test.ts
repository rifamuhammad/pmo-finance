import { describe, it, expect } from 'vitest';
import { computeTax } from '../modules/costrequest/pajak.js';

/**
 * FIN-49 Hitungan pajak pengadaan (dalam sen). Tes pembayaran dan jurnalnya ada di fin-27.test.ts.
 */
describe('FIN-49 Hitungan pajak', () => {
  const rp = (n: number) => BigInt(Math.round(n * 100));

  it('tanpa PPN dan tanpa PPh: bersih sama dengan total', () => {
    expect(computeTax(rp(1_000_000), false, 'NONE', '0')).toEqual({
      totalCents: rp(1_000_000), dppCents: rp(1_000_000), ppnCents: 0n, pphCents: 0n, netCents: rp(1_000_000),
    });
  });

  it('termasuk PPN 11%: DPP = total / 1,11', () => {
    const t = computeTax(rp(1_110_000), true, 'NONE', '0');
    expect(t.dppCents).toBe(rp(1_000_000));
    expect(t.ppnCents).toBe(rp(110_000));
    expect(t.netCents).toBe(rp(1_110_000));
  });

  it('PPh 23 2% dipotong dari DPP, bukan dari total', () => {
    const t = computeTax(rp(1_110_000), true, 'PPH23', '2');
    expect(t.pphCents).toBe(rp(20_000));
    expect(t.netCents).toBe(rp(1_090_000));
  });

  it('tarif desimal dan pembulatan ke sen', () => {
    const t = computeTax(rp(333_333), false, 'PPH22', '1.5');
    expect(t.pphCents).toBe(500_000n); // 333.333 x 1,5% = 4.999,995 dibulatkan 5.000,00
    expect(t.dppCents + t.ppnCents).toBe(t.totalCents);
  });

  it('PPh belum diisi (null) dianggap tanpa potongan', () => {
    expect(computeTax(rp(500_000), false, null, '2').pphCents).toBe(0n);
  });
});
