import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { UserNotificationId } from "@t3tools/contracts/baseSchemas";
import type { UserNotification } from "@t3tools/contracts/userNotification";
import { expect, it } from "vite-plus/test";

import { pendingThreadMessageJump } from "../threadMessageJump.ts";
import {
  buildUserNotificationRows,
  countUnreadUserNotifications,
  requestUserNotificationJump,
} from "./userNotifications.ts";

const make = (id: string, createdAt: string, readAt?: string): UserNotification => ({
  id: UserNotificationId.make(id),
  title: id,
  threadId: ThreadId.make(`thread-${id}`),
  projectId: ProjectId.make("project"),
  createdAt,
  ...(readAt === undefined ? {} : { readAt }),
});

const pro = EnvironmentId.make("pro");
const mini = EnvironmentId.make("mini");

it("merges machines newest first and hides older read rows until history is open", () => {
  const lists = [
    {
      environmentId: pro,
      notifications: [
        make("a", "2026-12-31T10:00:00.000Z"),
        make("r1", "2026-12-31T09:00:00.000Z", "2026-12-31T09:30:00.000Z"),
        make("r2", "2026-12-31T08:00:00.000Z", "2026-12-31T09:30:00.000Z"),
      ],
    },
    {
      environmentId: mini,
      notifications: [
        make("b", "2026-12-31T11:00:00.000Z"),
        make("r3", "2026-12-31T07:00:00.000Z", "2026-12-31T09:30:00.000Z"),
        make("r4", "2026-12-31T06:00:00.000Z", "2026-12-31T09:30:00.000Z"),
      ],
    },
  ];
  const shown = buildUserNotificationRows(lists, { includeRead: false });
  expect(shown.map((row) => row.notification.id)).toEqual(["b", "a", "r1", "r2", "r3"]);
  expect(countUnreadUserNotifications(shown)).toBe(2);
  expect(buildUserNotificationRows(lists, { includeRead: true })).toHaveLength(6);
});

it("opens the row's thread at the message sent with the notification", () => {
  const [row] = buildUserNotificationRows(
    [{ environmentId: mini, notifications: [make("n", "2026-12-31T11:00:00.000Z")] }],
    { includeRead: false },
  );
  const threadKey = requestUserNotificationJump(row!);
  expect(pendingThreadMessageJump(threadKey)).toBe("n");
});
