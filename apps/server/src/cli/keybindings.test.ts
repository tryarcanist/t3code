// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as Keybindings from "../keybindings.ts";

const Rule = Schema.Struct({
  command: Schema.String,
  key: Schema.String,
  when: Schema.optionalKey(Schema.String),
});
const Output = Schema.Struct({
  configPath: Schema.optionalKey(Schema.String),
  rule: Schema.optionalKey(Rule),
  removed: Schema.optionalKey(Rule),
  reset: Schema.optionalKey(Schema.String),
  conflicts: Schema.optionalKey(Schema.Array(Rule)),
  keybindings: Schema.Array(
    Schema.Struct({
      ...Rule.fields,
      source: Schema.Literals(["default", "custom"]),
      conflicts: Schema.Array(Rule),
    }),
  ),
  issues: Schema.Array(Schema.Struct({ kind: Schema.String })),
});
const decodeOutput = Schema.decodeUnknownEffect(Schema.fromJsonString(Output));

/** Runs `t3 keybindings` and decodes all of stdout, so stray log lines fail the test. */
const runKeybindings = (baseDir: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    // The test console is shared by every run in a test.
    const previous = (yield* TestConsole.logLines).length;
    yield* runCliWith(["keybindings", ...args, "--base-dir", baseDir], { version: "0.0.0" });
    return yield* decodeOutput((yield* TestConsole.logLines).slice(previous).join("\n"));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  );

const makeBaseDir = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3code-keybindings-cli-" })),
  Effect.provide(NodeServices.layer),
);

const configPathFor = (baseDir: string) => NodePath.join(baseDir, "userdata", "keybindings.json");

const writeConfig = (baseDir: string, entries: ReadonlyArray<unknown>) => {
  NodeFS.mkdirSync(NodePath.dirname(configPathFor(baseDir)), { recursive: true });
  NodeFS.writeFileSync(configPathFor(baseDir), `${JSON.stringify(entries)}\n`);
};

const readConfig = (baseDir: string): unknown =>
  JSON.parse(NodeFS.readFileSync(configPathFor(baseDir), "utf8"));

const CUSTOM_SIDEBAR = { key: "f8", command: "sidebar.toggle" };
const CUSTOM_TERMINAL = { key: "f9", command: "terminal.toggle" };

