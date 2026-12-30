import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  DEFAULT_DESKTOP_SETTINGS,
  DESKTOP_SETTINGS_FILE_NAME,
  DESKTOP_SETTINGS_LIVE_KEYS,
  DESKTOP_SETTINGS_READ_ONLY_KEYS,
  DESKTOP_SETTINGS_RESTART_REQUIRED_KEYS,
  DesktopSettingsSchema,
  patchDesktopSettingsFile,
  readDesktopSettingsFile,
} from "./desktopSettingsFile.ts";

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(Json);
const decodeJson = Schema.decodeEffect(Json);

const makeStateDir = Effect.fn(function* (contents?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-settings-" });
  const file = path.join(stateDir, DESKTOP_SETTINGS_FILE_NAME);
  if (contents !== undefined) yield* fs.writeFileString(file, contents);
  return {
    stateDir,
    exists: fs.exists(file),
    raw: fs.readFileString(file),
    saved: fs.readFileString(file).pipe(Effect.flatMap(decodeJson)),
  };
});
const makeStateDirWith = (document: unknown) =>
  encodeJson(document).pipe(Effect.flatMap(makeStateDir));

const bounds = { x: 10, y: -20, width: 900, height: 700 };

it.layer(NodeServices.layer)("desktopSettingsFile", (it) => {
  it("classifies every setting exactly once", () => {
    assert.deepStrictEqual(
      [
        ...DESKTOP_SETTINGS_READ_ONLY_KEYS,
        ...DESKTOP_SETTINGS_LIVE_KEYS,
        ...DESKTOP_SETTINGS_RESTART_REQUIRED_KEYS,
      ].toSorted(),
      Object.keys(DesktopSettingsSchema.fields).toSorted(),
    );
  });

  it.effect("reads a missing, empty or NUL-only file as this build's defaults", () =>
    Effect.gen(function* () {
      for (const contents of [undefined, "", "\0\0\0"]) {
        const { stateDir } = yield* makeStateDir(contents);
        assert.deepStrictEqual(yield* readDesktopSettingsFile(stateDir), DEFAULT_DESKTOP_SETTINGS);
        const nightly = yield* readDesktopSettingsFile(stateDir, "1.2.3-nightly.20260101.1");
        assert.strictEqual(nightly.updateChannel, "nightly");
      }
    }),
  );

  it.effect("fails on corrupt JSON, and a patch leaves that file alone", () =>
    Effect.gen(function* () {
      const { stateDir, raw } = yield* makeStateDir("{ not json");
      const readError = yield* Effect.flip(readDesktopSettingsFile(stateDir));
      assert.strictEqual(readError._tag, "DesktopSettingsReadError");
      const patchError = yield* Effect.flip(patchDesktopSettingsFile(stateDir, { wslOnly: true }));
      assert.strictEqual(patchError._tag, "DesktopSettingsReadError");
      assert.strictEqual(yield* raw, "{ not json");
    }),
  );

  it.effect("drops only the key it cannot read", () =>
    Effect.gen(function* () {
      const valid = {
        customFrontend: { directory: "/srv/web" },
        localEnvironmentEnabled: false,
        linuxPasswordStore: "kwallet6",
        mainWindowBounds: bounds,
        mainWindowMaximized: true,
        serverExposureMode: "network-accessible",
        tailscaleServeEnabled: true,
        tailscaleServePort: 8443,
        updateChannel: "nightly",
        updateChannelConfiguredByUser: true,
        wslBackendEnabled: true,
        wslDistro: "Ubuntu 24.04",
        wslOnly: true,
      } as const;
      for (const [key, value, fallback] of [
        ["serverExposureMode", "bogus", "local-only"],
        ["tailscaleServePort", "not-a-port", 443],
      ] as const) {
        const { stateDir } = yield* makeStateDirWith({ ...valid, [key]: value });
        assert.deepStrictEqual<unknown>(yield* readDesktopSettingsFile(stateDir), {
          ...valid,
          [key]: fallback,
        });
      }
    }),
  );

  it.effect("migrates legacy wslMode and does not write it back", () =>
    Effect.gen(function* () {
      const { stateDir, saved } = yield* makeStateDirWith({ wslMode: "wsl" });
      assert.isTrue((yield* readDesktopSettingsFile(stateDir)).wslBackendEnabled);
      yield* patchDesktopSettingsFile(stateDir, { wslOnly: true });
      assert.deepStrictEqual(yield* saved, { wslBackendEnabled: true, wslOnly: true });
    }),
  );

  it.effect("rejects unknown and read-only keys without writing", () =>
    Effect.gen(function* () {
      const { stateDir, exists } = yield* makeStateDir();
      for (const [key, value, tag, mention] of [
        ["bogusKey", true, "DesktopSettingsKeyUnknownError", "bogusKey"],
        ["wslMode", "wsl", "DesktopSettingsKeyUnknownError", "wslBackendEnabled"],
        [
          "customFrontend",
          { directory: "/srv/web" },
          "DesktopSettingsKeyReadOnlyError",
          "native menu",
        ],
        ["mainWindowBounds", bounds, "DesktopSettingsKeyReadOnlyError", "mainWindowBounds"],
        ["mainWindowMaximized", true, "DesktopSettingsKeyReadOnlyError", "mainWindowMaximized"],
        [
          "updateChannelConfiguredByUser",
          true,
          "DesktopSettingsKeyReadOnlyError",
          `"updateChannel"`,
        ],
      ] as const) {
        const error = yield* Effect.flip(
          patchDesktopSettingsFile(stateDir, { wslOnly: true, [key]: value }),
        );
        assert.strictEqual(error._tag, tag);
        assert.include(error.message, mention);
      }
      assert.isFalse(yield* exists);
    }),
  );

  it.effect("rejects invalid values without writing", () =>
    Effect.gen(function* () {
      const { stateDir, exists } = yield* makeStateDir();
      for (const patch of [
        { tailscaleServePort: 0 },
        { tailscaleServePort: 70000 },
        { tailscaleServePort: 443.5 },
        { wslDistro: "../bad" },
        { linuxPasswordStore: "bad" },
        { updateChannel: "beta" },
        { wslOnly: undefined },
      ]) {
        const error = yield* Effect.flip(
          patchDesktopSettingsFile(stateDir, { localEnvironmentEnabled: false, ...patch }),
        );
        assert.strictEqual(error._tag, "DesktopSettingsInvalidError");
        assert.include(error.message, Object.keys(patch)[0]!);
      }
      assert.isFalse(yield* exists);
    }),
  );

  it.effect("applies the update channel live and records the user's choice", () =>
    Effect.gen(function* () {
      const { stateDir, saved } = yield* makeStateDir();
      const result = yield* patchDesktopSettingsFile(stateDir, { updateChannel: "nightly" });
      assert.isTrue(result.changed);
      assert.deepStrictEqual(result.appliedLive, ["updateChannel"]);
      assert.deepStrictEqual(result.restartRequired, []);
      assert.deepStrictEqual(yield* saved, {
        updateChannel: "nightly",
        updateChannelConfiguredByUser: true,
      });
    }),
  );

  it.effect("saves choosing the default update channel, which pins it", () =>
    Effect.gen(function* () {
      const { stateDir, saved } = yield* makeStateDir();
      const result = yield* patchDesktopSettingsFile(stateDir, { updateChannel: "latest" });
      assert.isTrue(result.changed);
      assert.deepStrictEqual(result.appliedLive, []);
      assert.deepStrictEqual(yield* saved, {
        updateChannel: "latest",
        updateChannelConfiguredByUser: true,
      });
    }),
  );

  it.effect("reports a restart for the server exposure mode and keeps read-only settings", () =>
    Effect.gen(function* () {
      const { stateDir, saved } = yield* makeStateDirWith({
        customFrontend: { directory: "/srv/web" },
        mainWindowBounds: bounds,
        mainWindowMaximized: true,
      });
      const result = yield* patchDesktopSettingsFile(stateDir, {
        serverExposureMode: "network-accessible",
      });
      assert.deepStrictEqual(result.appliedLive, []);
      assert.deepStrictEqual(result.restartRequired, ["serverExposureMode"]);
      assert.deepStrictEqual(yield* saved, {
        customFrontend: { directory: "/srv/web" },
        mainWindowBounds: bounds,
        mainWindowMaximized: true,
        serverExposureMode: "network-accessible",
      });
    }),
  );

  it.effect("keeps both of two concurrent patches", () =>
    Effect.gen(function* () {
      const { stateDir, saved } = yield* makeStateDir();
      yield* Effect.all(
        [
          patchDesktopSettingsFile(stateDir, { updateChannel: "nightly" }),
          patchDesktopSettingsFile(stateDir, { serverExposureMode: "network-accessible" }),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(yield* saved, {
        serverExposureMode: "network-accessible",
        updateChannel: "nightly",
        updateChannelConfiguredByUser: true,
      });
    }),
  );

  it.effect("does not write when every patched value is already current", () =>
    Effect.gen(function* () {
      const contents = `{ "customFrontend": { "server": "https://a.test", "publicKey": "k" } }`;
      const { stateDir, raw } = yield* makeStateDir(contents);
      const result = yield* patchDesktopSettingsFile(stateDir, {
        tailscaleServePort: 443,
      });
      assert.isFalse(result.changed);
      assert.deepStrictEqual(result.appliedLive, []);
      assert.deepStrictEqual(result.restartRequired, []);
      assert.strictEqual(yield* raw, contents);
    }),
  );
});
