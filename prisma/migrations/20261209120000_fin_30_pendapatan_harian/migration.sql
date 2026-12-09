-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "revenueType" TEXT;

-- CreateTable
CREATE TABLE "PaymentSourceLine" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentSourceLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentSourceLine_paymentId_source_key" ON "PaymentSourceLine"("paymentId", "source");

-- AddForeignKey
ALTER TABLE "PaymentSourceLine" ADD CONSTRAINT "PaymentSourceLine_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

