import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DESKTOP_SETTINGS_FILE_NAME,
  resolveDefaultDesktopSettings,
} from "@t3tools/shared/desktopSettingsFile";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import packageJson from "../../package.json" with { type: "json" };
import { runCliWith } from "../binCli.ts";

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(Json);
const decodeJson = Schema.decodeUnknownEffect(Json);

const RESTART_NOTE = "Restart the T3 Code desktop app for these changes to take effect.";
const defaults = resolveDefaultDesktopSettings(packageJson.version);

const makeHome = Effect.fn(function* (document?: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-app-settings-cli-" });
  const file = path.join(baseDir, "userdata", DESKTOP_SETTINGS_FILE_NAME);
  if (document !== undefined) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, yield* encodeJson(document));
  }
  /** Runs `t3 app settings` and returns the JSON it printed. */
  const run = (...args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      yield* runCliWith(["app", "settings", ...args, "--base-dir", baseDir], { version: "0.0.0" });
      return yield* decodeJson((yield* TestConsole.logLines).at(-1));
    }).pipe(Effect.provide(TestConsole.layer));
  const runError = (...args: ReadonlyArray<string>) =>
    runCliWith(["app", "settings", ...args, "--base-dir", baseDir], { version: "0.0.0" }).pipe(
      Effect.provide(TestConsole.layer),
      Effect.flip,
      Effect.map((error) => CliError.getUserMessage(error) ?? ""),
    );
  return {
    run,
    runError,
    exists: fs.exists(file),
    saved: fs.readFileString(file).pipe(Effect.flatMap(decodeJson)),
  };
});

const TestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

it.layer(TestLayer)("t3 app settings", (it) => {
  it.effect("gets every default or one key", () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      assert.deepStrictEqual(yield* home.run("get"), defaults);
      assert.strictEqual(yield* home.run("get", "tailscaleServePort"), 443);
      assert.strictEqual(yield* home.run("get", "mainWindowBounds"), null);
      assert.isFalse(yield* home.exists);
    }),
  );

  it.effect("sets a live key without asking for a restart", () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      assert.deepStrictEqual(yield* home.run("set", "updateChannel", "nightly"), {
        key: "updateChannel",
        value: "nightly",
        appliedLive: ["updateChannel"],
        restartRequired: [],
      });
      assert.deepStrictEqual(yield* home.saved, {
        updateChannel: "nightly",
        updateChannelConfiguredByUser: true,
      });
    }),
  );

  it.effect("sets a startup key and asks for a restart", () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      assert.deepStrictEqual(yield* home.run("set", "serverExposureMode", "network-accessible"), {
        key: "serverExposureMode",
        value: "network-accessible",
        appliedLive: [],
        restartRequired: ["serverExposureMode"],
        note: RESTART_NOTE,
      });
      assert.deepStrictEqual(yield* home.saved, { serverExposureMode: "network-accessible" });
    }),
  );

  it.effect("patches live and startup keys together", () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      const output = yield* home.run(
        "patch",
        '{"updateChannel":"nightly","tailscaleServeEnabled":true,"tailscaleServePort":8443}',
      );
      assert.deepStrictEqual(output, {
        settings: {
          ...defaults,
          updateChannel: "nightly",
          updateChannelConfiguredByUser: true,
          tailscaleServeEnabled: true,
          tailscaleServePort: 8443,
        },
        appliedLive: ["updateChannel"],
        restartRequired: ["tailscaleServeEnabled", "tailscaleServePort"],
        note: RESTART_NOTE,
      });
      assert.deepStrictEqual(yield* home.saved, {
        updateChannel: "nightly",
        updateChannelConfiguredByUser: true,
        tailscaleServeEnabled: true,
        tailscaleServePort: 8443,
      });
    }),
  );

  it.effect("rejects read-only, unknown and invalid settings without writing", () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      for (const [key, value] of [
        ["mainWindowBounds", '{"x":0,"y":0,"width":900,"height":700}'],
        ["mainWindowMaximized", "true"],
        ["updateChannelConfiguredByUser", "true"],
      ] as const) {
        assert.include(yield* home.runError("set", key, value), `"${key}" is read-only.`);
      }
      assert.include(yield* home.runError("get", "bogus"), '"bogus"');
      assert.include(yield* home.runError("set", "bogus", "1"), '"bogus"');
      // One bad key must reject the whole patch.
      assert.include(yield* home.runError("patch", '{"wslOnly":true,"bogus":1}'), '"bogus"');
      for (const [key, value] of [
        ["tailscaleServePort", "70000"],
        ["serverExposureMode", "everyone"],
      ] as const) {
        assert.include(yield* home.runError("set", key, value), "Invalid desktop settings:");
      }
      assert.include(yield* home.runError("patch", "[1]"), "give a JSON object.");
      assert.isFalse(yield* home.exists);
    }),
  );

  it.effect("keeps the readable settings on disk when another value is unreadable", () =>
    Effect.gen(function* () {
      const home = yield* makeHome({
        serverExposureMode: "from-a-newer-build",
        tailscaleServePort: 8443,
        mainWindowBounds: { x: 10, y: -20, width: 900, height: 700 },
      });
      yield* home.run("set", "wslOnly", "true");
      assert.deepStrictEqual(yield* home.saved, {
        tailscaleServePort: 8443,
        mainWindowBounds: { x: 10, y: -20, width: 900, height: 700 },
        wslOnly: true,
      });
    }),
  );
});
