/** PDF satu halaman yang bisa dibuka, untuk berkas contoh di seed. Hanya huruf dasar (ASCII). */
export function pdfContoh(judul: string, baris: string[] = []): string {
  const aman = (s: string) => s.replace(/[^\x20-\x7e]/g, '-').replace(/[\\()]/g, '\\$&');
  const teks = [`BT /F1 18 Tf 60 770 Td (${aman(judul)}) Tj ET`, ...['Berkas contoh, bukan dokumen asli.', ...baris].map((b, i) => `BT /F1 11 Tf 60 ${740 - i * 18} Td (${aman(b)}) Tj ET`)].join('\n');
  const obj = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${teks.length} >>\nstream\n${teks}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const posisi = obj.map((o, i) => {
    const p = pdf.length;
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return p;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${obj.length + 1}\n0000000000 65535 f \n${posisi.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${obj.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return `data:application/pdf;base64,${Buffer.from(pdf, 'latin1').toString('base64')}`;
}
