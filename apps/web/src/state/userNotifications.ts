import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { UserNotification } from "@t3tools/contracts/userNotification";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useConnectedEnvironmentIds } from "./environments";
import { serverEnvironment } from "./server";
import { useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

const NO_NOTIFICATIONS: ReadonlyArray<UserNotification> = [];

const userNotificationsListAtom = environmentAtomList("web-user-notifications", (environmentId) =>
  serverEnvironment.userNotificationsLive({ environmentId, input: {} }),
);

/** The notifications of every connected machine. One on an older server fails, so it has none. */
export function useUserNotificationLists() {
  const environmentIds = useConnectedEnvironmentIds();
  const results = useAtomValue(userNotificationsListAtom(environmentIdsKey(environmentIds)));
  return environmentIds.map((environmentId, index) => ({
    environmentId,
    notifications:
      AsyncResult.getOrElse(results[index]!, () => null)?.notifications ?? NO_NOTIFICATIONS,
  }));
}

/** Null when nothing is unread on a machine this client may change. */
export function useMarkAllUserNotificationsRead(
  lists: ReturnType<typeof useUserNotificationLists>,
): (() => void) | null {
  const permitted = useEnvironmentsWithScope(lists, AuthOrchestrationOperateScope);
  const markRead = useAtomCommand(serverEnvironment.markUserNotificationsRead);
  const unread = lists.filter(
    ({ environmentId, notifications }) =>
      permitted.has(environmentId) &&
      notifications.some((notification) => notification.readAt === undefined),
  );
  if (unread.length === 0) return null;
  return () => {
    for (const { environmentId } of unread) void markRead({ environmentId, input: {} });
  };
}
