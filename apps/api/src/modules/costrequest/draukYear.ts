/** Tahun awal ringkasan dan formulir sebelum tanggal kebutuhan diisi. */
export function defaultDraukYear(years: number[], current = new Date().getFullYear()) {
  return years.includes(current) || !years.length ? current : Math.max(...years);
}
