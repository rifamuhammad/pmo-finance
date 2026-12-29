CREATE TABLE IF NOT EXISTS "LpjCashInspection" (
    "month" TEXT PRIMARY KEY,
    "inspectedOn" TEXT NOT NULL,
    "counts" JSONB NOT NULL,
    "note" TEXT NOT NULL,
    "recordedById" TEXT NOT NULL,
    "recordedByName" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1
);
