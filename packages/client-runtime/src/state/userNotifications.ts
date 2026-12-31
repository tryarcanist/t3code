import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2AppThreadLineage,
} from "@t3tools/contracts/orchestrationV2";
import type { UserNotification } from "@t3tools/contracts/userNotification";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { requestThreadMessageJump } from "../threadMessageJump.ts";

/** One Notifications row: a notification and the machine whose agent sent it. */
export interface UserNotificationRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly notification: UserNotification;
  readonly unread: boolean;
}

/** Read rows the list shows under the unread ones until the user opens the history. */
export const USER_NOTIFICATION_RECENT_READ_LIMIT = 3;

/**
 * The rows of every connected machine as one list, newest first. Without `includeRead` it is
 * what the list shows by default: every unread row, plus the few most recently read.
 */
export function buildUserNotificationRows(
  lists: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly notifications: ReadonlyArray<UserNotification>;
  }>,
  options: { readonly includeRead: boolean },
): ReadonlyArray<UserNotificationRow> {
  const rows = lists.flatMap(({ environmentId, notifications }) =>
    notifications.map((notification): UserNotificationRow => ({
      key: `${environmentId}:${notification.id}`,
      environmentId,
      notification,
      unread: notification.readAt === undefined,
    })),
  );
  rows.sort((left, right) =>
    left.notification.createdAt < right.notification.createdAt
      ? 1
      : left.notification.createdAt > right.notification.createdAt
        ? -1
        : left.key.localeCompare(right.key),
  );
  if (options.includeRead) return rows;
  let read = 0;
  return rows.filter((row) => row.unread || ++read <= USER_NOTIFICATION_RECENT_READ_LIMIT);
}

export function countUnreadUserNotifications(rows: ReadonlyArray<UserNotificationRow>): number {
  return rows.reduce((count, row) => count + (row.unread ? 1 : 0), 0);
}

/**
 * Asks the row's thread to open at the message the agent sent with it. Call it, then navigate
 * to the thread and mark the row read. Returns the thread key to navigate to.
 */
export function requestUserNotificationJump(row: UserNotificationRow): string {
  const threadKey = scopedThreadKey(scopeThreadRef(row.environmentId, row.notification.threadId));
  // The item id lets the thread load straight to the message. Until the server knows it, the
  // timeline finds a loaded sent message by its notification id.
  requestThreadMessageJump(
    threadKey,
    (row.notification.itemId ?? row.notification.id) as string as MessageId,
  );
  return threadKey;
}

/** The one line a project folder shows under its name in the group-by-project sidebar. */
export type ProjectFolderStatusLine =
  | { readonly type: "notification"; readonly row: UserNotificationRow }
  | { readonly type: "working"; readonly count: number };

/**
 * What a project most needs the user to know: the newest thing an agent there asked or told
 * them and they have not opened, else how many of its threads are working. `rows` are newest
 * first, as `buildUserNotificationRows` returns them; `threads` are all the folder's threads.
 */
export function resolveProjectFolderStatusLine(input: {
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: string;
  }>;
  readonly rows: ReadonlyArray<UserNotificationRow>;
  readonly threads: ReadonlyArray<
    Parameters<typeof isThreadWorking>[0] & {
      readonly archivedAt: unknown;
      readonly lineage: OrchestrationV2AppThreadLineage;
    }
  >;
}): ProjectFolderStatusLine | null {
  const row = input.rows.find(
    (candidate) =>
      candidate.unread &&
      input.memberProjectRefs.some(
        (ref) =>
          ref.environmentId === candidate.environmentId &&
          ref.projectId === candidate.notification.projectId,
      ),
  );
  if (row !== undefined) return { type: "notification", row };
  let count = 0;
  // Subagents and side chats arrive as threads too, but the user counts only listed ones.
  for (const thread of input.threads)
    if (
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      isThreadWorking(thread)
    )
      count++;
  return count === 0 ? null : { type: "working", count };
}
