// The earlier chats of a handed-over chat: asked of the desktop once per session id (`chathandoffhistory`) and kept for the run.
import { useEffect, useMemo, useState } from "react";
import type { ChatItem } from "../../src/chat/chatModel";
import { itemsFromEvents } from "./handoffSegments";
import { onMessage, sendChecked } from "./remote";

const cache = new Map<string, ChatItem[] | null>();
const asked = new Set<string>();

/** Loads the saved events of `ids` while `enabled` (the host has the cap "chatHandoff"); the map holds what arrived (null: nothing saved). */
export function useHandoffHistory(ids: string[], enabled: boolean): ReadonlyMap<string, ChatItem[] | null> {
  const [version, bump] = useState(0);
  const key = ids.join("\n");
  useEffect(() => {
    if (!enabled || !key) return;
    const stop = onMessage((m) => {
      if (m.t !== "chathandoffhistory" || !asked.has(m.sessionId)) return;
      cache.set(m.sessionId, m.events ? itemsFromEvents(m.events) : null);
      bump((n) => n + 1);
    });
    for (const sessionId of key.split("\n")) {
      if (cache.has(sessionId) || asked.has(sessionId)) continue;
      asked.add(sessionId);
      void sendChecked({ t: "chathandoffhistory", sessionId }).then((ok) => {
        if (!ok) asked.delete(sessionId);
      });
    }
    return stop;
  }, [key, enabled]);
  // A fresh map per arrival, so memoised readers see the change.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => new Map(cache), [version]);
}
