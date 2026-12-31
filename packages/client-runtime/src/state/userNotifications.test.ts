import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { UserNotificationId } from "@t3tools/contracts/baseSchemas";
import type { UserNotification } from "@t3tools/contracts/userNotification";
import { expect, it } from "vite-plus/test";

import { pendingThreadMessageJump } from "../threadMessageJump.ts";
import {
  buildUserNotificationRows,
  countUnreadUserNotifications,
  requestUserNotificationJump,
  resolveProjectFolderStatusLine,
} from "./userNotifications.ts";

const make = (id: string, createdAt: string, readAt?: string): UserNotification => ({
  id: UserNotificationId.make(id),
  title: id,
  threadId: ThreadId.make(`thread-${id}`),
  projectId: ProjectId.make("project"),
  createdAt,
  ...(readAt === undefined ? {} : { readAt }),
});

const listedLineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make("root"),
};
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

it("a project folder shows its newest unread notification, else its working thread count", () => {
  const rows = buildUserNotificationRows(
    [
      {
        environmentId: mini,
        notifications: [
          make("old", "2026-12-31T09:00:00.000Z"),
          make("new", "2026-12-31T11:00:00.000Z"),
          make("read", "2026-12-31T12:00:00.000Z", "2026-12-31T12:30:00.000Z"),
        ],
      },
    ],
    { includeRead: true },
  );
  const working = {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingSubagentRequest: null,
    remoteWorking: true,
    latestRun: null,
    runtime: null,
    interactionMode: "default",
    archivedAt: null,
    lineage: listedLineage,
  } as const;
  const idle = { ...working, remoteWorking: false };
  const here = [{ environmentId: mini, projectId: "project" }];
  expect(
    resolveProjectFolderStatusLine({ memberProjectRefs: here, rows, threads: [working] }),
  ).toMatchObject({ type: "notification", row: { notification: { id: "new" } } });
  // The same project id on another machine is another project.
  const elsewhere = [{ environmentId: pro, projectId: "project" }];
  expect(
    resolveProjectFolderStatusLine({
      memberProjectRefs: elsewhere,
      rows,
      threads: [working, working, idle],
    }),
  ).toEqual({ type: "working", count: 2 });
  expect(
    resolveProjectFolderStatusLine({ memberProjectRefs: elsewhere, rows, threads: [idle] }),
  ).toBeNull();
  // A subagent or an archived thread is not a thread the user counts.
  expect(
    resolveProjectFolderStatusLine({
      memberProjectRefs: elsewhere,
      rows,
      threads: [
        working,
        { ...working, lineage: { ...listedLineage, relationshipToParent: "subagent" as const } },
        { ...working, archivedAt: "2026-12-31T00:00:00.000Z" },
      ],
    }),
  ).toEqual({ type: "working", count: 1 });
});
