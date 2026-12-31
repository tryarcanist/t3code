import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  buildUserNotificationRows,
  countUnreadUserNotifications,
  requestUserNotificationJump,
  type UserNotificationRow,
} from "@t3tools/client-runtime/state/userNotifications";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UserNotification } from "@t3tools/contracts/userNotification";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import {
  type ListDataSourceConfig,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";
import { useMemo, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells, warmThread } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { SIDEBAR_EDGE_INSET } from "../home/ThreadListParts.tsx";
import { themeRowStyles } from "../home/ThreadListRow.tsx";

type EnvironmentNotifications = {
  readonly environmentId: EnvironmentId;
  readonly notifications: ReadonlyArray<UserNotification>;
  readonly canMarkRead: boolean;
};

const markReadCommand = serverEnvironment.markUserNotificationsRead;

/**
 * The machines whose agents have notified. Like the thread rows, a machine that is reconnecting
 * keeps the list it last sent. One whose server has no notifications has nothing here.
 */
const userNotificationListsAtom = Atom.make((get) =>
  [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].flatMap((environmentId) => {
    const result = get(serverEnvironment.userNotificationsLive({ environmentId, input: {} }));
    const notifications = AsyncResult.getOrElse(result, () => null)?.notifications ?? [];
    if (notifications.length === 0) return [];
    const canMarkRead = get(markReadCommand.permissionAtom(environmentId));
    return [{ environmentId, notifications, canMarkRead }];
  }),
).pipe(
  Atom.withEquality<ReadonlyArray<EnvironmentNotifications>>(
    (left, right) =>
      left.length === right.length &&
      left.every(
        (list, index) =>
          list.environmentId === right[index]!.environmentId &&
          list.notifications === right[index]!.notifications &&
          list.canMarkRead === right[index]!.canMarkRead,
      ),
  ),
  Atom.withLabel("nitro:user-notification-lists"),
);

function toggleExpanded() {
  void savePreferences({
    threadListNotificationsExpanded: !readPreferences().threadListNotificationsExpanded,
  });
}

/** The machines "Mark all read" changes. */
const markableIds = (lists: ReadonlyArray<EnvironmentNotifications>) =>
  lists
    .filter(
      ({ canMarkRead, notifications }) =>
        canMarkRead && notifications.some(({ readAt }) => readAt === undefined),
    )
    .map(({ environmentId }) => environmentId);

function markRead({ environmentId, notification, unread }: UserNotificationRow) {
  if (!unread || !appAtomRegistry.get(markReadCommand.permissionAtom(environmentId))) return;
  void runAtomCommand(appAtomRegistry, markReadCommand, {
    environmentId,
    input: { ids: [notification.id] },
  });
}

async function markAllRead() {
  // A retained cell can hold an older press handler, so this reads the lists as they are now.
  const outcomes = await Promise.all(
    markableIds(appAtomRegistry.get(userNotificationListsAtom)).map((environmentId) =>
      runAtomCommand(appAtomRegistry, markReadCommand, { environmentId, input: {} }),
    ),
  );
  for (const outcome of outcomes) {
    if (outcome._tag !== "Failure" || isAtomCommandInterrupted(outcome)) continue;
    alert(mNow(msg("Could not mark notifications read")), atomCommandFailureMessage(outcome, mNow));
    return;
  }
}

/** The section's cells in the thread list. */
export type NotificationRows = {
  notificationsHeader: {
    readonly unreadCount: number;
    readonly expanded: boolean;
    /** Whether older read rows show; null while there are none to show or hide. */
    readonly showsHistory: boolean | null;
    readonly canMarkAllRead: boolean;
    readonly endsSection: boolean;
    readonly sidebarPane: boolean;
    readonly onToggleHistory: () => void;
  };
  notification: {
    readonly row: UserNotificationRow;
    readonly projectName: string;
    readonly endsSection: boolean;
    readonly sidebarPane: boolean;
  };
};

const NO_ITEMS: ReadonlyArray<ListItem<NotificationRows>> = [];

/** The Notifications section above the threads; empty for a user whose agents never notify. */
export function useNotificationItems(input: {
  readonly searching: boolean;
  readonly projectNameByKey: ReadonlyMap<string, string>;
  /** Names a project the list's environment filter leaves out of `projectNameByKey`. */
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly sidebarPane: boolean;
}): ReadonlyArray<ListItem<NotificationRows>> {
  const { searching, projectNameByKey, projectByKey, sidebarPane } = input;
  const lists = useAtomValue(userNotificationListsAtom);
  const expanded = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.threadListNotificationsExpanded,
  );
  const [includeRead, setIncludeRead] = useState(false);
  return useMemo(() => {
    const rows = buildUserNotificationRows(lists, { includeRead });
    if (searching || rows.length === 0) return NO_ITEMS;
    const total = lists.reduce((count, list) => count + list.notifications.length, 0);
    const header: ListItem<NotificationRows> = {
      type: "notificationsHeader",
      key: "notifications-header",
      data: {
        unreadCount: countUnreadUserNotifications(rows),
        expanded,
        showsHistory: expanded && (includeRead || total > rows.length) ? includeRead : null,
        canMarkAllRead: markableIds(lists).length > 0,
        endsSection: !expanded,
        sidebarPane,
        onToggleHistory: () => setIncludeRead((current) => !current),
      },
    };
    if (!expanded) return [header];
    return [
      header,
      ...rows.map((row, index): ListItem<NotificationRows> => {
        const projectKey = `${row.environmentId}:${row.notification.projectId}`;
        return {
          type: "notification",
          key: `notification:${row.key}`,
          data: {
            row,
            projectName:
              projectNameByKey.get(projectKey) ?? projectByKey.get(projectKey)?.title ?? "",
            endsSection: index === rows.length - 1,
            sidebarPane,
          },
        };
      }),
    ];
  }, [lists, includeRead, searching, expanded, projectNameByKey, projectByKey, sidebarPane]);
}

