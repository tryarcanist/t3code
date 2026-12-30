import { KeybindingCommand } from "@t3tools/contracts/keybindings";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ServerConfigIssue } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerConfig from "../../../config.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";

const KeybindingConflictSchema = Schema.Struct({
  command: KeybindingCommand,
  key: Schema.String,
  when: Schema.optionalKey(Schema.String),
});

const FormattedKeybindingRuleSchema = Schema.Struct({
  command: KeybindingCommand,
  key: Schema.String,
  when: Schema.optionalKey(Schema.String),
  source: Schema.Literals(["default", "custom"]),
  conflicts: Schema.Array(KeybindingConflictSchema),
});

const KeybindingReplaceSchema = Schema.Struct({
  command: Schema.String,
  key: Schema.String,
  when: Schema.optionalKey(Schema.String),
});

const KeybindingsAction = Schema.Literals(["set", "remove", "reset"]);

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Keybindings.Keybindings,
    ServerConfig.ServerConfig,
    ThreadCommandExecutor.ThreadCommandExecutor,
  ],
};

const KeybindingsReadTool = Tool.make("t3_keybindings_read", {
  ...shared,
  description:
    "Read T3 Code's active keybindings, custom overrides, and config issues. Filter by `command` or `customOnly`.",
  parameters: Schema.Struct({
    command: Schema.optionalKey(Schema.String),
    customOnly: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    configPath: Schema.String,
    keybindings: Schema.Array(FormattedKeybindingRuleSchema),
    issues: Schema.Array(ServerConfigIssue),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const KeybindingsUpdateTool = Tool.make("t3_keybindings_update", {
  ...shared,
  description:
    "Change T3 Code's keybindings live (`action`: `set`, `remove`, or `reset`). `set`/`remove` require `command` and `key` (optional `when`, and `replace` for `set`). `reset` restores defaults for `command`, or all commands if omitted. Live full-access or default caller only.",
  parameters: Schema.Struct({
    action: KeybindingsAction,
    command: Schema.optionalKey(Schema.String),
    key: Schema.optionalKey(Schema.String),
    when: Schema.optionalKey(Schema.String),
    replace: Schema.optionalKey(KeybindingReplaceSchema),
  }),
  success: Schema.Struct({
    action: KeybindingsAction,
    keybindings: Schema.Array(FormattedKeybindingRuleSchema),
    conflicts: Schema.Array(KeybindingConflictSchema),
    issues: Schema.Array(ServerConfigIssue),
  }),
}).annotate(Tool.Destructive, true);

export const KeybindingsToolkit = Toolkit.make(KeybindingsReadTool, KeybindingsUpdateTool);
