-- AlterTable
ALTER TABLE "tickets" ADD COLUMN "projectId" TEXT;

-- CreateIndex
CREATE INDEX "tickets_boardId_projectId_idx" ON "tickets"("boardId", "projectId");
