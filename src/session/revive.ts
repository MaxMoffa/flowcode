import type { SavedTab } from "./session";

/** Mirrors `TabInfo` in src-tauri/src/windows.rs: a terminal tab as the dead page last reported it. */
export interface TabInfo {
  pty_id: string | null;
  tab_id: string;
  label: string;
  cwd: string;
  index?: number | null;
  notify?: boolean | null;
  accept?: "always" | "ask" | "never" | null;
  color?: string | null;
  group?: { id: string; name: string; color: string; collapsed: boolean } | null;
}

/** A chat still running for this window (see `chat_rejoin`). */
export interface LiveChat {
  chatId: string;
  agent: string;
  cwd: string;
  profile: string | null;
  sessionId: string | null;
  shell: string | null;
  prompted: boolean;
}

/** What a window rebuilt after its page died still has running in the backend. */
export interface LiveSessions {
  terminals: string[];
  chats: LiveChat[];
}

export interface LiveMatch {
  /** Per saved tab, the running session it takes back. */
  tabs: ({ ptyId?: string; chat?: LiveChat } | undefined)[];
  /** Running terminals without a saved tab (never used), to open as tabs. */
  terminals: (TabInfo & { pty_id: string })[];
  /** Running chats without a saved tab, to open as tabs. */
  chats: LiveChat[];
  /** Sessions the new page has no place for. */
  release: { ptyIds: string[]; chatIds: string[] };
}

/** Pairs the saved tabs with the sessions that survived the page; no session is taken twice. */
export function matchLive(saved: readonly SavedTab[], live: LiveSessions, reported: readonly TabInfo[]): LiveMatch {
  const ptys = new Set(live.terminals);
  const chats = new Set(live.chats);
  const tabs: LiveMatch["tabs"] = saved.map((tab) => {
    if (tab.kind === "terminal") {
      return tab.ptyId !== undefined && ptys.delete(tab.ptyId) ? { ptyId: tab.ptyId } : undefined;
    }
    if (tab.kind !== "chat" || !tab.sessionId) return undefined;
    const chat = [...chats].find((c) => c.sessionId === tab.sessionId);
    if (!chat) return undefined;
    chats.delete(chat);
    return { chat };
  });
  // Only after every session id had its say: a tab without one must not take another tab's chat.
  saved.forEach((tab, i) => {
    if (tab.kind !== "chat" || tab.sessionId) return;
    const chat = [...chats].find((c) => c.agent === tab.agent && c.cwd === tab.cwd && (c.profile ?? undefined) === tab.profileId);
    if (!chat) return;
    chats.delete(chat);
    tabs[i] = { chat };
  });

  // A terminal the window never reported is a hidden probe.
  const terminals = reported
    .filter((r): r is TabInfo & { pty_id: string } => r.pty_id !== null && ptys.delete(r.pty_id))
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const left = [...chats];
  return {
    tabs,
    terminals,
    chats: left.filter((c) => c.prompted),
    release: { ptyIds: [...ptys], chatIds: left.filter((c) => !c.prompted).map((c) => c.chatId) },
  };
}
