import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  ServerSettings,
} from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@t3tools/shared/clientSettingsFile";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import {
  patchServerSettingsEncoded,
  readServerSettingsEncoded,
  ServerSettingsInvalidError,
  updateProjectSettingsOverridesEncoded,
} from "../serverSettingsAccess.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";
import { resolveSettingsPaths } from "./theme.ts";

const SettingsPatch = Schema.Record(Schema.String, Schema.Unknown);
const decodePatchJson = Schema.decodeEffect(fromLenientJson(SettingsPatch));
const decodeValueJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const encodeOutputJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
const decodeClientSettings = Schema.decodeUnknownEffect(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeEffect(ClientSettingsSchema);
const encodeClientSettingsFile = Schema.encodeEffect(fromLenientJson(ClientSettingsSchema));

export class ClientSettingsReadError extends Schema.TaggedError<ClientSettingsReadError>()(
  "ClientSettingsReadError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.settingsPath}. Fix its permissions or contents, then run this again.`;
  }
}

export class ClientSettingsWriteError extends Schema.TaggedError<ClientSettingsWriteError>()(
  "ClientSettingsWriteError",
  { settingsPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not write ${this.settingsPath}.`;
  }
}

export class ClientSettingsInvalidError extends Schema.TaggedError<ClientSettingsInvalidError>()(
  "ClientSettingsInvalidError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Invalid client settings: ${this.detail}`;
  }
}

export class ClientSettingsKeyUnknownError extends Schema.TaggedError<ClientSettingsKeyUnknownError>()(
  "ClientSettingsKeyUnknownError",
  { key: Schema.String },
) {
  override get message(): string {
    return `"${this.key}" is not a client setting. Run \`t3 settings get\` to list them.`;
  }
}

const requireKnownKey = (key: string) =>
  Object.hasOwn(ClientSettingsSchema.fields, key)
    ? Effect.void
    : Effect.fail(new ClientSettingsKeyUnknownError({ key }));

/** A missing or empty file means defaults. An unreadable one fails, so a patch cannot erase it. */
export const readClientSettingsFile = Effect.fn("ClientSettings.readFile")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = path.join(stateDir, CLIENT_SETTINGS_FILE_NAME);
  const raw = yield* fs.readFileString(settingsPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
    Effect.mapError((cause) => new ClientSettingsReadError({ settingsPath, cause })),
  );
  // Power lost during a save can leave a file of NULs.
  if (raw.replaceAll("\0", "").trim() === "") return DEFAULT_CLIENT_SETTINGS;
  return yield* decodeClientSettingsJson(raw).pipe(
    Effect.mapError((cause) => new ClientSettingsReadError({ settingsPath, cause })),
  );
});

/** Replaces each patched key whole, except `loadBalancingWeights`, which merges per machine. */
export const patchClientSettingsFile = Effect.fn("ClientSettings.patchFile")(function* (
  stateDir: string,
  patch: Readonly<Record<string, unknown>>,
) {
  // Decoding drops unknown keys, so a typo would otherwise look saved.
  yield* Effect.forEach(Object.keys(patch), requireKnownKey, { discard: true });
  const path = yield* Path.Path;
  const settingsPath = path.join(stateDir, CLIENT_SETTINGS_FILE_NAME);
  const invalid = (cause: Schema.SchemaError) =>
    new ClientSettingsInvalidError({ detail: cause.message, cause });

  const current = yield* readClientSettingsFile(stateDir).pipe(
    Effect.flatMap((settings) => encodeClientSettings(settings).pipe(Effect.mapError(invalid))),
  );
  const weights = patch.loadBalancingWeights;
  const next = yield* decodeClientSettings({
    ...current,
    ...patch,
    ...(Predicate.isObject(weights)
      ? { loadBalancingWeights: { ...current.loadBalancingWeights, ...weights } }
      : {}),
  }).pipe(Effect.mapError(invalid));
  const contents = yield* encodeClientSettingsFile(next).pipe(Effect.mapError(invalid));
  yield* writeFileStringAtomically({ filePath: settingsPath, contents: `${contents}\n` }).pipe(
    Effect.mapError((cause) => new ClientSettingsWriteError({ settingsPath, cause })),
  );
  return next;
});

