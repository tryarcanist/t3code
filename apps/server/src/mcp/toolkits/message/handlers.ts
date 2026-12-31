import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as UserNotifications from "../../../userNotifications.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { MessageToolkit } from "./tools.ts";

const SHOWN = "Shown to the user. Don't repeat it.";

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (input.notify === undefined) return { sentMessage: input.message, message: SHOWN };
      const { caller } = yield* loadCaller();
      if (caller === undefined) return { sentMessage: input.message, message: SHOWN };
      const notifications = yield* UserNotifications.UserNotificationService;
      const notification = yield* notifications
        .add({
          title: input.notify,
          threadId: caller.id,
          projectId: caller.projectId,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return {
        sentMessage: input.message,
        message: `${SHOWN} Listed in their Notifications.`,
        notificationId: notification.id,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
