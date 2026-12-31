import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import * as Sqlite from "./persistence/Sqlite.ts";
import * as UserNotifications from "./userNotifications.ts";

const layer = UserNotifications.layer.pipe(
  Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layerSecureRandom)),
);

it.layer(layer)("UserNotificationService", (it) => {
  it.effect("lists a new notification live, then keeps it as read", () =>
    Effect.gen(function* () {
      const notifications = yield* UserNotifications.UserNotificationService;
      const subscribed = yield* Deferred.make<void>();
      const lists = yield* notifications.subscribeList().pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.map((result) => result.notifications),
        Stream.takeUntil((rows) => rows.some((row) => row.readAt !== undefined)),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);

      const threadId = ThreadId.make("thread-1");
      const projectId = ProjectId.make("project-1");
      const first = yield* notifications.add({ title: "Flight leaves late", threadId, projectId });
      const second = yield* notifications.add({ title: "Dashboard link", threadId, projectId });
      assert.deepStrictEqual(
        (yield* notifications.list()).notifications.map((row) => row.id).toSorted(),
        [first.id, second.id].toSorted(),
      );

      assert.deepStrictEqual(yield* notifications.markRead({ ids: [first.id] }), { marked: 1 });
      // Marking a read row again changes nothing.
      assert.deepStrictEqual(yield* notifications.markRead({ ids: [first.id] }), { marked: 0 });
      const seen = yield* Fiber.join(lists);
      const last = seen.at(-1) ?? [];
      assert.strictEqual(last.find((row) => row.id === first.id)?.readAt !== undefined, true);
      assert.strictEqual(last.find((row) => row.id === second.id)?.readAt, undefined);

      // Once the thread stores the tool call whose result names a row, the row points at it.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item-1', ${threadId}, 1, 'dynamic_tool', 'completed', '2026-12-31T00:00:00.000Z',
          ${JSON.stringify({ output: { sentMessage: "x", notificationId: second.id } })})
      `;
      const linked = (yield* notifications.list()).notifications;
      assert.strictEqual(linked.find((row) => row.id === second.id)?.itemId, "item-1");
      assert.strictEqual(linked.find((row) => row.id === first.id)?.itemId, undefined);

      assert.deepStrictEqual(yield* notifications.markRead({}), { marked: 1 });
      assert.strictEqual(
        (yield* notifications.list()).notifications.every((row) => row.readAt !== undefined),
        true,
      );

      // A deleted thread takes its notifications out of the list.
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, deleted_at, payload_json)
        VALUES (${threadId}, ${projectId}, 't', 'p', 'full-access', 'default',
          '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z', '2026-12-31T01:00:00.000Z', '{}')
      `;
      assert.deepStrictEqual((yield* notifications.list()).notifications, []);
    }),
  );

  it.effect("a link made by one reader reaches clients that are already subscribed", () =>
    Effect.gen(function* () {
      const notifications = yield* UserNotifications.UserNotificationService;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread-link");
      const added = yield* notifications.add({
        title: "Linked later",
        threadId,
        projectId: ProjectId.make("project-1"),
      });
      const subscribed = yield* Deferred.make<void>();
      const linked = yield* notifications.subscribeList().pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.filter((result) =>
          result.notifications.some((row) => row.id === added.id && row.itemId !== undefined),
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('item-link', ${threadId}, 1, 'dynamic_tool', 'completed',
          '2026-12-31T00:00:00.000Z',
          ${JSON.stringify({ output: { sentMessage: "x", notificationId: added.id } })})
      `;
      // Another client reads the list; its read makes the link and must tell the first client.
      yield* notifications.list();
      assert.strictEqual(Option.isSome(yield* Fiber.join(linked)), true);
    }),
  );

  it.effect("at the storage cap a new notification pushes out read rows, never unread ones", () =>
    Effect.gen(function* () {
      const notifications = yield* UserNotifications.UserNotificationService;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM user_notifications`;
      // The oldest row is unread; every newer row is read. The test clock starts in 1970, so the
      // stored rows are dated before it and the added row is the newest.
      yield* sql`
        INSERT INTO user_notifications
          (notification_id, title, thread_id, project_id, created_at, read_at)
        VALUES ('notification:unread-old', 'old', 'thread-cap', 'project-1',
          '1969-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 999)
        INSERT INTO user_notifications
          (notification_id, title, thread_id, project_id, created_at, read_at)
        SELECT 'notification:read-' || i, 'read', 'thread-cap', 'project-1',
          '1969-02-01T00:00:00.' || printf('%03d', i) || 'Z', '1969-03-01T00:00:00.000Z'
        FROM n
      `;
      yield* notifications.add({
        title: "new",
        threadId: ThreadId.make("thread-cap"),
        projectId: ProjectId.make("project-1"),
      });
      const [counts] = yield* sql<{ total: number; oldUnread: number }>`
        SELECT count(*) AS total,
          sum(notification_id = 'notification:unread-old') AS "oldUnread"
        FROM user_notifications
      `;
      assert.deepStrictEqual({ ...counts }, { total: 1000, oldUnread: 1 });

      // Hidden rows of a deleted thread give up their slots before any row the user can open.
      yield* sql`UPDATE user_notifications SET thread_id = 'thread-gone', read_at = NULL
        WHERE notification_id LIKE 'notification:read-9%'`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, deleted_at, payload_json)
        VALUES ('thread-gone', 'project-1', 't', 'p', 'full-access', 'default',
          '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z', '2026-12-31T01:00:00.000Z', '{}')
      `;
      const [before] = yield* sql<{ gone: number; live: number }>`
        SELECT sum(thread_id = 'thread-gone') AS gone, sum(thread_id <> 'thread-gone') AS live
        FROM user_notifications
      `;
      yield* notifications.add({
        title: "newer",
        threadId: ThreadId.make("thread-cap"),
        projectId: ProjectId.make("project-1"),
      });
      const [after] = yield* sql<{ gone: number; live: number }>`
        SELECT sum(thread_id = 'thread-gone') AS gone, sum(thread_id <> 'thread-gone') AS live
        FROM user_notifications
      `;
      // Mark all read leaves the hidden rows unread, so they are still unread if the thread returns.
      yield* notifications.markRead({});
      const [hidden] = yield* sql<{ unread: number }>`
        SELECT count(*) AS unread FROM user_notifications
        WHERE thread_id = 'thread-gone' AND read_at IS NULL
      `;
      assert.strictEqual(hidden?.unread, (before?.gone ?? 0) - 1);
      // A second mark all changes no row, yet subscribers still get the current list.
      const listening = yield* Deferred.make<void>();
      const resent = yield* notifications.subscribeList().pipe(
        Stream.tap(() => Deferred.succeed(listening, undefined)),
        Stream.take(2),
        Stream.runCount,
        Effect.forkChild,
      );
      yield* Deferred.await(listening);
      assert.deepStrictEqual(yield* notifications.markRead({}), { marked: 0 });
      assert.strictEqual(yield* Fiber.join(resent), 2);
      assert.deepStrictEqual(
        { ...after },
        { gone: (before?.gone ?? 0) - 1, live: (before?.live ?? 0) + 1 },
      );
    }),
  );
});
