// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ClientSettingsSchema, ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { runCliWith } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import {
  patchServerSettingsEncoded,
  readServerSettingsEncoded,
  updateProjectSettingsOverridesEncoded,
} from "../serverSettingsAccess.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const makeCli = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-cli-" });
  const run = (...args: ReadonlyArray<string>) =>
    runCliWith(["settings", ...args, "--base-dir", baseDir], { version: "0.0.0" });
  return {
    stateDir: NodePath.join(baseDir, "userdata"),
    /** The JSON a command printed. */
    json: (...args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const before = (yield* TestConsole.logLines).length;
        yield* run(...args);
        const printed = (yield* TestConsole.logLines).slice(before);
        assert.lengthOf(printed, 1);
        return JSON.parse(String(printed[0]));
      }),
    /** The message a failing command shows. */
    failure: (...args: ReadonlyArray<string>) =>
      run(...args).pipe(
        Effect.flip,
        Effect.map((error) => {
          assert.propertyVal(error, "_tag", "UserError");
          return String((error as { readonly userMessage?: unknown }).userMessage);
        }),
      ),
  };
});

const readJson = (...path: ReadonlyArray<string>) =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(...path), "utf8"));

const layerTestCli = Layer.mergeAll(layerCliRuntime, TestConsole.layer);

describe("t3 settings", () => {
  it.effect("reads and changes client settings", () =>
    Effect.gen(function* () {
      const { json, failure, stateDir } = yield* makeCli;
      const defaults = yield* json("get");
      assert.isTrue(Object.keys(defaults).every((key) => key in ClientSettingsSchema.fields));

      assert.isTrue(yield* json("set", "wordWrap", "true"));
      assert.isFalse(yield* json("set", "wordWrap", "false"));
      assert.isFalse(yield* json("get", "wordWrap"));
      yield* json("patch", '{"loadBalancingWeights":{"one":1}}');
      const patched = yield* json("patch", '{"wordWrap":true,"loadBalancingWeights":{"two":2}}');
      assert.isTrue(patched.wordWrap);
      assert.deepEqual(patched.loadBalancingWeights, { one: 1, two: 2 });
      assert.isTrue(readJson(stateDir, "client-settings.json").wordWrap);

      assert.include(yield* failure("get", "nope"), '"nope" is not a client setting.');
      assert.include(yield* failure("set", "wordWrap", "5"), "Invalid client settings: ");
      assert.isFalse(NodeFS.existsSync(NodePath.join(stateDir, "settings.json")));
    }).pipe(Effect.provide(layerTestCli)),
  );
});

