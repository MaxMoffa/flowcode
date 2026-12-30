import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { readString, removeKey, storageKeys } from "../lib/storage";
import { normalizeDefaults, type ChatDefaults } from "./chatModel";

export type DefaultKind = "model" | "mode";

/** Where older versions kept the starred mode and the last model and thinking level used, per agent. */
const LEGACY = { mode: "flowcode.chatDefaultMode.", model: "flowcode.chatLastModel.", thought: "flowcode.chatLastThought." } as const;

let imported: Promise<void> | null = null;

/** Hands the old per-window values to the backend, once; a new chat waits for it, or it would start without them. */
export function importLegacyDefaults(): Promise<void> {
  imported ??= (async () => {
    const keys = storageKeys();
    const agents = new Set(Object.values(LEGACY).flatMap((prefix) => keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))));
    for (const agent of agents) {
      const old = { mode: readString(LEGACY.mode + agent), model: readString(LEGACY.model + agent), thought: readString(LEGACY.thought + agent) };
      try {
        await invoke("chat_defaults_import", { agent, ...old });
        for (const prefix of Object.values(LEGACY)) removeKey(prefix + agent);
      } catch (e) {
        console.warn("chat_defaults_import", e);
      }
    }
  })();
  return imported;
}

/** What new chats of a local chat's agent start with, kept up to date; null until known. `offered` changes when the
 * agent's lists do: a default it no longer offers gives way to the agent's own. */
export function useChatDefaults(chatId: string | null, offered: unknown): ChatDefaults | null {
  const [state, setState] = useState<{ chatId: string; defaults: ChatDefaults | null } | null>(null);
  useEffect(() => {
    if (!chatId) return;
    let gone = false;
    let off: (() => void) | null = null;
    const load = () =>
      void invoke("chat_defaults", { chatId }).then(
        (raw) => {
          if (!gone) setState({ chatId, defaults: normalizeDefaults(raw) });
        },
        () => {},
      );
    load();
    void listen("chat-defaults", load).then((stop) => (gone ? stop() : (off = stop)));
    return () => {
      gone = true;
      off?.();
    };
  }, [chatId, offered]);
  return state && state.chatId === chatId ? state.defaults : null;
}
