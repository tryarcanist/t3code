import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
} from "@t3tools/client-runtime/thread-row-layout";
import { DEFAULT_THREAD_SWIPES } from "@t3tools/client-runtime/state/thread-list";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMemo } from "react";

import { mobilePreferencesAtom } from "../../state/preferences";

const EMPTY_LAYOUT = {};

/** The thread list card layout saved on this device, resolved against mobile's defaults. */
export function useThreadRowLayout() {
  const stored = useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadRowLayout ?? EMPTY_LAYOUT)
      : EMPTY_LAYOUT,
  );
  const flatSidebarEnabled = useAtomValue(
    mobilePreferencesAtom,
    (preferences) =>
      AsyncResult.isSuccess(preferences) &&
      preferences.value.flatSidebarEnabled !== false &&
      preferences.value.boringSidebarEnabled !== true,
  );
  return useMemo(() => {
    // The thread list does not track terminals, so the item never takes a line here.
    const layout = withoutSidebarRowItem(
      resolveSidebarRowLayout(stored, MOBILE_DEFAULT_STORED_LAYOUT),
      "terminals",
    );
    return flatSidebarEnabled ? withoutSidebarRowItem(layout, "environment") : layout;
  }, [stored, flatSidebarEnabled]);
}

export function useThreadSwipes() {
  return useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadSwipes ?? DEFAULT_THREAD_SWIPES)
      : DEFAULT_THREAD_SWIPES,
  );
}
