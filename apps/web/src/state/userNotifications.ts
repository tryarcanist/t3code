import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  parseProjectRefCollectionKey,
  projectRefCollectionKey,
} from "@t3tools/client-runtime/state/entities";
import {
  buildUserNotificationRows,
  requestUserNotificationJump,
  resolveProjectFolderStatusLine,
  type ProjectFolderStatusLine,
  type UserNotificationRow,
} from "@t3tools/client-runtime/state/userNotifications";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { UserNotification } from "@t3tools/contracts/userNotification";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import { revealThreadPopout } from "../threadPopoutStore";
import { readThreadShell } from "./entities";
import { environmentSummaries } from "./presentation";
import { serverEnvironment } from "./server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "./session";
import { environmentThreadShells } from "./threads";
import { useAtomCommand } from "./use-atom-command";

const NO_NOTIFICATIONS: ReadonlyArray<UserNotification> = [];

const userNotificationListsAtom = Atom.make((get) =>
  get(environmentSummaries.connectedEnvironmentIdsAtom).map((environmentId) => ({
    environmentId,
    notifications:
      AsyncResult.getOrElse(
        get(serverEnvironment.userNotificationsLive({ environmentId, input: {} })),
        () => null,
      )?.notifications ?? NO_NOTIFICATIONS,
  })),
).pipe(Atom.withLabel("web-user-notification-lists"));

/** The notifications of every connected machine. One on an older server fails, so it has none. */
export function useUserNotificationLists() {
  return useAtomValue(userNotificationListsAtom);
}

/** Marks a notification read and opens its thread at the message sent with it. */
export function useOpenUserNotification(onOpenThread: (threadRef: ScopedThreadRef) => unknown) {
  const markRead = useAtomCommand(serverEnvironment.markUserNotificationsRead);
  return (row: UserNotificationRow) => {
    const { environmentId, notification } = row;
    requestUserNotificationJump(row);
    if (row.unread && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      void markRead({ environmentId, input: { ids: [notification.id] } });
    }
    const threadRef = scopeThreadRef(environmentId, notification.threadId);
    if (revealThreadPopout(threadRef)) return;
    onOpenThread(resolveThreadOpenRoute(threadRef, readThreadShell(threadRef), false));
  };
}

// Sorted once for every folder.
const userNotificationRowsAtom = Atom.make((get) =>
  buildUserNotificationRows(get(userNotificationListsAtom), { includeRead: false }),
).pipe(Atom.withLabel("web-user-notification-rows"));

const projectFolderStatusLineAtom = Atom.family((key: string) => {
  const memberProjectRefs = parseProjectRefCollectionKey(key);
  return Atom.make((get) =>
    resolveProjectFolderStatusLine({
      memberProjectRefs,
      rows: get(userNotificationRowsAtom),
      threads: get(environmentThreadShells.threadShellsForProjectRefsAtom(memberProjectRefs)),
    }),
  ).pipe(
    // A new list or a streaming thread renders only the folders whose line changed.
    Atom.withEquality<ProjectFolderStatusLine | null>(Equal.equals),
    Atom.withLabel(`web-project-folder-status-line:${key}`),
  );
});

export function useProjectFolderStatusLine(memberProjectRefs: ReadonlyArray<ScopedProjectRef>) {
  return useAtomValue(projectFolderStatusLineAtom(projectRefCollectionKey(memberProjectRefs)));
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
