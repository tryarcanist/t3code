import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ServerConfig from "../config.ts";
import * as Keybindings from "../keybindings.ts";
import { baseDirFlag } from "./config.ts";
import { resolveSettingsPaths } from "./theme.ts";

const encodeOutputJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const printJson = (value: unknown) => encodeOutputJson(value).pipe(Effect.flatMap(Console.log));

/** Print the message, not a stack. */
const asUserError = (error: { readonly message: string }) =>
  new CliError.UserError({ cause: error, userMessage: error.message });

/** `Keybindings` reads only `keybindingsConfigPath`; the rest is inert, so bad server env vars cannot fail this. */
const makeKeybindingsServerConfig = Effect.fn("cli.keybindings.makeServerConfig")(function* (
  keybindingsConfigPath: string,
) {
  const path = yield* Path.Path;
  const baseDir = path.dirname(path.dirname(keybindingsConfigPath));
  const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  return ServerConfig.make({
    ...derivedPaths,
    keybindingsConfigPath,
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    mode: "web",
    port: 0,
    host: undefined,
    cwd: process.cwd(),
    baseDir,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    desktopBootstrapToken: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  });
});

/** Never starts the service: a running server's own watcher picks up the file write. */
const withKeybindings = Effect.fn("cli.keybindings.withKeybindings")(function* <A, E, R>(
  baseDir: Option.Option<string>,
  run: (
    keybindings: Keybindings.Keybindings["Service"],
    keybindingsConfigPath: string,
  ) => Effect.Effect<A, E, R>,
) {
  const path = yield* Path.Path;
  const { settingsPath } = yield* resolveSettingsPaths(baseDir);
  const keybindingsConfigPath = path.join(path.dirname(settingsPath), "keybindings.json");
  const config = yield* makeKeybindingsServerConfig(keybindingsConfigPath);
  return yield* Keybindings.Keybindings.pipe(
    Effect.flatMap((keybindings) => run(keybindings, keybindingsConfigPath)),
    Effect.provide(Keybindings.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
    // Logs share stdout with the JSON, which already reports config problems as `issues`.
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
});

const whenFlag = Flag.String("when").pipe(
  Flag.withDescription('Condition for the shortcut, such as "!terminalFocus".'),
  Flag.optional,
);

const listCommand = Command.make("list", {
  baseDir: baseDirFlag,
  command: Argument.String("command").pipe(
    Argument.withDescription("Only list shortcuts for this command, such as sidebar.toggle."),
    Argument.optional,
  ),
  customOnly: Flag.Boolean("custom-only").pipe(
    Flag.withDescription("Only list shortcuts that differ from the defaults."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Print keyboard shortcuts and their conflicts as JSON."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const command = Option.isSome(flags.command)
        ? yield* Keybindings.validateKeybindingCommand(flags.command.value)
        : undefined;
      yield* withKeybindings(flags.baseDir, (keybindings, configPath) =>
        Effect.gen(function* () {
          const state = yield* keybindings.loadConfigState;
          yield* printJson({
            configPath,
            keybindings: Keybindings.formatKeybindingsList(state.keybindings, {
              ...(command === undefined ? {} : { command }),
              customOnly: flags.customOnly,
            }),
            issues: state.issues,
          });
        }),
      );
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const setCommand = Command.make("set", {
  baseDir: baseDirFlag,
  command: Argument.String("command").pipe(
    Argument.withDescription("The command to run, such as sidebar.toggle."),
  ),
  key: Argument.String("key").pipe(Argument.withDescription("The shortcut, such as mod+shift+k.")),
  when: whenFlag,
  replaceKey: Flag.String("replace-key").pipe(
    Flag.withDescription("Shortcut of an existing rule to replace. Without it, the rule is added."),
    Flag.optional,
  ),
  replaceCommand: Flag.String("replace-command").pipe(
    Flag.withDescription("Command of the rule to replace. Defaults to the command being set."),
    Flag.optional,
  ),
  replaceWhen: Flag.String("replace-when").pipe(
    Flag.withDescription("Condition of the rule to replace. Leave it out if that rule has none."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Add or replace a keyboard shortcut and print any conflicts."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (
        Option.isNone(flags.replaceKey) &&
        (Option.isSome(flags.replaceCommand) || Option.isSome(flags.replaceWhen))
      ) {
        return yield* new Keybindings.KeybindingValidationError({
          detail: "--replace-key is required with --replace-command or --replace-when.",
        });
      }
      const rule = yield* Keybindings.validateKeybindingRule({
        command: flags.command,
        key: flags.key,
        when: Option.getOrUndefined(flags.when),
      });
      const replace = Option.isSome(flags.replaceKey)
        ? yield* Keybindings.validateKeybindingRule({
            command: Option.getOrElse(flags.replaceCommand, () => flags.command),
            key: flags.replaceKey.value,
            when: Option.getOrUndefined(flags.replaceWhen),
          })
        : undefined;
      yield* withKeybindings(flags.baseDir, (keybindings) =>
        Effect.gen(function* () {
          const state = yield* keybindings.upsertKeybindingRule({
            ...rule,
            ...(replace ? { replace } : {}),
          });
          yield* printJson({
            rule,
            conflicts: Keybindings.findKeybindingConflicts(state.keybindings, rule),
            keybindings: Keybindings.formatKeybindingsList(state.keybindings, {
              command: rule.command,
            }),
            issues: state.issues,
          });
        }),
      );
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const removeCommand = Command.make("remove", {
  baseDir: baseDirFlag,
  command: Argument.String("command").pipe(
    Argument.withDescription("The command of the shortcut to remove."),
  ),
  key: Argument.String("key").pipe(Argument.withDescription("The shortcut to remove.")),
  when: whenFlag,
}).pipe(
  Command.withDescription(
    "Remove a keyboard shortcut. Defaults stay unassigned until you reset them.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const rule = yield* Keybindings.validateKeybindingRule({
        command: flags.command,
        key: flags.key,
        when: Option.getOrUndefined(flags.when),
      });
      yield* withKeybindings(flags.baseDir, (keybindings) =>
        Effect.gen(function* () {
          const state = yield* keybindings.unbindKeybindingRule(rule);
          yield* printJson({
            removed: rule,
            keybindings: Keybindings.formatKeybindingsList(state.keybindings, {
              command: rule.command,
            }),
            issues: state.issues,
          });
        }),
      );
    }).pipe(Effect.mapError(asUserError)),
  ),
);

const resetCommand = Command.make("reset", {
  baseDir: baseDirFlag,
  command: Argument.String("command").pipe(
    Argument.withDescription("The command to reset. Leave it out to reset every shortcut."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription("Restore default keyboard shortcuts for one command or all of them."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const command = Option.isSome(flags.command)
        ? yield* Keybindings.validateKeybindingCommand(flags.command.value)
        : undefined;
      yield* withKeybindings(flags.baseDir, (keybindings) =>
        Effect.gen(function* () {
          const state = yield* keybindings.resetKeybindings(command);
          yield* printJson({
            reset: command ?? "all",
            keybindings: Keybindings.formatKeybindingsList(
              state.keybindings,
              command ? { command } : undefined,
            ),
            issues: state.issues,
          });
        }),
      );
    }).pipe(Effect.mapError(asUserError)),
  ),
);

export const keybindingsCommand = Command.make("keybindings").pipe(
  Command.withDescription("Read and change keyboard shortcuts."),
  Command.withSubcommands([listCommand, setCommand, removeCommand, resetCommand]),
);
