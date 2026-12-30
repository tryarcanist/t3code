import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveNextNeedsAttentionThreadKey,
  threadNeedsAttention,
} from "@t3tools/client-runtime/state/thread-status";
import {
  createThreadJumpHints,
  threadJumpHintLabels,
} from "@t3tools/client-runtime/thread-jump-hints";
import { THREAD_JUMP_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import { useSyncExternalStore } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import type { PendingNewTask } from "../../state/pending-new-tasks-model";
import type { ThreadListRowItem } from "../threads/threadList";
import {
  useHardwareKeyboardCommand,
  type HardwareKeyboardCommand,
} from "./hardwareKeyboardCommands";

type ThreadShortcutListItem = ThreadListRowItem | { readonly type: "list-show-more" };
type ThreadJumpListItem = Extract<ThreadShortcutListItem, { type: "list-thread" | "list-pending" }>;

export const threadJumpHints = createThreadJumpHints();

export function threadJumpIndex(command: HardwareKeyboardCommand) {
  return THREAD_JUMP_KEYBINDING_COMMANDS.findIndex((candidate) => candidate === command);
}

function threadJumpItems(items: ReadonlyArray<ThreadShortcutListItem>) {
  return items.filter(
    (item): item is ThreadJumpListItem =>
      item.type === "list-thread" || item.type === "list-pending",
  );
}

export function threadJumpTarget(
  items: ReadonlyArray<ThreadShortcutListItem>,
  command: HardwareKeyboardCommand,
) {
  const index = threadJumpIndex(command);
  if (index < 0) return null;
  const jumpItems = threadJumpItems(items);
  const key = threadJumpHints.order(jumpItems.map((item) => item.key))[index];
  return jumpItems.find((item) => item.key === key) ?? null;
}

function threadJumpItemThreadKey(item: ThreadJumpListItem) {
  return item.type === "list-thread"
    ? scopedThreadKey(item.item.thread.environmentId, item.item.thread.id)
    : item.key;
}

/** The next listed thread after `currentThreadKey` (a scoped thread key) that needs attention. */
export function threadNeedsAttentionTarget(
  items: ReadonlyArray<ThreadShortcutListItem>,
  currentThreadKey: string | null,
) {
  const itemByThreadKey = new Map(
    threadJumpItems(items).map((item) => [threadJumpItemThreadKey(item), item] as const),
  );
  const key = resolveNextNeedsAttentionThreadKey({
    orderedKeys: [...itemByThreadKey.keys()],
    currentKey: currentThreadKey,
    needsAttention: (candidate) => {
      const item = itemByThreadKey.get(candidate);
      return item?.type === "list-thread" && threadNeedsAttention(item.item.thread);
    },
  });
  const target = key === null ? undefined : itemByThreadKey.get(key);
  return target?.type === "list-thread" ? target : null;
}

/**
 * Opens the row a thread jump shortcut names, or the next one needing attention, and returns each
 * row's hint by key while the jump modifier is held, or null.
 */
export function useThreadJumpShortcuts(
  items: ReadonlyArray<ThreadShortcutListItem>,
  listVisible: boolean,
  onSelectThread: (thread: EnvironmentThreadShell) => void,
  onSelectPendingTask: (pendingTask: PendingNewTask) => void,
  currentThreadKey: string | null = null,
): ReadonlyMap<string, string> | null {
  const jumpToThread = (command: HardwareKeyboardCommand) => {
    const target = threadJumpTarget(items, command);
    if (!target) return false;
    if (target.type === "list-thread") onSelectThread(target.item.thread);
    else onSelectPendingTask(target.pendingTask);
    return true;
  };
  useHardwareKeyboardCommand(THREAD_JUMP_KEYBINDING_COMMANDS, jumpToThread);
  useHardwareKeyboardCommand("thread.nextNeedsAttention", () => {
    const target = threadNeedsAttentionTarget(items, currentThreadKey);
    if (!target) return false;
    onSelectThread(target.item.thread);
    return true;
  });
  const hintsVisible = useSyncExternalStore(
    threadJumpHints.subscribe,
    threadJumpHints.getSnapshot,
    threadJumpHints.getSnapshot,
  );
  // A thread can cover the active list and still accept jumps. Only a visible list sets the badges.
  if (!listVisible || !hintsVisible) return null;
  return threadJumpHintLabels(
    threadJumpHints.order(threadJumpItems(items).map((item) => item.key)),
    process.env.EXPO_OS === "ios" ? "ios" : "android",
  );
}
