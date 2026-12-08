-- Team Daemon Gateway tables & columns (Form 2: single backend /api/daemon/*)

ALTER TABLE "daemon_machines"
  ADD COLUMN IF NOT EXISTS "daemonId" TEXT,
  ADD COLUMN IF NOT EXISTS "deviceName" TEXT,
  ADD COLUMN IF NOT EXISTS "cliVersion" TEXT,
  ADD COLUMN IF NOT EXISTS "launchedBy" TEXT;

CREATE INDEX IF NOT EXISTS "daemon_machines_userId_daemonId_idx"
  ON "daemon_machines"("userId", "daemonId");

ALTER TABLE "daemon_assignments"
  ADD COLUMN IF NOT EXISTS "runtimeId" TEXT;

CREATE INDEX IF NOT EXISTS "daemon_assignments_runtimeId_idx"
  ON "daemon_assignments"("runtimeId");

ALTER TABLE "runs"
  ADD COLUMN IF NOT EXISTS "daemonRuntimeId" TEXT,
  ADD COLUMN IF NOT EXISTS "daemonDispatchedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "daemonAuthTokenHash" TEXT,
  ADD COLUMN IF NOT EXISTS "daemonMcpTokenHash" TEXT,
  ADD COLUMN IF NOT EXISTS "daemonCapabilities" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "daemonWorkDir" TEXT,
  ADD COLUMN IF NOT EXISTS "daemonBranchName" TEXT;

CREATE INDEX IF NOT EXISTS "runs_daemonRuntimeId_status_idx"
  ON "runs"("daemonRuntimeId", "status");

CREATE TABLE IF NOT EXISTS "daemon_runtimes" (
  "id" TEXT NOT NULL,
  "machineId" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "version" TEXT,
  "profileId" TEXT,
  "runtimeMode" TEXT,
  "status" TEXT NOT NULL DEFAULT 'online',
  "offlineReason" JSONB,
  "lastSeenAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "daemon_runtimes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "daemon_runtimes_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "daemon_machines"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "daemon_runtimes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "daemon_runtimes_machineId_spaceId_idx"
  ON "daemon_runtimes"("machineId", "spaceId");
CREATE INDEX IF NOT EXISTS "daemon_runtimes_spaceId_status_idx"
  ON "daemon_runtimes"("spaceId", "status");
CREATE INDEX IF NOT EXISTS "daemon_runtimes_userId_status_idx"
  ON "daemon_runtimes"("userId", "status");
CREATE INDEX IF NOT EXISTS "daemon_runtimes_machineId_spaceId_provider_idx"
  ON "daemon_runtimes"("machineId", "spaceId", "provider");

CREATE TABLE IF NOT EXISTS "daemon_session_cursors" (
  "id" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  "runtimeId" TEXT NOT NULL,
  "sessionId" TEXT,
  "workDir" TEXT,
  "durableWorkDir" TEXT,
  "branchName" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "daemon_session_cursors_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "daemon_session_cursors_botId_threadId_runtimeId_key"
  ON "daemon_session_cursors"("botId", "threadId", "runtimeId");
CREATE INDEX IF NOT EXISTS "daemon_session_cursors_botId_threadId_idx"
  ON "daemon_session_cursors"("botId", "threadId");

CREATE TABLE IF NOT EXISTS "daemon_runtime_actions" (
  "id" TEXT NOT NULL,
  "runtimeId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "requestPayload" JSONB NOT NULL,
  "resultPayload" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "daemon_runtime_actions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "daemon_runtime_actions_runtimeId_fkey" FOREIGN KEY ("runtimeId") REFERENCES "daemon_runtimes"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "daemon_runtime_actions_runtimeId_status_kind_idx"
  ON "daemon_runtime_actions"("runtimeId", "status", "kind");
