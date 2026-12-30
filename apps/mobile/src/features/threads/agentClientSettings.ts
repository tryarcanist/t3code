import {
  collectUnappliedClientSettingsPatches,
  mapClientSettingsPatchToLegacyMobilePreferences,
  type LegacyMobileRelayedPreferencesPatch,
} from "@t3tools/client-runtime/client-settings-sync";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sidebarRowLayoutEditedAt } from "@t3tools/client-runtime/thread-row-layout";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentClientSettingsPatchesAtom } from "../../state/server";
import { updateAgentAwarenessRegistrationPreferences } from "../agent-awareness/remoteRegistration";

/** Applies each client settings patch a connected server relays once, in arrival order. */
export function installAgentClientSettings(): () => void {
  const seenIds = new Set<string>();
  const queue: LegacyMobileRelayedPreferencesPatch[] = [];
  let saving = false;
  let disposed = false;
  const drain = () => {
    if (disposed || saving || !AsyncResult.isSuccess(appAtomRegistry.get(mobilePreferencesAtom))) {
      return;
    }
    const mapped = queue.shift();
    if (!mapped) return;
    saving = true;
    void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
      transform: (current) => ({
        ...mapped,
        // Counts as an edit here, so an older agent layout cannot replay over it.
        ...(mapped.threadRowLayout !== undefined
          ? {
              threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
                current.threadRowLayoutSetAt ?? "",
                new Date().toISOString(),
              ),
            }
          : {}),
      }),
    })
      .then((result) => {
        if (AsyncResult.isSuccess(result) && mapped.notificationsOnlyWhenNeeded !== undefined) {
          void runtime
            .runPromiseExit(
              updateAgentAwarenessRegistrationPreferences({
                notificationsOnlyWhenNeeded: mapped.notificationsOnlyWhenNeeded,
              }),
            )
            .catch(() => undefined);
        }
      })
      .finally(() => {
        saving = false;
        drain();
      });
  };
  // The atom holds only each server's latest patch, so queue it now even when it cannot save yet.
  const collect = () => {
    const patches = appAtomRegistry.get(environmentClientSettingsPatchesAtom).entries();
    for (const patch of collectUnappliedClientSettingsPatches(patches, seenIds)) {
      const mapped = mapClientSettingsPatchToLegacyMobilePreferences(patch);
      if (Object.keys(mapped).length > 0) queue.push(mapped);
    }
    drain();
  };
  const unsubscribes = [
    appAtomRegistry.subscribe(environmentClientSettingsPatchesAtom, collect, { immediate: true }),
    appAtomRegistry.subscribe(mobilePreferencesAtom, drain),
  ];
  return () => {
    disposed = true;
    queue.length = 0;
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
