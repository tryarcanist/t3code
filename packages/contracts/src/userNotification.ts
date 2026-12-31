import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
  UserNotificationId,
} from "./baseSchemas.ts";

// A line an agent put in the user's Notifications list by passing `notify` to `send_to_user`.
// The message itself stays in the thread; the row only points at it.

export const USER_NOTIFICATION_TITLE_MAX_LENGTH = 80;

export const UserNotificationTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(USER_NOTIFICATION_TITLE_MAX_LENGTH),
);

export const UserNotification = Schema.Struct({
  id: UserNotificationId,
  title: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  /** The `send_to_user` call in the thread. Absent until the server has stored that call. */
  itemId: Schema.optionalKey(TurnItemId),
  createdAt: IsoDateTime,
  /** Absent while unread. */
  readAt: Schema.optionalKey(IsoDateTime),
});
export type UserNotification = typeof UserNotification.Type;

export const UserNotificationListInput = Schema.Struct({});
export type UserNotificationListInput = typeof UserNotificationListInput.Type;

export const UserNotificationListResult = Schema.Struct({
  /** Newest first: every unread row, then the most recent read ones. */
  notifications: Schema.Array(UserNotification),
});
export type UserNotificationListResult = typeof UserNotificationListResult.Type;

export const UserNotificationMarkReadInput = Schema.Struct({
  /** Absent marks every unread notification read. */
  ids: Schema.optionalKey(Schema.Array(UserNotificationId).check(Schema.isMaxLength(500))),
});
export type UserNotificationMarkReadInput = typeof UserNotificationMarkReadInput.Type;

export const UserNotificationMarkReadResult = Schema.Struct({ marked: Schema.Number });
export type UserNotificationMarkReadResult = typeof UserNotificationMarkReadResult.Type;

export class UserNotificationError extends Schema.TaggedError<UserNotificationError>()(
  "UserNotificationError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
