import type ExcelJS from 'exceljs';

export const headerFill: ExcelJS.Fill = {
  type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF164989' },
};

export function styleReportHeader(row: ExcelJS.Row) {
  row.font = { ...row.font, bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = headerFill;
}
