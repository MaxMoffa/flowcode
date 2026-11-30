// The MCP connectors of a chat running on another PC: read from that PC (`chatconnectors`) and switched there.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatConnector } from "../../shared/remote-types";
import { t } from "../i18n";
import { onHostMessages, sendToHost, showRemoteNotice } from "../remoteHosts/remoteHosts";

/**
 * Loads the chat's connectors while `enabled` and offers the switch. `changed` is true once something differs from what
 * the remote agent started with: it only takes effect when the agent restarts.
 */
export function useRemoteChatConnectors(hostId: string, chatId: string, enabled: boolean) {
  const [connectors, setConnectors] = useState<ChatConnector[] | null>(null);
  const [changed, setChanged] = useState(false);
  const baseline = useRef<Map<string, boolean> | null>(null);

  useEffect(() => {
    if (!enabled || !chatId) return;
    setConnectors(null);
    setChanged(false);
    baseline.current = null;
    const stop = onHostMessages(hostId, (msgs) => {
      for (const m of msgs) {
        if (m.t !== "chatconnectors" || m.chatId !== chatId) continue;
        // The host answers every switch with the fresh list, a failed one too: it replaces the optimistic state.
        baseline.current ??= new Map(m.connectors.map((c) => [c.id, c.on]));
        const base = baseline.current;
        setChanged(m.connectors.some((c) => base.get(c.id) !== c.on));
        setConnectors(m.connectors);
      }
    });
    void sendToHost(hostId, { t: "chatconnectors", chatId });
    return stop;
  }, [hostId, chatId, enabled]);

  const toggle = useCallback(
    (id: string, on: boolean) => {
      setConnectors((list) => list && list.map((c) => (c.id === id ? { ...c, on } : c)));
      setChanged(true);
      void sendToHost(hostId, { t: "chatconnectorset", chatId, id, on }).then((ok) => {
        if (ok) return;
        // Never reached the host: no reply will come, so revert here.
        setConnectors((list) => list && list.map((c) => (c.id === id ? { ...c, on: !on } : c)));
        showRemoteNotice(t("remoteHosts.notSent"));
      });
    },
    [hostId, chatId],
  );

  const resetChanged = useCallback(() => {
    setChanged(false);
    baseline.current = null;
  }, []);
  return { connectors, toggle, changed, resetChanged };
}
