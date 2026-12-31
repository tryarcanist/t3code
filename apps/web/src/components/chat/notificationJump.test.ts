import { expect, it } from "vite-plus/test";
import type { TimelineEntry } from "../../session-logic";
import { notificationJumpStep } from "./notificationJump";

const sent = (id: string, notificationId?: string): TimelineEntry => ({
  id,
  kind: "sent-message",
  createdAt: "2026-12-31T10:00:00.000Z",
  runId: null,
  text: id,
  ...(notificationId === undefined ? {} : { notificationId }),
});

const history = {
  hasMoreHistory: true,
  loading: false,
  error: null,
  onLoadEarlier: () => {},
};

const step = (input: Partial<Parameters<typeof notificationJumpStep>[0]>) =>
  notificationJumpStep({
    sourceId: "item-1",
    entries: [sent("item-2")],
    loading: false,
    history,
    citationKey: null,
    citationKeyAtStart: null,
    ...input,
  });

it("shows the message sent with the notification, even while the thread still syncs", () => {
  const entries = [sent("item-1", "notification:1"), sent("item-2")];
  expect(step({ entries, loading: true })).toEqual({ _tag: "show", entryId: "item-1" });
  // A row whose thread item the server has not linked yet names the notification instead.
  expect(step({ entries, sourceId: "notification:1" })).toEqual({
    _tag: "show",
    entryId: "item-1",
  });
});

it("waits for the thread, then loads back to the message, also from inside a gap", () => {
  expect(step({ entries: [] })).toEqual({ _tag: "wait" });
  expect(step({ loading: true })).toEqual({ _tag: "wait" });
  expect(step({ history: { ...history, loading: true } })).toEqual({ _tag: "wait" });
  expect(step({})).toEqual({ _tag: "load", failed: false });
  const gaps = [{ seamItemId: "item-2", ordinal: 90 }];
  expect(step({ history: { ...history, hasMoreHistory: false, gaps } })).toEqual({
    _tag: "load",
    failed: false,
  });
  expect(step({ history: { ...history, error: "offline" } })).toEqual({
    _tag: "load",
    failed: true,
  });
});

it("gives up once the whole thread is loaded without the message", () => {
  expect(step({ history: { ...history, hasMoreHistory: false } })).toEqual({ _tag: "missing" });
  expect(step({ history: undefined })).toEqual({ _tag: "missing" });
});

it("gives way to a quote opened while the message loads", () => {
  const entries = [sent("item-1")];
  const opened = { citationKey: "quote-2", citationKeyAtStart: "quote-1" };
  expect(step(opened)).toEqual({ _tag: "replaced" });
  expect(step({ ...opened, entries })).toEqual({ _tag: "replaced" });
  // The quote link the thread already had open is older than the click.
  const open = { citationKey: "quote-1", citationKeyAtStart: "quote-1" };
  expect(step({ ...open, entries })).toEqual({ _tag: "show", entryId: "item-1" });
  expect(step({ ...open, citationKey: null })).toEqual({ _tag: "load", failed: false });
});
