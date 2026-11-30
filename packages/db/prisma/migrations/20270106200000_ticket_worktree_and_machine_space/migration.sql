ALTER TABLE "daemon_machines"
  ADD COLUMN IF NOT EXISTS "spaceId" TEXT;

CREATE INDEX IF NOT EXISTS "daemon_machines_spaceId_idx" ON "daemon_machines"("spaceId");

ALTER TABLE "tickets"
  ADD COLUMN IF NOT EXISTS "sourceThreadId" TEXT,
  ADD COLUMN IF NOT EXISTS "worktreeBranch" TEXT,
  ADD COLUMN IF NOT EXISTS "worktreePath" TEXT,
  ADD COLUMN IF NOT EXISTS "worktreeMachineId" TEXT,
  ADD COLUMN IF NOT EXISTS "worktreeChangedFiles" INTEGER,
  ADD COLUMN IF NOT EXISTS "worktreeSummary" TEXT;

CREATE INDEX IF NOT EXISTS "tickets_sourceThreadId_idx" ON "tickets"("sourceThreadId");

-- Backfill first-class columns from legacy customProperties JSON keys when present.
UPDATE "tickets"
SET
  "sourceThreadId" = COALESCE("sourceThreadId", NULLIF(BTRIM("customProperties"->>'_sourceThreadId'), '')),
  "worktreeBranch" = COALESCE("worktreeBranch", NULLIF(BTRIM("customProperties"->>'_worktreeBranch'), '')),
  "worktreePath" = COALESCE("worktreePath", NULLIF(BTRIM("customProperties"->>'_worktreePath'), '')),
  "worktreeMachineId" = COALESCE("worktreeMachineId", NULLIF(BTRIM("customProperties"->>'_worktreeMachineId'), '')),
  "worktreeChangedFiles" = COALESCE(
    "worktreeChangedFiles",
    CASE
      WHEN ("customProperties"->>'_worktreeChangedFiles') ~ '^[0-9]+$'
      THEN ("customProperties"->>'_worktreeChangedFiles')::INTEGER
      ELSE NULL
    END
  ),
  "worktreeSummary" = COALESCE("worktreeSummary", NULLIF("customProperties"->>'_worktreeSummary', ''))
WHERE "customProperties" IS NOT NULL;
