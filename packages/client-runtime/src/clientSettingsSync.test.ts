import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  collectUnappliedClientSettingsPatches,
  DEVICE_ONLY_CLIENT_SETTING_KEYS,
  filterRelayableClientSettingsPatch,
  mapClientSettingsPatchToLegacyMobilePreferences,
  mapClientSettingsPatchToMobilePreferences,
} from "./clientSettingsSync.ts";

const deviceOnlyPatch = {
  voiceMicrophone: "mic",
  voiceMicrophones: [],
  onboardingCompletedAt: null,
  githubStarPromptDismissed: true,
  labsWarningAccepted: true,
  telemetryTier: DEFAULT_CLIENT_SETTINGS.telemetryTier,
  telemetryTierUpdatedAt: "2026-12-30T00:00:00.000Z",
};

describe("filterRelayableClientSettingsPatch", () => {
  it("strips device-only keys and keeps the rest without changing the input", () => {
    const patch = { ...deviceOnlyPatch, wordWrap: false, language: "de" };
    expect(new Set(Object.keys(deviceOnlyPatch))).toEqual(DEVICE_ONLY_CLIENT_SETTING_KEYS);
    expect(filterRelayableClientSettingsPatch(patch)).toStrictEqual({
      wordWrap: false,
      language: "de",
    });
    expect(patch.voiceMicrophone).toBe("mic");
  });
});

describe("collectUnappliedClientSettingsPatches", () => {
  it("returns each (environmentId, id) once across hosts and skips patches with nothing to relay", () => {
    const seenIds = new Set(["env-1:old"]);
    const patches: ReadonlyArray<
      readonly [string, { readonly id: string; readonly patch: Record<string, unknown> }]
    > = [
      ["env-1", { id: "old", patch: { wordWrap: true } }],
      ["env-1", { id: "a", patch: { wordWrap: false, voiceMicrophone: "mic" } }],
      ["env-1", { id: "a", patch: { wordWrap: false } }],
      ["env-2", { id: "a", patch: { boringSidebarEnabled: true } }],
      ["env-1", { id: "device", patch: deviceOnlyPatch }],
      ["env-1", { id: "b", patch: { language: "fr" } }],
    ];
    expect(collectUnappliedClientSettingsPatches(patches, seenIds)).toStrictEqual([
      { wordWrap: false },
      { boringSidebarEnabled: true },
      { language: "fr" },
    ]);
    expect(seenIds).toEqual(
      new Set(["env-1:old", "env-1:a", "env-2:a", "env-1:device", "env-1:b"]),
    );
    expect(collectUnappliedClientSettingsPatches(patches, seenIds)).toEqual([]);
  });
});

describe("mapClientSettingsPatchToMobilePreferences", () => {
  it("renames keys and omits web-only ones", () => {
    expect(
      mapClientSettingsPatchToMobilePreferences({
        language: "de",
        sidebarFlatModeEnabled: false,
        sidebarWorkingShelfEnabled: false,
        sidebarProjectGroupingMode: "separate",
        wordWrap: false,
        usageLimitsShowUsed: true,
        notificationsOnlyWhenNeeded: true,
        sidebarRowLayout: { top: ["project"] },
        chatWidth: DEFAULT_CLIENT_SETTINGS.chatWidth,
        glassOpacity: DEFAULT_CLIENT_SETTINGS.glassOpacity,
        mathRenderingEnabled: true,
      }),
    ).toStrictEqual({
      language: "de",
      flatSidebarEnabled: false,
      workingShelfEnabled: false,
      projectGroupingMode: "separate",
      codeWordBreak: false,
      usageLimitsShowUsed: true,
      notificationsOnlyWhenNeeded: true,
      threadRowLayout: { top: ["project"] },
    });
  });

  it.each([
    ["enter", "send"],
    ["mod-enter", "newline"],
    ["mod-enter-multiline", "newline"],
  ] as const)("maps the %s send shortcut to %s", (sendShortcut, composerEnterBehavior) => {
    expect(mapClientSettingsPatchToMobilePreferences({ sendShortcut })).toStrictEqual({
      composerEnterBehavior,
    });
  });

  it.each([
    [
      { fontSizeInterface: 40, fontSizeCode: 40, fontSizeTerminal: 20 },
      { baseFontSize: 22, codeFontSize: 18, terminalFontSize: 14 },
    ],
    [
      { fontSizeInterface: 1, fontSizeCode: 1, fontSizeTerminal: 1 },
      { baseFontSize: 11, codeFontSize: 8, terminalFontSize: 6 },
    ],
    [
      { fontSizeInterface: 15.6, fontSizeCode: 12.4, fontSizeTerminal: 11.3 },
      { baseFontSize: 16, codeFontSize: 12, terminalFontSize: 11.5 },
    ],
  ])("fits font sizes %o to the mobile ranges", (patch, expected) => {
    expect(mapClientSettingsPatchToMobilePreferences(patch)).toStrictEqual(expected);
  });
});

describe("mapClientSettingsPatchToLegacyMobilePreferences", () => {
  it("adds the preferences only apps/mobile stores", () => {
    const favorites = [{ provider: ProviderInstanceId.make("codex"), model: "gpt" }];
    expect(
      mapClientSettingsPatchToLegacyMobilePreferences({
        wordWrap: true,
        sidebarProjectGroupingMode: "separate",
        mathRenderingEnabled: true,
        readAloud: DEFAULT_READ_ALOUD_SETTINGS,
        favorites,
      }),
    ).toStrictEqual({
      codeWordBreak: true,
      projectGroupingMode: "separate",
      projectGroupingEnabled: false,
      mathRenderingEnabled: true,
      readAloud: DEFAULT_READ_ALOUD_SETTINGS,
      modelFavorites: favorites,
    });
    expect(
      mapClientSettingsPatchToLegacyMobilePreferences({ sidebarProjectGroupingMode: "repository" }),
    ).toStrictEqual({ projectGroupingMode: "repository", projectGroupingEnabled: true });
  });
});
