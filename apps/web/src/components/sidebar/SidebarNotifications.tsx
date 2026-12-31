import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  buildUserNotificationRows,
  countUnreadUserNotifications,
  requestUserNotificationJump,
  type UserNotificationRow,
} from "@t3tools/client-runtime/state/userNotifications";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { part, plural, useGT } from "gt-react";
import { CheckCheckIcon, HistoryIcon } from "lucide-react";
import { memo, useState } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { useEnvironmentMachine } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useMarkAllUserNotificationsRead,
  useUserNotificationLists,
} from "../../state/userNotifications";
import { revealThreadPopout } from "../../threadPopoutStore";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarGroup } from "../ui/sidebar";
import { RelativeTimeLabel } from "./SidebarThreadRow";

const NOTIFICATIONS_EXPANDED_KEY = "t3code:sidebar:notifications-expanded";

/**
 * Messages agents listed for the user, from every connected machine. It subscribes to them
 * itself, so a new one does not render the thread list above it.
 */
export const SidebarNotifications = memo(function SidebarNotifications({
  projectDisplayNameByKey,
  environmentLabelById,
  onOpenThread,
}: {
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<string, string>;
  onOpenThread: (threadRef: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const lists = useUserNotificationLists();
  const markAllRead = useMarkAllUserNotificationsRead(lists);
  const markRead = useAtomCommand(serverEnvironment.markUserNotificationsRead);
  const [expanded, setExpanded] = useLocalStorage(NOTIFICATIONS_EXPANDED_KEY, true, Schema.Boolean);
  const [includeRead, setIncludeRead] = useState(false);
  const rows = buildUserNotificationRows(lists, { includeRead });
  if (rows.length === 0) return null;

  const unreadCount = countUnreadUserNotifications(rows);
  const historyLabel = includeRead ? gt`Hide older notifications` : gt`Show older notifications`;
  const openRow = (row: UserNotificationRow) => {
    const { environmentId, notification } = row;
    requestUserNotificationJump(row);
    if (row.unread && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      void markRead({ environmentId, input: { ids: [notification.id] } });
    }
    const threadRef = scopeThreadRef(environmentId, notification.threadId);
    if (revealThreadPopout(threadRef)) return;
    onOpenThread(resolveThreadOpenRoute(threadRef, readThreadShell(threadRef), false));
  };

  return (
    <SidebarGroup
      className="shrink-0"
      role="group"
      aria-label={gt({ context: "sidebar section" })`Notifications`}
      data-testid="sidebar-notifications"
    >
      <div className="relative mx-0.5 h-8">
        <CollapsibleSectionHeader
          expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          // Room for the buttons below, which cannot sit inside this one.
          accessory={<span aria-hidden className="w-11 shrink-0" />}
        >
          {gt({ context: "sidebar section" })`Notifications`}
          {unreadCount > 0 ? (
            <>
              <span aria-hidden className="ms-1.5 text-sidebar-foreground tabular-nums">
                {unreadCount}
              </span>
              <span className="sr-only">
                {" "}
                {gt`${plural(
                  { count: unreadCount },
                  {
                    one: part`${{ count: unreadCount }} unread`,
                    other: part`${{ count: unreadCount }} unread`,
                  },
                )}`}
              </span>
            </>
          ) : null}
        </CollapsibleSectionHeader>
        <div className="absolute inset-y-0 right-7 flex items-center gap-0.5 text-sidebar-muted-foreground">
          {markAllRead ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={gt`Mark all read`}
                  onClick={markAllRead}
                />
              }
              label={gt`Mark all read`}
            >
              <CheckCheckIcon aria-hidden />
            </SharedTooltipTrigger>
          ) : null}
          {expanded ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={historyLabel}
                  data-pressed={includeRead ? "" : undefined}
                  onClick={() => setIncludeRead(!includeRead)}
                />
              }
              label={historyLabel}
            >
              <HistoryIcon aria-hidden />
            </SharedTooltipTrigger>
          ) : null}
        </div>
      </div>
      {expanded ? (
        <ScrollArea
          hideScrollbars
          scrollFade
          scrollFadePadding={false}
          viewportTabIndex={-1}
          className="h-auto max-h-[min(14rem,30dvh)]"
        >
          <ul className="flex flex-col gap-px">
            {rows.map((row) => (
              <NotificationRow
                key={row.key}
                row={row}
                projectName={
                  projectDisplayNameByKey.get(
                    `${row.environmentId}:${row.notification.projectId}`,
                  ) ?? null
                }
                environmentLabel={
                  lists.length > 1 ? (environmentLabelById.get(row.environmentId) ?? null) : null
                }
                onOpen={() => openRow(row)}
              />
            ))}
          </ul>
        </ScrollArea>
      ) : null}
    </SidebarGroup>
  );
});

function NotificationRow({
  row: { environmentId, notification, unread },
  projectName,
  environmentLabel,
  onOpen,
}: {
  row: UserNotificationRow;
  projectName: string | null;
  environmentLabel: string | null;
  onOpen: () => void;
}) {
  const gt = useGT();
  const machine = useEnvironmentMachine(environmentId);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full cursor-pointer gap-2 rounded-md px-2.5 py-1.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className={cn("mt-1.75 size-1.5 shrink-0 rounded-full", unread && "bg-success")}>
          {unread ? (
            <span className="sr-only">
              {gt({ context: "sidebar notification status, read before its title" })`Unread:`}
            </span>
          ) : null}
        </span>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate text-sm",
              unread ? "font-medium text-sidebar-foreground" : "text-sidebar-foreground/75",
            )}
            dir={textDirection(notification.title) ?? "auto"}
          >
            {notification.title}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-secondary-label">
            {projectName === null ? null : (
              <>
                <span className="min-w-0 truncate" dir={textDirection(projectName)}>
                  {projectName}
                </span>
                <span aria-hidden>·</span>
              </>
            )}
            <span className="shrink-0 tabular-nums">
              <RelativeTimeLabel timestamp={notification.createdAt} />
            </span>
            {environmentLabel === null ? null : (
              <>
                <span aria-hidden>·</span>
                <EnvironmentMachineIcon
                  kind={machine}
                  aria-hidden
                  className="size-3 shrink-0 text-icon-muted"
                />
                <span className="min-w-0 truncate" dir={textDirection(environmentLabel)}>
                  {environmentLabel}
                </span>
              </>
            )}
          </span>
        </span>
      </button>
    </li>
  );
}