describe("t3 settings server", () => {
  it.effect("reads every setting or one", () =>
    Effect.gen(function* () {
      const { json, failure } = yield* makeCli;
      const all = yield* json("server", "get");
      // Only an optional setting nobody has set may be left out, and it reads as null.
      const unset = Object.keys(ServerSettings.fields).filter((key) => !(key in all));
      assert.deepEqual(unset, [
        "telemetryTierUpdatedAt",
        "defaultThreadEnvMode",
        "usageModelFilter",
      ]);
      assert.isNumber(all.automaticGitFetchInterval);

      assert.isFalse(yield* json("server", "get", "defaultAutoPull"));
      assert.isNull(yield* json("server", "get", "defaultThreadEnvMode"));
      assert.equal(
        yield* failure("server", "get", "nope"),
        '"nope" is not a server setting. Run `t3 settings server get` to list them.',
      );
    }).pipe(Effect.provide(layerTestCli)),
  );

  it.effect("saves changes and rejects unknown keys and bad values", () =>
    Effect.gen(function* () {
      const { json, failure, stateDir } = yield* makeCli;
      assert.isTrue(yield* json("server", "set", "defaultAutoPull", "true"));
      // A value that is not JSON is text.
      assert.equal(yield* json("server", "set", "worktreesDirectory", "/tmp/trees"), "/tmp/trees");
      const patched = yield* json(
        "server",
        "patch",
        '{"automaticGitFetchInterval":60000,"sidebarAutoSettleAfterDays":null}',
      );
      assert.equal(patched.automaticGitFetchInterval, 60_000);
      assert.isNull(patched.sidebarAutoSettleAfterDays);
      assert.isTrue(patched.defaultAutoPull);
      const saved = readJson(stateDir, "settings.json");
      assert.isTrue(saved.defaultAutoPull);
      assert.equal(saved.worktreesDirectory, "/tmp/trees");
      assert.equal(saved.automaticGitFetchInterval, 60_000);

      assert.equal(
        yield* failure("server", "set", "nope", "1"),
        '"nope" is not a changeable server setting.',
      );
      assert.equal(
        yield* failure("server", "patch", '{"defaultAutoPull":false,"nope":1}'),
        '"nope" is not a changeable server setting.',
      );
      assert.include(
        yield* failure("server", "set", "defaultAutoPull", "maybe"),
        "Invalid server settings: ",
      );
      assert.equal(
        yield* failure("server", "patch", "[1]"),
        "Invalid server settings: give a JSON object.",
      );
      assert.equal(
        yield* failure("server", "patch", '{"projectSettingsOverrides":{"p":{"nope":1}}}'),
        '"nope" is not a per-project server setting override.',
      );
      assert.deepEqual(readJson(stateDir, "settings.json"), saved);
    }).pipe(Effect.provide(layerTestCli)),
  );

  it.effect("changes and removes one project's overrides", () =>
    Effect.gen(function* () {
      const { json, failure, stateDir } = yield* makeCli;
      const inProject = ["--project", "project-a"];
      const saved = () => readJson(stateDir, "settings.json").projectSettingsOverrides;

      assert.deepEqual(yield* json("server", "get", ...inProject), {});
      assert.isTrue(yield* json("server", "set", "defaultAutoPull", "true", ...inProject));
      yield* json("server", "set", "defaultAutoPull", "true", "--project", "project-b");
      // Null is an override of its own, unlike a removed key.
      assert.isNull(
        yield* json("server", "set", "sidebarAutoSettleAfterDays", "null", ...inProject),
      );
      assert.deepEqual(saved()["project-a"], {
        defaultAutoPull: true,
        sidebarAutoSettleAfterDays: null,
      });
      assert.deepEqual(yield* json("server", "unset", "sidebarAutoSettleAfterDays", ...inProject), {
        defaultAutoPull: true,
      });
      assert.deepEqual(saved()["project-a"], { defaultAutoPull: true });

      yield* json(
        "server",
        "patch",
        '{"providerInstances":{"codex":{"enabled":false}}}',
        ...inProject,
      );
      const patched = {
        defaultAutoPull: false,
        providerInstances: { codex: { enabled: false }, claudeAgent: { enabled: true } },
      };
      assert.deepEqual(
        yield* json(
          "server",
          "patch",
          '{"defaultAutoPull":false,"providerInstances":{"claudeAgent":{"enabled":true}}}',
          ...inProject,
        ),
        patched,
      );
      assert.deepEqual(yield* json("server", "get", ...inProject), patched);
      assert.isFalse(yield* json("server", "get", "defaultAutoPull", ...inProject));
      assert.isFalse(yield* json("server", "get", "defaultAutoPull"));

      const unknown = '"worktreesDirectory" is not a per-project server setting override.';
      assert.equal(yield* failure("server", "get", "worktreesDirectory", ...inProject), unknown);
      assert.equal(
        yield* failure("server", "set", "worktreesDirectory", "x", ...inProject),
        unknown,
      );
      assert.equal(
        yield* failure("server", "patch", '{"worktreesDirectory":"x"}', ...inProject),
        unknown,
      );
      assert.equal(yield* failure("server", "unset", "worktreesDirectory", ...inProject), unknown);
      // The schema drops a bad value of this field instead of rejecting it.
      assert.equal(
        yield* failure("server", "set", "worktreeSubmodules", "5", ...inProject),
        'Invalid server settings: "worktreeSubmodules" has an invalid value.',
      );
      assert.equal(
        yield* failure(
          "server",
          "patch",
          '{"projectSettingsOverrides":{"project-a":{"worktreeSubmodules":5}}}',
        ),
        'Invalid server settings: "worktreeSubmodules" has an invalid value.',
      );
      // A misspelled key must neither look saved nor clear the instance's override.
      const misspelled = { providerInstances: { codex: { enabld: false } } };
      for (const failed of [
        yield* failure("server", "patch", JSON.stringify(misspelled), ...inProject),
        yield* failure(
          "server",
          "patch",
          JSON.stringify({ projectSettingsOverrides: { "project-a": misspelled } }),
        ),
      ]) {
        assert.equal(
          failed,
          'Invalid server settings: Unknown providerInstances override key "enabld".',
        );
      }
      // Nor does an entry that changes nothing.
      yield* json("server", "patch", '{"providerInstances":{"codex":{}}}', ...inProject);
      assert.deepEqual(yield* json("server", "get", ...inProject), patched);

      yield* json("server", "set", "defaultAutoPull", "true", "--project", "project-c");
      assert.deepEqual(
        yield* json("server", "unset", "defaultAutoPull", "--project", "project-c"),
        {},
      );
      assert.notProperty(saved(), "project-c");

      assert.deepEqual(yield* json("server", "unset", ...inProject), {});
      assert.deepEqual(saved(), { "project-b": { defaultAutoPull: true } });
    }).pipe(Effect.provide(layerTestCli)),
  );

  it.effect("follows the live server when no home is given", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const viteEnv = { VITE_DEV_SERVER_URL: "http://localhost:5173" };
      for (const { live, other, env } of [
        { live: "dev", other: "userdata", env: {} },
        { live: "userdata", other: "dev", env: viteEnv },
      ]) {
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-home-" });
        const liveDir = NodePath.join(home, ".t3", live);
        NodeFS.mkdirSync(liveDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(liveDir, "server-runtime.json"),
          JSON.stringify({
            version: 1,
            pid: process.pid,
            port: 1,
            origin: "http://127.0.0.1:1",
            startedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        yield* runCliWith(["settings", "server", "set", "defaultAutoPull", "true"], {
          version: "0.0.0",
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        );
        assert.isTrue(readJson(liveDir, "settings.json").defaultAutoPull);
        assert.isFalse(NodeFS.existsSync(NodePath.join(home, ".t3", other)));
      }
    }).pipe(Effect.provide(layerTestCli)),
  );

  it.effect("rejects nested values that decoding would drop or convert", () =>
    Effect.gen(function* () {
      const { json, failure, stateDir } = yield* makeCli;
      const inProject = ["--project", "project-a"];
      yield* json("server", "set", "defaultAutoPull", "true");
      const saved = readJson(stateDir, "settings.json");
      const secret = "sk-plaintext-secret";
      const server = {
        transport: {
          type: "stdio",
          command: "tool",
          env: [{ name: "TOKEN", value: secret, sensitve: true }],
        },
      };
      const misspelledSwitch = JSON.stringify({ tool: { enabld: false } });
      const skills = JSON.stringify({ disabledSkills: ["valid", "", 123] });
      const misspelledSensitive = yield* failure(
        "server",
        "patch",
        JSON.stringify({ mcpServers: { tool: server } }),
      );
      assert.include(misspelledSensitive, "sensitve");
      assert.notInclude(misspelledSensitive, secret);
      assert.include(
        yield* failure("server", "set", "mcpServers", misspelledSwitch, ...inProject),
        "enabld",
      );
      assert.include(
        yield* failure(
          "server",
          "patch",
          `{"projectSettingsOverrides":{"project-a":{"mcpServers":${misspelledSwitch}}}}`,
        ),
        "enabld",
      );
      assert.equal(
        yield* failure("server", "patch", skills),
        'Invalid server settings: "disabledSkills" contains an invalid entry.',
      );
      assert.include(
        yield* failure("server", "set", "sourceControlWritingStyle", "Be brief", ...inProject),
        "Invalid server settings: ",
      );
      assert.deepEqual(readJson(stateDir, "settings.json"), saved);
    }).pipe(Effect.provide(layerTestCli)),
  );

  it.effect("limits a wire patch to what clients may change", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const approval = {
        projectId: "project-a",
        instanceId: "codex",
        server: "t3-code",
        tool: "tool",
      };
      for (const patch of [{ rememberCodexMcpToolApproval: approval }, { telemetryTier: "off" }]) {
        const error = yield* patchServerSettingsEncoded(settings, patch, { wireOnly: true }).pipe(
          Effect.flip,
        );
        assert.propertyVal(error, "_tag", "ServerSettingsPatchKeyUnknownError");
        yield* patchServerSettingsEncoded(settings, patch);
      }
      const patched = yield* patchServerSettingsEncoded(
        settings,
        { defaultAutoPull: true },
        { wireOnly: true },
      );
      assert.isTrue(patched.defaultAutoPull);
    }).pipe(Effect.provide(ServerSettingsModule.layerTest())),
  );

  it.effect("keeps a credential in the secret store and out of the file and output", () =>
    Effect.gen(function* () {
      const { json, stateDir } = yield* makeCli;
      const secret = "sk-plaintext-secret";
      const written = yield* json(
        "server",
        "set",
        "cloudSpeechCredentials",
        JSON.stringify({ openai: secret }),
      );
      assert.equal(written.openai, SECRET_REDACTED);
      const patched = yield* json(
        "server",
        "patch",
        JSON.stringify({ cloudSpeechCredentials: { xai: secret } }),
      );
      assert.equal(patched.cloudSpeechCredentials.xai, SECRET_REDACTED);
      const read = yield* json("server", "get");
      assert.equal(read.cloudSpeechCredentials.openai, SECRET_REDACTED);
      assert.notInclude((yield* TestConsole.logLines).join("\n"), secret);

      const file = NodeFS.readFileSync(NodePath.join(stateDir, "settings.json"), "utf8");
      assert.notInclude(file, secret);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(stateDir, "secrets", "voice-cloud-openai.bin"), "utf8"),
        secret,
      );
    }).pipe(Effect.provide(layerTestCli)),
  );

  it.effect("refuses to change a setting the managed policy locks", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const projectId = ProjectId.make("project-a");
      const key = "enableAgentDeviceAccess";
      const rejected = yield* patchServerSettingsEncoded(settings, { [key]: true }).pipe(
        Effect.flip,
      );
      const projectRejected = yield* updateProjectSettingsOverridesEncoded(settings, projectId, {
        patch: { [key]: true },
      }).pipe(Effect.flip);
      for (const error of [rejected, projectRejected]) {
        assert.propertyVal(error, "_tag", "ServerSettingsError");
        assert.propertyVal(error, "operation", "write-managed-setting");
        assert.include(error.message, "is managed by Example Corp and cannot be changed.");
      }
      assert.isFalse((yield* readServerSettingsEncoded(settings, { key })).value);
      assert.deepEqual((yield* readServerSettingsEncoded(settings, { projectId })).all, {});
    }).pipe(
      Effect.provide(
        // `ServerSettingsService.layerTest` does not enforce locks, so this needs the real service.
        ServerSettingsModule.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSecretStore.layer,
              SqlitePersistence.layerMemory,
              ManagedPolicy.layerTest({
                schemaVersion: 1,
                organization: "Example Corp",
                settings: { enableAgentDeviceAccess: { value: false, locked: true } },
              }),
            ),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-policy-" })),
          Layer.provide(layerCliRuntime),
        ),
      ),
    ),
  );
});
