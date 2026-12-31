import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { UserNotification } from "@t3tools/contracts/userNotification";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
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
