export type PtnbhTaxScheme =
  | 'PB1_10'
  | 'PPN12_PMK131'
  | 'PPN12_PPH4_2'
  | 'PPN12_PPH23'
  | 'PPN12_PPH23_15'
  | 'PPH21_5'
  | 'BEBAS_PAJAK';

export type TaxCollectorProfile =
  | 'FP_040_UMUM'
  | 'FP_020_INSTANSI'
  | 'FP_030_BUMN'
  | 'BADAN_POTONG_PPH'
  | 'INTERNAL_UT';

export interface PtnbhTaxResult {
  taxScheme: PtnbhTaxScheme;
  taxCollectorProfile: TaxCollectorProfile;
  fakturPajakCode: string;
  taxInclusive: boolean;
  brutoDocumentAmount: number;
  nilaiJual: number;
  dppPb1: number;
  dppPpn: number;
  dppPph: number;
  ppnAmount: number;
  pph42Amount: number;
  pph23Amount: number;
  pph23Rate15Amount: number;
  pph21Amount: number;
  pb1Amount: number;
  totalTaxAmount: number;
  ppnWithheldByCustomer: boolean;
  pphWithheldByCustomer: boolean;
  taxWithheldByCustomer: boolean;
  netReceivableAmount: number;
  // Component taxes that UT must withdraw & remit via Surat Penarikan Dana Pajak
  utRemitPpn: number;
  utRemitPph42: number;
  utRemitPph23: number;
  utRemitPph23Rate15: number;
  utRemitPph21: number;
  utRemitPb1: number;
  utRemitTotal: number;
  clauseNotes: string[];
}

export function normalizeTaxScheme(raw?: string | null): PtnbhTaxScheme {
  const val = String(raw || '').toUpperCase().trim();
  if (val === 'PB1_10' || val === 'PB1-10') return 'PB1_10';
  if (val === 'PPN12_PPH4_2' || val === 'PPN-12-PPH42') return 'PPN12_PPH4_2';
  if (val === 'PPN12_PPH23_15' || val === 'PPN-12-PPH23-15') return 'PPN12_PPH23_15';
  if (val === 'PPN12_PPH23' || val === 'PPN-12-PPH23') return 'PPN12_PPH23';
  if (val === 'PPH21_5' || val === 'PPH21') return 'PPH21_5';
  if (val === 'BEBAS_PAJAK' || val === 'BEBAS' || val === 'NON-PKP') return 'BEBAS_PAJAK';
  return 'PPN12_PMK131';
}

export function normalizeCollectorProfile(raw?: string | null): TaxCollectorProfile {
  const val = String(raw || '').toUpperCase().trim();
  if (val === 'FP_020_INSTANSI' || val === 'GOVERNMENT') return 'FP_020_INSTANSI';
  if (val === 'FP_030_BUMN' || val === 'SOE_BUMN') return 'FP_030_BUMN';
  if (val === 'BADAN_POTONG_PPH') return 'BADAN_POTONG_PPH';
  if (val === 'INTERNAL_UT') return 'INTERNAL_UT';
  return 'FP_040_UMUM';
}

/**
 * PTNBH UT Revenue Tax Engine (Verified 1-to-1 against PBI/PMO 2026 Excel formulas):
 * - PB1_10 (Kamar Wisma): DPP = 10/11 * Bruto, PB1 = round(10% * DPP)
 * - PPN12_PMK131: Nilai Jual = 100/111 * Bruto (inclusive), DPP PPN = 11/12 * Nilai Jual, PPN = round(12% * DPP PPN)
 * - PPN12_PPH4_2 (Sewa Gedung/UTCC/Ruang/Kios): PPN12_PMK131 + PPh 4(2) = round(10% * Nilai Jual)
 * - PPN12_PPH23 (Jasa TI Promise/Hosting, Pelatihan TCI, Service Charge): PPN12_PMK131 + PPh 23 = round(2% * Nilai Jual) for institutional/corporate withholders
 * - BEBAS_PAJAK (Klinik Pratama, BPJS, Mandiri Inhealth, MCU): 0 tax
 */
