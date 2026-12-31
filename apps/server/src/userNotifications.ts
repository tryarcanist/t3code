import {
  UserNotificationId,
  type ProjectId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  UserNotification,
  UserNotificationError,
  type UserNotificationListResult,
  type UserNotificationMarkReadInput,
  type UserNotificationMarkReadResult,
} from "@t3tools/contracts/userNotification";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** Read rows a client still lists under the unread ones. */
const READ_HISTORY_LIMIT = 50;
/**
 * Stops a looping agent from filling the table. Rows of deleted threads go first (reads hide
 * them, and they return if the thread is imported again), then read rows, oldest first.
 */
const MAX_STORED = 1_000;

export class UserNotificationService extends Context.Service<
  UserNotificationService,
  {
    readonly list: () => Effect.Effect<UserNotificationListResult, UserNotificationError>;
    readonly subscribeList: () => Stream.Stream<UserNotificationListResult, UserNotificationError>;
    readonly add: (input: {
      readonly title: string;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
    }) => Effect.Effect<UserNotification, UserNotificationError>;
    readonly markRead: (
      input: UserNotificationMarkReadInput,
    ) => Effect.Effect<UserNotificationMarkReadResult, UserNotificationError>;
  }
>()("t3/userNotifications/UserNotificationService") {}

const Row = Schema.Struct({
  id: UserNotificationId,
  title: Schema.String,
  threadId: Schema.String,
  projectId: Schema.String,
  itemId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  readAt: Schema.NullOr(Schema.String),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));

const toNotification = (row: typeof Row.Type): UserNotification => ({
  id: row.id,
  title: row.title,
  threadId: row.threadId as ThreadId,
  projectId: row.projectId as ProjectId,
  ...(row.itemId === null ? {} : { itemId: row.itemId as TurnItemId }),
  createdAt: row.createdAt,
  ...(row.readAt === null ? {} : { readAt: row.readAt }),
});

const fail = (message: string, cause?: unknown) => new UserNotificationError({ message, cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  // Fork-only table, so it is created here and not by a numbered migration: upstream keeps
  // adding migrations, and a fork migration would take a number upstream uses next.
  yield* sql`
    CREATE TABLE IF NOT EXISTS user_notifications (
      notification_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      item_id TEXT,
      created_at TEXT NOT NULL,
      read_at TEXT
    )
  `.pipe(Effect.orDie);
  yield* sql`
    CREATE INDEX IF NOT EXISTS user_notifications_unread
    ON user_notifications (read_at, created_at)
  `.pipe(Effect.orDie);
  // Every change re-emits the whole list, so slow subscribers need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const columns = sql`notification_id AS "id", title, thread_id AS "threadId",
    project_id AS "projectId", item_id AS "itemId", created_at AS "createdAt", read_at AS "readAt"`;
  // A row for a deleted thread would open nothing, so reads leave it out.
  const threadExists = sql`NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads thread
    WHERE thread.thread_id = user_notifications.thread_id AND thread.deleted_at IS NOT NULL
  )`;

  const scope = yield* Scope.Scope;

  // The tool call that made a row is stored only after the tool returns, so the row learns its
  // thread item afterwards. Clients open the thread at that item. The result carries the row's
  // id, which is how the call is found. Old rows that never matched are left alone.
  const linkItems = Effect.fn("UserNotificationService.linkItems")(function* () {
    const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 1 }));
    const linked = yield* sql`
      UPDATE user_notifications
      SET item_id = (
        SELECT item.turn_item_id FROM orchestration_v2_projection_turn_items item
        WHERE item.thread_id = user_notifications.thread_id
          AND item.type = 'dynamic_tool'
          AND instr(item.payload_json, user_notifications.notification_id) > 0
        LIMIT 1
      )
      WHERE item_id IS NULL AND created_at > ${since}
      RETURNING item_id AS "itemId"
    `.pipe(Effect.orElseSucceed(() => []));
    // Whichever pass makes the link tells subscribers; a pass that links nothing stays silent.
    if (linked.some((row) => row.itemId !== null)) yield* notifyChanged;
  });
  const linkItemsSoon = Effect.forEach(
    [1, 4, 25] as const,
    (seconds) => Effect.sleep(Duration.seconds(seconds)).pipe(Effect.andThen(linkItems())),
    { discard: true },
  );

  const list = Effect.fn("UserNotificationService.list")(function* () {
    yield* linkItems();
    const rows = yield* sql`
      SELECT * FROM (
        SELECT ${columns} FROM user_notifications WHERE read_at IS NULL AND ${threadExists}
        UNION ALL
        SELECT * FROM (
          SELECT ${columns} FROM user_notifications WHERE read_at IS NOT NULL AND ${threadExists}
          ORDER BY created_at DESC LIMIT ${READ_HISTORY_LIMIT}
        )
      )
      ORDER BY "createdAt" DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("Could not read notifications.", cause)),
    );
    const decoded = yield* decodeRows(rows).pipe(
      Effect.mapError((cause) => fail("Stored notifications are unreadable.", cause)),
    );
    return { notifications: decoded.map(toNotification) };
  });

  const subscribeList: UserNotificationService["Service"]["subscribeList"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
        );
      }),
    );

  const add: UserNotificationService["Service"]["add"] = Effect.fn("UserNotificationService.add")(
    function* ({ title, threadId, projectId }) {
      const id = UserNotificationId.make(`notification:${yield* random.uuidV4()}`);
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO user_notifications
                (notification_id, title, thread_id, project_id, created_at, read_at)
              VALUES (${id}, ${title}, ${threadId}, ${projectId}, ${createdAt}, NULL)
            `;
            yield* sql`
              DELETE FROM user_notifications WHERE notification_id IN (
                SELECT notification_id FROM user_notifications
                ORDER BY ${threadExists} DESC, read_at IS NULL DESC, created_at DESC
                LIMIT -1 OFFSET ${MAX_STORED}
              )
            `;
          }),
        )
        .pipe(
          Effect.mapError((cause) => fail("Could not save the notification.", cause)),
          Effect.tap(() => notifyChanged),
          Effect.uninterruptible,
        );
      yield* Effect.forkIn(linkItemsSoon, scope);
      return { id, title, threadId, projectId, createdAt };
    },
  );

  const markRead: UserNotificationService["Service"]["markRead"] = Effect.fn(
    "UserNotificationService.markRead",
  )(function* ({ ids }) {
    if (ids !== undefined && ids.length === 0) return { marked: 0 };
    const readAt = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* (
      ids === undefined
        ? sql`UPDATE user_notifications SET read_at = ${readAt}
              WHERE read_at IS NULL AND ${threadExists} RETURNING notification_id`
        : sql`UPDATE user_notifications SET read_at = ${readAt}
              WHERE read_at IS NULL AND ${sql.in("notification_id", ids)}
              RETURNING notification_id`
    ).pipe(
      Effect.mapError((cause) => fail("Could not mark notifications read.", cause)),
      Effect.uninterruptible,
    );
    // Mark all also re-sends the list: a client may still show a row whose thread was deleted
    // since its last read, and that row is skipped above.
    if (rows.length > 0 || ids === undefined) yield* notifyChanged;
    return { marked: rows.length };
  });

  return UserNotificationService.of({ list, subscribeList, add, markRead });
});

export const layer = Layer.effect(UserNotificationService, make);
