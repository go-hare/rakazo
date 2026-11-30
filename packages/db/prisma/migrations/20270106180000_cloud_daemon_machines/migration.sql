ALTER TABLE "daemon_machines"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN "sandboxProvider" TEXT,
  ADD COLUMN "sandboxId" TEXT,
  ADD COLUMN "sandboxImage" TEXT,
  ADD COLUMN "workspaceVolume" TEXT,
  ADD COLUMN "defaultCwd" TEXT,
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'running',
  ADD COLUMN "idleTimeoutSec" INTEGER NOT NULL DEFAULT 1800,
  ADD COLUMN "lastActiveAt" TIMESTAMP(3);

CREATE INDEX "daemon_machines_kind_status_idx" ON "daemon_machines"("kind", "status");

ALTER TABLE "daemon_assignments"
  ADD COLUMN "useRakazoModel" BOOLEAN;
