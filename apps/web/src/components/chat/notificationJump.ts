import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
  subscribeThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import type { TimelineEntry } from "../../session-logic";
import type { AssistantCitationRequest } from "./AssistantCitationSource";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";

interface NotificationJumpInput {
  readonly entries: ReadonlyArray<TimelineEntry>;
  /** The thread's newest rows may still be on their way. */
  readonly loading: boolean;
  readonly history: MessagesTimelineHistoryControls | undefined;
  /** The quote link that is open. */
  readonly citationKey: string | null;
}

/**
 * What the timeline does next to show the message an agent sent with a notification. `sourceId` is
 * that message's thread item, or the notification itself until the server has linked the two.
 */
export function notificationJumpStep({
  sourceId,
  entries,
  loading,
  history,
  citationKey,
  citationKeyAtStart,
}: NotificationJumpInput & {
  readonly sourceId: string;
  /** The quote link that was open when the notification was clicked. */
  readonly citationKeyAtStart: string | null;
}) {
  if (citationKey !== null && citationKey !== citationKeyAtStart) {
    return { _tag: "replaced" } as const;
  }
  const entry = entries.find(
    (candidate) =>
      candidate.kind === "sent-message" &&
      (candidate.id === sourceId || candidate.notificationId === sourceId),
  );
  if (entry) return { _tag: "show", entryId: entry.id } as const;
  if (loading || entries.length === 0 || history?.loading) return { _tag: "wait" } as const;
  if (!history || (!history.hasMoreHistory && !history.gaps?.length)) {
    return { _tag: "missing" } as const;
  }
  return { _tag: "load", failed: history.error !== null } as const;
}

interface NotificationReveal {
  readonly threadKey: string;
  readonly request: AssistantCitationRequest;
  readonly count: number;
  /** The quote link that was open when the message was shown. */
  readonly citationKey: string | null;
  /** The pending jump became this reveal, and is about to be cleared. */
  readonly taken: boolean;
}

/**
 * The message a clicked notification asked this thread to open at, for the timeline to reveal
 * as it reveals a quoted response. Null until it is loaded, and once something else replaced it.
 */
export function useNotificationJump({
  threadRef,
  onMissing,
  ...input
}: NotificationJumpInput & {
  readonly threadRef: ScopedThreadRef | null;
  readonly onMissing: () => void;
}): AssistantCitationRequest | null {
  const { history, citationKey } = input;
  const threadKey = threadRef === null ? null : scopedThreadKey(threadRef);
  const sourceId = useSyncExternalStore(subscribeThreadMessageJump, () =>
    threadKey === null ? null : pendingThreadMessageJump(threadKey),
  );
  // Read when the jump starts: once the message loads, a quote opened meanwhile looks older than it.
  const jumpKey = sourceId === null ? null : `${threadKey}:${sourceId}`;
  const [start, setStart] = useState({ jumpKey, citationKey });
  if (start.jumpKey !== jumpKey) setStart({ jumpKey, citationKey });
  const citationKeyAtStart = start.jumpKey === jumpKey ? start.citationKey : citationKey;
  const step =
    sourceId === null ? null : notificationJumpStep({ ...input, sourceId, citationKeyAtStart });
  const [reveal, setReveal] = useState<NotificationReveal | null>(null);
  // Coming back to the thread must not jump again, and a quote clicked since takes over.
  const replaced =
    reveal !== null &&
    (reveal.threadKey !== threadKey ||
      (citationKey !== null && citationKey !== reveal.citationKey));
  if (replaced) {
    setReveal(null);
  } else if (step === null) {
    if (reveal?.taken) setReveal({ ...reveal, taken: false });
  } else if (step._tag === "show" && threadRef !== null && threadKey !== null && !reveal?.taken) {
    const count = (reveal?.count ?? 0) + 1;
    setReveal({
      threadKey,
      request: {
        citation: { ...threadRef, messageId: MessageId.make(step.entryId) },
        // The same row clicked again reveals its message again.
        key: `notification:${step.entryId}:${count}`,
      },
      count,
      citationKey,
      taken: true,
    });
  }

  const loadingToward = useRef<string | null>(null);
  const advance = useEffectEvent((next: NonNullable<typeof step>) => {
    if (next._tag === "wait" || threadKey === null || sourceId === null) return;
    // An error from before this jump does not stop it; one from its own load does.
    if (next._tag === "load" && !(next.failed && loadingToward.current === sourceId)) {
      loadingToward.current = sourceId;
      history?.onLoadEarlier(sourceId);
      return;
    }
    loadingToward.current = null;
    finishThreadMessageJump(threadKey);
    if (next._tag !== "show" && next._tag !== "replaced") onMissing();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads earlier history from the server until the message arrives, then clears the pending jump
  useEffect(() => {
    if (step !== null) advance(step);
  }, [step]);

  return replaced ? null : (reveal?.request ?? null);
}
