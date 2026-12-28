import { describe, expect, it } from "vitest";
import { matchLive, type LiveChat, type TabInfo } from "./revive";
import type { SavedTab } from "./session";

const term = (ptyId?: string): SavedTab => ({ kind: "terminal", cwd: "/work", label: "w", ptyId });
const saved = (sessionId?: string, extra?: { agent?: string; cwd?: string; profileId?: string }): SavedTab => ({ kind: "chat", agent: "claude", cwd: "/work", label: "c", sessionId, ...extra });
const chat = (chatId: string, extra?: Partial<LiveChat>): LiveChat => ({ chatId, agent: "claude", cwd: "/work", profile: null, sessionId: null, shell: null, prompted: true, ...extra });
const info = (ptyId: string, index = 0): TabInfo => ({ pty_id: ptyId, tab_id: ptyId, label: ptyId, cwd: "/work", index });

describe("matchLive", () => {
  it("matches terminals by pty id and never twice", () => {
    const match = matchLive([term("a"), term("a"), term("gone"), term()], { terminals: ["a"], chats: [] }, [info("a")]);
    expect(match.tabs).toEqual([{ ptyId: "a" }, undefined, undefined, undefined]);
    expect(match.terminals).toEqual([]);
    expect(match.release.ptyIds).toEqual([]);
  });
  it("opens reported leftovers in strip order and releases hidden probes", () => {
    const match = matchLive([], { terminals: ["b", "probe", "a"], chats: [] }, [info("b", 2), info("a", 1), info("dead", 0)]);
    expect(match.terminals.map((t) => t.pty_id)).toEqual(["a", "b"]);
    expect(match.release.ptyIds).toEqual(["probe"]);
  });
  it("matches chats by session id before the agent, folder and profile fallback", () => {
    const first = chat("1", { sessionId: "s1" });
    const second = chat("2", { sessionId: "s2" });
    const match = matchLive([saved(), saved("s1")], { terminals: [], chats: [first, second] }, []);
    expect(match.tabs).toEqual([{ chat: second }, { chat: first }]);
  });
  it("falls back only for a saved chat without a session, with the same agent, folder and profile", () => {
    const live = chat("1", { profile: "work" });
    const match = matchLive(
      [saved("other", { profileId: "work" }), saved(undefined), saved(undefined, { profileId: "work", cwd: "/else" }), saved(undefined, { profileId: "work", agent: "codex" }), saved(undefined, { profileId: "work" }), saved(undefined, { profileId: "work" })],
      { terminals: [], chats: [live] },
      [],
    );
    expect(match.tabs).toEqual([undefined, undefined, undefined, undefined, { chat: live }, undefined]);
    expect(match.chats).toEqual([]);
  });
  it("opens prompted leftover chats and releases the others", () => {
    const used = chat("1");
    const match = matchLive([], { terminals: [], chats: [used, chat("2", { prompted: false })] }, []);
    expect(match.chats).toEqual([used]);
    expect(match.release.chatIds).toEqual(["2"]);
  });
});
