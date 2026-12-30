import { ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@t3tools/shared/clientSettingsFile";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";

import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { CLIENT_SETTINGS_CHANGED_CHANNEL } from "../ipc/channels.ts";

const ClientSettingsJson = fromLenientJson(ClientSettingsSchema);
const encodeClientSettingsJson = Schema.encodeEffect(ClientSettingsJson);

export class DesktopClientSettingsReadError extends Schema.TaggedError<DesktopClientSettingsReadError>()(
  "DesktopClientSettingsReadError",
  {
    operation: Schema.Literals(["read-file", "decode-document"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop client settings read failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopClientSettingsWriteError extends Schema.TaggedError<DesktopClientSettingsWriteError>()(
  "DesktopClientSettingsWriteError",
  {
    operation: Schema.Literals(["encode-document", "write-file"]),
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop client settings write failed during ${this.operation} at ${this.path}.`;
  }
}

export class DesktopClientSettings extends Context.Service<
  DesktopClientSettings,
  {
    readonly get: Effect.Effect<Option.Option<ClientSettings>, DesktopClientSettingsReadError>;
    readonly set: (
      settings: ClientSettings,
    ) => Effect.Effect<void, DesktopClientSettingsWriteError>;
  }
>()("@t3tools/desktop/settings/DesktopClientSettings") {}

const readClientSettings = (
  fileSystem: FileSystem.FileSystem,
  settingsPath: string,
): Effect.Effect<Option.Option<ClientSettings>, DesktopClientSettingsReadError> =>
  fileSystem.readFileString(settingsPath).pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(Option.none<string>())
          : Effect.logWarning("Could not read desktop client settings.", cause).pipe(
              Effect.annotateLogs({ settingsPath }),
              Effect.andThen(
                Effect.fail(
                  new DesktopClientSettingsReadError({
                    operation: "read-file",
                    path: settingsPath,
                    cause,
                  }),
                ),
              ),
            ),
    }),
    // Power lost during a save can leave a file of NULs, or an empty one: no settings to keep.
    Effect.map(Option.filter((raw) => raw.replaceAll("\0", "").trim() !== "")),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<ClientSettings>()),
        onSome: (raw) =>
          decodeClientSettingsJson(raw).pipe(
            Effect.asSome,
            Effect.catchTags({
              SchemaError: (cause) =>
                Effect.logWarning("Could not decode desktop client settings.", cause).pipe(
                  Effect.annotateLogs({ settingsPath }),
                  Effect.andThen(
                    Effect.fail(
                      new DesktopClientSettingsReadError({
                        operation: "decode-document",
                        path: settingsPath,
                        cause,
                      }),
                    ),
                  ),
                ),
            }),
          ),
      }),
    ),
  );

const writeClientSettings = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly settingsPath: string;
  readonly settings: ClientSettings;
}): Effect.fn.Return<string, DesktopClientSettingsWriteError> {
  const encoded = yield* encodeClientSettingsJson(input.settings).pipe(
    Effect.mapError(
      (cause) =>
        new DesktopClientSettingsWriteError({
          operation: "encode-document",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  const contents = `${encoded}\n`;
  yield* writeFileStringAtomically({
    filePath: input.settingsPath,
    contents,
  }).pipe(
    Effect.provideService(FileSystem.FileSystem, input.fileSystem),
    Effect.provideService(Path.Path, input.path),
    Effect.mapError(
      (cause) =>
        new DesktopClientSettingsWriteError({
          operation: "write-file",
          path: input.settingsPath,
          cause,
        }),
    ),
  );
  return contents;
});

const broadcastClientSettings = (settings: ClientSettings) =>
  Effect.sync(() => {
    for (const window of Electron.BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(CLIENT_SETTINGS_CHANGED_CHANNEL, settings);
      }
    }
  });

export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = environment.clientSettingsPath;
  const lastContentsRef = yield* Ref.make<string | null>(null);
  // Held across each save, so the watcher never mistakes this app's own write for an outside edit.
  const filePermit = yield* Semaphore.make(1);

  const publishExternalEdit = Effect.gen(function* () {
    const raw = yield* fileSystem.readFileString(settingsPath);
    if (raw === (yield* Ref.get(lastContentsRef))) return;
    const settings = yield* decodeClientSettingsJson(raw);
    yield* Ref.set(lastContentsRef, raw);
    yield* broadcastClientSettings(settings);
  }).pipe(
    filePermit.withPermit,
    // A partly written or removed file is not an edit; the next event reads it again.
    Effect.catchCause((cause) =>
      Effect.logDebug("Could not apply an outside client settings edit.", cause),
    ),
  );

  // Saves replace the file by rename, which ends a watch on the file itself, so watch its directory.
  yield* fileSystem.watch(path.dirname(settingsPath)).pipe(
    Stream.filter((event) => path.basename(event.path) === CLIENT_SETTINGS_FILE_NAME),
    Stream.debounce("100 millis"),
    Stream.runForEach(() => publishExternalEdit),
    Effect.tapError((error) => Effect.logDebug("Client settings watch failed; retrying.", error)),
    // On first launch the directory may not exist yet.
    Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 24 }),
    Effect.catchCause((cause) => Effect.logWarning("Client settings watch stopped.", cause)),
    Effect.forkScoped,
  );

  return DesktopClientSettings.of({
    get: readClientSettings(fileSystem, settingsPath).pipe(
      Effect.withSpan("desktop.clientSettings.get"),
    ),
    set: Effect.fn("desktop.clientSettings.set")(function (settings) {
      return writeClientSettings({
        fileSystem,
        path,
        settingsPath,
        settings,
      }).pipe(
        Effect.flatMap((contents) => Ref.set(lastContentsRef, contents)),
        filePermit.withPermit,
      );
    }),
  });
});

export const layer = Layer.effect(DesktopClientSettings, make);

export const layerTest = (initialSettings: Option.Option<ClientSettings> = Option.none()) =>
  Layer.effect(
    DesktopClientSettings,
    Effect.gen(function* () {
      const settingsRef = yield* Ref.make(initialSettings);
      return DesktopClientSettings.of({
        get: Ref.get(settingsRef),
        set: Effect.fn("DesktopClientSettings.set")(function (settings) {
          return Ref.set(settingsRef, Option.some(settings));
        }),
      });
    }),
  );
