import { describe, it, expect } from 'vitest';
import { computeTax } from '../modules/costrequest/pajak.js';

/**
 * FIN-49 Hitungan pajak pengadaan (dalam sen). Tes pembayaran dan jurnalnya ada di fin-27.test.ts.
 */
describe('FIN-49 Hitungan pajak', () => {
  const rp = (n: number) => BigInt(Math.round(n * 100));
  type Basis = 'INCL_PPN' | 'EXCL_PPN' | 'NON_PKP';
  const tax = (price: number, basis: Basis, pphType: string | null, pphRate: string, pphBorne = false) =>
    computeTax({ priceCents: rp(price), basis, pphType, pphRate, pphBorne });

  it('tanpa PPN dan tanpa PPh: bersih sama dengan total', () => {
    expect(tax(1_000_000, 'NON_PKP', 'NONE', '0')).toEqual({
      priceCents: rp(1_000_000), dppCents: rp(1_000_000), ppnCents: 0n, totalCents: rp(1_000_000), pphCents: 0n, bebanCents: rp(1_000_000), netCents: rp(1_000_000),
    });
  });

  it('termasuk PPN 11%: DPP = total / 1,11', () => {
    const t = tax(1_110_000, 'INCL_PPN', 'NONE', '0');
    expect(t.dppCents).toBe(rp(1_000_000));
    expect(t.ppnCents).toBe(rp(110_000));
    expect(t.netCents).toBe(rp(1_110_000));
  });

  it('PPh 23 2% dipotong dari DPP, bukan dari total', () => {
    const t = tax(1_110_000, 'INCL_PPN', 'PPH23', '2');
    expect(t.pphCents).toBe(rp(20_000));
    expect(t.netCents).toBe(rp(1_090_000));
    expect(t.bebanCents).toBe(rp(1_110_000));
  });

  it('tarif desimal dan pembulatan ke sen', () => {
    const t = tax(333_333, 'NON_PKP', 'PPH22', '1.5');
    expect(t.pphCents).toBe(500_000n); // 333.333 x 1,5% = 4.999,995 dibulatkan 5.000,00
    expect(t.dppCents + t.ppnCents).toBe(t.totalCents);
  });

  it('PPh belum diisi (null) dianggap tanpa potongan', () => {
    expect(tax(500_000, 'NON_PKP', null, '2').pphCents).toBe(0n);
  });

  it('harga belum termasuk PPN: PPN 11% ditambah, tagihan dan beban naik', () => {
    const t = tax(1_000_000, 'EXCL_PPN', 'PPH23', '2');
    expect(t.dppCents).toBe(rp(1_000_000));
    expect(t.ppnCents).toBe(rp(110_000));
    expect(t.totalCents).toBe(rp(1_110_000));
    expect(t.pphCents).toBe(rp(20_000));
    expect(t.bebanCents).toBe(rp(1_110_000));
    expect(t.netCents).toBe(rp(1_090_000));
  });

  it('PPh ditanggung PMO: gross-up, vendor menerima tagihan penuh, beban bertambah sebesar PPh', () => {
    const t = tax(980_000, 'NON_PKP', 'PPH23', '2', true);
    expect(t.pphCents).toBe(rp(20_000)); // 980.000 x 2 / 98
    expect(t.netCents).toBe(rp(980_000));
    expect(t.bebanCents).toBe(rp(1_000_000));
  });

  it('beban selalu = bersih ke vendor + PPh', () => {
    for (const basis of ['INCL_PPN', 'EXCL_PPN', 'NON_PKP'] as const) {
      for (const borne of [false, true]) {
        const t = tax(1_234_567, basis, 'PPH22', '1.5', borne);
        expect(t.netCents + t.pphCents).toBe(t.bebanCents);
      }
    }
  });
});
