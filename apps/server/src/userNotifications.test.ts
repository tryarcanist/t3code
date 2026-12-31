import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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
    }),
  );
});
