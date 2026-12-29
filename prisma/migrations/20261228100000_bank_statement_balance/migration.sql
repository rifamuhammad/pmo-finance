CREATE TABLE "BankStatementBalance" (
    "bankAccountId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "openingBalance" DECIMAL(18,2) NOT NULL,
    "closingBalance" DECIMAL(18,2) NOT NULL,
    "reference" TEXT NOT NULL,
    "noActivity" BOOLEAN NOT NULL DEFAULT false,
    "recordedByName" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankStatementBalance_pkey" PRIMARY KEY ("bankAccountId", "month")
);

ALTER TABLE "BankStatementBalance" ADD CONSTRAINT "BankStatementBalance_bankAccountId_fkey"
    FOREIGN KEY ("bankAccountId") REFERENCES "BankAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
