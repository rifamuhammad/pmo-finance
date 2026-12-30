// Match the PMO letterhead and reserve the gold accent for closing totals.
export const sectionBand = { fillColor: '#E3EEFB', textColor: '#123D73', fontStyle: 'bold' as const }
export const reportTable = {
  headStyles: { fillColor: '#164989', textColor: '#FFFFFF', fontStyle: 'bold' as const },
  bodyStyles: { fillColor: '#FFFFFF', textColor: '#193553' },
  alternateRowStyles: { fillColor: '#F2F7FD' },
  footStyles: { ...sectionBand, lineColor: '#FFD326', lineWidth: { top: 0.45 } },
}
