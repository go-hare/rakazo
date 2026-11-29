-- AlterTable
ALTER TABLE "daemon_assignments"
  ADD COLUMN "permission" TEXT NOT NULL DEFAULT 'default';

-- AlterTable
ALTER TABLE "tickets"
  ADD COLUMN "permissionMode" TEXT;