export function computePtnbhRevenueTax(params: {
  amountAfterDiscount: number;
  taxScheme?: string | null;
  taxInclusive?: boolean;
  taxCollectorProfile?: string | null;
  taxAlreadyProcessed?: boolean;
}): PtnbhTaxResult {
  const taxScheme = normalizeTaxScheme(params.taxScheme);
  const taxCollectorProfile = normalizeCollectorProfile(params.taxCollectorProfile);
  const taxInclusive = params.taxInclusive !== false;
  const baseInput = Math.max(0, Number(params.amountAfterDiscount) || 0);

  let brutoDocumentAmount = Math.round(baseInput);
  let nilaiJual = brutoDocumentAmount;
  let dppPb1 = 0;
  let dppPpn = 0;
  let dppPph = 0;
  let ppnAmount = 0;
  let pph42Amount = 0;
  let pph23Amount = 0;
  let pph23Rate15Amount = 0;
  let pph21Amount = 0;
  let pb1Amount = 0;

  if (taxScheme === 'BEBAS_PAJAK') {
    brutoDocumentAmount = Math.round(baseInput);
    nilaiJual = brutoDocumentAmount;
  } else if (taxScheme === 'PPH21_5') {
    brutoDocumentAmount = Math.round(baseInput);
    nilaiJual = brutoDocumentAmount;
    dppPph = brutoDocumentAmount;
    pph21Amount = Math.round(0.05 * dppPph);
  } else if (taxScheme === 'PB1_10') {
    if (taxInclusive) {
      brutoDocumentAmount = Math.round(baseInput);
      dppPb1 = Math.round((10 / 11) * brutoDocumentAmount);
      pb1Amount = Math.round(0.10 * dppPb1);
    } else {
      dppPb1 = Math.round(baseInput);
      pb1Amount = Math.round(0.10 * dppPb1);
      brutoDocumentAmount = dppPb1 + pb1Amount;
    }
    nilaiJual = dppPb1;
  } else {
    // PPN12_PMK131 | PPN12_PPH4_2 | PPN12_PPH23 | PPN12_PPH23_15
    if (taxInclusive) {
      brutoDocumentAmount = Math.round(baseInput);
      nilaiJual = Math.round((100 / 111) * brutoDocumentAmount);
      dppPpn = Math.round((11 / 12) * nilaiJual);
      ppnAmount = Math.round(0.12 * dppPpn);
    } else {
      nilaiJual = Math.round(baseInput);
      dppPpn = Math.round((11 / 12) * nilaiJual);
      ppnAmount = Math.round(0.12 * dppPpn);
      brutoDocumentAmount = nilaiJual + ppnAmount;
    }
    dppPph = nilaiJual;

    if (taxScheme === 'PPN12_PPH4_2') {
      pph42Amount = Math.round(0.10 * dppPph);
    } else if (taxScheme === 'PPN12_PPH23') {
      // Individuals (FP_040_UMUM / INTERNAL_UT) do not withhold PPh 23; institutional/corporate withholders do
      const isWithholder =
        taxCollectorProfile === 'FP_020_INSTANSI' ||
        taxCollectorProfile === 'FP_030_BUMN' ||
        taxCollectorProfile === 'BADAN_POTONG_PPH';
      pph23Amount = isWithholder ? Math.round(0.02 * dppPph) : 0;
    } else if (taxScheme === 'PPN12_PPH23_15') {
      pph23Rate15Amount = Math.round(0.15 * dppPph);
    }
  }

  let fakturPajakCode = '040';
  let ppnWithheldByCustomer = false;
  let pphWithheldByCustomer = false;

  if (taxScheme !== 'BEBAS_PAJAK' && taxScheme !== 'PB1_10' && taxScheme !== 'PPH21_5') {
    if (taxCollectorProfile === 'FP_020_INSTANSI') {
      fakturPajakCode = '020';
      ppnWithheldByCustomer = true;
      pphWithheldByCustomer = true;
    } else if (taxCollectorProfile === 'FP_030_BUMN') {
      fakturPajakCode = '030';
      ppnWithheldByCustomer = true;
      pphWithheldByCustomer = true;
    } else if (taxCollectorProfile === 'BADAN_POTONG_PPH') {
      fakturPajakCode = '040';
      ppnWithheldByCustomer = false;
      pphWithheldByCustomer = true;
    }
  }

  const netReceivableAmount = Math.max(
    0,
    brutoDocumentAmount -
      (ppnWithheldByCustomer ? ppnAmount : 0) -
      (pphWithheldByCustomer ? pph42Amount + pph23Amount + pph23Rate15Amount : 0)
  );

  const alreadyDone = Boolean(params.taxAlreadyProcessed);
  const utRemitPpn = alreadyDone || ppnWithheldByCustomer ? 0 : ppnAmount;
  const utRemitPph42 = alreadyDone || pphWithheldByCustomer ? 0 : pph42Amount;
  const utRemitPph23 = 0; // PPh 23 2% is always withheld by corporate/institutional customer when applicable
  const utRemitPph23Rate15 = alreadyDone || pphWithheldByCustomer ? 0 : pph23Rate15Amount;
  const utRemitPph21 = alreadyDone ? 0 : pph21Amount;
  const utRemitPb1 = alreadyDone ? 0 : pb1Amount;
  const utRemitTotal = utRemitPpn + utRemitPph42 + utRemitPph23 + utRemitPph23Rate15 + utRemitPph21 + utRemitPb1;

  const clauseNotes: string[] = [];
  if (taxScheme === 'BEBAS_PAJAK') {
    clauseNotes.push('Layanan kesehatan Klinik Pratama bebas pengenaan PPN sesuai ketentuan perpajakan.');
  } else if (taxScheme === 'PB1_10') {
    clauseNotes.push(
      `Harga sudah termasuk Pajak Daerah (PB1) 10% sebesar Rp ${pb1Amount.toLocaleString('id-ID')} yang disetorkan oleh UT.`
    );
  } else {
    clauseNotes.push(taxInclusive ? 'Harga sudah termasuk PPN.' : 'Harga belum termasuk PPN.');
    if (ppnWithheldByCustomer && ppnAmount > 0) {
      clauseNotes.push(
        `PPN 12% (DPP Nilai Lain 11/12) sebesar Rp ${ppnAmount.toLocaleString('id-ID')} dipungut dan disetorkan oleh PIHAK KEDUA (UT menerbitkan Faktur Pajak kode ${fakturPajakCode}).`
      );
    } else if (ppnAmount > 0) {
      clauseNotes.push(
        `PPN 12% (DPP Nilai Lain 11/12) sebesar Rp ${ppnAmount.toLocaleString('id-ID')} dibayarkan dan dilaporkan oleh PIHAK PERTAMA (UT menerbitkan Faktur Pajak kode ${fakturPajakCode}).`
      );
    }
    if (pph42Amount > 0) {
      clauseNotes.push(
        pphWithheldByCustomer
          ? `PPh Pasal 4 ayat (2) 10% sebesar Rp ${pph42Amount.toLocaleString('id-ID')} dipotong oleh PIHAK KEDUA dan wajib menyerahkan Bukti Potong kepada PIHAK PERTAMA.`
          : `PPh Pasal 4 ayat (2) 10% sebesar Rp ${pph42Amount.toLocaleString('id-ID')} disetorkan oleh PIHAK PERTAMA.`
      );
    }
    if (pph23Amount > 0) {
      clauseNotes.push(
        `PPh Pasal 23 (2%) sebesar Rp ${pph23Amount.toLocaleString('id-ID')} dipotong, dibayarkan, dan dilaporkan oleh PIHAK KEDUA dengan menyerahkan Bukti Potong kepada PIHAK PERTAMA.`
      );
    }
  }
  clauseNotes.push('Setelah melakukan pembayaran mohon menyertakan Bukti Transfer Pembayaran.');

  return {
    taxScheme,
    taxCollectorProfile,
    fakturPajakCode,
    taxInclusive,
    brutoDocumentAmount,
    nilaiJual,
    dppPb1,
    dppPpn,
    dppPph,
    ppnAmount,
    pph42Amount,
    pph23Amount,
    pph23Rate15Amount,
    pph21Amount,
    pb1Amount,
    totalTaxAmount: ppnAmount + pph42Amount + pph23Amount + pph23Rate15Amount + pph21Amount + pb1Amount,
    ppnWithheldByCustomer,
    pphWithheldByCustomer,
    taxWithheldByCustomer: ppnWithheldByCustomer || pphWithheldByCustomer,
    netReceivableAmount,
    utRemitPpn,
    utRemitPph42,
    utRemitPph23,
    utRemitPph23Rate15,
    utRemitPph21,
    utRemitPb1,
    utRemitTotal,
    clauseNotes,
  };
}

