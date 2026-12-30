import {
  DesktopServerExposureModeSchema,
  DesktopUpdateChannelSchema,
  type DesktopServerExposureMode,
  type DesktopUpdateChannel,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";

import { writeFileStringAtomically } from "./atomicWrite.ts";
import { desktopUpdateChannelOf } from "./cliRelease.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { resolveSymlinkTarget } from "./symlink.ts";

/** The desktop app keeps its own settings in this file in its state directory. */
export const DESKTOP_SETTINGS_FILE_NAME = "desktop-settings.json";
const DEFAULT_TAILSCALE_SERVE_PORT = 443;
// Fits half and third tiles of common scaled displays (down to 480x432 DIP) on
// Wayland, where Electron's client-side frame adds 32x42 DIP to the enforced
// minimum. The web layout already handles phone widths.
export const MIN_MAIN_WINDOW_SIZE = { width: 400, height: 360 } as const;
export const DEFAULT_MAIN_WINDOW_SIZE = { width: 1100, height: 780 } as const;
const DEFAULT_LINUX_PASSWORD_STORE = "auto" as const;

export const LinuxPasswordStorePreferenceSchema = Schema.Literals([
  "auto",
  "gnome-libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
]);
export type LinuxPasswordStorePreference = typeof LinuxPasswordStorePreferenceSchema.Type;

const isLinuxPasswordStorePreference = Schema.is(LinuxPasswordStorePreferenceSchema);

function normalizeLinuxPasswordStorePreference(value: unknown): LinuxPasswordStorePreference {
  return isLinuxPasswordStorePreference(value) ? value : DEFAULT_LINUX_PASSWORD_STORE;
}

// Literal spaces only; \s would accept controls and corrupt UNC distro paths.
// "." and ".." would be path segments in a UNC path, not distro names.
const WSL_DISTRO_NAME_PATTERN = /^(?!\.{1,2}$)[\w.-](?:[\w .-]*[\w.-])?$/;

function isValidWslDistroName(value: string): boolean {
  return WSL_DISTRO_NAME_PATTERN.test(value);
}

export const CustomFrontendSchema = Schema.Union([
  Schema.Struct({ directory: Schema.NonEmptyString }),
  Schema.Struct({ server: Schema.NonEmptyString, publicKey: Schema.NonEmptyString }),
]);
export type CustomFrontend = typeof CustomFrontendSchema.Type;

export const DesktopWindowBoundsSchema = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.width)),
  height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(MIN_MAIN_WINDOW_SIZE.height)),
});
export type DesktopWindowBounds = typeof DesktopWindowBoundsSchema.Type;

export const TailscaleServePortSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 65_535 }),
);

export const WslDistroNameSchema = Schema.String.check(
  Schema.makeFilter((value: string) => isValidWslDistroName(value), {
    identifier: "WslDistroName",
    expected: "a valid WSL distro name",
  }),
);

export const DesktopSettingsSchema = Schema.Struct({
  customFrontend: Schema.NullOr(CustomFrontendSchema),
  localEnvironmentEnabled: Schema.Boolean,
  linuxPasswordStore: LinuxPasswordStorePreferenceSchema,
  mainWindowBounds: Schema.NullOr(DesktopWindowBoundsSchema),
  mainWindowMaximized: Schema.Boolean,
  serverExposureMode: DesktopServerExposureModeSchema,
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: TailscaleServePortSchema,
  updateChannel: DesktopUpdateChannelSchema,
  updateChannelConfiguredByUser: Schema.Boolean,
  wslBackendEnabled: Schema.Boolean,
  wslDistro: Schema.NullOr(WslDistroNameSchema),
  // Requires restart because the pool chooses its primary spec at layer initialization.
  wslOnly: Schema.Boolean,
});
export type DesktopSettings = typeof DesktopSettingsSchema.Type;

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  customFrontend: null,
  localEnvironmentEnabled: true,
  linuxPasswordStore: DEFAULT_LINUX_PASSWORD_STORE,
  mainWindowBounds: null,
  mainWindowMaximized: false,
  serverExposureMode: "local-only" satisfies DesktopServerExposureMode,
  tailscaleServeEnabled: false,
  tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
  updateChannel: "latest" satisfies DesktopUpdateChannel,
  updateChannelConfiguredByUser: false,
  wslBackendEnabled: false,
  wslDistro: null,
  wslOnly: false,
};

export function resolveDefaultDesktopSettings(appVersion: string): DesktopSettings {
  return { ...DEFAULT_DESKTOP_SETTINGS, updateChannel: desktopUpdateChannelOf(appVersion) };
}

const DesktopWindowBoundsDocument = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

// A value this build cannot read drops only its own key, so the rest of the file
// still loads and is written back instead of every setting resetting to defaults.
const optionalReadableKey = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));

