import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import type { ServerConfigClientSettingsPatchedPayload } from "@t3tools/contracts/server";
import type { ClientSettings, ClientSettingsPatch } from "@t3tools/contracts/settings";
import {
  DEVICE_ONLY_CLIENT_SETTING_KEYS,
  filterRelayableClientSettingsPatch,
} from "@t3tools/shared/clientSettingsFile";

export { DEVICE_ONLY_CLIENT_SETTING_KEYS, filterRelayableClientSettingsPatch };

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Marks every new `(environmentId, payload.id)` pair as seen and returns non-empty relayable patches. */
export function collectUnappliedClientSettingsPatches(
  patches: Iterable<readonly [string, ServerConfigClientSettingsPatchedPayload]>,
  seenIds: Set<string>,
): ReadonlyArray<ClientSettingsPatch> {
  const unapplied: ClientSettingsPatch[] = [];
  for (const [environmentId, { id, patch }] of patches) {
    const key = `${environmentId}:${id}`;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    const relayable = filterRelayableClientSettingsPatch(patch);
    if (Object.keys(relayable).length > 0) unapplied.push(relayable);
  }
  return unapplied;
}

/** The preferences apps/mobile and apps/mobile-nitro both store under the same key and type. */
export interface MobileRelayedPreferencesPatch {
  readonly language?: ClientSettings["language"];
  readonly toolCallVisibility?: ClientSettings["toolCallVisibility"];
  readonly diffIgnoreWhitespace?: boolean;
  readonly diffFilesCollapsed?: boolean;
  readonly diffColorScheme?: ClientSettings["diffColorScheme"];
  readonly followUpBehavior?: ClientSettings["followUpBehavior"];
  readonly boringSidebarEnabled?: boolean;
  readonly flatSidebarEnabled?: boolean;
  readonly workingShelfEnabled?: boolean;
  readonly projectGroupingMode?: ClientSettings["sidebarProjectGroupingMode"];
  readonly foldBackgroundUpdates?: boolean;
  readonly openThreadsAtLastUserMessage?: boolean;
  readonly codeWordBreak?: boolean;
  readonly usageLimitsShowUsed?: boolean;
  readonly notificationsOnlyWhenNeeded?: boolean;
  readonly hiddenSettingsUnlocked?: boolean;
  readonly threadRowLayout?: ClientSettings["sidebarRowLayout"];
  readonly composerEnterBehavior?: "send" | "newline";
  readonly baseFontSize?: number;
  readonly codeFontSize?: number;
  readonly terminalFontSize?: number;
}

/** Adds the preferences only apps/mobile stores. */
export interface LegacyMobileRelayedPreferencesPatch extends MobileRelayedPreferencesPatch {
  readonly projectGroupingEnabled?: boolean;
  readonly mathRenderingEnabled?: boolean;
  readonly readAloud?: ReadAloudSettings;
  readonly modelFavorites?: ClientSettings["favorites"];
}

// The mobile font ranges differ from the web ones, so relayed sizes are fitted to them.
function fitFontSize(size: number, min: number, max: number, step: number): number {
  return Math.min(max, Math.max(min, Math.round(size / step) * step));
}

export function mapClientSettingsPatchToMobilePreferences(
  patch: ClientSettingsPatch,
): MobileRelayedPreferencesPatch {
  const mobile: Mutable<MobileRelayedPreferencesPatch> = {};
  if (patch.language !== undefined) mobile.language = patch.language;
  if (patch.toolCallVisibility !== undefined) mobile.toolCallVisibility = patch.toolCallVisibility;
  if (patch.diffIgnoreWhitespace !== undefined) {
    mobile.diffIgnoreWhitespace = patch.diffIgnoreWhitespace;
  }
  if (patch.diffFilesCollapsed !== undefined) mobile.diffFilesCollapsed = patch.diffFilesCollapsed;
  if (patch.diffColorScheme !== undefined) mobile.diffColorScheme = patch.diffColorScheme;
  if (patch.followUpBehavior !== undefined) mobile.followUpBehavior = patch.followUpBehavior;
  if (patch.boringSidebarEnabled !== undefined) {
    mobile.boringSidebarEnabled = patch.boringSidebarEnabled;
  }
  if (patch.sidebarFlatModeEnabled !== undefined) {
    mobile.flatSidebarEnabled = patch.sidebarFlatModeEnabled;
  }
  if (patch.sidebarWorkingShelfEnabled !== undefined) {
    mobile.workingShelfEnabled = patch.sidebarWorkingShelfEnabled;
  }
  if (patch.sidebarProjectGroupingMode !== undefined) {
    mobile.projectGroupingMode = patch.sidebarProjectGroupingMode;
  }
  if (patch.foldBackgroundUpdates !== undefined) {
    mobile.foldBackgroundUpdates = patch.foldBackgroundUpdates;
  }
  if (patch.openThreadsAtLastUserMessage !== undefined) {
    mobile.openThreadsAtLastUserMessage = patch.openThreadsAtLastUserMessage;
  }
  if (patch.wordWrap !== undefined) mobile.codeWordBreak = patch.wordWrap;
  if (patch.usageLimitsShowUsed !== undefined) {
    mobile.usageLimitsShowUsed = patch.usageLimitsShowUsed;
  }
  if (patch.notificationsOnlyWhenNeeded !== undefined) {
    mobile.notificationsOnlyWhenNeeded = patch.notificationsOnlyWhenNeeded;
  }
  if (patch.hiddenSettingsUnlocked !== undefined) {
    mobile.hiddenSettingsUnlocked = patch.hiddenSettingsUnlocked;
  }
  if (patch.sidebarRowLayout !== undefined) mobile.threadRowLayout = patch.sidebarRowLayout;
  if (patch.sendShortcut !== undefined) {
    mobile.composerEnterBehavior = patch.sendShortcut === "enter" ? "send" : "newline";
  }
  if (patch.fontSizeInterface !== undefined) {
    mobile.baseFontSize = fitFontSize(patch.fontSizeInterface, 11, 22, 1);
  }
  if (patch.fontSizeCode !== undefined) {
    mobile.codeFontSize = fitFontSize(patch.fontSizeCode, 8, 18, 1);
  }
  if (patch.fontSizeTerminal !== undefined) {
    mobile.terminalFontSize = fitFontSize(patch.fontSizeTerminal, 6, 14, 0.5);
  }
  return mobile;
}

/** For apps/mobile; apps/mobile-nitro uses `mapClientSettingsPatchToMobilePreferences`. */
export function mapClientSettingsPatchToLegacyMobilePreferences(
  patch: ClientSettingsPatch,
): LegacyMobileRelayedPreferencesPatch {
  const mobile: Mutable<LegacyMobileRelayedPreferencesPatch> =
    mapClientSettingsPatchToMobilePreferences(patch);
  if (patch.sidebarProjectGroupingMode !== undefined) {
    mobile.projectGroupingEnabled = patch.sidebarProjectGroupingMode !== "separate";
  }
  if (patch.mathRenderingEnabled !== undefined) {
    mobile.mathRenderingEnabled = patch.mathRenderingEnabled;
  }
  if (patch.readAloud !== undefined) mobile.readAloud = patch.readAloud;
  if (patch.favorites !== undefined) mobile.modelFavorites = patch.favorites;
  return mobile;
}