/**
 * FIN-70: pajak invoice yang dipotong/dipungut pelanggan sendiri (bukan disetor UT). Pelanggan wajib memberi
 * bukti potong (PPh) atau bukti pungut (PPN WAPU 020/030) sebesar ini.
 */
export function customerWithheldTax(inv: {
  taxScheme?: string | null;
  taxCollectorProfile?: string | null;
  ppnAmount?: unknown;
  pph42Amount?: unknown;
  pph23Amount?: unknown;
  pph23Rate15Amount?: unknown;
}): { ppn: number; pph: number; total: number } {
  const scheme = normalizeTaxScheme(inv.taxScheme);
  const collector = normalizeCollectorProfile(inv.taxCollectorProfile);
  if (scheme === 'BEBAS_PAJAK' || scheme === 'PB1_10' || scheme === 'PPH21_5') return { ppn: 0, pph: 0, total: 0 };
  const ppnWithheld = collector === 'FP_020_INSTANSI' || collector === 'FP_030_BUMN';
  const pphWithheld = ppnWithheld || collector === 'BADAN_POTONG_PPH';
  const num = (v: unknown) => Number(v || 0);
  const ppn = ppnWithheld ? num(inv.ppnAmount) : 0;
  const pph = pphWithheld ? num(inv.pph42Amount) + num(inv.pph23Amount) + num(inv.pph23Rate15Amount) : 0;
  return { ppn, pph, total: ppn + pph };
}

