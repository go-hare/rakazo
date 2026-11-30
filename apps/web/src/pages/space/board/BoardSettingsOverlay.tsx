import { lazy, Suspense, useCallback } from "react";
import { parseLabs } from "@rakazo/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router-dom";
import { authClient } from "../../../lib/auth/auth";
import { setLabs } from "../../../lib/bootstrap";
import { useSpaceQueries } from "../../../lib/query/query";
import { rpc, selectedSpaceId } from "../../../lib/query/rpc";
import type { SettingsSection } from "../../shell/shell-overlay-url";
import { readShellOverlay, withShellOverlay } from "../../shell/shell-overlay-url";

const SettingsOverlay = lazy(() =>
  import("../../settings/SettingsOverlay").then((m) => ({ default: m.SettingsOverlay })),
);

/**
 * Allows `?settings=<section>` URLs (e.g. `/app/board?settings=computer` or
 * `/app/board/RAK-9?settings=workflows`) to open Settings directly on Board routes
 * without redirecting back to Chat.
 */
export function BoardSettingsOverlay() {
  const [params, setParams] = useSearchParams();
  const overlay = readShellOverlay(params);
  if (overlay?.kind !== "settings") return null;

  return (
    <BoardSettingsOverlayContent
      section={overlay.section}
      spaceId={overlay.spaceId}
      setParams={setParams}
    />
  );
}

function BoardSettingsOverlayContent({
  section,
  spaceId,
  setParams,
}: {
  section: SettingsSection;
  spaceId: string | null;
  setParams: ReturnType<typeof useSearchParams>[1];
}) {
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const session = authClient.useSession();
  const meQuery = useQuery(queries.me.queryOptions());
  const spacesQuery = useQuery(queries.spaces.list.queryOptions());
  const memoryQuery = useQuery(queries.memory.providerConfig.queryOptions());

  const close = useCallback(() => {
    setParams((prev) => withShellOverlay(prev, null), { replace: true });
  }, [setParams]);

  const setSection = useCallback(
    (nextSection: SettingsSection) => {
      setParams(
        (prev) =>
          withShellOverlay(prev, {
            kind: "settings",
            section: nextSection,
            spaceId,
          }),
        { replace: true },
      );
    },
    [spaceId, setParams],
  );

  const me = meQuery.data;
  const spaces = spacesQuery.data?.spaces ?? [];
  const activeSpaceId = spaceId ?? selectedSpaceId();
  const activeSpace = spaces.find((s) => s.id === activeSpaceId) ?? spaces[0] ?? null;

  return (
    <Suspense fallback={null}>
      <SettingsOverlay
        shellRpc={rpc}
        space={activeSpace}
        spaces={spaces}
        email={session.data?.user?.email}
        name={session.data?.user?.name ?? ""}
        section={section}
        onSectionChange={setSection}
        onOpenSpace={(nextSpaceId) =>
          setParams(
            (prev) =>
              withShellOverlay(prev, { kind: "settings", section: "space", spaceId: nextSpaceId }),
            { replace: true },
          )
        }
        onOpenBot={(botId) => {
          close();
          navigate(`/app/${encodeURIComponent(botId)}`);
        }}
        timezone={me?.timezone ?? null}
        onTimezoneChange={async (timezone, client) => {
          await client.preferences.update({ timezone });
          void queryClient.invalidateQueries({ queryKey: queries.me.queryKey() });
        }}
        botAvatarSet={me?.botAvatarSet}
        onBotAvatarSetChange={async (botAvatarSet) => {
          await rpc.preferences.update({ botAvatarSet });
          void queryClient.invalidateQueries({ queryKey: queries.me.queryKey() });
        }}
        labs={parseLabs(me?.labs)}
        labsAvailable={parseLabs(me?.labsAvailable)}
        onLabsChange={async (labs, client) => {
          await client.preferences.update({ labs });
          setLabs(labs);
          void queryClient.invalidateQueries({ queryKey: queries.me.queryKey() });
        }}
        billingEnabled={Boolean(me?.billingEnabled)}
        sandboxProvider={me?.sandboxProvider ?? null}
        computerSettingsEnabled={me?.computerSettingsEnabled !== false}
        canConfigureComputers={me?.isAdmin === true}
        paymentWalletProvider={me?.paymentWalletProvider ?? null}
        memoryConfig={memoryQuery.data}
        onMemoryConfigChange={() => {
          void queryClient.invalidateQueries({
            queryKey: queries.memory.providerConfig.queryKey(),
          });
        }}
        onClose={close}
      />
    </Suspense>
  );
}
