import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  buildUserNotificationRows,
  resolveProjectFolderStatusLine,
  type ProjectFolderStatusLine,
} from "@t3tools/client-runtime/state/userNotifications";
import { useMemo, useState } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import { userNotificationListsAtom } from "../../state/user-notifications";
import type { HomeProjectScope } from "../home/homeThreadList";

type StatusLines = ReadonlyMap<string, ProjectFolderStatusLine>;

function sameStatusLines(left: StatusLines, right: StatusLines): boolean {
  if (left.size !== right.size) return false;
  for (const [key, line] of right) {
    const other = left.get(key);
    const same =
      line.type === "notification"
        ? other?.type === "notification" &&
          other.row.key === line.row.key &&
          other.row.notification === line.row.notification
        : other?.type === "working" && other.count === line.count;
    if (!same) return false;
  }
  return true;
}

/**
 * The status line of each project folder that has one, by folder key. The map reaches the thread
 * list's `extraData`, which re-renders every row on a new identity, so it stays the same while
 * no line changed.
 */
export function useProjectFolderStatusLines(
  scopeByKey: ReadonlyMap<string, HomeProjectScope>,
  threads: ReadonlyArray<EnvironmentThreadShell>,
): StatusLines {
  const lists = useAtomValue(userNotificationListsAtom);
  const next = useMemo((): StatusLines => {
    const lines = new Map<string, ProjectFolderStatusLine>();
    if (scopeByKey.size === 0) return lines;
    const rows = buildUserNotificationRows(lists, { includeRead: false });
    const threadsByProject = new Map<string, EnvironmentThreadShell[]>();
    for (const thread of threads) {
      if (thread.archivedAt !== null) continue;
      const key = scopedProjectKey(thread.environmentId, thread.projectId);
      const projectThreads = threadsByProject.get(key);
      if (projectThreads) projectThreads.push(thread);
      else threadsByProject.set(key, [thread]);
    }
    for (const [folderKey, scope] of scopeByKey) {
      const line = resolveProjectFolderStatusLine({
        memberProjectRefs: scope.projectRefs,
        rows,
        threads: scope.projectRefs.flatMap(
          (ref) => threadsByProject.get(scopedProjectKey(ref.environmentId, ref.projectId)) ?? [],
        ),
      });
      if (line !== null) lines.set(folderKey, line);
    }
    return lines;
  }, [lists, scopeByKey, threads]);
  const [shown, setShown] = useState(next);
  if (shown === next || sameStatusLines(shown, next)) return shown;
  setShown(next);
  return next;
}
