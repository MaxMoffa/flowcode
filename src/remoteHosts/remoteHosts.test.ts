import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatInfo, Tab } from "../../shared/remote-types";
import { abortExpectedTab, applyMessages, chatLike, dismissPendingTab, dropGhost, dropLostGhost, openLauncherTab, remoteShortcuts, expectNewTab, GHOST_PREFIX, hostStateOf, selectRemoteKey, claimBusyRefusal, errorNotice, firstNewEntry, firstNewKey, followHandoff, shownEntries, terminalLike, pickActiveKey, rememberVisit, remoteEntries, remoteCallTabId, parseRemoteCallTab, setPromptInFlight } from "./remoteHosts";

const tab = (ptyId: string, window: string): Tab => ({ ptyId, tabId: "t" + ptyId, window, label: ptyId, cwd: "/", cols: 80, rows: 24 });
const chat = (chatId: string, window: string): ChatInfo => ({ chatId, tabId: "t" + chatId, window, label: chatId, agent: "claude", cwd: "/" });

describe("remoteEntries", () => {
  it("groups by window, terminals before chats", () => {
    const keys = remoteEntries([tab("a", "w1"), tab("b", "w2"), tab("c", "w1")], [chat("x", "w2"), chat("y", "w1")]).map((e) => e.key);
    expect(keys).toEqual(["pty:a", "pty:c", "chat:y", "pty:b", "chat:x"]);
  });
  it("follows the window's own strip order when the desktop sends it", () => {
    const at = <T extends object>(x: T, order: number) => ({ ...x, order });
    const keys = remoteEntries([at(tab("a", "w1"), 2), at(tab("b", "w2"), 0), at(tab("c", "w1"), 0)], [at(chat("x", "w2"), 1), at(chat("y", "w1"), 1)]).map((e) => e.key);
    expect(keys).toEqual(["pty:c", "chat:y", "pty:a", "pty:b", "chat:x"]);
  });
  it("keeps the grouped order when a position is missing", () => {
    const keys = remoteEntries([{ ...tab("a", "w1"), order: 1 }], [{ ...chat("y", "w1") }]).map((e) => e.key);
    expect(keys).toEqual(["pty:a", "chat:y"]);
  });
});

describe("pickActiveKey", () => {
  it("keeps the current key while it exists", () => {
    expect(pickActiveKey("pty:b", ["pty:a", "pty:b"])).toBe("pty:b");
  });
  it("falls back to the first key", () => {
    expect(pickActiveKey("pty:gone", ["pty:a", "pty:b"])).toBe("pty:a");
    expect(pickActiveKey(null, ["chat:x"])).toBe("chat:x");
  });
  it("moves to the neighbour of a tab that went, not to the first", () => {
    const before = ["pty:a", "pty:b", "chat:c", "pty:d"];
    expect(pickActiveKey("chat:c", ["pty:a", "pty:b", "pty:d"], before)).toBe("pty:d");
    expect(pickActiveKey("pty:d", ["pty:a", "pty:b", "chat:c"], before)).toBe("chat:c");
    expect(pickActiveKey("chat:c", ["pty:a"], before)).toBe("pty:a");
  });
  it("is null with no tabs", () => {
    expect(pickActiveKey("pty:a", [])).toBeNull();
  });
  it("keeps a vanished tab in front during its grace, then moves to a neighbour", () => {
    const before = ["pty:a", "chat:c", "pty:d"];
    expect(pickActiveKey("chat:c", ["pty:a", "pty:d"], before, true)).toBe("chat:c");
    expect(pickActiveKey("chat:c", ["pty:a", "pty:d"], before, false)).toBe("pty:d");
    // It came back: nothing to decide.
    expect(pickActiveKey("chat:c", before, before, true)).toBe("chat:c");
  });
});

describe("rememberVisit", () => {
  it("keeps every terminal but only the latest background chats", () => {
    let v: string[] = [];
    for (const k of ["pty:a", "chat:1", "chat:2", "chat:3", "chat:4", "chat:5", "chat:6", "pty:b", "chat:7", "chat:8"]) v = rememberVisit(v, k);
    expect(v).toEqual(["pty:a", "chat:2", "chat:3", "chat:4", "chat:5", "chat:6", "pty:b", "chat:7", "chat:8"]);
  });
  it("moves a revisited key to the end", () => {
    expect(rememberVisit(["pty:a", "chat:1"], "pty:a")).toEqual(["chat:1", "pty:a"]);
  });
});

