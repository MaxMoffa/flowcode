import { invoke } from "@tauri-apps/api/core";
import { createContext, useContext } from "react";
import type { PeerTab } from "./peerMessage";

/** Answers a consent card (`peer_decide`); a second answer (from the phone, the bubble) is refused and ignored. */
export function decidePeer(msgId: string, decision: "accept" | "always" | "decline") {
  invoke("peer_decide", { messageId: msgId, decision }).catch(() => {});
}

/** What answers a consent card where it is shown: a chat of another PC sends the answer to its host (`peerdecide`), the default is this PC. */
export const PeerDecideContext = createContext<((msgId: string, decision: "accept" | "always" | "decline") => void) | null>(null);
export const usePeerDecide = () => useContext(PeerDecideContext) ?? decidePeer;

/** Brings the other side's tab forward, in whichever window shows it. */
export function openPeerTab(tab: PeerTab) {
  if (!tab.window || !tab.tabId) return;
  invoke("peer_open_tab", { window: tab.window, tabId: tab.tabId }).catch(() => {});
}