/**
 * FIN-70: pajak yang disetor UT sendiri dari rincian pajak yang tersimpan (porsi invoice), dengan aturan yang sama
 * seperti computePtnbhRevenueTax. Dipakai laporan pajak supaya tidak menghitung ulang dari bruto (bisa beda Rp1
 * dengan invoice dan faktur saat ada pembulatan).
 */
export function utRemitFromAmounts(p: {
  taxScheme?: string | null;
  taxCollectorProfile?: string | null;
  taxAlreadyProcessed?: boolean | null;
  ppnAmount: number;
  pph42Amount: number;
  pph23Rate15Amount: number;
  pph21Amount: number;
  pb1Amount: number;
}) {
  const scheme = normalizeTaxScheme(p.taxScheme);
  const collector = normalizeCollectorProfile(p.taxCollectorProfile);
  const vatScheme = scheme !== 'BEBAS_PAJAK' && scheme !== 'PB1_10' && scheme !== 'PPH21_5';
  const ppnWithheld = vatScheme && (collector === 'FP_020_INSTANSI' || collector === 'FP_030_BUMN');
  const pphWithheld = vatScheme && (ppnWithheld || collector === 'BADAN_POTONG_PPH');
  const done = Boolean(p.taxAlreadyProcessed);
  const utRemitPpn = done || ppnWithheld ? 0 : p.ppnAmount;
  const utRemitPph42 = done || pphWithheld ? 0 : p.pph42Amount;
  const utRemitPph23Rate15 = done || pphWithheld ? 0 : p.pph23Rate15Amount;
  const utRemitPph21 = done ? 0 : p.pph21Amount;
  const utRemitPb1 = done ? 0 : p.pb1Amount;
  return { utRemitPpn, utRemitPph42, utRemitPph23Rate15, utRemitPph21, utRemitPb1 };
}

