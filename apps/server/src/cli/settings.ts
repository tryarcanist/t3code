import { ClientSettingsSchema, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@t3tools/shared/clientSettingsFile";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import { baseDirFlag } from "./config.ts";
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

export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read and change this machine's client settings."),
  Command.withSubcommands([settingsGetCommand, settingsSetCommand, settingsPatchCommand]),
);