describe("firstNewKey", () => {
  it("finds the key that was not there before", () => {
    expect(firstNewKey(new Set(["pty:a"]), ["pty:a", "pty:n"])).toBe("pty:n");
  });
  it("is null when nothing is new", () => {
    expect(firstNewKey(new Set(["pty:a"]), ["pty:a"])).toBeNull();
  });
});

describe("errorNotice", () => {
  it("shows non-fatal errors, never a busy refusal or a fatal one", () => {
    expect(errorNotice({ t: "error", message: "no such file", fatal: false })).toBe("no such file");
    expect(errorNotice({ t: "error", message: "agent_busy: the agent is still working on its turn", fatal: false })).toBeNull();
    expect(errorNotice({ t: "error", message: "bad token", fatal: true })).toBeNull();
    expect(errorNotice({ t: "tabs", tabs: [] })).toBeNull();
  });
  it("words an exited agent instead of the raw code", () => {
    const notice = errorNotice({ t: "error", message: "agent_exited: the agent has exited", fatal: false });
    expect(notice).toBeTruthy();
    expect(notice).not.toContain("agent_exited");
  });
});

describe("claimBusyRefusal", () => {
  it("lets a sender claim only while its prompt is the window's one in flight to that host", () => {
    expect(claimBusyRefusal("h", "a")).toBe(false);
    setPromptInFlight("h", "a", true);
    expect(claimBusyRefusal("h", "a")).toBe(true);
    expect(claimBusyRefusal("other", "a")).toBe(false);
    setPromptInFlight("h", "b", true);
    // Two in flight: the refusal can't be told apart.
    expect(claimBusyRefusal("h", "a")).toBe(false);
    expect(claimBusyRefusal("h", "b")).toBe(false);
    setPromptInFlight("h", "a", false);
    expect(claimBusyRefusal("h", "b")).toBe(true);
    setPromptInFlight("h", "b", false);
    expect(claimBusyRefusal("h", "b")).toBe(false);
  });
});

describe("firstNewEntry", () => {
  const entries = remoteEntries([{ ...tab("a", "w"), cwd: "C:\\Proj\\" }, { ...tab("n", "w"), cwd: "/other" }], [{ ...chat("c1", "w"), cwd: "/proj" }, { ...chat("c2", "w"), agent: "codex", cwd: "/proj" }]);
  it("without a match it is the first new one", () => {
    expect(firstNewEntry(new Set(["pty:a"]), entries)).toBe("pty:n");
  });
  it("skips a new tab that is not what was asked for", () => {
    const before = new Set(["pty:a"]);
    expect(firstNewEntry(before, entries, chatLike("codex", "/proj"))).toBe("chat:c2");
    expect(firstNewEntry(before, entries, chatLike("codex", "/elsewhere"))).toBeNull();
    expect(firstNewEntry(before, entries, chatLike("claude", "/proj", "chat:c1"))).toBe("chat:c1");
  });
  it("a clear that keeps the chat has no other chat to take the front", () => {
    expect(firstNewEntry(new Set(["pty:a", "pty:n", "chat:c1"]), entries, chatLike("claude", "/proj", "c1"))).toBeNull();
  });
  it("compares folders loosely (separators, case, trailing slash)", () => {
    expect(terminalLike("c:/proj")(entries[0])).toBe(true);
    expect(terminalLike("c:/proj", "claude")(entries[0])).toBe(false);
  });
});

describe("call tab ids of another PC", () => {
  it("round-trips a tab and leaves this PC's tabs out", () => {
    expect(parseRemoteCallTab(remoteCallTabId("h1", "chat:abc-1"))).toEqual({ hostId: "h1", key: "chat:abc-1" });
    expect(parseRemoteCallTab(remoteCallTabId("h1", "pty:7"))).toEqual({ hostId: "h1", key: "pty:7" });
    expect(parseRemoteCallTab("tab-3")).toBeNull();
    expect(parseRemoteCallTab("remote:h1:other:1")).toBeNull();
  });
});

