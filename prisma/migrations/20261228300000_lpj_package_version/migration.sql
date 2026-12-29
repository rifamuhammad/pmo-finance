CREATE TABLE IF NOT EXISTS "LpjPackageVersion" (
    "id" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'FINAL',
    "periodStatusAtIssue" TEXT NOT NULL,
    "snapshotHash" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "note" TEXT,
    "approvedById" TEXT NOT NULL,
    "approvedByName" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LpjPackageVersion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "LpjPackageVersion_month_version_key" ON "LpjPackageVersion"("month", "version");
CREATE INDEX IF NOT EXISTS "LpjPackageVersion_month_status_idx" ON "LpjPackageVersion"("month", "status");
