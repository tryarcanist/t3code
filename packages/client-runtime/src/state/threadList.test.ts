import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it, vi } from "vite-plus/test";

import { createThreadJumpHints, threadJumpHintLabels } from "../threadJumpHints.ts";
import type { EnvironmentThreadShell, ThreadRunSummary, ThreadRuntimeSummary } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";
import {
  resolveNextNeedsAttentionThreadKey,
  threadNeedsAttention,
  type ThreadNeedsAttentionInput,
} from "./threadStatus.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});

describe("thread jump hints", () => {
  const keys = Array.from({ length: 21 }, (_, index) => `thread-${index}`);
  const oneToNine = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  const zeroToNine = [0, ...oneToNine];

  it("labels nineteen rows with each platform's shortcuts", () => {
    expect([...threadJumpHintLabels(keys, "ios")]).toEqual(
      [...oneToNine.map((n) => `⌘${n}`), ...zeroToNine.map((n) => `⌥⌘${n}`)].map((label, index) => [
        keys[index],
        label,
      ]),
    );
    expect([...threadJumpHintLabels(keys, "android").values()]).toEqual([
      ...oneToNine.map((n) => `Ctrl+${n}`),
      ...zeroToNine.map((n) => `Ctrl+Alt+${n}`),
    ]);
  });

  it("freezes the first nineteen rows while the hints show", () => {
    vi.useFakeTimers();
    try {
      const hints = createThreadJumpHints(200);
      const unsubscribe = hints.subscribe(() => {});
      hints.setModifierHeld(true);
      vi.advanceTimersByTime(250);
      expect(hints.getSnapshot()).toBe(true);
      expect(hints.order(keys)).toEqual(keys.slice(0, 19));
      expect(hints.order(keys.toReversed())).toEqual(keys.slice(0, 19));
      hints.setModifierHeld(false);
      expect(hints.order(keys)).toEqual(keys);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("threadNeedsAttention", () => {
  const before = "2026-04-10T09:00:00.000Z";
  const ended = "2026-04-10T10:00:00.000Z";
  const after = "2026-04-10T11:00:00.000Z";
  const run = (status: ThreadRunSummary["status"]): ThreadRunSummary => ({
    runId: RunId.make("run-a"),
    status,
    requestedAt: before,
    startedAt: before,
    completedAt: status === "running" ? null : ended,
    assistantMessageId: null,
  });
  const runtime = (status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary => ({
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: ended,
  });
  const idle: ThreadNeedsAttentionInput = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    runtime: null,
    latestRun: null,
    lastVisitedAt: after,
  };
  const plan = { interactionMode: "plan", hasActionableProposedPlan: true } as const;
  const failed = { latestRun: run("failed"), runtime: runtime("failed") };

  it.each<[string, Partial<ThreadNeedsAttentionInput>, boolean]>([
    ["pending approval", { hasPendingApprovals: true }, true],
    ["pending guest request", { pendingGuestMessageCount: 1 }, true],
    [
      "pending user input on a running thread",
      { hasPendingUserInput: true, latestRun: run("running"), runtime: runtime("running") },
      true,
    ],
    ["unseen completion", { latestRun: run("completed"), lastVisitedAt: before }, true],
    ["seen completion", { latestRun: run("completed") }, false],
    ["unseen failure", { ...failed, lastVisitedAt: before }, true],
    ["seen failure", failed, false],
    ["ready plan already read", { ...plan, latestRun: run("completed") }, true],
    ["plan with no latest run", { ...plan, latestRun: null }, false],
    ["plan with queued run", { ...plan, latestRun: run("queued") }, false],
    [
      "plan while running",
      { ...plan, latestRun: run("running"), runtime: runtime("running") },
      false,
    ],
    [
      "unseen permission denial",
      {
        latestRun: run("completed"),
        lastVisitedAt: null,
        source: { latestRunPermissionDenied: true, pendingRuntimeRequest: null },
      },
      true,
    ],
    ["working", { latestRun: run("running"), runtime: runtime("running") }, false],
    ["idle", {}, false],
  ])("%s", (_name, overrides, expected) => {
    expect(threadNeedsAttention({ ...idle, ...overrides })).toBe(expected);
  });
});

describe("resolveNextNeedsAttentionThreadKey", () => {
  it.each<[string, string | null, string[], string | null]>([
    ["walks forward in order", "b", ["a", "c", "d"], "c"],
    ["wraps around", "c", ["a", "b"], "a"],
    ["skips the current key", "b", ["b", "d"], "d"],
    ["stays put when only the current key waits", "b", ["b"], null],
    ["stays put when nothing waits", "b", [], null],
    ["starts at the top without a current key", null, ["a", "c"], "a"],
    ["starts at the top when the current key is not listed", "gone", ["a", "c"], "a"],
  ])("%s", (_name, currentKey, waiting, expected) => {
    expect(
      resolveNextNeedsAttentionThreadKey({
        orderedKeys: ["a", "b", "c", "d"],
        currentKey,
        needsAttention: (key) => waiting.includes(key),
      }),
    ).toBe(expected);
  });
});
