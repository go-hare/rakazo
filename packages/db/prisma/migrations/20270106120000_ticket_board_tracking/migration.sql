-- AlterTable
ALTER TABLE "tickets"
  ADD COLUMN "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "dueDate" TIMESTAMP(3),
  ADD COLUMN "labels" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "parentTicketId" TEXT,
  ADD COLUMN "threadId" TEXT;

-- AlterTable
ALTER TABLE "runs"
  ADD COLUMN "ticketId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "tickets_threadId_key" ON "tickets"("threadId");

-- CreateIndex
CREATE INDEX "tickets_parentTicketId_idx" ON "tickets"("parentTicketId");

-- CreateIndex
CREATE INDEX "runs_ticketId_createdAt_idx" ON "runs"("ticketId", "createdAt");

-- AddForeignKey
ALTER TABLE "tickets"
  ADD CONSTRAINT "tickets_parentTicketId_fkey"
  FOREIGN KEY ("parentTicketId") REFERENCES "tickets"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tickets"
  ADD CONSTRAINT "tickets_threadId_fkey"
  FOREIGN KEY ("threadId") REFERENCES "threads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runs"
  ADD CONSTRAINT "runs_ticketId_fkey"
  FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
