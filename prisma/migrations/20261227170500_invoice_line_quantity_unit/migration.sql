-- Satuan volume pertama pada baris invoice (mendukung dua pasang jumlah dan satuan).
ALTER TABLE "CustomerInvoiceLine" ADD COLUMN IF NOT EXISTS "quantityUnit" TEXT;
