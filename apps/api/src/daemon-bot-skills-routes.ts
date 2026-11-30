import type { MachineHub } from "@rakazo/adapters";
import { BUILTIN_AGENT_SKILLS, isSupportedDaemonAgent } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { personalOrOrganizationItemIn, runAsSystem, runAsTenant } from "@rakazo/db";
import type { Hono } from "hono";

export type DaemonSessionReader = (
  request: Request,
) => Promise<{ userId: string; sessionId?: string } | null>;

/**
 * Mounts Bot runtime binding (`/api/bots/:botId/machine`) and Bot Skills CRUD
 * (`/api/bots/:botId/skills`) routes cleanly separated from Daemon WS/Machine lifecycle.
 */
export function mountDaemonBotRoutes(
  app: Hono,
  deps: {
    machines: MachineHub;
    session: DaemonSessionReader;
    prisma: PrismaClient;
  },
) {
  const { machines, session, prisma } = deps;

  app.get("/api/bots/:botId/skills", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const bot = await runAsSystem("resolve bot for skills list", () =>
      prisma.bot.findFirst({
        where: {
          id: c.req.param("botId"),
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: { id: true, spaceId: true },
      }),
    );
    if (!bot) return c.json({ error: "没有这个 bot" }, 404);
    const [bindings, dbSkills] = await runAsTenant(
      { spaceId: bot.spaceId, userId: user.userId },
      () =>
        Promise.all([
          prisma.botSkill.findMany({
            where: { botId: bot.id, spaceId: bot.spaceId },
            orderBy: [{ createdAt: "asc" }],
            select: { skillId: true },
          }),
          prisma.agentSkill.findMany({
            where: personalOrOrganizationItemIn({ spaceId: bot.spaceId, userId: user.userId }),
            orderBy: [{ updatedAt: "desc" }],
            select: {
              id: true,
              name: true,
              description: true,
              content: true,
              source: true,
            },
          }),
        ]),
    );
    const dbNames = new Set(dbSkills.map((s) => s.name.trim().toLowerCase()));
    const builtinSkills = BUILTIN_AGENT_SKILLS.filter(
      (s) => !dbNames.has(s.name.trim().toLowerCase()),
    ).map((s) => ({
      id: `builtin:${s.name}`,
      name: s.name,
      description: s.description,
      content: s.content,
      source: "builtin" as const,
      readOnly: true,
    }));
    const catalog = [
      ...dbSkills.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        content: s.content,
        source: s.source === "plugin" || s.source === "builtin" ? s.source : ("user" as const),
        readOnly: s.source !== "user",
      })),
      ...builtinSkills,
    ];
    const validIds = new Set(catalog.map((s) => s.id));
    const skillIds = bindings.map((b) => b.skillId).filter((id) => validIds.has(id));
    return c.json({ skillIds, skills: catalog });
  });

  app.put("/api/bots/:botId/skills", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const bot = await runAsSystem("resolve bot for skills update", () =>
      prisma.bot.findFirst({
        where: {
          id: c.req.param("botId"),
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: { id: true, spaceId: true },
      }),
    );
    if (!bot) return c.json({ error: "没有这个 bot" }, 404);
    const body = (await c.req.json().catch(() => null)) as { skillIds?: unknown } | null;
    if (!Array.isArray(body?.skillIds)) {
      return c.json({ error: "skillIds must be an array" }, 400);
    }
    const requested = Array.from(
      new Set(
        body.skillIds
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ).slice(0, 50);

    const savedIds = await runAsTenant({ spaceId: bot.spaceId, userId: user.userId }, async () => {
      const dbSkills = await prisma.agentSkill.findMany({
        where: personalOrOrganizationItemIn({ spaceId: bot.spaceId, userId: user.userId }),
        select: { id: true },
      });
      const validIds = new Set<string>([
        ...dbSkills.map((s) => s.id),
        ...BUILTIN_AGENT_SKILLS.map((s) => `builtin:${s.name}`),
      ]);
      const validRequested = requested.filter((id) => validIds.has(id));
      await prisma.$transaction(async (tx) => {
        await tx.botSkill.deleteMany({ where: { botId: bot.id, spaceId: bot.spaceId } });
        if (validRequested.length > 0) {
          await tx.botSkill.createMany({
            data: validRequested.map((skillId) => ({
              botId: bot.id,
              skillId,
              spaceId: bot.spaceId,
              userId: user.userId,
            })),
            skipDuplicates: true,
          });
        }
      });
      return validRequested;
    });
    return c.json({ ok: true, skillIds: savedIds });
  });

  app.post("/api/bots/:botId/machine", async (c) => {
    const user = await session(c.req.raw);
    if (!user) return c.json({ error: "sign in first" }, 401);
    const bot = await runAsSystem("resolve a bot in the signed-in account's spaces", () =>
      prisma.bot.findFirst({
        where: {
          id: c.req.param("botId"),
          space: { memberships: { some: { userId: user.userId } } },
        },
        select: { id: true, spaceId: true },
      }),
    );
    if (!bot) return c.json({ error: "没有这个 bot" }, 404);
    const body = (await c.req.json().catch(() => null)) as {
      machineId?: unknown;
      cwd?: unknown;
      agent?: unknown;
      permission?: unknown;
      useRakazoModel?: unknown;
    } | null;
    if (body?.machineId === "") {
      await runAsTenant({ spaceId: bot.spaceId, userId: user.userId }, () =>
        machines.unpin(bot.id, user.userId),
      );
      return c.json({ ok: true });
    }
    const machineId = typeof body?.machineId === "string" ? body.machineId : "";
    const cwd = typeof body?.cwd === "string" ? body.cwd : "";
    const agent = typeof body?.agent === "string" && body.agent ? body.agent : undefined;
    const permission =
      typeof body?.permission === "string" &&
      (body.permission === "default" ||
        body.permission === "acceptEdits" ||
        body.permission === "bypassPermissions" ||
        body.permission === "plan")
        ? body.permission
        : undefined;
    const useRakazoModel =
      typeof body?.useRakazoModel === "boolean"
        ? body.useRakazoModel
        : body?.useRakazoModel === null
          ? null
          : undefined;
    if (agent !== undefined && !isSupportedDaemonAgent(agent)) {
      return c.json({ error: "不支持这个 agent" }, 400);
    }
    const pinned = await runAsTenant({ spaceId: bot.spaceId, userId: user.userId }, () =>
      machines.pin(bot.id, machineId, cwd, agent, user.userId, permission, useRakazoModel),
    );
    if (!pinned) {
      return c.json({ error: "没有这台机器，或者没给目录" }, 400);
    }
    return c.json({ ok: true });
  });
}
