CREATE TABLE "bot_skills" (
    "botId" TEXT NOT NULL,
    "skillId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_skills_pkey" PRIMARY KEY ("botId", "skillId")
);

CREATE INDEX "bot_skills_spaceId_userId_idx" ON "bot_skills"("spaceId", "userId");
CREATE INDEX "bot_skills_skillId_idx" ON "bot_skills"("skillId");

ALTER TABLE "bot_skills" ADD CONSTRAINT "bot_skills_botId_fkey"
    FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
