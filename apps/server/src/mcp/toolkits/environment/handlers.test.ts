import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { resolveDefaultDesktopSettings } from "@t3tools/shared/desktopSettingsFile";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import packageJson from "../../../../package.json" with { type: "json" };
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import { SECRET_REDACTED } from "../../../settingsSecrets.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
    /** Runs on the real settings service: the test one does not enforce locks. */
    readonly managedPolicy?: ManagedPolicyDocument;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerServices =
    overrides.managedPolicy === undefined
      ? layerSecrets
      : Settings.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest(overrides.managedPolicy)),
          Layer.provideMerge(layerSecrets),
        );
  const layerSignIn = Layer.merge(
    layerServices,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerServices),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: {
            threadId,
            providerSessionId: "provider:preferences",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

const readServerSettings = Effect.fnUntraced(function* (input: {
  readonly projectId?: ProjectId;
  readonly key?: string;
}) {
  const toolkit = yield* EnvironmentToolkit;
  const result = yield* toolkit
    .handle("t3_server_settings_read", input)
    .pipe(Stream.unwrap, Stream.runCollect);
  return result.at(-1)?.result;
});

const updateServerSettings = Effect.fnUntraced(function* (input: {
  readonly projectId?: ProjectId;
  readonly patch?: Readonly<Record<string, Schema.Json>>;
  readonly unsetKeys?: ReadonlyArray<string>;
}) {
  const toolkit = yield* EnvironmentToolkit;
  const result = yield* toolkit
    .handle("t3_server_settings_update", input)
    .pipe(Stream.unwrap, Stream.runCollect);
  return result.at(-1)?.result;
});

it.effect("t3_server_settings_read returns every setting or one key", () =>
  Effect.gen(function* () {
    expect(yield* readServerSettings({})).toMatchObject({
      defaultAutoPull: true,
      projectSettingsOverrides: {},
    });
    expect(yield* readServerSettings({ key: "defaultAutoPull" })).toEqual({
      defaultAutoPull: true,
    });
    expect(yield* readServerSettings({ key: "defaultAutoPul" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("defaultAutoPul"),
    });
  }).pipe(Effect.provide(layerEnvironment({ settings: { defaultAutoPull: true } }))),
);

it.effect("t3_server_settings_update saves settings and refuses what it cannot apply", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const usageModelFilter = { exclude: [{ provider: "codex", model: "gpt-5" }] };
    expect(
      yield* updateServerSettings({ patch: { defaultAutoPull: true, usageModelFilter } }),
    ).toMatchObject({ defaultAutoPull: true, usageModelFilter });
    const saved = yield* settings.getSettings;
    expect(saved).toMatchObject({ defaultAutoPull: true, usageModelFilter });

    for (const input of [
      { patch: { defaultAutoPull: false, defaultAutoPul: false } },
      { patch: { defaultAutoPull: "no" } },
      { patch: { defaultAutoPull: false }, unsetKeys: ["defaultAutoPull"] },
      {},
    ]) {
      expect(yield* updateServerSettings(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(yield* settings.getSettings).toEqual(saved);
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("server settings tools read, set and unset one project's overrides", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    expect(
      yield* updateServerSettings({
        projectId,
        patch: { defaultAutoPull: true, defaultThreadEnvMode: "worktree" },
      }),
    ).toEqual({ defaultAutoPull: true, defaultThreadEnvMode: "worktree" });
    expect(yield* updateServerSettings({ projectId, unsetKeys: ["defaultAutoPull"] })).toEqual({
      defaultThreadEnvMode: "worktree",
    });
    expect(yield* readServerSettings({ projectId })).toEqual({ defaultThreadEnvMode: "worktree" });
    // Inherited reads as absent; `null` is an override of its own.
    const key = "sidebarAutoSettleAfterDays";
    expect(yield* readServerSettings({ projectId, key })).toEqual({});
    yield* updateServerSettings({ projectId, patch: { [key]: null } });
    expect(yield* readServerSettings({ projectId, key })).toEqual({ [key]: null });
    yield* updateServerSettings({ projectId, unsetKeys: [key] });

    const missing = ProjectId.make("project:missing");
    const refused = [
      yield* updateServerSettings({ projectId, patch: { environmentName: "Mine" } }),
      yield* updateServerSettings({ projectId, unsetKeys: ["environmentName"] }),
      yield* updateServerSettings({ projectId }),
      yield* updateServerSettings({ projectId: missing, patch: { defaultAutoPull: true } }),
      yield* updateServerSettings({
        patch: { projectSettingsOverrides: { [missing]: { defaultAutoPull: true } } },
      }),
      yield* updateServerSettings({ patch: { projectAutoPullOverrides: { [missing]: true } } }),
      yield* updateServerSettings({
        patch: {
          setProjectMcpServer: { projectId: missing, name: "docs", server: { enabled: false } },
        },
      }),
      yield* readServerSettings({ projectId, key: "environmentName" }),
      yield* readServerSettings({ projectId: missing }),
    ];
    for (const result of refused) expect(result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).projectSettingsOverrides).toEqual({
      [projectId]: { defaultThreadEnvMode: "worktree" },
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("t3_server_settings_update refuses keys with their own guarded path", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const before = yield* settings.getSettings;
    const patches: Readonly<Record<string, Schema.Json>> = {
      rememberCodexMcpToolApproval: {
        projectId,
        instanceId: "codex",
        server: "t3-code",
        tool: "t3_server_settings_update",
      },
      telemetryTier: "off",
    };
    for (const [key, value] of Object.entries(patches)) {
      expect(yield* updateServerSettings({ patch: { [key]: value } })).toMatchObject({
        code: "invalid_request",
        message: `"${key}" is not a changeable server setting.`,
      });
    }
    expect(yield* settings.getSettings).toEqual(before);
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("a mistyped provider override key keeps the project's saved switch", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const providerInstances = { codex: { enabled: false } };
    yield* updateServerSettings({ projectId, patch: { providerInstances } });
    expect(
      yield* updateServerSettings({
        projectId,
        patch: { providerInstances: { codex: { enabld: true } } },
      }),
    ).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("enabld"),
    });
    expect((yield* settings.getSettings).projectSettingsOverrides[projectId]).toEqual({
      providerInstances,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("server settings tools never show a saved secret", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const updated = yield* updateServerSettings({
      patch: { cloudSpeechCredentials: { openai: "sk-plaintext" } },
    });
    const read = yield* readServerSettings({ key: "cloudSpeechCredentials" });
    for (const result of [updated, read]) {
      expect(result).toMatchObject({ cloudSpeechCredentials: { openai: SECRET_REDACTED } });
      expect(JSON.stringify(result)).not.toContain("sk-plaintext");
    }
    expect((yield* settings.getSettings).cloudSpeechCredentials.openai).toBe("sk-plaintext");
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("t3_server_settings_update refuses a setting a managed policy locks", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    expect(
      yield* updateServerSettings({
        patch: { enableAgentDeviceAccess: true, defaultAutoPull: true },
      }),
    ).toMatchObject({
      code: "invalid_request",
      message: "enableAgentDeviceAccess is managed by Example Corp and cannot be changed.",
    });
    expect(yield* settings.getSettings).toMatchObject({
      enableAgentDeviceAccess: false,
      defaultAutoPull: false,
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        managedPolicy: {
          schemaVersion: 1,
          organization: "Example Corp",
          settings: { enableAgentDeviceAccess: { value: false, locked: true } },
        },
      }),
    ),
  ),
);

it.effect("t3_server_settings_update says why a secret provider was refused", () =>
  Effect.gen(function* () {
    expect(
      yield* updateServerSettings({
        patch: { secretProviders: { vault: { kind: "unsupported", label: "Vault", config: {} } } },
      }),
    ).toMatchObject({
      code: "invalid_request",
      message: "Unsupported secret provider kind: unsupported.",
    });
  }).pipe(
    // A policy that locks nothing still selects the real settings service, which checks kinds.
    Effect.provide(
      layerEnvironment({ managedPolicy: { schemaVersion: 1, organization: "Example Corp" } }),
    ),
  ),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

it.effect("t3_desktop_settings_update saves keys and says which need a restart", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const read = toolkit.handle("t3_desktop_settings_read", {}).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((result) => result.at(-1)?.result),
    );
    const update = (patch: { readonly [key: string]: string | number | boolean | null }) =>
      toolkit.handle("t3_desktop_settings_update", { patch }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((result) => result.at(-1)?.result),
      );
    const defaults = resolveDefaultDesktopSettings(packageJson.version);
    expect(yield* read).toEqual(defaults);

    const nightly = {
      ...defaults,
      updateChannel: "nightly",
      updateChannelConfiguredByUser: true,
    };
    expect(yield* update({ updateChannel: "nightly" })).toEqual({
      settings: nightly,
      appliedLive: ["updateChannel"],
      restartRequired: [],
    });
    const exposed = { ...nightly, serverExposureMode: "network-accessible" };
    expect(yield* update({ serverExposureMode: "network-accessible" })).toEqual({
      settings: exposed,
      appliedLive: [],
      restartRequired: ["serverExposureMode"],
    });
    expect(yield* read).toEqual(exposed);
  }).pipe(Effect.provide(layerEnvironment())),
);

it.effect("t3_desktop_settings_update rejects read-only and unknown keys", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    for (const patch of [{ mainWindowBounds: null }, { notASetting: true }]) {
      const result = yield* toolkit
        .handle("t3_desktop_settings_update", { patch })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    }
  }).pipe(Effect.provide(layerEnvironment())),
);