describe("ghost tab while a new tab is opened", () => {
  let n = 0;
  let host = "";
  beforeEach(() => {
    vi.useFakeTimers();
    host = "ghost-host-" + ++n;
    applyMessages(host, [{ t: "tabs", tabs: [tab("a", "w1"), tab("b", "w1")] } as never]);
    selectRemoteKey(host, "pty:b");
  });
  afterEach(() => vi.useRealTimers());

  it("is created without an owner and takes the front", () => {
    expectNewTab(host, terminalLike("/x"));
    const s = hostStateOf(host);
    expect(s.activeKey?.startsWith(GHOST_PREFIX)).toBe(true);
    expect(s.pendingTab).toMatchObject({ kind: "pty", cwd: "/x", prevKey: "pty:b" });
  });
  it("is not created when an owner is given", () => {
    expectNewTab(host, chatLike("claude", "/x", "c1"), "c1");
    expect(hostStateOf(host).pendingTab).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("pty:b");
  });
  it("an abort of a replaced request leaves the newer one alone", () => {
    const first = expectNewTab(host, terminalLike());
    const second = expectNewTab(host, terminalLike("/y"));
    const key = hostStateOf(host).activeKey;
    abortExpectedTab(host, first);
    expect(hostStateOf(host).activeKey).toBe(key);
    expect(hostStateOf(host).pendingTab).not.toBeNull();
    abortExpectedTab(host, second);
    expect(hostStateOf(host).pendingTab).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("pty:b");
  });
  it("stays in front across a tabs message without the new entry", () => {
    expectNewTab(host, terminalLike());
    const key = hostStateOf(host).activeKey;
    applyMessages(host, [{ t: "tabs", tabs: [tab("a", "w1"), tab("b", "w1")] } as never]);
    expect(hostStateOf(host).activeKey).toBe(key);
    expect(hostStateOf(host).pendingTab?.key).toBe(key);
  });
  it("is replaced by the fresh entry", () => {
    expectNewTab(host, terminalLike());
    applyMessages(host, [{ t: "tabs", tabs: [tab("a", "w1"), tab("b", "w1"), tab("c", "w1")] } as never]);
    expect(hostStateOf(host).activeKey).toBe("pty:c");
    expect(hostStateOf(host).pendingTab).toBeNull();
  });
  it("is dropped by dropGhost, restoring the previous tab", () => {
    expectNewTab(host, chatLike("claude"));
    dropGhost(host);
    expect(hostStateOf(host).pendingTab).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("pty:b");
  });
  it("is dropped when the wait ends", () => {
    expectNewTab(host, terminalLike());
    vi.advanceTimersByTime(10_001);
    expect(hostStateOf(host).pendingTab).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("pty:b");
  });
});

describe("a conversation that takes a chat's tab", () => {
  const strip = (h: string) => {
    const s = hostStateOf(h);
    return shownEntries(remoteEntries(s.tabs, s.chats), s.pendingTab).map((e) => (e.kind === "chat" ? `${e.chat.agent}:${e.chat.label}` : e.key));
  };
  const setUp = (h: string) => {
    applyMessages(h, [{ t: "tabs", tabs: [{ ...tab("a", "w"), order: 0 }, { ...tab("b", "w"), order: 2 }] }, { t: "chats", chats: [{ ...chat("x", "w"), order: 1 }] }]);
    selectRemoteKey(h, "chat:x");
  };
  const codex = { ...chat("y", "w"), agent: "codex", order: 1 };

  it("shows the new one in place of the old, even while the chat is away from the list", () => {
    const h = "in-place-1";
    setUp(h);
    expectNewTab(h, chatLike("codex", "/", "x"), undefined, "x");
    expect(strip(h)).toEqual(["pty:a", "codex:Codex", "pty:b"]);
    applyMessages(h, [{ t: "chats", chats: [] }]);
    expect(strip(h)).toEqual(["pty:a", "codex:Codex", "pty:b"]);
    applyMessages(h, [{ t: "chats", chats: [codex] }]);
    expect(strip(h)).toEqual(["pty:a", "codex:y", "pty:b"]);
    expect(hostStateOf(h).activeKey).toBe("chat:y");
  });

  it("an older PC that opens a new tab gives the old chat back", () => {
    const h = "in-place-2";
    setUp(h);
    expectNewTab(h, chatLike("codex", "/", "x"), undefined, "x");
    applyMessages(h, [{ t: "chats", chats: [{ ...chat("x", "w"), order: 1 }, { ...codex, order: 3 }] }]);
    expect(strip(h)).toEqual(["pty:a", "claude:x", "pty:b", "codex:y"]);
    expect(hostStateOf(h).activeKey).toBe("chat:y");
  });

  it("follows a chat handed to another agent", () => {
    const h = "handoff-1";
    setUp(h);
    followHandoff(h, "x", "codex");
    // Still there while the brief is written.
    applyMessages(h, [{ t: "chats", chats: [{ ...chat("x", "w"), order: 1, status: "busy" }] }]);
    expect(hostStateOf(h).activeKey).toBe("chat:x");
    applyMessages(h, [{ t: "chats", chats: [] }]);
    expect(hostStateOf(h).pendingTab?.standIn?.replaces).toBe("chat:x");
    applyMessages(h, [{ t: "chats", chats: [codex] }]);
    expect(hostStateOf(h).activeKey).toBe("chat:y");
  });

  it("follows it too when the swap comes in one message", () => {
    const h = "handoff-2";
    setUp(h);
    followHandoff(h, "x", "codex");
    applyMessages(h, [{ t: "chats", chats: [codex] }]);
    expect(hostStateOf(h).activeKey).toBe("chat:y");
    expect(hostStateOf(h).pendingTab).toBeNull();
  });
});

