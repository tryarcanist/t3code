import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  requestUserNotificationJump,
  type UserNotificationRow,
} from "@t3tools/client-runtime/state/userNotifications";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells, warmThread } from "../../state/threads.ts";

const markReadCommand = serverEnvironment.markUserNotificationsRead;

function markRead({ environmentId, notification, unread }: UserNotificationRow) {
  if (!unread || !appAtomRegistry.get(markReadCommand.permissionAtom(environmentId))) return;
  void runAtomCommand(appAtomRegistry, markReadCommand, {
    environmentId,
    input: { ids: [notification.id] },
  });
}

/** Opens a notification's thread at the message sent with it, and marks the notification read. */
export function useOpenNotification() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  return (row: UserNotificationRow, projectName: string) => {
    const threadRef = {
      environmentId: row.environmentId,
      threadId: row.notification.threadId,
    };
    requestUserNotificationJump(row);
    const release = warmThread(threadRef);
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      ...threadRef,
      title: appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef))?.title ?? "",
      subtitle: projectName,
    });
    // The thread screen's readers hold the subscription by then.
    setTimeout(release, 1000);
    markRead(row);
  };
}