/** Threads follow without a header of their own, so a line ends the section. */
function SectionDivider(props: { readonly sidebarPane: boolean }) {
  const theme = useTheme();
  const inset = props.sidebarPane ? SIDEBAR_EDGE_INSET : 20;
  return (
    <View
      layout={{ height: 1, marginTop: 4, marginBottom: 4, marginLeft: inset, marginRight: inset }}
      style={{ background: props.sidebarPane ? theme.drawerBorder : theme.border }}
    />
  );
}

const HEADER_MIN_HEIGHT = 40;
const HEADER_BUTTON_LAYOUT = {
  width: 32,
  height: HEADER_MIN_HEIGHT,
  alignItems: "center",
  justifyContent: "center",
} as const;
const HEADER_CHEVRON_LAYOUT = { ...HEADER_BUTTON_LAYOUT, width: 28 } as const;
// Pierre, which draws Android's icons, has no table entry for the SF symbol.
const HISTORY_ICON = Platform.OS === "android" ? "clock" : "clock.arrow.circlepath";

function NotificationsHeader(props: NotificationRows["notificationsHeader"]) {
  const theme = useTheme();
  const m = useMessages();
  const { expanded, showsHistory, sidebarPane } = props;
  const color = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const title = m(msg("Notifications"));
  return (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
          paddingRight: sidebarPane ? 10 : 12,
        }}
      >
        <Pressable
          onPress={toggleExpanded}
          layout={{
            flex: 1,
            minHeight: HEADER_MIN_HEIGHT,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Text
            fontSize={13}
            fontWeight="medium"
            color={color}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={{ flexShrink: 1 }}
          >
            {title}
          </Text>
          {props.unreadCount > 0 ? (
            <Text fontSize={13} color={color}>
              {String(props.unreadCount)}
            </Text>
          ) : null}
        </Pressable>
        {props.canMarkAllRead ? (
          <Pressable
            onPress={() => void markAllRead()}
            accessibilityTitle={m(msg("Mark all read"))}
            layout={HEADER_BUTTON_LAYOUT}
          >
            <Icon name="checkmark.circle" size={14} color={color} />
          </Pressable>
        ) : null}
        {showsHistory === null ? null : (
          <Pressable
            onPress={props.onToggleHistory}
            accessibilityTitle={
              showsHistory ? m(msg("Hide older notifications")) : m(msg("Show older notifications"))
            }
            layout={HEADER_BUTTON_LAYOUT}
          >
            <Icon
              name={HISTORY_ICON}
              size={14}
              color={
                showsHistory ? (sidebarPane ? theme.drawerForeground : theme.foreground) : color
              }
            />
          </Pressable>
        )}
        <Pressable
          onPress={toggleExpanded}
          accessibilityTitle={expanded ? m(msg`Close ${{ title }}`) : m(msg`Open ${{ title }}`)}
          layout={HEADER_CHEVRON_LAYOUT}
        >
          <Icon name={expanded ? "chevron.down" : "chevron.right"} size={12} color={color} />
        </Pressable>
      </View>
      {props.endsSection ? <SectionDivider sidebarPane={sidebarPane} /> : null}
    </View>
  );
}

