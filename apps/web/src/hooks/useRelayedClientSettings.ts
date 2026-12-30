import { collectUnappliedClientSettingsPatches } from "@t3tools/client-runtime/client-settings-sync";
import { sidebarRowLayoutEditedAt } from "@t3tools/client-runtime/thread-row-layout";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentClientSettingsPatchesAtom } from "../state/server";
import { persistClientSettingsPatch, persistClientSettingsUpdate } from "./useSettings";

/** Applies each client settings patch a connected server relays, once per patch. */
export function startRelayedClientSettingsAdoption(): () => void {
  // Desktop already watches `client-settings.json` over IPC.
  if (typeof window !== "undefined" && window.desktopBridge !== undefined) return () => undefined;

  const seenIds = new Set<string>();
  const adoptPatches = () => {
    const patches = collectUnappliedClientSettingsPatches(
      appAtomRegistry.get(environmentClientSettingsPatchesAtom).entries(),
      seenIds,
    );
    for (const patch of patches) {
      const needsRowStamp =
        patch.sidebarRowLayout !== undefined && patch.sidebarRowLayoutSetAt === undefined;
      if (patch.loadBalancingWeights !== undefined || needsRowStamp) {
        const weights = patch.loadBalancingWeights;
        void persistClientSettingsUpdate((current) => ({
          ...current,
          ...patch,
          ...(weights === undefined
            ? {}
            : { loadBalancingWeights: { ...current.loadBalancingWeights, ...weights } }),
          // Stamped post-hydration so an older agent layout cannot replay over it on reconnect.
          ...(needsRowStamp
            ? {
                sidebarRowLayoutSetAt: sidebarRowLayoutEditedAt(
                  current.sidebarRowLayoutSetAt,
                  new Date().toISOString(),
                ),
              }
            : {}),
        })).catch(() => undefined);
      } else {
        void persistClientSettingsPatch(patch);
      }
    }
  };

  const unsubscribe = appAtomRegistry.subscribe(environmentClientSettingsPatchesAtom, adoptPatches);
  adoptPatches();
  return unsubscribe;
}
