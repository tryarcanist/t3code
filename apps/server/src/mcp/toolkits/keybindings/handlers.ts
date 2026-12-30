import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as ServerConfig from "../../../config.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { KeybindingsToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

interface KeybindingsUpdateInput {
  readonly action: "set" | "remove" | "reset";
  readonly command?: string;
  readonly key?: string;
  readonly when?: string;
  readonly replace?: { readonly command: string; readonly key: string; readonly when?: string };
}

const requireRule = Effect.fn("KeybindingsToolkit.requireRule")(function* ({
  action,
  command,
  key,
  when,
}: KeybindingsUpdateInput) {
  if (command === undefined || key === undefined) {
    return yield* invalid(`\`${action}\` needs \`command\` and \`key\`.`);
  }
  return yield* Keybindings.validateKeybindingRule({ command, key, when });
});

const applyUpdate = Effect.fn("KeybindingsToolkit.applyUpdate")(function* (
  input: KeybindingsUpdateInput,
) {
  const keybindings = yield* Keybindings.Keybindings;
  const { action } = input;
  switch (action) {
    case "set": {
      const rule = yield* requireRule(input);
      const replace =
        input.replace === undefined
          ? undefined
          : yield* Keybindings.validateKeybindingRule(input.replace);
      const state = yield* keybindings.upsertKeybindingRule({
        ...rule,
        ...(replace === undefined ? {} : { replace }),
      });
      return {
        action,
        keybindings: Keybindings.formatKeybindingsList(state.keybindings, {
          command: rule.command,
        }),
        // Read from the saved state, so a rule this one replaced is not reported.
        conflicts: Keybindings.findKeybindingConflicts(state.keybindings, rule),
        issues: state.issues,
      };
    }
    case "remove": {
      if (input.replace !== undefined) {
        return yield* invalid("`replace` only goes with `set`.");
      }
      const rule = yield* requireRule(input);
      const state = yield* keybindings.unbindKeybindingRule(rule);
      return {
        action,
        keybindings: Keybindings.formatKeybindingsList(state.keybindings, {
          command: rule.command,
        }),
        conflicts: [],
        issues: state.issues,
      };
    }
    case "reset": {
      // Ignoring these would reset every command for a caller that meant one shortcut.
      if (input.key !== undefined || input.when !== undefined || input.replace !== undefined) {
        return yield* invalid(
          "`reset` takes only `command`. Use `remove` to unassign a single shortcut.",
        );
      }
      const command =
        input.command === undefined
          ? undefined
          : yield* Keybindings.validateKeybindingCommand(input.command);
      const state = yield* keybindings.resetKeybindings(command);
      return {
        action,
        keybindings: Keybindings.formatKeybindingsList(
          state.keybindings,
          command === undefined ? undefined : { command },
        ),
        conflicts: [],
        issues: state.issues,
      };
    }
  }
});

export const layer = McpToolAccess.toLayer(KeybindingsToolkit, {
  t3_keybindings_read: McpToolAccess.reads(({ command: requested, customOnly }) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const config = yield* ServerConfig.ServerConfig;
      const command =
        requested === undefined
          ? undefined
          : yield* Keybindings.validateKeybindingCommand(requested).pipe(
              Effect.mapError((error) => invalid(error.message)),
            );
      const state = yield* keybindings.getSnapshot.pipe(Effect.mapError(() => unavailable()));
      return {
        configPath: config.keybindingsConfigPath,
        keybindings: Keybindings.formatKeybindingsList(state.keybindings, {
          ...(command === undefined ? {} : { command }),
          ...(customOnly === undefined ? {} : { customOnly }),
        }),
        issues: state.issues,
      };
    }),
  ),
  t3_keybindings_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const run = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        return yield* applyUpdate(input).pipe(
          Effect.catchTags({
            KeybindingValidationError: (error) => Effect.fail(invalid(error.message)),
            KeybindingsConfigParseError: (error) =>
              Effect.fail(
                error.detail.startsWith("failed to ") ? unavailable() : invalid(error.message),
              ),
          }),
        );
      });
      return yield* scope.thread === undefined
        ? run
        : executor.withLock(scope.thread.threadId, run);
    }),
  ),
});
