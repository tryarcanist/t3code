import {
  collectUnappliedClientSettingsPatches,
  mapClientSettingsPatchToMobilePreferences,
} from "@t3tools/client-runtime/client-settings-sync";
import { sidebarRowLayoutEditedAt } from "@t3tools/client-runtime/thread-row-layout";

import { readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentClientSettingsPatchesAtom } from "../../state/threadList.ts";
import { refreshPushRegistration } from "../notifications/pushRegistration.ts";

/** Each relayed patch applies once; later edits in Settings win. */
export function installAgentClientSettings(): () => void {
  const seenIds = new Set<string>();
  const adopt = () => {
    const patches = collectUnappliedClientSettingsPatches(
      appAtomRegistry.get(environmentClientSettingsPatchesAtom).entries(),
      seenIds,
    );
    for (const patch of patches) {
      const mapped = mapClientSettingsPatchToMobilePreferences(patch);
      if (Object.keys(mapped).length === 0) continue;
      void savePreferences(
        mapped.threadRowLayout === undefined
          ? mapped
          : {
              ...mapped,
              threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
                readPreferences().threadRowLayoutSetAt,
                new Date().toISOString(),
              ),
            },
      )
        .catch(() => undefined)
        .finally(() => {
          // Matches NotificationsScreen: push registration reads memory even if disk save fails.
          if (mapped.notificationsOnlyWhenNeeded !== undefined) {
            void refreshPushRegistration().catch(() => undefined);
          }
        });
    }
  };
  adopt();
  return appAtomRegistry.subscribe(environmentClientSettingsPatchesAtom, adopt);
}