export const DesktopSettingsDocument = Schema.Struct({
  customFrontend: optionalReadableKey(CustomFrontendSchema),
  localEnvironmentEnabled: optionalReadableKey(Schema.Boolean),
  linuxPasswordStore: optionalReadableKey(Schema.Unknown),
  mainWindowBounds: optionalReadableKey(Schema.NullOr(DesktopWindowBoundsDocument)),
  mainWindowMaximized: optionalReadableKey(Schema.Boolean),
  serverExposureMode: optionalReadableKey(DesktopServerExposureModeSchema),
  tailscaleServeEnabled: optionalReadableKey(Schema.Boolean),
  tailscaleServePort: optionalReadableKey(Schema.Number),
  updateChannel: optionalReadableKey(DesktopUpdateChannelSchema),
  updateChannelConfiguredByUser: optionalReadableKey(Schema.Boolean),
  wslBackendEnabled: optionalReadableKey(Schema.Boolean),
  // Legacy: read as `wslBackendEnabled`, never written.
  wslMode: optionalReadableKey(Schema.Literals(["local", "wsl"])),
  wslDistro: optionalReadableKey(Schema.NullOr(Schema.String)),
  wslOnly: optionalReadableKey(Schema.Boolean),
});
export type DesktopSettingsDocument = typeof DesktopSettingsDocument.Type;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const DesktopSettingsJson = fromLenientJson(DesktopSettingsDocument);
export const decodeDesktopSettingsJson = Schema.decodeEffect(DesktopSettingsJson);
export const encodeDesktopSettingsJson = Schema.encodeEffect(DesktopSettingsJson);
const decodeDesktopWindowBounds = Schema.decodeUnknownOption(DesktopWindowBoundsSchema);
const isTailscaleServePort = Schema.is(TailscaleServePortSchema);

export function normalizeTailscaleServePort(value: unknown): number {
  return isTailscaleServePort(value) ? value : DEFAULT_TAILSCALE_SERVE_PORT;
}

export function normalizeWslDistro(value: unknown): string | null {
  return typeof value === "string" && isValidWslDistroName(value) ? value : null;
}

export function normalizeMainWindowBounds(value: unknown): DesktopWindowBounds | null {
  return Option.getOrNull(decodeDesktopWindowBounds(value));
}

export function normalizeDesktopSettingsDocument(
  parsed: DesktopSettingsDocument,
  appVersion: string,
): DesktopSettings {
  const defaultSettings = resolveDefaultDesktopSettings(appVersion);
  const mainWindowBounds = normalizeMainWindowBounds(parsed.mainWindowBounds);
  const isLegacySettings = parsed.updateChannelConfiguredByUser === undefined;
  const updateChannelConfiguredByUser =
    parsed.updateChannelConfiguredByUser === true ||
    (isLegacySettings && parsed.updateChannel === "nightly");

  return {
    customFrontend: parsed.customFrontend ?? null,
    localEnvironmentEnabled: parsed.localEnvironmentEnabled !== false,
    linuxPasswordStore: normalizeLinuxPasswordStorePreference(parsed.linuxPasswordStore),
    mainWindowBounds,
    mainWindowMaximized: mainWindowBounds !== null && parsed.mainWindowMaximized === true,
    serverExposureMode: parsed.serverExposureMode ?? defaultSettings.serverExposureMode,
    tailscaleServeEnabled: parsed.tailscaleServeEnabled === true,
    tailscaleServePort: normalizeTailscaleServePort(parsed.tailscaleServePort),
    updateChannel: updateChannelConfiguredByUser
      ? (parsed.updateChannel ?? defaultSettings.updateChannel)
      : defaultSettings.updateChannel,
    updateChannelConfiguredByUser,
    wslBackendEnabled: parsed.wslBackendEnabled ?? parsed.wslMode === "wsl",
    wslDistro: normalizeWslDistro(parsed.wslDistro),
    wslOnly: parsed.wslOnly === true,
  };
}

