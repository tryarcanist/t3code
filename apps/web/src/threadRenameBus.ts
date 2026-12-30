import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

const EVENT_NAME = "t3code:thread-rename";

interface ThreadRenameDetail {
  readonly key: string;
  handled: boolean;
}

/** Asks the thread's header in one window, this page's or a thread pop-out's, to edit its title. */
export function requestThreadRename(
  threadRef: ScopedThreadRef,
  targetWindow: Window = window,
): boolean {
  const detail: ThreadRenameDetail = { key: scopedThreadKey(threadRef), handled: false };
  targetWindow.dispatchEvent(new CustomEvent<ThreadRenameDetail>(EVENT_NAME, { detail }));
  return detail.handled;
}

export function subscribeThreadRename(
  threadRef: ScopedThreadRef,
  listener: () => boolean,
  targetWindow: Window = window,
): () => void {
  const key = scopedThreadKey(threadRef);
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<ThreadRenameDetail>).detail;
    if (detail?.key === key && listener()) {
      detail.handled = true;
    }
  };
  targetWindow.addEventListener(EVENT_NAME, handler);
  return () => targetWindow.removeEventListener(EVENT_NAME, handler);
}
