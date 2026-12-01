import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

export const daemonAssignmentSelection = {
  select: {
    machine: {
      select: {
        userId: true,
        spaceId: true,
        kind: true,
        revokedAt: true,
        connectionId: true,
        leaseExpiresAt: true,
        sessionId: true,
      },
    },
  },
} as const;

type Assignment = {
  machine: {
    userId: string;
    spaceId?: string | null;
    kind?: string | null;
    revokedAt: Date | null;
    connectionId: string | null;
    leaseExpiresAt: Date | null;
    sessionId: string | null;
  };
};

export type BotExecutionTarget = "server" | "daemon" | "unavailable";

export function actorCanUseDaemonMachine(
  actor: Pick<Actor, "userId" | "spaceId">,
  machine: Pick<Assignment["machine"], "userId" | "spaceId">,
): boolean {
  if (machine.userId === actor.userId) return true;
  if (machine.spaceId && machine.spaceId === actor.spaceId) return true;
  return false;
}

export async function botExecutionTarget(
  prisma: PrismaClient,
  actor: Actor,
  assignment: Assignment | null | undefined,
): Promise<BotExecutionTarget> {
  if (!assignment) return "server";
  const machine = assignment.machine;
  if (!actorCanUseDaemonMachine(actor, machine)) throw new ORPCError("FORBIDDEN");
  if (machine.revokedAt) return "unavailable";
  // Cloud sandboxes wake on demand when a turn is dispatched via the unified Daemon plane.
  if (machine.kind === "cloud") return "daemon";
  if (
    !machine.connectionId ||
    !machine.leaseExpiresAt ||
    machine.leaseExpiresAt.getTime() <= Date.now()
  )
    return "unavailable";
  if (
    machine.sessionId &&
    !(await prisma.session.findFirst({
      where: { id: machine.sessionId, userId: machine.userId, expiresAt: { gt: new Date() } },
      select: { id: true },
    }))
  )
    return "unavailable";
  return "daemon";
}

export async function localOnboardingBot(prisma: PrismaClient, actor: Actor) {
  if (!prisma.bot?.findMany) return undefined;
  const bots = await prisma.bot.findMany({
    where: {
      spaceId: actor.spaceId,
      archivedAt: null,
      space: { memberships: { some: { userId: actor.userId } } },
      daemonAssignment: {
        machine: {
          revokedAt: null,
          OR: [{ userId: actor.userId }, { spaceId: actor.spaceId }],
        },
      },
    },
    select: { id: true, daemonAssignment: daemonAssignmentSelection },
    orderBy: { createdAt: "asc" },
  });
  for (const bot of bots) {
    if ((await botExecutionTarget(prisma, actor, bot.daemonAssignment)) === "daemon") return bot.id;
  }
  return undefined;
}
