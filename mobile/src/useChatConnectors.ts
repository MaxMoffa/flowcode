// The MCP connectors of a chat for the "+" drawer: read from the desktop (`chatconnectors`) and switched there.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatConnector } from "../../shared/remote-types";
import { t } from "./i18n";
import { onMessage, send, sendChecked, showToast } from "./remote";
import { reopenChat } from "./chats";

/**
 * Loads the chat's connectors while `enabled` (the host has the cap "chatConnectors") and offers the switch and the
 * "reopen" action. `changed` is true once something was switched in this chat: it only takes effect when the agent restarts.
 */
export function useChatConnectors(chatId: string, enabled: boolean) {
  const [connectors, setConnectors] = useState<ChatConnector[]>([]);
  const [changed, setChanged] = useState(false);

  // What the chat's agent started with: it only sees a change after a restart, so `changed` is "differs from this".
  const baseline = useRef<Map<string, boolean> | null>(null);

  useEffect(() => {
    setConnectors([]);
    setChanged(false);
    baseline.current = null;
  }, [chatId]);

  useEffect(() => {
    if (!enabled || !chatId) return;
    const stop = onMessage((m) => {
      if (m.t !== "chatconnectors" || m.chatId !== chatId) return;
      // The desktop answers every switch with the fresh list, a failed one too: it replaces the optimistic state.
      baseline.current ??= new Map(m.connectors.map((c) => [c.id, c.on]));
      const base = baseline.current;
      setChanged(m.connectors.some((c) => base.get(c.id) !== c.on));
      setConnectors(m.connectors);
    });
    send({ t: "chatconnectors", chatId });
    return stop;
  }, [chatId, enabled]);

  const toggle = useCallback(
    (id: string, on: boolean) => {
      setConnectors((list) => list.map((c) => (c.id === id ? { ...c, on } : c)));
      setChanged(true);
      void sendChecked({ t: "chatconnectorset", chatId, id, on }).then((ok) => {
        if (ok) return;
        // Never reached the desktop: no reply will come, so revert here.
        setConnectors((list) => list.map((c) => (c.id === id ? { ...c, on: !on } : c)));
        showToast(t("chatConnSetFailed"));
      });
    },
    [chatId],
  );

  const reopen = useCallback(() => {
    setChanged(false);
    baseline.current = null;
    reopenChat(chatId);
  }, [chatId]);
  return { connectors, toggle, reopen, changed };
}
