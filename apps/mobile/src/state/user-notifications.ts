import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";

/**
 * The Notifications of every machine the thread list shows. A machine that has not answered, or
 * whose server is too old to have them, lists none.
 */
export const userNotificationListsAtom = Atom.make((get) =>
  Array.from(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom)), (environmentId) => {
    const live = get(serverEnvironment.userNotificationsLive({ environmentId, input: {} }));
    return {
      environmentId,
      notifications: Option.getOrNull(AsyncResult.value(live))?.notifications ?? [],
      canMarkRead: get(serverEnvironment.markUserNotificationsRead.permissionAtom(environmentId)),
    };
  }),
).pipe(Atom.withLabel("mobile:user-notification-lists"));

/** Whether the Notifications section has rows, so a list with no threads still mounts for them. */
export const hasUserNotificationsAtom = Atom.map(userNotificationListsAtom, (lists) =>
  lists.some(({ notifications }) => notifications.length > 0),
).pipe(Atom.withLabel("mobile:has-user-notifications"));
