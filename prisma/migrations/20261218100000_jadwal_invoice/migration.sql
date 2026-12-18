-- Jadwal pembayaran invoice (DP / Termin / Pelunasan). Invoice lama tanpa jadwal dianggap satu item
-- Pelunasan; jadwalnya dibuat aplikasi saat invoice pertama kali ditautkan ke Buku Harian.
CREATE TABLE "InvoiceInstallment" (
    "id" TEXT NOT NULL,
    "customerInvoiceId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "stage" TEXT NOT NULL,
    "terminNo" INTEGER,
    "amount" DECIMAL(18,2) NOT NULL,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InvoiceInstallment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InvoiceInstallment_customerInvoiceId_seq_key" ON "InvoiceInstallment"("customerInvoiceId", "seq");

ALTER TABLE "InvoiceInstallment" ADD CONSTRAINT "InvoiceInstallment_customerInvoiceId_fkey"
    FOREIGN KEY ("customerInvoiceId") REFERENCES "CustomerInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD COLUMN "invoiceInstallmentId" TEXT;

CREATE INDEX "Payment_invoiceInstallmentId_idx" ON "Payment"("invoiceInstallmentId");

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_invoiceInstallmentId_fkey"
    FOREIGN KEY ("invoiceInstallmentId") REFERENCES "InvoiceInstallment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