/** Keeps only the values that differ from the defaults. */
export function toDesktopSettingsDocument(
  settings: DesktopSettings,
  defaults: DesktopSettings,
): DesktopSettingsDocument {
  const document: Mutable<DesktopSettingsDocument> = {};

  if (settings.customFrontend) document.customFrontend = settings.customFrontend;
  if (settings.localEnvironmentEnabled !== defaults.localEnvironmentEnabled) {
    document.localEnvironmentEnabled = settings.localEnvironmentEnabled;
  }
  if (settings.linuxPasswordStore !== defaults.linuxPasswordStore) {
    document.linuxPasswordStore = settings.linuxPasswordStore;
  }
  if (settings.mainWindowBounds !== null) {
    document.mainWindowBounds = settings.mainWindowBounds;
  }
  if (settings.mainWindowMaximized) {
    document.mainWindowMaximized = true;
  }
  if (settings.serverExposureMode !== defaults.serverExposureMode) {
    document.serverExposureMode = settings.serverExposureMode;
  }
  if (settings.tailscaleServeEnabled !== defaults.tailscaleServeEnabled) {
    document.tailscaleServeEnabled = settings.tailscaleServeEnabled;
  }
  if (settings.tailscaleServePort !== defaults.tailscaleServePort) {
    document.tailscaleServePort = settings.tailscaleServePort;
  }
  // A chosen channel is kept even when it matches this build's default: a build on
  // the other channel reads the same file and would otherwise fall back to its own.
  if (settings.updateChannelConfiguredByUser || settings.updateChannel !== defaults.updateChannel) {
    document.updateChannel = settings.updateChannel;
  }
  if (settings.updateChannelConfiguredByUser !== defaults.updateChannelConfiguredByUser) {
    document.updateChannelConfiguredByUser = settings.updateChannelConfiguredByUser;
  }
  if (settings.wslBackendEnabled !== defaults.wslBackendEnabled) {
    document.wslBackendEnabled = settings.wslBackendEnabled;
  }
  if (settings.wslDistro !== defaults.wslDistro) {
    document.wslDistro = settings.wslDistro;
  }
  if (settings.wslOnly !== defaults.wslOnly) {
    document.wslOnly = settings.wslOnly;
  }

  return document;
}

/** Only the desktop app sets these, so a patch cannot. */
export const DESKTOP_SETTINGS_READ_ONLY_KEYS = [
  // SECURITY.md trusts a custom frontend only when the user picks it in the native menu.
  "customFrontend",
  "mainWindowBounds",
  "mainWindowMaximized",
  "updateChannelConfiguredByUser",
] as const satisfies ReadonlyArray<keyof DesktopSettings>;

/** A running desktop app can apply these without restarting. */
export const DESKTOP_SETTINGS_LIVE_KEYS = ["updateChannel"] as const satisfies ReadonlyArray<
  keyof DesktopSettings
>;

/** The desktop app reads these only at startup. */
export const DESKTOP_SETTINGS_RESTART_REQUIRED_KEYS = [
  "localEnvironmentEnabled",
  "linuxPasswordStore",
  "serverExposureMode",
  "tailscaleServeEnabled",
  "tailscaleServePort",
  "wslBackendEnabled",
  "wslDistro",
  "wslOnly",
] as const satisfies ReadonlyArray<keyof DesktopSettings>;

export type DesktopSettingsLiveKey = (typeof DESKTOP_SETTINGS_LIVE_KEYS)[number];
export type DesktopSettingsRestartRequiredKey =
  (typeof DESKTOP_SETTINGS_RESTART_REQUIRED_KEYS)[number];

export class DesktopSettingsReadError extends Schema.TaggedError<DesktopSettingsReadError>()(
  "DesktopSettingsReadError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.settingsPath}. Fix its permissions or contents, then run this again.`;
  }
}

export class DesktopSettingsFileWriteError extends Schema.TaggedError<DesktopSettingsFileWriteError>()(
  "DesktopSettingsFileWriteError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not write ${this.settingsPath}.`;
  }
}

export class DesktopSettingsInvalidError extends Schema.TaggedError<DesktopSettingsInvalidError>()(
  "DesktopSettingsInvalidError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Invalid desktop settings: ${this.detail}`;
  }
}

export class DesktopSettingsKeyUnknownError extends Schema.TaggedError<DesktopSettingsKeyUnknownError>()(
  "DesktopSettingsKeyUnknownError",
  { key: Schema.String },
) {
  override get message(): string {
    return this.key === "wslMode"
      ? `"wslMode" is no longer a desktop setting. Use "wslBackendEnabled" instead.`
      : `"${this.key}" is not a desktop setting. Known settings: ${Object.keys(DesktopSettingsSchema.fields).join(", ")}.`;
  }
}

export class DesktopSettingsKeyReadOnlyError extends Schema.TaggedError<DesktopSettingsKeyReadOnlyError>()(
  "DesktopSettingsKeyReadOnlyError",
  { key: Schema.String },
) {
  override get message(): string {
    if (this.key === "customFrontend") {
      return `"customFrontend" is read-only. Choose a custom frontend from the desktop app's native menu.`;
    }
    return this.key === "updateChannelConfiguredByUser"
      ? `"updateChannelConfiguredByUser" is read-only. It is managed automatically when you set "updateChannel".`
      : `"${this.key}" is read-only. The desktop app manages it.`;
  }
}

export const requireKnownDesktopSettingKey = (
  key: string,
): Effect.Effect<void, DesktopSettingsKeyUnknownError> =>
  Object.hasOwn(DesktopSettingsSchema.fields, key)
    ? Effect.void
    : Effect.fail(new DesktopSettingsKeyUnknownError({ key }));