/**
 * FIN-70 Hitung mundur dari nominal diterima. Buku Harian mencatat uang bersih yang masuk (sesudah pajak yang
 * dipotong pelanggan), jadi harga (nilai sebelum pajak sesuai skema include/exclude) dicari supaya tagihan neto
 * invoice sama dengan nominal itu.
 *
 * Mesin pajak membulatkan setiap langkah ke rupiah, jadi tidak setiap nominal bisa dicapai persis (contoh: PPN
 * exclude menaikkan neto Rp1 atau Rp2 per kenaikan harga Rp1). Kalau tidak ada harga yang pas, dipilih harga
 * dengan neto terdekat dan sisanya (biasanya Rp1) menjadi pembulatan: tagihan tetap sama dengan nominal diterima,
 * pembulatan ikut ke pendapatan saat jurnal.
 */
export interface PtnbhReverseResult {
  amountAfterDiscount: number;
  tax: PtnbhTaxResult;
  /** Nominal diterima dikurangi neto hasil mesin pajak. 0 kalau pas. */
  roundingAmount: number;
}

export function solvePtnbhAmountForNet(params: {
  targetNet: number;
  taxScheme?: string | null;
  taxInclusive?: boolean;
  taxCollectorProfile?: string | null;
}): PtnbhReverseResult {
  const target = Math.max(0, Math.round(Number(params.targetNet) || 0));
  const netOf = (amount: number) =>
    computePtnbhRevenueTax({
      amountAfterDiscount: amount,
      taxScheme: params.taxScheme,
      taxInclusive: params.taxInclusive,
      taxCollectorProfile: params.taxCollectorProfile,
    });
  if (target === 0) return { amountAfterDiscount: 0, tax: netOf(0), roundingAmount: 0 };

  // Neto naik seiring harga. Cari harga terkecil dengan neto >= target, lalu periksa tetangganya.
  let lo = 0;
  let hi = Math.max(1, target);
  while (netOf(hi).netReceivableAmount < target) hi *= 2;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (netOf(mid).netReceivableAmount >= target) hi = mid;
    else lo = mid + 1;
  }
  let best: PtnbhReverseResult | null = null;
  for (let amount = Math.max(0, lo - 3); amount <= lo + 3; amount += 1) {
    const tax = netOf(amount);
    const rounding = target - tax.netReceivableAmount;
    if (
      !best ||
      Math.abs(rounding) < Math.abs(best.roundingAmount) ||
      // Sama dekat: utamakan neto di bawah nominal (pembulatan positif ke pendapatan).
      (Math.abs(rounding) === Math.abs(best.roundingAmount) && rounding > best.roundingAmount)
    ) {
      best = { amountAfterDiscount: amount, tax, roundingAmount: rounding };
    }
    if (rounding === 0) break;
  }
  return best!;
}

export function terbilangRupiah(angka: number): string {
  const n = Math.floor(Math.abs(Number(angka) || 0));
  if (n === 0) return 'Nol rupiah';
  const satuan = ['', 'Satu', 'Dua', 'Tiga', 'Empat', 'Lima', 'Enam', 'Tujuh', 'Delapan', 'Sembilan', 'Sepuluh', 'Sebelas'];

  function spell(num: number): string {
    if (num < 12) return satuan[num];
    if (num < 20) return `${spell(num - 10)} Belas`;
    if (num < 100) return `${spell(Math.floor(num / 10))} Puluh ${spell(num % 10)}`.trim();
    if (num < 200) return `Seratus ${spell(num - 100)}`.trim();
    if (num < 1000) return `${spell(Math.floor(num / 100))} Ratus ${spell(num % 100)}`.trim();
    if (num < 2000) return `Seribu ${spell(num - 1000)}`.trim();
    if (num < 1000000) return `${spell(Math.floor(num / 1000))} Ribu ${spell(num % 1000)}`.trim();
    if (num < 1000000000) return `${spell(Math.floor(num / 1000000))} Juta ${spell(num % 1000000)}`.trim();
    if (num < 1000000000000) return `${spell(Math.floor(num / 1000000000))} Miliar ${spell(num % 1000000000)}`.trim();
    return `${spell(Math.floor(num / 1000000000000))} Triliun ${spell(num % 1000000000000)}`.trim();
  }

  return `${spell(n).replace(/\s+/g, ' ').trim()} Rupiah`;
}
