import type { DesktopServerExposureMode, DesktopUpdateChannel } from "@t3tools/contracts/ipc";
import {
  type CustomFrontend,
  DEFAULT_DESKTOP_SETTINGS,
  type DesktopSettings,
  type DesktopWindowBounds,
  DesktopWindowBoundsSchema,
  decodeDesktopSettingsJson,
  encodeDesktopSettingsJson,
  normalizeDesktopSettingsDocument,
  normalizeTailscaleServePort,
  normalizeWslDistro,
  resolveDefaultDesktopSettings,
  toDesktopSettingsDocument,
} from "@t3tools/shared/desktopSettingsFile";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
export {
  type CustomFrontend,
  DEFAULT_DESKTOP_SETTINGS,
  DEFAULT_MAIN_WINDOW_SIZE,
  type DesktopSettings,
  type DesktopWindowBounds,
  DesktopWindowBoundsSchema,
  MIN_MAIN_WINDOW_SIZE,
  normalizeMainWindowBounds,
  resolveDefaultDesktopSettings,
} from "@t3tools/shared/desktopSettingsFile";

export interface DesktopSettingsChange {
  readonly settings: DesktopSettings;
  readonly changed: boolean;
}

const desktopWindowBoundsEquivalence = Schema.toEquivalence(DesktopWindowBoundsSchema);

const settingsChange = (settings: DesktopSettings, changed: boolean): DesktopSettingsChange => ({
  settings,
  changed,
});

const DesktopSettingsWriteOperation = Schema.Literals([
  "create-temporary-file-name",
  "resolve-symlink",
  "encode-document",
  "create-directory",
  "write-temporary-file",
  "replace-settings-file",
]);
type DesktopSettingsWriteOperation = typeof DesktopSettingsWriteOperation.Type;

