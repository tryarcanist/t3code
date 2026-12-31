import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  buildUserNotificationRows,
  countUnreadUserNotifications,
  requestUserNotificationJump,
  type UserNotificationRow,
} from "@t3tools/client-runtime/state/userNotifications";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { userNotificationListsAtom } from "../../state/user-notifications";
import type { OpenThread } from "../home/HostPressurePill";

/** Messages agents listed for the user, above the thread list's own sections. */
export function NotificationsSection(props: {
  readonly pane: "screen" | "sidebar";
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly onOpenThread: OpenThread;
}) {
  const gt = useGT();
  const m = useMessages();
  const lists = useAtomValue(userNotificationListsAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const markRead = useAtomCommand(serverEnvironment.markUserNotificationsRead);
  const [showHistory, setShowHistory] = useState(false);
  const allRows = buildUserNotificationRows(lists, { includeRead: true });
  const recentRows = buildUserNotificationRows(lists, { includeRead: false });
  const rows = showHistory ? allRows : recentRows;
  // Until preferences load it is unknown whether the user collapsed the section.
  if (!AsyncResult.isSuccess(preferences) || (rows.length === 0 && !showHistory)) return null;

  const expanded = preferences.value.threadListNotificationsExpanded !== false;
  const unread = countUnreadUserNotifications(rows);
  const markable = lists.filter(
    (list) => list.canMarkRead && list.notifications.some(({ readAt }) => readAt === undefined),
  );
  const sidebarPane = props.pane === "sidebar";
  const mutedText = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const mutedTint = sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  const toggleExpanded = () =>
    // Transforms read optimistic state so same-frame presses toggle twice.
    void savePreferences({
      transform: (current) => ({
        threadListNotificationsExpanded: current.threadListNotificationsExpanded === false,
      }),
    });
  const markAllRead = async () => {
    const results = await Promise.all(
      markable.map(({ environmentId }) => markRead({ environmentId, input: {} })),
    );
    const failed = results.find(
      (result) => result._tag === "Failure" && !isAtomCommandInterrupted(result),
    );
    if (failed?._tag === "Failure") {
      Dialog.alert(gt`Could not mark notifications read`, atomCommandFailureMessage(failed, m));
    }
  };
  const openRow = (row: UserNotificationRow) => {
    const { environmentId, notification } = row;
    if (row.unread && markable.some((list) => list.environmentId === environmentId)) {
      void markRead({ environmentId, input: { ids: [notification.id] } });
    }
    requestUserNotificationJump(row);
    props.onOpenThread({ environmentId, threadId: notification.threadId });
  };

  return (
    <View className="mb-1">
      <View className={cn("flex-row items-center", sidebarPane ? "pl-3 pr-1" : "pl-5 pr-3")}>
        <Pressable
          accessibilityHint={
            expanded ? gt`Collapses the notifications.` : gt`Expands the notifications.`
          }
          accessibilityLabel={
            unread > 0
              ? gt`${plural(
                  { count: unread },
                  {
                    one: part`${{ count: unread }} unread notification`,
                    other: part`${{ count: unread }} unread notifications`,
                  },
                )}`
              : gt`Notifications`
          }
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="min-h-10 min-w-0 flex-1 flex-row items-center gap-2 pr-2"
          onPress={toggleExpanded}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <Text className={cn("shrink text-xs font-t3-medium", mutedText)} numberOfLines={1}>
            {gt`Notifications`}
          </Text>
          {unread > 0 ? (
            <Text className={cn("shrink-0 text-xs tabular-nums", mutedText)}>{unread}</Text>
          ) : null}
        </Pressable>
        {markable.length > 0 ? (
          <HeaderButton
            icon="checkmark.circle"
            label={gt`Mark all read`}
            tintColorClassName={mutedTint}
            onPress={() => void markAllRead()}
          />
        ) : null}
        {expanded && (showHistory || allRows.length > recentRows.length) ? (
          <HeaderButton
            icon="clock.arrow.circlepath"
            label={showHistory ? gt`Hide older notifications` : gt`Show older notifications`}
            tintColorClassName={
              showHistory
                ? sidebarPane
                  ? "accent-drawer-foreground"
                  : "accent-foreground"
                : mutedTint
            }
            onPress={() => setShowHistory(!showHistory)}
          />
        ) : null}
        <Pressable
          accessibilityElementsHidden
          importantForAccessibility="no"
          className="h-10 w-7 items-center justify-center"
          onPress={toggleExpanded}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView
            name="chevron.down"
            size={12}
            tintColorClassName={mutedTint}
            type="monochrome"
            style={{ transform: [{ rotate: expanded ? "0deg" : "-90deg" }] }}
          />
        </Pressable>
      </View>
      {expanded
        ? rows.map((row) => {
            const key = scopedProjectKey(row.environmentId, row.notification.projectId);
            return (
              <NotificationRow
                key={row.key}
                row={row}
                sidebarPane={sidebarPane}
                projectTitle={
                  props.projectDisplayNameByKey.get(key) ??
                  props.projectByKey.get(key)?.title ??
                  null
                }
                onPress={() => openRow(row)}
              />
            );
          })
        : null}
      <View className={cn("mt-1 h-px", sidebarPane ? "mx-3 bg-drawer-border" : "mx-5 bg-border")} />
    </View>
  );
}

function HeaderButton(props: {
  readonly icon: AppSymbolName;
  readonly label: string;
  readonly tintColorClassName: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      className="h-10 w-9 items-center justify-center"
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name={props.icon}
        size={14}
        tintColorClassName={props.tintColorClassName}
        type="monochrome"
      />
    </Pressable>
  );
}

function NotificationRow(props: {
  readonly row: UserNotificationRow;
  readonly projectTitle: string | null;
  readonly sidebarPane: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { sidebarPane } = props;
  const { notification, unread } = props.row;
  const detailClassName = cn(
    "text-xs",
    sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
  );
  return (
    <RowPressable
      accessibilityHint={gt`Opens the thread`}
      accessibilityRole="button"
      interactionClassName={sidebarPane ? "bg-thread-hover" : "bg-row-hover"}
      className={sidebarPane ? "rounded-[12px]" : undefined}
      onPress={props.onPress}
    >
      <View
        className={cn(
          "min-h-[44px] flex-row items-center gap-2.5 py-1.5 android:min-h-[48px]",
          sidebarPane ? "px-3" : "px-5",
        )}
      >
        <View className="min-w-0 flex-1">
          <Text
            className={cn(
              "text-base",
              unread && "font-t3-medium",
              sidebarPane
                ? unread
                  ? "text-drawer-foreground"
                  : "text-drawer-foreground-muted"
                : unread
                  ? "text-foreground"
                  : "text-foreground-muted",
            )}
            numberOfLines={1}
          >
            {notification.title}
          </Text>
          <View className="flex-row items-center">
            {props.projectTitle === null ? null : (
              <Text className={cn("min-w-0 shrink", detailClassName)} numberOfLines={1}>
                {props.projectTitle}
              </Text>
            )}
            <Text className={cn("shrink-0 tabular-nums", detailClassName)}>
              {props.projectTitle === null ? null : " · "}
              <RelativeTime timestamp={notification.createdAt} />
            </Text>
          </View>
        </View>
        {unread ? (
          <View
            accessibilityLabel={gt({ context: "notification state" })`Unread`}
            className="h-1.5 w-1.5 rounded-full bg-adaptive-emerald-600-400"
          />
        ) : null}
      </View>
    </RowPressable>
  );
}
