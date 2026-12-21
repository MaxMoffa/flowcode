import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { withoutBriefTurns } from "../../shared/handoff";
import { applyEvents, initialChat, settleChat, type ChatItem } from "./chatModel";
import type { ChatEvent } from "./chatTypes";

/** Items of the chats a handoff left behind, by session id; null = no snapshot of it. A snapshot never changes, so they stay cached; the oldest go past `MAX_LOADED`. */
const loaded = new Map<string, ChatItem[] | null>();
const MAX_LOADED = 12;
function remember(sessionId: string, items: ChatItem[] | null) {
  loaded.delete(sessionId);
  loaded.set(sessionId, items);
  while (loaded.size > MAX_LOADED) loaded.delete(loaded.keys().next().value as string);
}

/** The items of a saved chat log, as the timeline shows them (brief turns out, running tools settled). */
export function itemsOfEvents(events: readonly ChatEvent[]): ChatItem[] {
  return withoutBriefTurns(settleChat(applyEvents(initialChat(), events)).items);
}

/** Loads the snapshots of `sessionIds` (the chats before each handoff). `undefined` in the map = still loading. */
export function usePriorSegments(sessionIds: string[], enabled: boolean): Map<string, ChatItem[] | null | undefined> {
  const [, bump] = useState(0);
  const key = sessionIds.join("\n");
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    for (const sessionId of sessionIds) {
      if (loaded.has(sessionId)) continue;
      void invoke<ChatEvent[] | null>("chat_handoff_history", { sessionId })
        .then(
          (events) => remember(sessionId, events && events.length > 0 ? itemsOfEvents(events) : null),
          () => remember(sessionId, null),
        )
        .then(() => live && bump((n) => n + 1));
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  return new Map(sessionIds.map((id) => [id, loaded.get(id)]));
}
