import { useEffect, useReducer } from "react";
import type { SharedProjectsApi } from "./shared-projects-api.ts";
import type { DiscussionActivity, DiscussionRead } from "../../backend/src/contracts/member-discussions.ts";

const prefix = "academiccloud.discussion-read.";
const changed = "ac-discussion-read";
const session = new Map<string, number>();
const acknowledged = new Map<string, number>();
const sending = new Map<string, number>();
const key = (account: string, activity: DiscussionActivity) => prefix + JSON.stringify([account, activity.scope]);

function localPosition(account: string, activity: DiscussionActivity) {
  const name = key(account, activity);
  let stored = 0;
  try { stored = Number(localStorage.getItem(name)); } catch { /* Storage is optional. */ }
  return Math.max(session.get(name) ?? 0, Number.isSafeInteger(stored) ? stored : 0);
}

function position(account: string, activity: DiscussionActivity) {
  return Math.max(activity.readPosition ?? 0, localPosition(account, activity));
}

export function markObjectMentionsRead(account: string, kind: "page" | "quotation",
  items: readonly {id: string; activity?: DiscussionActivity}[], read: SharedProjectsApi["discussions"]["read"] | undefined) {
  // Several visible mentions can advance the same discussion cursor.
  const latest = new Map<string, {id: string; activity: DiscussionActivity}>();
  for (const {id, activity} of items) {
    if (activity && activity.position > (latest.get(activity.scope)?.activity.position ?? 0))
      latest.set(activity.scope, {id, activity});
  }
  for (const {id, activity} of latest.values()) markDiscussionRead(account, activity, kind, id, read);
}

export function markDiscussionRead(account: string, activity: DiscussionActivity, kind: DiscussionRead["kind"],
  id: string, read: SharedProjectsApi["discussions"]["read"] | undefined) {
  const {scope, position: seen, readPosition} = activity;
  if (document.hidden || !navigator.onLine || !Number.isSafeInteger(seen) || seen <= 0) return;
  const name = key(account, activity);
  const cursor = Math.max(seen, readPosition ?? 0);
  if (cursor > localPosition(account, activity)) {
    session.set(name, cursor);
    try { localStorage.setItem(name, String(cursor)); } catch { /* Retain the marker for this session. */ }
    window.dispatchEvent(new Event(changed));
  }
  // Older servers have no receipt endpoint. A local marker alone never confirms delivery.
  if (readPosition === undefined || !read ||
      seen <= Math.max(readPosition, acknowledged.get(name) ?? 0, sending.get(name) ?? 0)) return;
  sending.set(name, seen);
  void read(account, {kind, id, scope, position: seen}).then(result => {
    if (result.read) acknowledged.set(name, Math.max(seen, acknowledged.get(name) ?? 0));
  }).catch(() => {
    // The next verified view can retry, even if the local cursor already advanced.
  }).finally(() => {
    if (sending.get(name) === seen) sending.delete(name);
  });
}

export function hasUnreadMention(account:string, activity?:DiscussionActivity) {
  return !!activity?.mentionPosition && activity.mentionPosition > position(account,activity);
}

export function useDiscussionUnread(account: string) {
  const [, refresh] = useReducer(n => n + 1, 0);
  useEffect(() => {
    const storage = (event: StorageEvent) => { if (!event.key || event.key.startsWith(prefix)) refresh(); };
    window.addEventListener("storage", storage);
    window.addEventListener(changed, refresh);
    return () => { window.removeEventListener("storage", storage); window.removeEventListener(changed, refresh); };
  }, []);
  return (activity?: DiscussionActivity) => !!activity && activity.position > position(account, activity);
}