const requireWritableDesktopSettingKey = (
  key: string,
): Effect.Effect<void, DesktopSettingsKeyReadOnlyError | DesktopSettingsKeyUnknownError> =>
  DESKTOP_SETTINGS_READ_ONLY_KEYS.some((readOnlyKey) => readOnlyKey === key)
    ? Effect.fail(new DesktopSettingsKeyReadOnlyError({ key }))
    : requireKnownDesktopSettingKey(key);

// Without a known app version, an unchosen update channel reads as "latest".
const UNKNOWN_APP_VERSION = "0.0.0";

/** A missing or empty file means defaults. An unreadable one fails, so a patch cannot erase it. */
export const readDesktopSettingsFile = Effect.fn("DesktopSettings.readFile")(function* (
  stateDir: string,
  appVersion: string = UNKNOWN_APP_VERSION,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = path.join(stateDir, DESKTOP_SETTINGS_FILE_NAME);
  const raw = yield* fs.readFileString(settingsPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
    Effect.mapError((cause) => new DesktopSettingsReadError({ settingsPath, cause })),
  );
  // Power lost during a save can leave a file of NULs.
  if (raw.replaceAll("\0", "").trim() === "") return resolveDefaultDesktopSettings(appVersion);
  const document = yield* decodeDesktopSettingsJson(raw).pipe(
    Effect.mapError((cause) => new DesktopSettingsReadError({ settingsPath, cause })),
  );
  return normalizeDesktopSettingsDocument(document, appVersion);
});

const decodeDesktopSettingsPatch = Schema.decodeUnknownEffect(
  DesktopSettingsSchema.mapFields(Struct.map(Schema.optionalKey)),
);

export interface DesktopSettingsPatchResult {
  readonly settings: DesktopSettings;
  readonly changed: boolean;
  /** Changed keys a running desktop app applies without restarting. */
  readonly appliedLive: ReadonlyArray<DesktopSettingsLiveKey>;
  /** Changed keys that take effect after the desktop app restarts. */
  readonly restartRequired: ReadonlyArray<DesktopSettingsRestartRequiredKey>;
}

// Shared by every caller in this process, so patches to one file cannot overwrite each other.
const patchSemaphores = new Map<string, Semaphore.Semaphore>();

const patchSemaphoreFor = (targetPath: string) => {
  const existing = patchSemaphores.get(targetPath);
  if (existing !== undefined) return existing;
  const semaphore = Semaphore.makeUnsafe(1);
  patchSemaphores.set(targetPath, semaphore);
  return semaphore;
};

/** Validates the whole patch before writing, and replaces each patched key whole. */
export const patchDesktopSettingsFile = Effect.fn("DesktopSettings.patchFile")(function* (
  stateDir: string,
  patch: Readonly<Record<string, unknown>>,
  appVersion: string = UNKNOWN_APP_VERSION,
) {
  yield* Effect.forEach(Object.keys(patch), requireWritableDesktopSettingKey, { discard: true });
  const validated = yield* decodeDesktopSettingsPatch(patch).pipe(
    Effect.mapError((cause) => new DesktopSettingsInvalidError({ detail: cause.message, cause })),
  );

  const path = yield* Path.Path;
  const settingsPath = path.join(stateDir, DESKTOP_SETTINGS_FILE_NAME);
  const targetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
    Effect.orElseSucceed(() => settingsPath),
  );

  const readMergeWrite = Effect.gen(function* () {
    const current = yield* readDesktopSettingsFile(stateDir, appVersion);
    const next: DesktopSettings = {
      ...current,
      ...validated,
      ...(validated.updateChannel === undefined ? {} : { updateChannelConfiguredByUser: true }),
    };
    const isChanged = (key: keyof DesktopSettings) => !Equal.equals(current[key], next[key]);
    const result: DesktopSettingsPatchResult = {
      settings: next,
      changed: Struct.keys(DesktopSettingsSchema.fields).some(isChanged),
      appliedLive: DESKTOP_SETTINGS_LIVE_KEYS.filter(isChanged),
      restartRequired: DESKTOP_SETTINGS_RESTART_REQUIRED_KEYS.filter(isChanged),
    };
    if (!result.changed) return result;

    yield* encodeDesktopSettingsJson(
      toDesktopSettingsDocument(next, resolveDefaultDesktopSettings(appVersion)),
    ).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({ filePath: settingsPath, contents: `${contents}\n` }),
      ),
      Effect.mapError((cause) => new DesktopSettingsFileWriteError({ settingsPath, cause })),
    );
    return result;
  });
  return yield* patchSemaphoreFor(targetPath).withPermits(1)(readMergeWrite);
});