const resolveStateDir = Effect.fn("ClientSettings.resolveStateDir")(function* (
  baseDir: Option.Option<string>,
) {
  const path = yield* Path.Path;
  return path.dirname((yield* resolveSettingsPaths(baseDir)).settingsPath);
});

const printSettings = Effect.fn("ClientSettings.print")(function* (
  settings: typeof ClientSettingsSchema.Type,
  key?: string,
) {
  const encoded: Readonly<Record<string, unknown>> = yield* encodeClientSettings(settings);
  // An unset optional setting has no JSON value of its own.
  yield* Console.log(yield* encodeOutputJson(key === undefined ? encoded : (encoded[key] ?? null)));
});

/** Print the message, not a stack. */
const asUserError = (error: { readonly message: string }) =>
  new CliError.UserError({ cause: error, userMessage: error.message });

const settingsGetCommand = Command.make("get", {
  baseDir: baseDirFlag,
  key: Argument.String("key").pipe(
    Argument.withDescription("The setting to print. Leave it out to print them all."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Print client settings as JSON."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const key = Option.getOrUndefined(flags.key);
      if (key !== undefined) yield* requireKnownKey(key);
      const stateDir = yield* resolveStateDir(flags.baseDir);
      yield* printSettings(yield* readClientSettingsFile(stateDir), key);
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const settingsSetCommand = Command.make("set", {
  baseDir: baseDirFlag,
  key: Argument.String("key").pipe(Argument.withDescription("The setting to change.")),
  value: Argument.String("value").pipe(
    Argument.withDescription("The new value as JSON. Anything else is saved as text."),
  ),
}).pipe(
  Command.withDescription("Change one client setting and print its new value."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDir(flags.baseDir);
      const value = Option.getOrElse(decodeValueJson(flags.value), () => flags.value);
      const settings = yield* patchClientSettingsFile(stateDir, { [flags.key]: value });
      yield* printSettings(settings, flags.key);
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const settingsPatchCommand = Command.make("patch", {
  baseDir: baseDirFlag,
  json: Argument.String("json").pipe(
    Argument.withDescription("A JSON object of the settings to change."),
  ),
}).pipe(
  Command.withDescription("Change several client settings and print them all."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const patch = yield* decodePatchJson(flags.json).pipe(
        Effect.mapError(
          (cause) => new ClientSettingsInvalidError({ detail: "give a JSON object.", cause }),
        ),
      );
      const stateDir = yield* resolveStateDir(flags.baseDir);
      yield* printSettings(yield* patchClientSettingsFile(stateDir, patch));
    }).pipe(Effect.mapError(asUserError)),
  ),
);

/** Goes through the settings service, so policy locks and the secret store apply with no server running. */
const runWithServerSettings = Effect.fn("ServerSettings.runWithService")(function* <A, E>(
  baseDir: Option.Option<string>,
  run: (settings: ServerSettingsModule.ServerSettingsService["Service"]) => Effect.Effect<A, E>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const path = yield* Path.Path;
  const { settingsPath } = yield* resolveSettingsPaths(baseDir);
  // Use the state folder found above: `VITE_DEV_SERVER_URL` alone must not select `dev`.
  const stateDir = path.dirname(settingsPath);
  const isDev = path.basename(stateDir) === "dev";
  const derivedPaths = yield* ServerConfig.deriveServerPaths(
    path.dirname(stateDir),
    isDev ? new URL("http://localhost") : undefined,
    { baseDirIsExplicit: !isDev },
  );
  const config = yield* resolveCliAuthConfig({ baseDir }, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  yield* ServerConfig.ensureServerDirectories(derivedPaths);
  return yield* ServerSettingsModule.ServerSettingsService.pipe(
    Effect.flatMap(run),
    Effect.provide(
      ServerSettingsModule.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSecretStore.layer,
            SqlitePersistence.layerCliConfig,
            ManagedPolicy.layer,
          ),
        ),
        Layer.provide(ServerConfig.layer({ ...config, ...derivedPaths })),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const printJson = (value: unknown) => encodeOutputJson(value).pipe(Effect.flatMap(Console.log));

const projectFlag = Flag.String("project").pipe(Flag.withSchema(ProjectId));
const optionalProjectFlag = projectFlag.pipe(
  Flag.withDescription("Use this project's overrides instead, by project id."),
  Flag.optional,
);

const serverGetCommand = Command.make("get", {
  baseDir: baseDirFlag,
  project: optionalProjectFlag,
  key: Argument.String("key").pipe(
    Argument.withDescription("The setting to print. Leave it out to print them all."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Print server settings as JSON, with saved credentials hidden."),
  Command.withHandler((flags) =>
    runWithServerSettings(flags.baseDir, (settings) =>
      readServerSettingsEncoded(settings, {
        ...(Option.isSome(flags.project) ? { projectId: flags.project.value } : {}),
        ...(Option.isSome(flags.key) ? { key: flags.key.value } : {}),
      }),
    ).pipe(
      Effect.flatMap(({ value }) => printJson(value)),
      Effect.mapError(asUserError),
    ),
  ),
);

const serverSetCommand = Command.make("set", {
  baseDir: baseDirFlag,
  project: optionalProjectFlag,
  key: Argument.String("key").pipe(Argument.withDescription("The setting to change.")),
  value: Argument.String("value").pipe(
    Argument.withDescription("The new value as JSON. Anything else is saved as text."),
  ),
}).pipe(
  Command.withDescription("Change one server setting and print its new value."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { key, project } = flags;
      const patch = { [key]: Option.getOrElse(decodeValueJson(flags.value), () => flags.value) };
      const encoded = yield* runWithServerSettings(flags.baseDir, (settings) =>
        Option.isSome(project)
          ? updateProjectSettingsOverridesEncoded(settings, project.value, { patch })
          : patchServerSettingsEncoded(settings, patch),
      );
      // Some patch keys are actions, such as `setModelFavorites`, with no setting of that name.
      const printsKey = Option.isSome(project) || Object.hasOwn(ServerSettings.fields, key);
      yield* printJson(printsKey ? (encoded[key] ?? null) : encoded);
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const serverPatchCommand = Command.make("patch", {
  baseDir: baseDirFlag,
  project: optionalProjectFlag,
  json: Argument.String("json").pipe(
    Argument.withDescription("A JSON object of the settings to change."),
  ),
}).pipe(
  Command.withDescription("Change several server settings and print them all."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { project } = flags;
      const patch = yield* decodePatchJson(flags.json).pipe(
        Effect.mapError(
          (cause) => new ServerSettingsInvalidError({ detail: "give a JSON object.", cause }),
        ),
      );
      yield* printJson(
        yield* runWithServerSettings(flags.baseDir, (settings) =>
          Option.isSome(project)
            ? updateProjectSettingsOverridesEncoded(settings, project.value, { patch })
            : patchServerSettingsEncoded(settings, patch),
        ),
      );
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const serverUnsetCommand = Command.make("unset", {
  baseDir: baseDirFlag,
  project: projectFlag.pipe(Flag.withDescription("The project's id.")),
  key: Argument.String("key").pipe(
    Argument.withDescription("The override to remove. Leave it out to remove them all."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Remove a project's overrides, so it follows the server settings, and print those left.",
  ),
  Command.withHandler((flags) =>
    runWithServerSettings(flags.baseDir, (settings) =>
      updateProjectSettingsOverridesEncoded(
        settings,
        flags.project,
        Option.isSome(flags.key) ? { unsetKeys: [flags.key.value] } : { clearAll: true },
      ),
    ).pipe(Effect.flatMap(printJson), Effect.mapError(asUserError)),
  ),
);

const settingsServerCommand = Command.make("server").pipe(
  Command.withDescription("Read and change server settings and their per-project overrides."),
  Command.withSubcommands([
    serverGetCommand,
    serverSetCommand,
    serverPatchCommand,
    serverUnsetCommand,
  ]),
);

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read and change client and server settings."),
  Command.withSubcommands([
    settingsGetCommand,
    settingsSetCommand,
    settingsPatchCommand,
    settingsServerCommand,
  ]),
);
