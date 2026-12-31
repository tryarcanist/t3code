import {
  requestUserNotificationJump,
  type UserNotificationRow,
} from "@t3tools/client-runtime/state/userNotifications";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { userNotificationListsAtom } from "../../state/user-notifications";
import type { OpenThread } from "../home/HostPressurePill";

/** What a tap on a notification does: marks it read and opens its thread at the message. */
export function useOpenUserNotification(onOpenThread: OpenThread) {
  const markRead = useAtomCommand(serverEnvironment.markUserNotificationsRead);
  return (row: UserNotificationRow) => {
    const { environmentId, notification } = row;
    // Read at the press: a recycled list row can hold a handler from an earlier render.
    const list = appAtomRegistry
      .get(userNotificationListsAtom)
      .find((candidate) => candidate.environmentId === environmentId);
    if (row.unread && list?.canMarkRead) {
      void markRead({ environmentId, input: { ids: [notification.id] } });
    }
    requestUserNotificationJump(row);
    onOpenThread({ environmentId, threadId: notification.threadId });
  };
}
