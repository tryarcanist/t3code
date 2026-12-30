import {
  DesktopSettingsInvalidError,
  DesktopSettingsSchema,
  patchDesktopSettingsFile,
  readDesktopSettingsFile,
  requireKnownDesktopSettingKey,
} from "@t3tools/shared/desktopSettingsFile";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import { baseDirFlag } from "./config.ts";
import { resolveSettingsPaths } from "./theme.ts";

const SettingsPatch = Schema.Record(Schema.String, Schema.Unknown);
const decodePatchJson = Schema.decodeEffect(fromLenientJson(SettingsPatch));
const decodeValueJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const encodeOutputJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
const encodeDesktopSettings = Schema.encodeEffect(DesktopSettingsSchema);

const resolveStateDir = Effect.fn("DesktopSettings.resolveStateDir")(function* (
  baseDir: Option.Option<string>,
) {
  const path = yield* Path.Path;
  return path.dirname((yield* resolveSettingsPaths(baseDir)).settingsPath);
});

const encodeSettings = (
  settings: typeof DesktopSettingsSchema.Type,
): Effect.Effect<Readonly<Record<string, unknown>>, Schema.SchemaError> =>
  encodeDesktopSettings(settings);

const printJson = (value: unknown) =>
  encodeOutputJson(value).pipe(Effect.flatMap((json) => Console.log(json)));

const restartNote = (restartRequired: ReadonlyArray<string>) =>
  restartRequired.length > 0
    ? { note: "Restart the T3 Code desktop app for these changes to take effect." }
    : {};

/** Print the message, not a stack. */
const asUserError = (error: { readonly message: string }) =>
  new CliError.UserError({ cause: error, userMessage: error.message });

const desktopSettingsGetCommand = Command.make("get", {
  baseDir: baseDirFlag,
  key: Argument.String("key").pipe(
    Argument.withDescription("The setting to print. Leave it out to print them all."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Print desktop app settings as JSON."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const key = Option.getOrUndefined(flags.key);
      if (key !== undefined) yield* requireKnownDesktopSettingKey(key);
      const stateDir = yield* resolveStateDir(flags.baseDir);
      const settings = yield* encodeSettings(
        yield* readDesktopSettingsFile(stateDir, packageJson.version),
      );
      yield* printJson(key === undefined ? settings : settings[key]);
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const desktopSettingsSetCommand = Command.make("set", {
  baseDir: baseDirFlag,
  key: Argument.String("key").pipe(Argument.withDescription("The setting to change.")),
  value: Argument.String("value").pipe(
    Argument.withDescription("The new value as JSON. Anything else is saved as text."),
  ),
}).pipe(
  Command.withDescription("Change one desktop app setting and print its new value."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDir(flags.baseDir);
      const value = Option.getOrElse(decodeValueJson(flags.value), () => flags.value);
      const { settings, appliedLive, restartRequired } = yield* patchDesktopSettingsFile(
        stateDir,
        { [flags.key]: value },
        packageJson.version,
      );
      yield* printJson({
        key: flags.key,
        value: (yield* encodeSettings(settings))[flags.key],
        appliedLive,
        restartRequired,
        ...restartNote(restartRequired),
      });
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const desktopSettingsPatchCommand = Command.make("patch", {
  baseDir: baseDirFlag,
  json: Argument.String("json").pipe(
    Argument.withDescription("A JSON object of the settings to change."),
  ),
}).pipe(
  Command.withDescription("Change several desktop app settings and print them all."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const patch = yield* decodePatchJson(flags.json).pipe(
        Effect.mapError(
          (cause) => new DesktopSettingsInvalidError({ detail: "give a JSON object.", cause }),
        ),
      );
      const stateDir = yield* resolveStateDir(flags.baseDir);
      const { settings, appliedLive, restartRequired } = yield* patchDesktopSettingsFile(
        stateDir,
        patch,
        packageJson.version,
      );
      yield* printJson({
        settings: yield* encodeSettings(settings),
        appliedLive,
        restartRequired,
        ...restartNote(restartRequired),
      });
    }).pipe(Effect.mapError(asUserError)),
  ),
);

export const appSettingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read and change this machine's desktop app settings."),
  Command.withSubcommands([
    desktopSettingsGetCommand,
    desktopSettingsSetCommand,
    desktopSettingsPatchCommand,
  ]),
);
