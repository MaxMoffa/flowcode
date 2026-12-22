import { useEffect, useRef, useState } from "react";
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

type LoadPrior = (sessionId: string) => Promise<ChatEvent[] | null>;
const loadLocal: LoadPrior = (sessionId) => invoke<ChatEvent[] | null>("chat_handoff_history", { sessionId });

/** Loads the snapshots of `sessionIds` (the chats before each handoff). `undefined` in the map = still loading. */
export function usePriorSegments(sessionIds: string[], enabled: boolean, load: LoadPrior = loadLocal): Map<string, ChatItem[] | null | undefined> {
  const [, bump] = useState(0);
  /** Could not be read this time (a PC out of reach): shown as missing, asked again when `load` changes. */
  const failed = useRef(new Set<string>());
  const key = sessionIds.join("\n");
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    failed.current.clear();
    for (const sessionId of sessionIds) {
      if (loaded.has(sessionId)) continue;
      void load(sessionId)
        .then(
          (events) => remember(sessionId, events && events.length > 0 ? itemsOfEvents(events) : null),
          () => void (live && failed.current.add(sessionId)),
        )
        .then(() => live && bump((n) => n + 1));
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, load]);
  return new Map(sessionIds.map((id) => [id, loaded.has(id) ? loaded.get(id) : failed.current.has(id) ? null : undefined]));
}