describe("t3 keybindings", () => {
  it.effect("lists all, one command's, or only custom shortcuts without writing", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const defaults = yield* runKeybindings(baseDir, ["list"]);
      assert.equal(defaults.configPath, configPathFor(baseDir));
      assert.lengthOf(defaults.keybindings, DEFAULT_KEYBINDINGS.length);
      assert.isTrue(defaults.keybindings.every(({ source }) => source === "default"));
      assert.isFalse(NodeFS.existsSync(configPathFor(baseDir)));

      writeConfig(baseDir, [CUSTOM_SIDEBAR]);
      const filtered = yield* runKeybindings(baseDir, ["list", "terminal.toggle"]);
      assert.deepEqual(
        filtered.keybindings.map(({ command, key }) => ({ command, key })),
        [{ command: "terminal.toggle", key: "mod+j" }],
      );
      const custom = yield* runKeybindings(baseDir, ["list", "--custom-only"]);
      assert.deepEqual(custom.keybindings, [
        { ...CUSTOM_SIDEBAR, source: "custom", conflicts: [] },
      ]);
    }),
  );

  it.effect("reports invalid saved entries as issues and keeps stdout valid JSON", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeConfig(baseDir, [{ key: "f7", command: "nope" }, CUSTOM_SIDEBAR]);

      const output = yield* runKeybindings(baseDir, ["list", "--custom-only"]);

      assert.deepEqual(output.issues, [{ kind: "keybindings.invalid-entry" }]);
      assert.lengthOf(output.keybindings, 1);
    }),
  );

  it.effect("rejects an unknown command when listing", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const failure = yield* runKeybindings(baseDir, ["list", "nope"]).pipe(Effect.flip);
      assert.include(String(failure), 'Invalid keybinding command: "nope"');
    }),
  );

  it.effect("sets a shortcut with a condition and saves it", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const rule = { ...CUSTOM_SIDEBAR, when: "!terminalFocus" };

      const output = yield* runKeybindings(baseDir, [
        "set",
        "sidebar.toggle",
        "f8",
        "--when",
        "!terminalFocus",
      ]);

      assert.deepEqual(output.rule, rule);
      assert.deepEqual(output.conflicts, []);
      // Adding a rule keeps the command's default alongside it.
      assert.deepEqual(readConfig(baseDir), [{ key: "mod+b", command: "sidebar.toggle" }, rule]);
    }),
  );

  it.effect("replaces only the rule named by the replace flags", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* runKeybindings(baseDir, ["set", "sidebar.toggle", "f8", "--replace-key", "mod+b"]);
      assert.deepEqual(readConfig(baseDir), [CUSTOM_SIDEBAR]);

      const conditional = { ...CUSTOM_SIDEBAR, when: "terminalFocus" };
      writeConfig(baseDir, [CUSTOM_SIDEBAR, conditional]);
      yield* runKeybindings(baseDir, [
        "set",
        "terminal.toggle",
        "f9",
        "--replace-key",
        "f8",
        "--replace-command",
        "sidebar.toggle",
        "--replace-when",
        "terminalFocus",
      ]);
      assert.deepEqual(readConfig(baseDir), [
        { key: "mod+j", command: "terminal.toggle" },
        CUSTOM_SIDEBAR,
        CUSTOM_TERMINAL,
      ]);
    }),
  );

  it.effect("reports commands that share the new shortcut", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const output = yield* runKeybindings(baseDir, ["set", "sidebar.toggle", "mod+j"]);
      assert.deepInclude(output.conflicts ?? [], { command: "terminal.toggle", key: "mod+j" });
    }),
  );

  it.effect("rejects invalid input without changing the file", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeConfig(baseDir, [CUSTOM_SIDEBAR]);
      const before = NodeFS.readFileSync(configPathFor(baseDir), "utf8");
      const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
        [["sidebar.toggle", "mod+"], "Invalid keybinding shortcut"],
        [["nope", "f9"], "Invalid keybinding command"],
        [["sidebar.toggle", "f9", "--when", "a &&"], "Invalid keybinding when expression"],
        [["sidebar.toggle", "f9", "--replace-key", "mod+"], "Invalid keybinding shortcut"],
        [["sidebar.toggle", "f9", "--replace-command", "terminal.toggle"], "--replace-key"],
        [["sidebar.toggle", "f9", "--replace-when", "terminalFocus"], "--replace-key"],
      ];
      for (const [args, message] of cases) {
        const failure = yield* runKeybindings(baseDir, ["set", ...args]).pipe(Effect.flip);
        assert.include(String(failure), message);
        assert.equal(NodeFS.readFileSync(configPathFor(baseDir), "utf8"), before);
      }
    }),
  );

  it.effect("removes one custom shortcut and keeps the others", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeConfig(baseDir, [CUSTOM_SIDEBAR, CUSTOM_TERMINAL]);

      const output = yield* runKeybindings(baseDir, ["remove", "sidebar.toggle", "f8"]);

      assert.deepEqual(output.removed, CUSTOM_SIDEBAR);
      assert.deepEqual(
        output.keybindings.map(({ key, source }) => ({ key, source })),
        [{ key: "mod+b", source: "default" }],
      );
      assert.deepEqual(readConfig(baseDir), [CUSTOM_TERMINAL]);
    }),
  );

  it.effect("unassigns a default shortcut until it is reset", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const unassigned = { key: "mod+b", command: "sidebar.toggle", when: "false" };

      const removed = yield* runKeybindings(baseDir, ["remove", "sidebar.toggle", "mod+b"]);
      assert.deepEqual(removed.keybindings, [{ ...unassigned, source: "custom", conflicts: [] }]);
      assert.deepEqual(readConfig(baseDir), [unassigned]);

      const reset = yield* runKeybindings(baseDir, ["reset", "sidebar.toggle"]);
      assert.deepEqual(
        reset.keybindings.map(({ command, key, when, source }) => ({ command, key, when, source })),
        [{ command: "sidebar.toggle", key: "mod+b", when: undefined, source: "default" }],
      );
    }),
  );

  it.effect("rejects removing a shortcut that is not bound without changing the file", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeConfig(baseDir, [CUSTOM_SIDEBAR]);
      const before = NodeFS.readFileSync(configPathFor(baseDir), "utf8");

      const failure = yield* runKeybindings(baseDir, ["remove", "sidebar.toggle", "f9"]).pipe(
        Effect.flip,
      );

      assert.include(String(failure), "No active keybinding matches");
      assert.equal(NodeFS.readFileSync(configPathFor(baseDir), "utf8"), before);
    }),
  );

  it.effect("resets one command, then everything", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      writeConfig(baseDir, [CUSTOM_SIDEBAR, CUSTOM_TERMINAL]);

      const single = yield* runKeybindings(baseDir, ["reset", "sidebar.toggle"]);
      assert.equal(single.reset, "sidebar.toggle");
      assert.deepEqual(
        single.keybindings.map(({ key, source }) => ({ key, source })),
        [{ key: "mod+b", source: "default" }],
      );
      assert.deepEqual(readConfig(baseDir), [CUSTOM_TERMINAL]);

      const all = yield* runKeybindings(baseDir, ["reset"]);
      assert.equal(all.reset, "all");
      assert.isTrue(all.keybindings.every(({ source }) => source === "default"));
      assert.deepEqual(readConfig(baseDir), DEFAULT_KEYBINDINGS);
    }),
  );

  it.live("reaches a running server's subscribers", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* Effect.gen(function* () {
        const server = yield* Keybindings.Keybindings;
        // Settle the default file first so the startup sync cannot race the CLI's write.
        yield* server.syncDefaultKeybindingsOnStartup;
        yield* server.start;
        const changes = yield* server.subscribeChanges;
        const received = yield* changes.pipe(
          Stream.map(({ keybindings }) =>
            Keybindings.formatKeybindingsList(keybindings, {
              command: "sidebar.toggle",
              customOnly: true,
            }),
          ),
          Stream.filter((rules) => rules.length > 0),
          Stream.runHead,
          Effect.timeout("10 seconds"),
          Effect.forkScoped,
        );

        yield* runKeybindings(baseDir, ["set", "sidebar.toggle", "f8"]);

        assert.deepEqual(Option.getOrThrow(yield* Fiber.join(received)), [
          { command: "sidebar.toggle", key: "f8", source: "custom", conflicts: [] },
        ]);
      }).pipe(
        Effect.provide(
          Keybindings.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }),
  );
});