function NotificationListRow(props: NotificationRows["notification"]) {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { row, projectName, sidebarPane } = props;
  const { environmentId, notification, unread } = row;
  const rowStyles = themeRowStyles(theme);
  const tone = sidebarPane ? rowStyles.sidebarTone : rowStyles.screenTone;
  const open = () => {
    const threadRef = { environmentId, threadId: notification.threadId };
    requestUserNotificationJump(row);
    const release = warmThread(threadRef);
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      ...threadRef,
      title: appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef))?.title ?? "",
      subtitle: projectName,
    });
    // The thread screen's readers hold the subscription by then.
    setTimeout(release, 1000);
    markRead(row);
  };
  return (
    <View>
      <Pressable
        onPress={open}
        layout={{
          minHeight: 44,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingTop: 8,
          paddingBottom: 8,
          paddingLeft: sidebarPane ? 10.5 : 20,
          paddingRight: sidebarPane ? 10.5 : 20,
          ...(sidebarPane ? { marginLeft: 8, marginRight: 8 } : {}),
        }}
        style={sidebarPane ? rowStyles.sidebarBg : rowStyles.screenBg}
      >
        <View layout={{ flex: 1 }}>
          <Text
            fontSize={16}
            lineHeight={23}
            fontWeight={unread ? "semibold" : "regular"}
            color={unread ? tone.foreground : tone.muted}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {notification.title}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center" }}>
            {projectName === "" ? null : (
              <Text
                fontSize={13}
                lineHeight={17}
                color={tone.tertiary}
                numberOfLines={1}
                ellipsizeMode="tail"
                layout={{ flexShrink: 1 }}
              >
                {projectName}
              </Text>
            )}
            {projectName === "" ? null : (
              <Text fontSize={13} lineHeight={17} color={tone.tertiary}>
                {" · "}
              </Text>
            )}
            <RelativeTimeText
              timestamp={notification.createdAt}
              fontSize={13}
              lineHeight={17}
              color={tone.tertiary}
              numberOfLines={1}
            />
          </View>
        </View>
        {unread ? (
          <View
            layout={{ width: 6, height: 6 }}
            style={{ background: theme.online, cornerRadius: 3 }}
          />
        ) : null}
      </Pressable>
      {props.endsSection ? <SectionDivider sidebarPane={sidebarPane} /> : null}
    </View>
  );
}

export const notificationRenderers: ListRenderers<NotificationRows> = {
  notificationsHeader: ({ item }) => <NotificationsHeader {...item.data} />,
  notification: ({ item }) => <NotificationListRow {...item.data} />,
};

export const notificationRowContent: NonNullable<
  ListDataSourceConfig<NotificationRows>["isContentEqualByType"]
> = {
  notificationsHeader: (left, right) =>
    left.data.unreadCount === right.data.unreadCount &&
    left.data.expanded === right.data.expanded &&
    left.data.showsHistory === right.data.showsHistory &&
    left.data.canMarkAllRead === right.data.canMarkAllRead &&
    left.data.endsSection === right.data.endsSection &&
    left.data.sidebarPane === right.data.sidebarPane,
  // A key names one notification, and only its being read changes.
  notification: (left, right) =>
    left.data.row.unread === right.data.row.unread &&
    left.data.projectName === right.data.projectName &&
    left.data.endsSection === right.data.endsSection &&
    left.data.sidebarPane === right.data.sidebarPane,
};
