-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "unitVerifiedAt" TIMESTAMP(3),
ADD COLUMN     "unitVerifiedById" TEXT,
ADD COLUMN     "unitVerifiedByName" TEXT;

