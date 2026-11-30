ALTER TABLE "daemon_machines"
  ADD COLUMN "guiEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "guiUrl" TEXT;