export class DesktopSettingsWriteError extends Schema.TaggedError<DesktopSettingsWriteError>()(
  "DesktopSettingsWriteError",
  {
    operation: DesktopSettingsWriteOperation,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop settings write failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopAppSettings extends Context.Service<
  DesktopAppSettings,
  {
    readonly load: Effect.Effect<DesktopSettings>;
    readonly get: Effect.Effect<DesktopSettings>;
    readonly getPreferences: Effect.Effect<DesktopSettings>;
    readonly setCustomFrontend: (
      frontend: CustomFrontend | null,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setLocalEnvironmentEnabled: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setMainWindowBounds: (
      bounds: DesktopWindowBounds,
      isMaximized: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setServerExposureMode: (
      mode: DesktopServerExposureMode,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setTailscaleServe: (input: {
      readonly enabled: boolean;
      readonly port: Option.Option<number>;
    }) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setUpdateChannel: (
      channel: DesktopUpdateChannel,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWslBackendEnabled: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWslDistro: (
      distro: string | null,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly setWslOnly: (
      enabled: boolean,
    ) => Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError>;
    readonly applyWslWindowsFallback: Effect.Effect<
      DesktopSettingsChange,
      DesktopSettingsWriteError
    >;
    readonly applyWslWindowsFallbackInMemory: Effect.Effect<DesktopSettingsChange>;
    readonly useWindowsForLaunch: Effect.Effect<void>;
    /** Running settings after an outside file edit to a setting that applies without a restart. */
    readonly externalChanges: Stream.Stream<DesktopSettings>;
  }
>()("@t3tools/desktop/settings/DesktopAppSettings") {}

function setServerExposureMode(
  settings: DesktopSettings,
  requestedMode: DesktopServerExposureMode,
): DesktopSettings {
  return settings.serverExposureMode === requestedMode
    ? settings
    : {
        ...settings,
        serverExposureMode: requestedMode,
      };
}

function setMainWindowBounds(
  settings: DesktopSettings,
  bounds: DesktopWindowBounds,
  isMaximized: boolean,
): DesktopSettings {
  return settings.mainWindowBounds !== null &&
    desktopWindowBoundsEquivalence(settings.mainWindowBounds, bounds) &&
    settings.mainWindowMaximized === isMaximized
    ? settings
    : {
        ...settings,
        mainWindowBounds: bounds,
        mainWindowMaximized: isMaximized,
      };
}

function setTailscaleServe(
  settings: DesktopSettings,
  input: { readonly enabled: boolean; readonly port: Option.Option<number> },
): DesktopSettings {
  const port = Option.match(input.port, {
    onNone: () => settings.tailscaleServePort,
    onSome: normalizeTailscaleServePort,
  });
  return settings.tailscaleServeEnabled === input.enabled && settings.tailscaleServePort === port
    ? settings
    : {
        ...settings,
        tailscaleServeEnabled: input.enabled,
        tailscaleServePort: port,
      };
}

function setUpdateChannel(
  settings: DesktopSettings,
  requestedChannel: DesktopUpdateChannel,
): DesktopSettings {
  return settings.updateChannel === requestedChannel
    ? settings
    : {
        ...settings,
        updateChannel: requestedChannel,
        updateChannelConfiguredByUser: true,
      };
}

function setWslBackendEnabled(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.wslBackendEnabled === enabled
    ? settings
    : {
        ...settings,
        wslBackendEnabled: enabled,
      };
}

function setWslDistro(settings: DesktopSettings, distro: string | null): DesktopSettings {
  const normalized = normalizeWslDistro(distro);
  return settings.wslDistro === normalized
    ? settings
    : {
        ...settings,
        wslDistro: normalized,
      };
}

function setWslOnly(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.wslOnly === enabled
    ? settings
    : {
        ...settings,
        wslOnly: enabled,
      };
}

function setLocalEnvironmentEnabled(settings: DesktopSettings, enabled: boolean): DesktopSettings {
  return settings.localEnvironmentEnabled === enabled
    ? settings
    : { ...settings, localEnvironmentEnabled: enabled };
}

function applyWslWindowsFallback(settings: DesktopSettings): DesktopSettings {
  return setWslOnly(setWslBackendEnabled(settings, false), false);
}

interface LoadedSettings {
  readonly settings: DesktopSettings;
  readonly raw: string | null;
}

// Fails only when the file may exist but could not be read; a missing file means defaults.
function readSettings(
  fileSystem: FileSystem.FileSystem,
  settingsPath: string,
  appVersion: string,
): Effect.Effect<LoadedSettings, PlatformError.PlatformError> {
  const defaultSettings = resolveDefaultDesktopSettings(appVersion);

  return fileSystem.readFileString(settingsPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<LoadedSettings>({ settings: defaultSettings, raw: null }),
        onSome: (raw) =>
          decodeDesktopSettingsJson(raw).pipe(
            Effect.map((parsed) => normalizeDesktopSettingsDocument(parsed, appVersion)),
            Effect.orElseSucceed(() => defaultSettings),
            Effect.map((settings) => ({ settings, raw })),
          ),
      }),
    ),
  );
}

const writeSettings = Effect.fn("desktop.settings.writeSettings")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly settingsPath: string;
  readonly settings: DesktopSettings;
  readonly defaultSettings: DesktopSettings;
  readonly suffix: string;
}): Effect.fn.Return<string, DesktopSettingsWriteError> {
  const targetPath = yield* resolveSymlinkTarget(input.settingsPath).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
    Effect.mapError(
      (cause) =>
        new DesktopSettingsWriteError({
          operation: "resolve-symlink",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  const directory = input.path.dirname(targetPath);
  const tempPath = `${targetPath}.${process.pid}.${input.suffix}.tmp`;
  const encoded = yield* encodeDesktopSettingsJson(
    toDesktopSettingsDocument(input.settings, input.defaultSettings),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopSettingsWriteError({
          operation: "encode-document",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  const contents = `${encoded}\n`;
  yield* input.fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopSettingsWriteError({
          operation: "create-directory",
          path: directory,
          cause,
        }),
    ),
  );
  yield* Effect.gen(function* () {
    yield* input.fileSystem.writeFileString(tempPath, contents).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopSettingsWriteError({
            operation: "write-temporary-file",
            path: tempPath,
            cause,
          }),
      ),
    );
    yield* input.fileSystem.rename(tempPath, targetPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopSettingsWriteError({
            operation: "replace-settings-file",
            path: input.settingsPath,
            cause,
          }),
      ),
    );
  }).pipe(Effect.ensuring(input.fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
  return contents;
});

interface SettingsState {
  /** What this process runs with. Outside edits that need a restart are left out. */
  readonly settings: DesktopSettings;
  /** What the file holds, so a save never drops an edit still waiting for a restart. */
  readonly persisted: DesktopSettings;
  readonly windowsForLaunch: boolean;
  // The file contents this service last read or wrote; anything else on disk is an outside edit.
  readonly lastRaw: string | null;
}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const settingsRef = yield* SynchronizedRef.make<SettingsState>({
    settings: environment.defaultDesktopSettings,
    persisted: environment.defaultDesktopSettings,
    windowsForLaunch: false,
    lastRaw: null,
  });
  const externalChanges = yield* PubSub.sliding<DesktopSettings>(16);
  // Writing over a settings file we could not read would erase the preferences it holds.
  const persistenceEnabled = yield* Ref.make(true);

  // Only the running backend sees a temporary fallback. Settings and disk keep the user's mode.
  const getPreferences = Effect.map(SynchronizedRef.get(settingsRef), (state) => state.settings);
  const get = Effect.map(SynchronizedRef.get(settingsRef), ({ settings, windowsForLaunch }) =>
    windowsForLaunch ? applyWslWindowsFallback(settings) : settings,
  );

  const readExternalEdit = Effect.fnUntraced(function* (
    state: SettingsState,
  ): Effect.fn.Return<SettingsState> {
    return yield* Effect.gen(function* () {
      const raw = yield* fileSystem.readFileString(environment.desktopSettingsPath);
      if (raw === state.lastRaw) return state;
      const parsed = yield* decodeDesktopSettingsJson(raw);
      const persisted = normalizeDesktopSettingsDocument(parsed, environment.appVersion);
      const { updateChannel, updateChannelConfiguredByUser } = persisted;
      const settings =
        updateChannel === state.settings.updateChannel &&
        updateChannelConfiguredByUser === state.settings.updateChannelConfiguredByUser
          ? state.settings
          : { ...state.settings, updateChannel, updateChannelConfiguredByUser };
      return { ...state, settings, persisted, lastRaw: raw };
    }).pipe(
      // A partly written or removed file is not an edit; the next event reads it again.
      Effect.catch((cause) =>
        Effect.logDebug("Could not apply an outside desktop settings edit.", cause).pipe(
          Effect.as(state),
        ),
      ),
    );
  });

  const externalEdit = (before: SettingsState, after: SettingsState) =>
    after.settings === before.settings ? Option.none() : Option.some(after.settings);

  const publishExternalEdit = Option.match({
    onNone: () => Effect.void,
    onSome: (settings: DesktopSettings) => PubSub.publish(externalChanges, settings),
  });

  const reloadExternal = SynchronizedRef.modifyEffect(settingsRef, (state) =>
    Effect.map(readExternalEdit(state), (next) => [externalEdit(state, next), next] as const),
  ).pipe(Effect.flatMap(publishExternalEdit));

  const persist = (
    update: (settings: DesktopSettings) => DesktopSettings,
    mode: "settings" | "wsl-mode" = "settings",
  ): Effect.Effect<DesktopSettingsChange, DesktopSettingsWriteError> =>
    SynchronizedRef.modifyEffect(
      settingsRef,
      Effect.fnUntraced(function* (previous) {
        // The watcher lags an outside edit, so read it here or this save would erase it.
        const state = yield* readExternalEdit(previous);
        const external = externalEdit(previous, state);
        const nextSettings = update(state.settings);
        const nextPersisted = update(state.persisted);
        const windowsForLaunch = mode !== "wsl-mode" && state.windowsForLaunch;
        if (
          nextSettings === state.settings &&
          nextPersisted === state.persisted &&
          windowsForLaunch === state.windowsForLaunch
        ) {
          return [{ change: settingsChange(state.settings, false), external }, state] as const;
        }

        let lastRaw = state.lastRaw;
        if (yield* Ref.get(persistenceEnabled)) {
          const uuid = yield* random.uuidV4();
          lastRaw = yield* writeSettings({
            fileSystem,
            path,
            settingsPath: environment.desktopSettingsPath,
            settings: nextPersisted,
            defaultSettings: environment.defaultDesktopSettings,
            suffix: uuid.replace(/-/g, ""),
          });
        }
        const runtimeChanged =
          nextSettings !== state.settings || windowsForLaunch !== state.windowsForLaunch;
        return [
          { change: settingsChange(nextSettings, runtimeChanged), external },
          { settings: nextSettings, persisted: nextPersisted, windowsForLaunch, lastRaw },
        ] as const;
      }),
    ).pipe(
      Effect.tap(({ external }) => publishExternalEdit(external)),
      Effect.map(({ change }) => change),
    );

  // Saves replace the file by rename, which ends a watch on the file itself, so watch its directory.
  const watchFile = (filePath: string) =>
    fileSystem
      .watch(path.dirname(filePath))
      .pipe(Stream.filter((event) => path.basename(event.path) === path.basename(filePath)));
  // A save through a symlink renames onto its target, which the link's own directory never reports.
  const targetPath = yield* resolveSymlinkTarget(environment.desktopSettingsPath).pipe(
    Effect.orElseSucceed(() => environment.desktopSettingsPath),
  );
  const fileEvents =
    targetPath === environment.desktopSettingsPath
      ? watchFile(environment.desktopSettingsPath)
      : Stream.merge(watchFile(environment.desktopSettingsPath), watchFile(targetPath));
  yield* fileEvents.pipe(
    Stream.debounce("100 millis"),
    Stream.runForEach(() => reloadExternal),
    Effect.tapError((error) => Effect.logDebug("Desktop settings watch failed; retrying.", error)),
    // On first launch the directory may not exist yet.
    Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 24 }),
    Effect.catchCause((cause) => Effect.logWarning("Desktop settings watch stopped.", cause)),
    Effect.forkScoped,
  );

  return DesktopAppSettings.of({
    get,
    getPreferences,
    externalChanges: Stream.fromPubSub(externalChanges),
    load: SynchronizedRef.modifyEffect(settingsRef, () =>
      readSettings(fileSystem, environment.desktopSettingsPath, environment.appVersion).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "Could not read desktop settings; using defaults without saving changes.",
            cause,
          ).pipe(
            Effect.annotateLogs({ settingsPath: environment.desktopSettingsPath }),
            Effect.andThen(Ref.set(persistenceEnabled, false)),
            Effect.as<LoadedSettings>({
              settings: resolveDefaultDesktopSettings(environment.appVersion),
              raw: null,
            }),
          ),
        ),
        Effect.map(
          ({ settings, raw }) =>
            [
              settings,
              { settings, persisted: settings, windowsForLaunch: false, lastRaw: raw },
            ] as const,
        ),
      ),
    ).pipe(Effect.withSpan("desktop.settings.load")),
    setMainWindowBounds: Effect.fn("desktop.settings.setMainWindowBounds")(
      function* (bounds, isMaximized) {
        yield* Effect.annotateCurrentSpan({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          isMaximized,
        });

        return yield* persist((settings) => setMainWindowBounds(settings, bounds, isMaximized));
      },
    ),
    setServerExposureMode: Effect.fn("desktop.settings.setServerExposureMode")(function* (mode) {
      yield* Effect.annotateCurrentSpan({ mode });

      return yield* persist((settings) => setServerExposureMode(settings, mode));
    }),
    setTailscaleServe: Effect.fn("desktop.settings.setTailscaleServe")(function* (input) {
      yield* Effect.annotateCurrentSpan(input);

      return yield* persist((settings) => setTailscaleServe(settings, input));
    }),
    setUpdateChannel: Effect.fn("desktop.settings.setUpdateChannel")(function* (channel) {
      yield* Effect.annotateCurrentSpan({ channel });

      return yield* persist((settings) => setUpdateChannel(settings, channel));
    }),
    setWslBackendEnabled: Effect.fn("desktop.settings.setWslBackendEnabled")(function* (enabled) {
      yield* Effect.annotateCurrentSpan({ enabled });

      return yield* persist((settings) => setWslBackendEnabled(settings, enabled), "wsl-mode");
    }),
    setWslDistro: Effect.fn("desktop.settings.setWslDistro")(function* (distro) {
      yield* Effect.annotateCurrentSpan({ distro: distro ?? null });

      return yield* persist((settings) => setWslDistro(settings, distro));
    }),
    setWslOnly: Effect.fn("desktop.settings.setWslOnly")(function* (enabled) {
      yield* Effect.annotateCurrentSpan({ enabled });

      return yield* persist((settings) => setWslOnly(settings, enabled), "wsl-mode");
    }),
    setCustomFrontend: Effect.fn("desktop.settings.setCustomFrontend")((customFrontend) =>
      persist((settings) => ({ ...settings, customFrontend })),
    ),
    setLocalEnvironmentEnabled: Effect.fn("desktop.settings.setLocalEnvironmentEnabled")(
      function* (enabled) {
        yield* Effect.annotateCurrentSpan({ enabled });

        return yield* persist((settings) => setLocalEnvironmentEnabled(settings, enabled));
      },
    ),
    applyWslWindowsFallback: persist(applyWslWindowsFallback, "wsl-mode").pipe(
      Effect.withSpan("desktop.settings.applyWslWindowsFallback"),
    ),
    applyWslWindowsFallbackInMemory: SynchronizedRef.modify(settingsRef, (state) => {
      const next = applyWslWindowsFallback(state.settings);
      return [
        settingsChange(next, next !== state.settings),
        { ...state, settings: next, windowsForLaunch: false },
      ] as const;
    }).pipe(Effect.withSpan("desktop.settings.applyWslWindowsFallbackInMemory")),
    useWindowsForLaunch: SynchronizedRef.update(settingsRef, (state) => ({
      ...state,
      windowsForLaunch: true,
    })),
  });
});

