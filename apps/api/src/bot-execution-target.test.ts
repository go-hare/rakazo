import type { Actor } from "@rakazo/contracts";
import { userErrorMessage } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { botExecutionTarget, localOnboardingBot } from "./bot-execution-target.js";
import type { RouterDeps } from "./router.js";
import { botsCanRun } from "./routes/shared.js";

const actor = { userId: "owner", spaceId: "space" } as Actor;
const assignment = () => ({
  machine: {
    userId: actor.userId,
    spaceId: null as string | null,
    revokedAt: null as Date | null,
    connectionId: "connection",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    sessionId: null as string | null,
  },
});
function fixture(pin: ReturnType<typeof assignment> | null = assignment()) {
  const bot = {
    id: "local-bot",
    daemonAssignment: pin,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
  };
  const prisma = {
    bot: { findMany: vi.fn().mockResolvedValue([bot]) },
    session: { findFirst: vi.fn().mockResolvedValue({ id: "session" }) },
  };
  return { bot, prisma, deps: { prisma } as unknown as RouterDeps };
}

describe("authoritative bot execution target", () => {
  it("runs a bound bot without any model or secret store", async () => {
    const { deps, prisma } = fixture();
    await expect(botsCanRun(deps, actor, ["local-bot"], false)).resolves.toBe(true);
    expect(prisma.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["local-bot"] },
          spaceId: actor.spaceId,
          space: { memberships: { some: { userId: actor.userId } } },
        }),
      }),
    );
  });

  it("runs an unbound bot on the cloud server when a model is configured, and rejects without one", async () => {
    const { deps } = fixture(null);
    await expect(botsCanRun(deps, actor, ["server-bot"], false)).resolves.toBe(false);
    await expect(botsCanRun(deps, actor, ["server-bot"], true)).resolves.toBe(true);
    await expect(botsCanRun(deps, actor, ["server-bot"], true, "skip")).resolves.toBe(true);
    await expect(botsCanRun(deps, actor, ["server-bot"], false, "skip")).resolves.toBe(false);
  });

  it("does not let a local recipient exempt an unconfigured server recipient", async () => {
    const { deps, prisma, bot } = fixture();
    prisma.bot.findMany.mockResolvedValue([
      bot,
      { ...bot, id: "server-bot", daemonAssignment: null },
    ]);
    await expect(botsCanRun(deps, actor, ["local-bot", "server-bot"], false)).resolves.toBe(false);
    await expect(botsCanRun(deps, actor, ["local-bot", "server-bot"], true)).resolves.toBe(true);
  });

  it("allows an empty recipient set without granting access to a bot", async () => {
    const { deps, prisma } = fixture();
    prisma.bot.findMany.mockResolvedValue([]);
    await expect(botsCanRun(deps, actor, [], false)).resolves.toBe(true);
    await expect(
      botsCanRun(deps, actor, ["inaccessible-bot"], false, "skip"),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("preserves the reconnect action in shared web and mobile error copy", () => {
    const message = "Reconnect this bot's computer and try again.";
    expect(userErrorMessage(new Error(message), { fallback: "Failed", offline: "Offline" })).toBe(
      message,
    );
  });

  it("rejects another user's private machine, while allowing a space-shared daemon machine", async () => {
    const privatePin = assignment();
    privatePin.machine.userId = "other-user";
    const { deps } = fixture(privatePin);
    await expect(botsCanRun(deps, actor, ["local-bot"], true)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(botsCanRun(deps, actor, ["local-bot"], true, "skip")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // When shared into the actor's space, teammates can execute bots bound to it.
    const sharedPin = {
      machine: {
        ...assignment().machine,
        userId: "other-user",
        spaceId: actor.spaceId,
        kind: "cloud",
        connectionId: null,
        leaseExpiresAt: null,
      },
    };
    const sharedFixture = fixture(sharedPin as never);
    await expect(botsCanRun(sharedFixture.deps, actor, ["local-bot"], false)).resolves.toBe(true);
  });

  it("rejects bots outside the caller's membership", async () => {
    const { deps, prisma } = fixture();
    prisma.bot.findMany.mockResolvedValue([]);
    await expect(botsCanRun(deps, actor, ["inaccessible-bot"], false)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it.each(["offline", "revoked", "expired-session"])(
    "asks to reconnect an %s computer without falling back",
    async (reason) => {
      const pin = assignment();
      if (reason === "offline") pin.machine.leaseExpiresAt = new Date(0);
      if (reason === "revoked") pin.machine.revokedAt = new Date();
      if (reason === "expired-session") pin.machine.sessionId = "session";
      const { deps, prisma } = fixture(pin);
      prisma.session.findFirst.mockResolvedValue(null as never);
      await expect(botsCanRun(deps, actor, ["local-bot"], true)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Reconnect this bot's computer and try again.",
      });
      await expect(botsCanRun(deps, actor, ["local-bot"], true, "skip")).resolves.toBe(false);
    },
  );

  it("rechecks the binding on each send", async () => {
    const { deps, prisma, bot } = fixture();
    await expect(botsCanRun(deps, actor, [bot.id], false)).resolves.toBe(true);
    prisma.bot.findMany.mockResolvedValue([{ ...bot, daemonAssignment: null }]);
    await expect(botsCanRun(deps, actor, [bot.id], false)).resolves.toBe(false);
    await expect(botsCanRun(deps, actor, [bot.id], true)).resolves.toBe(true);
  });

  it("returns only an available own bot for onboarding", async () => {
    const { prisma } = fixture();
    await expect(localOnboardingBot(prisma as unknown as PrismaClient, actor)).resolves.toBe(
      "local-bot",
    );
    expect(prisma.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          spaceId: actor.spaceId,
          daemonAssignment: {
            machine: {
              revokedAt: null,
              OR: [{ userId: actor.userId }, { spaceId: actor.spaceId }],
            },
          },
        }),
      }),
    );
    const offline = assignment();
    offline.machine.leaseExpiresAt = new Date(0);
    await expect(
      botExecutionTarget(prisma as unknown as PrismaClient, actor, offline),
    ).resolves.toBe("unavailable");
  });

  it("allows a teammate in the same space to dispatch on a space-shared machine and blocks outsiders", async () => {
    const sharedPin = assignment();
    sharedPin.machine.userId = "owner-user";
    sharedPin.machine.spaceId = "space-team";
    const { prisma } = fixture(sharedPin);
    const teammate = { userId: "teammate-user", spaceId: "space-team" } as Actor;
    const outsider = { userId: "outsider-user", spaceId: "space-other" } as Actor;
    await expect(
      botExecutionTarget(prisma as unknown as PrismaClient, teammate, sharedPin),
    ).resolves.toBe("daemon");
    await expect(
      botExecutionTarget(prisma as unknown as PrismaClient, outsider, sharedPin),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const personalPin = assignment();
    personalPin.machine.userId = "owner-user";
    personalPin.machine.spaceId = null;
    await expect(
      botExecutionTarget(prisma as unknown as PrismaClient, teammate, personalPin),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
