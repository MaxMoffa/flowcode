import { describe, expect, it } from "vitest";
import type { ChatInfo, Tab } from "../../shared/remote-types";
import { continuesTab, LOCAL_HOST, remoteEntries, rememberWorking, screenTabId } from "./remoteHosts";
import { agentTabNews, agentTabStates } from "./remoteTabCalls";

const tab = (ptyId: string, extra: Partial<Tab>): Tab => ({ ptyId, tabId: "t" + ptyId, window: "w", label: ptyId, cwd: "/", cols: 80, rows: 24, ...extra });
const chat = (chatId: string, status: ChatInfo["status"], extra: Partial<ChatInfo> = {}): ChatInfo => ({ chatId, tabId: "t" + chatId, window: "w", label: chatId, agent: "claude", cwd: "/", status, ...extra });
const news = (before: [string, string][], tabs: Tab[], chats: ChatInfo[]) => {
  const { finished, waiting } = agentTabNews(new Map(before), agentTabStates(remoteEntries(tabs, chats)));
  return { finished: finished.map((s) => s.key), waiting: waiting.map((s) => s.key) };
};

describe("agentTabNews", () => {
  it("tells a finished turn only after one seen at work", () => {
    expect(news([["chat:a", "busy"], ["chat:b", "idle"]], [], [chat("a", "idle"), chat("b", "idle"), chat("c", "idle")]).finished).toEqual(["chat:a"]);
  });
  it("tells of a terminal agent that waits, and leaves a waiting chat to its own request", () => {
    expect(news([], [tab("1", { cli: "codex", status: "waiting" }), tab("2", {})], [chat("a", "waiting")]).waiting).toEqual(["pty:1"]);
  });
  it("says nothing of muted tabs", () => {
    expect(news([["chat:a", "busy"]], [tab("1", { cli: "codex", status: "waiting", notify: false })], [chat("a", "idle", { notify: false })])).toEqual({ finished: [], waiting: [] });
  });
});

describe("rememberWorking", () => {
  const six = ["1", "2", "3", "4", "5", "6"];
  const keys = (ids: string[]) => ids.map((id) => `chat:${id}`);

  it("mounts chats at work or waiting that were never opened here", () => {
    const got = rememberWorking(["pty:1"], [chat("a", "busy"), chat("b", "waiting"), chat("c", "idle")], "pty:1");
    expect([...got].sort()).toEqual(["chat:a", "chat:b", "pty:1"]);
  });
  it("returns the same array when nothing is missing", () => {
    const visited = ["chat:a"];
    expect(rememberWorking(visited, [chat("a", "busy")], "chat:a")).toBe(visited);
  });
  it("makes room for a waiting chat, not for a busy one", () => {
    const visited = [...keys(six), "chat:z"];
    const idle = [...six, "z"].map((id) => chat(id, "idle"));
    expect(rememberWorking(visited, [...idle, chat("n", "busy")], "chat:z")).toBe(visited);
    const got = rememberWorking(visited, [...idle, chat("n", "waiting")], "chat:z");
    expect(got).toEqual([...keys(six.slice(1)), "chat:n", "chat:z"]);
  });
  it("never drops a chat that waits for another", () => {
    const visited = [...keys(six), "chat:z"];
    const got = rememberWorking(visited, [...six.map((id) => chat(id, "waiting")), chat("z", "idle"), chat("n", "waiting")], "chat:z");
    expect(got).toEqual(visited);
  });
});

describe("the tab on screen", () => {
  const ghost = { key: "pending:1", kind: "chat" as const, prevKey: "chat:a", startedAt: 0 };
  const standIn = { replaces: "chat:a", at: 0, entry: remoteEntries([], [chat("a", "idle")])[0] };

  it("is the one of the PC in front", () => {
    expect(screenTabId(LOCAL_HOST, "tab-1", "chat:a")).toBe("tab-1");
    expect(screenTabId("h", "tab-1", "chat:a")).toBe("remote:h:chat:a");
    expect(screenTabId("h", "tab-1", null)).toBe("remote:h:none");
  });
  it("goes on when a chat starts over in its own tab, not in a new one", () => {
    expect(continuesTab({ activeKey: "pending:1", pendingTab: { ...ghost, standIn } }, "remote:h:chat:a")).toBe(true);
    expect(continuesTab({ activeKey: "pending:1", pendingTab: ghost }, "remote:h:chat:a")).toBe(false);
    expect(continuesTab({ activeKey: "chat:b", pendingTab: null }, "remote:h:pending:1")).toBe(true);
    expect(continuesTab({ activeKey: "chat:b", pendingTab: null }, "remote:h:chat:a")).toBe(false);
  });
});