export const layer = Layer.effect(DesktopAppSettings, make);

export const layerTest = (initialSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS) =>
  Layer.effect(
    DesktopAppSettings,
    Effect.gen(function* () {
      const settingsRef = yield* SynchronizedRef.make({
        settings: initialSettings,
        windowsForLaunch: false,
      });
      const getPreferences = Effect.map(
        SynchronizedRef.get(settingsRef),
        (state) => state.settings,
      );
      const update = (
        f: (settings: DesktopSettings) => DesktopSettings,
        mode: "settings" | "wsl-mode" = "settings",
      ) =>
        SynchronizedRef.modify(settingsRef, (state) => {
          const nextSettings = f(state.settings);
          const windowsForLaunch = mode !== "wsl-mode" && state.windowsForLaunch;
          if (nextSettings === state.settings && windowsForLaunch === state.windowsForLaunch) {
            return [settingsChange(state.settings, false), state] as const;
          }
          return [
            settingsChange(nextSettings, true),
            { settings: nextSettings, windowsForLaunch },
          ] as const;
        });

      return DesktopAppSettings.of({
        get: Effect.map(SynchronizedRef.get(settingsRef), ({ settings, windowsForLaunch }) =>
          windowsForLaunch ? applyWslWindowsFallback(settings) : settings,
        ),
        getPreferences,
        externalChanges: Stream.empty,
        load: SynchronizedRef.modify(
          settingsRef,
          (state) =>
            [
              state.settings,
              state.windowsForLaunch
                ? { settings: state.settings, windowsForLaunch: false }
                : state,
            ] as const,
        ),
        setMainWindowBounds: Effect.fn("DesktopAppSettings.setMainWindowBounds")(
          function (bounds, isMaximized) {
            return update((settings) => setMainWindowBounds(settings, bounds, isMaximized));
          },
        ),
        setServerExposureMode: Effect.fn("DesktopAppSettings.setServerExposureMode")(
          function (mode) {
            return update((settings) => setServerExposureMode(settings, mode));
          },
        ),
        setTailscaleServe: Effect.fn("DesktopAppSettings.setTailscaleServe")(function (input) {
          return update((settings) => setTailscaleServe(settings, input));
        }),
        setUpdateChannel: Effect.fn("DesktopAppSettings.setUpdateChannel")(function (channel) {
          return update((settings) => setUpdateChannel(settings, channel));
        }),
        setWslBackendEnabled: Effect.fn("DesktopAppSettings.setWslBackendEnabled")(
          function (enabled) {
            return update((settings) => setWslBackendEnabled(settings, enabled), "wsl-mode");
          },
        ),
        setWslDistro: Effect.fn("DesktopAppSettings.setWslDistro")(function (distro) {
          return update((settings) => setWslDistro(settings, distro));
        }),
        setWslOnly: Effect.fn("DesktopAppSettings.setWslOnly")(function (enabled) {
          return update((settings) => setWslOnly(settings, enabled), "wsl-mode");
        }),
        setCustomFrontend: Effect.fn("DesktopAppSettings.setCustomFrontend")((customFrontend) =>
          update((settings) => ({ ...settings, customFrontend })),
        ),
        setLocalEnvironmentEnabled: Effect.fn("DesktopAppSettings.setLocalEnvironmentEnabled")(
          function (enabled) {
            return update((settings) => setLocalEnvironmentEnabled(settings, enabled));
          },
        ),
        applyWslWindowsFallback: update(applyWslWindowsFallback, "wsl-mode"),
        applyWslWindowsFallbackInMemory: SynchronizedRef.modify(settingsRef, (state) => {
          const next = applyWslWindowsFallback(state.settings);
          return [
            settingsChange(next, next !== state.settings),
            { settings: next, windowsForLaunch: false },
          ] as const;
        }),
        useWindowsForLaunch: SynchronizedRef.update(settingsRef, (state) => ({
          ...state,
          windowsForLaunch: true,
        })),
      });
    }),
  );
