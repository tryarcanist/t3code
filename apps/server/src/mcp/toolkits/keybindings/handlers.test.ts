import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../../../config.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as KeybindingsHandlers from "./handlers.ts";
import { KeybindingsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:keybindings");
const threadId = ThreadId.make("thread:keybindings");
const runId = RunId.make("run:keybindings");
const instanceId = ProviderInstanceId.make("codex");

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = {
      ...liveThreadShell(threadId),
      projectId: ProjectId.make("project:keybindings"),
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:keybindings"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:keybindings"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:keybindings:1"),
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

const layerKeybindingsTest = () => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-keybindings-",
    name: "mcp-keybindings",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSupport = Layer.mergeAll(seedState, Layer.fresh(Keybindings.layer)).pipe(
    Layer.provideMerge(layerBase),
  );
  return McpToolAccess.HandlersLayer.layer(KeybindingsHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.merge(
        layerSupport,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:keybindings",
          thread: {
            threadId,
            providerSessionId: "provider:keybindings",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
    ),
  );
};

type Tools = typeof KeybindingsToolkit.tools;

const read = Effect.fnUntraced(function* (input: Tool.Parameters<Tools["t3_keybindings_read"]>) {
  const toolkit = yield* KeybindingsToolkit;
  const results = yield* toolkit
    .handle("t3_keybindings_read", input)
    .pipe(Stream.unwrap, Stream.runCollect);
  return results.at(-1)?.result;
});

const update = Effect.fnUntraced(function* (
  input: Tool.Parameters<Tools["t3_keybindings_update"]>,
) {
  const toolkit = yield* KeybindingsToolkit;
  const results = yield* toolkit
    .handle("t3_keybindings_update", input)
    .pipe(Stream.unwrap, Stream.runCollect);
  return results.at(-1)?.result;
});

const sidebarDefault = {
  command: "sidebar.toggle",
  key: "mod+b",
  source: "default",
  conflicts: [],
} as const;

it.effect("t3_keybindings_read lists keybindings and filters them", () =>
  Effect.gen(function* () {
    const { keybindingsConfigPath: configPath } = yield* ServerConfig.ServerConfig;
    const all = yield* read({});
    expect(all).toMatchObject({ configPath, issues: [] });
    expect(all).toHaveProperty("keybindings.length", DEFAULT_KEYBINDINGS.length);

    expect(yield* read({ command: "sidebar.toggle" })).toEqual({
      configPath,
      keybindings: [sidebarDefault],
      issues: [],
    });
    expect(yield* read({ customOnly: true })).toEqual({ configPath, keybindings: [], issues: [] });

    yield* update({ action: "set", command: "sidebar.toggle", key: "mod+alt+shift+y" });
    expect(yield* read({ customOnly: true })).toEqual({
      configPath,
      keybindings: [
        { command: "sidebar.toggle", key: "mod+alt+shift+y", source: "custom", conflicts: [] },
      ],
      issues: [],
    });

    expect(yield* read({ command: "sidebar.nope" })).toMatchObject({
      code: "invalid_request",
      message: 'Invalid keybinding command: "sidebar.nope"',
    });
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update set reports conflicts and keeps the command's defaults", () =>
  Effect.gen(function* () {
    const conflicts = [{ command: "terminal.toggle", key: "mod+j" }];
    const result = yield* update({ action: "set", command: "sidebar.toggle", key: "mod+j" });
    expect(result).toMatchObject({
      action: "set",
      keybindings: [sidebarDefault, { command: "sidebar.toggle", key: "mod+j", source: "custom" }],
      issues: [],
    });
    expect(result).toHaveProperty("conflicts", expect.arrayContaining(conflicts));
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update set with replace swaps the rule", () =>
  Effect.gen(function* () {
    expect(
      yield* update({
        action: "set",
        command: "sidebar.toggle",
        key: "mod+alt+shift+y",
        when: "!terminalFocus",
        replace: { command: "sidebar.toggle", key: "mod+b" },
      }),
    ).toEqual({
      action: "set",
      keybindings: [
        {
          command: "sidebar.toggle",
          key: "mod+alt+shift+y",
          when: "!terminalFocus",
          source: "custom",
          conflicts: [],
        },
      ],
      conflicts: [],
      issues: [],
    });
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update refuses invalid input without writing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { keybindingsConfigPath } = yield* ServerConfig.ServerConfig;
    const valid = { action: "set", command: "sidebar.toggle", key: "mod+alt+shift+y" } as const;
    const refused = [
      { ...valid, key: "mod+a+b" },
      { ...valid, command: "sidebar.nope" },
      { ...valid, when: "terminalFocus &&" },
      { ...valid, replace: { command: "sidebar.toggle", key: "mod+a+b" } },
      { action: "set", command: "sidebar.toggle" },
      { action: "remove", key: "mod+b" },
      { action: "reset", command: "sidebar.nope" },
    ] as const;
    for (const input of refused) {
      expect(yield* update(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(yield* fs.exists(keybindingsConfigPath)).toBe(false);

    yield* fs.writeFileString(keybindingsConfigPath, "{ not an array");
    expect(yield* update(valid)).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("expected JSON array"),
    });
    expect(yield* fs.readFileString(keybindingsConfigPath)).toBe("{ not an array");
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update removes a rule and resets one command or all", () =>
  Effect.gen(function* () {
    const custom = { command: "sidebar.toggle", key: "mod+alt+shift+y" } as const;
    yield* update({ action: "set", ...custom });
    expect(yield* update({ action: "remove", ...custom })).toEqual({
      action: "remove",
      keybindings: [sidebarDefault],
      conflicts: [],
      issues: [],
    });

    yield* update({ action: "set", ...custom });
    yield* update({ action: "set", command: "diff.toggle", key: "mod+alt+shift+u" });
    expect(yield* update({ action: "reset", command: "sidebar.toggle" })).toEqual({
      action: "reset",
      keybindings: [sidebarDefault],
      conflicts: [],
      issues: [],
    });
    expect(yield* read({ customOnly: true })).toMatchObject({
      keybindings: [{ command: "diff.toggle", key: "mod+alt+shift+u" }],
    });

    const reset = yield* update({ action: "reset" });
    expect(reset).toMatchObject({ action: "reset", conflicts: [], issues: [] });
    expect(reset).toHaveProperty("keybindings.length", DEFAULT_KEYBINDINGS.length);
    expect(yield* read({ customOnly: true })).toMatchObject({ keybindings: [] });
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update refuses fields its action would ignore", () =>
  Effect.gen(function* () {
    const custom = { command: "sidebar.toggle", key: "mod+alt+shift+y" } as const;
    yield* update({ action: "set", ...custom });
    const before = yield* read({});
    const replace = { command: "sidebar.toggle", key: "mod+b" };
    const refused = [
      { action: "reset", key: "f8" },
      { action: "reset", when: "terminalFocus" },
      { action: "reset", replace },
      { action: "remove", command: "sidebar.toggle", key: "mod+b", replace },
    ] as const;
    for (const input of refused) {
      expect(yield* update(input)).toMatchObject({ code: "invalid_request" });
    }
    expect(yield* read({})).toEqual(before);
    expect(yield* read({ customOnly: true })).toMatchObject({ keybindings: [custom] });
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update remove unassigns a default and refuses an unknown shortcut", () =>
  Effect.gen(function* () {
    expect(
      yield* update({ action: "remove", command: "sidebar.toggle", key: "mod+b" }),
    ).toMatchObject({
      action: "remove",
      keybindings: [{ command: "sidebar.toggle", key: "mod+b", when: "false" }],
      issues: [],
    });
    const before = yield* read({});
    expect(
      yield* update({ action: "remove", command: "sidebar.toggle", key: "mod+alt+shift+y" }),
    ).toMatchObject({ code: "invalid_request" });
    expect(yield* read({})).toEqual(before);
  }).pipe(Effect.provide(layerKeybindingsTest())),
);

it.effect("t3_keybindings_update emits a live change for every mutation", () =>
  Effect.gen(function* () {
    const keybindings = yield* Keybindings.Keybindings;
    // `streamChanges` over the same hub, subscribed up front so no event is missed.
    const changes = yield* keybindings.subscribeChanges;
    const custom = { command: "sidebar.toggle", key: "mod+alt+shift+y" } as const;
    yield* update({ action: "set", ...custom });
    yield* update({ action: "remove", ...custom });
    yield* update({ action: "reset" });

    const events = yield* changes.pipe(Stream.take(3), Stream.runCollect);
    expect(
      events.map((event) =>
        Keybindings.formatKeybindingsList(event.keybindings, { command: "sidebar.toggle" }).map(
          ({ key }) => key,
        ),
      ),
    ).toEqual([["mod+b", "mod+alt+shift+y"], ["mod+b"], ["mod+b"]]);
  }).pipe(Effect.scoped, Effect.provide(layerKeybindingsTest())),
);