describe("a tab asked for with startOnHost never vanishes by itself", () => {
  let n = 0;
  let host = "";
  const tabs = (...ids: string[]) => ({ t: "tabs", tabs: ids.map((id) => tab(id, "w1")) }) as never;
  const chats = (...ids: string[]) => ({ t: "chats", chats: ids.map((id) => chat(id, "w1")) }) as never;
  const ask = (requestId?: string, kind: "chat" | "pty" = "chat") =>
    expectNewTab(host, kind === "chat" ? chatLike("claude", "/") : terminalLike("/x"), undefined, undefined, { launch: { cwd: "/", agent: kind === "chat" ? "claude" : undefined }, requestId });
  const ghost = () => hostStateOf(host).pendingTab;
  beforeEach(() => {
    vi.useFakeTimers();
    host = "open-host-" + ++n;
    applyMessages(host, [tabs("a", "b")]);
    selectRemoteKey(host, "pty:b");
  });
  afterEach(() => vi.useRealTimers());

  it("shows the download and the failure of its own request only", () => {
    ask("r1");
    applyMessages(host, [{ t: "tabopen", requestId: "other", state: "failed", message: "no" }]);
    expect(ghost()?.failure).toBeUndefined();
    applyMessages(host, [{ t: "tabopen", requestId: "r1", state: "download" }]);
    expect(ghost()?.step).toBe("download");
    applyMessages(host, [{ t: "tabopen", requestId: "r1", state: "failed", message: "boom" }]);
    expect(ghost()?.failure).toEqual({ auth: false, message: "boom", timeout: false });
    // Long after, still there; a chat someone else opens is not taken for it.
    vi.advanceTimersByTime(60 * 60_000);
    applyMessages(host, [chats("x")]);
    expect(ghost()?.failure?.message).toBe("boom");
    expect(hostStateOf(host).activeKey).toBe(ghost()?.key);
  });
  it("reads a sign-in request from the flag or the message", () => {
    ask("r1");
    applyMessages(host, [{ t: "tabopen", requestId: "r1", state: "failed", message: "auth_required: log in" }]);
    expect(ghost()?.failure).toEqual({ auth: true, message: "log in", timeout: false });
  });
  it("turns into a timeout that a late tab still replaces", () => {
    ask("r1");
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(ghost()?.failure).toBeUndefined();
    vi.advanceTimersByTime(2);
    expect(ghost()?.failure?.timeout).toBe(true);
    applyMessages(host, [chats("x")]);
    expect(ghost()).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("chat:x");
  });
  it("waits less on a host that does not answer: 45 s for a chat, 10 s for a terminal", () => {
    ask();
    vi.advanceTimersByTime(44_999);
    expect(ghost()?.failure).toBeUndefined();
    vi.advanceTimersByTime(2);
    expect(ghost()?.failure?.timeout).toBe(true);
    ask(undefined, "pty");
    vi.advanceTimersByTime(10_001);
    expect(ghost()?.failure?.timeout).toBe(true);
  });
  it("goes when dismissed, by hand or with the close shortcut, and stops waiting", () => {
    ask("r1");
    dismissPendingTab(host);
    expect(ghost()).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("pty:b");
    applyMessages(host, [chats("x")]);
    expect(hostStateOf(host).activeKey).toBe("pty:b");
    ask("r2");
    remoteShortcuts.closeTab(host);
    expect(ghost()).toBeNull();
    expect(hostStateOf(host).activeKey).toBe("pty:b");
  });
  it("gives the launcher tab back when dismissed", () => {
    openLauncherTab(host);
    const launcher = hostStateOf(host).launcherTab!;
    ask("r1");
    expect(hostStateOf(host).launcherTab).toBeNull();
    dismissPendingTab(host);
    expect(hostStateOf(host).launcherTab).toEqual(launcher);
    expect(hostStateOf(host).activeKey).toBe(launcher.key);
  });
  it("goes with the link, wait included", () => {
    ask("r1");
    dropLostGhost(host);
    expect(ghost()).toBeNull();
    applyMessages(host, [chats("x")]);
    expect(hostStateOf(host).activeKey).toBe("pty:b");
  });
});
