import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatInfo, ClientMsg, ServerMsg } from "../../shared/remote-types";

// The remote module is replaced by a scripted link: what the phone sends is recorded, what the desktop says is pushed in by hand.
const link = vi.hoisted(() => ({
  chats: null as ChatInfo[] | null,
  sent: [] as unknown[],
  handler: null as ((m: ServerMsg) => void) | null,
  online: true,
  toasts: [] as string[],
}));

vi.mock("./remote", () => ({
  currentChats: () => link.chats,
  onMessage: (l: (m: ServerMsg) => void) => void (link.handler = l),
  send: (m: ClientMsg) => void link.sent.push(m),
  sendChecked: async (m: ClientMsg) => {
    if (link.online) link.sent.push(m);
    return link.online;
  },
  useRemoteSelector: () => undefined,
  showToast: (text: string) => void link.toasts.push(text),
}));

// Each test gets a fresh store, as a freshly started app would.
let chatsModule: typeof import("./chats");
const followChat = (id: string) => chatsModule.followChat(id);
const getChatSession = (id: string) => chatsModule.getChatSession(id);
const sendChatPrompt = (id: string, text: string, files: { id: string; name: string; mime: string }[] = []) => chatsModule.sendChatPrompt(id, text, files);
const cancelChat = (id: string) => chatsModule.cancelChat(id);

const info = (status: ChatInfo["status"], over: Partial<ChatInfo> = {}): ChatInfo => ({ chatId: "c1", tabId: "t1", window: "main", label: "Chat", agent: "claude", cwd: "/x", status, ...over });
const say = (m: ServerMsg) => link.handler!(m);
const ready = () => say({ t: "ready", deviceName: "Telefono", hostName: "PC", caps: ["chat"] });
const chats = (list: ChatInfo[]) => {
  link.chats = list;
  say({ t: "chats", chats: list });
};
const ev = (seq: number, text: string) => ({ seq, at: 0, kind: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
const opens = () => link.sent.filter((m): m is Extract<ClientMsg, { t: "chatopen" }> => (m as ClientMsg).t === "chatopen");
const prompts = () => link.sent.filter((m) => (m as ClientMsg).t === "chatprompt");

beforeEach(async () => {
  vi.resetModules();
  chatsModule = await import("./chats");
  link.sent = [];
  link.chats = null;
  link.online = true;
  link.toasts = [];
});

describe("following a chat", () => {
  it("tells preview listeners which events are replayed and never delivers duplicates", () => {
    ready();
    chats([info("idle")]);
    const listener = vi.fn();
    const off = chatsModule.onNewChatEvents("c1", listener);
    const first = ev(1, "a");
    const second = ev(2, "b");
    say({ t: "chatevents", chatId: "c1", events: [first], replay: true });
    say({ t: "chatevents", chatId: "c1", events: [first, second], replay: false });
    expect(listener.mock.calls).toEqual([[first, true], [second, false]]);
    off();
    say({ t: "chatevents", chatId: "c1", events: [ev(3, "c")], replay: false });
    expect(listener).toHaveBeenCalledTimes(2);
  });
  it("opens it from the start, resumes from the last event after a reconnect, and closes it when left", () => {
    ready();
    chats([info("idle")]);
    const unfollow = followChat("c1");
    expect(opens()).toEqual([{ t: "chatopen", chatId: "c1", afterSeq: 0 }]);

    say({ t: "chatevents", chatId: "c1", events: [ev(1, "a"), ev(2, "b")], replay: true });
    say({ t: "chatevents", chatId: "c1", events: [ev(3, "c")], replay: false });
    expect(getChatSession("c1")?.model.lastSeq).toBe(3);

    // The link drops and comes back: nothing is asked until the new connection lists its chats...
    link.sent = [];
    ready();
    expect(opens()).toEqual([]);
    // ...then the chat is opened again from the last event the phone has.
    chats([info("idle")]);
    expect(opens()).toEqual([{ t: "chatopen", chatId: "c1", afterSeq: 3 }]);
    // The delta arrives, overlapping the last event the phone had: nothing is shown twice.
    say({ t: "chatevents", chatId: "c1", events: [ev(3, "c"), ev(4, "d")], replay: true });
    const agent = getChatSession("c1")?.model.items.filter((i) => i.type === "agent");
    expect(agent).toHaveLength(1);
    expect(agent?.[0].type === "agent" && agent[0].text).toBe("abcd");

    link.sent = [];
    unfollow();
    expect(link.sent).toEqual([{ t: "chatclose", chatId: "c1" }]);
  });

  it("follows a chat waiting on a permission even when no screen shows it", () => {
    ready();
    chats([info("waiting")]);
    expect(opens()).toHaveLength(1);
    // The answer arrives: it stops being followed.
    link.sent = [];
    chats([info("idle")]);
    expect(link.sent).toEqual([{ t: "chatclose", chatId: "c1" }]);
  });

  it("says the open question in the list row and sends the answer checked", async () => {
    ready();
    chats([info("waiting")]);
    const ask = { seq: 1, at: 0, kind: "ask", requestId: "q1", message: "Which database?", schema: {} };
    say({ t: "chatevents", chatId: "c1", events: [ask], replay: true });
    expect(chatsModule.pendingPermissionTitle(getChatSession("c1"), info("waiting"))).toBe("Which database?");
    expect(await chatsModule.answerChatAsk("c1", "q1", "accept", { question_0: "SQLite" })).toBe(true);
    expect(link.sent[link.sent.length - 1]).toEqual({ t: "chatask", chatId: "c1", requestId: "q1", action: "accept", content: { question_0: "SQLite" } });
    link.online = false;
    expect(await chatsModule.answerChatAsk("c1", "q1", "decline")).toBe(false);
  });

  it("does not open the same chat twice, or one the desktop no longer lists", () => {
    ready();
    chats([info("idle")]);
    const a = followChat("c1");
    const b = followChat("c1");
    expect(opens()).toHaveLength(1);
    a();
    expect(link.sent.filter((m) => (m as ClientMsg).t === "chatclose")).toHaveLength(0);
    b();
    chats([]);
    link.sent = [];
    followChat("gone")();
    expect(link.sent).toEqual([]);
  });
});

describe("paged history", () => {
  const user = (seq: number, text: string) => ({ seq, at: 0, kind: "user", text });
  const texts = () => getChatSession("c1")?.model.items.flatMap((i) => (i.type === "user" ? [i.text] : []));
  it("asks for the newest page only when the desktop pages, and folds a split replay in one go", () => {
    say({ t: "ready", deviceName: "Phone", hostName: "PC", caps: ["chat", "chatPaging"] });
    chats([info("idle")]);
    followChat("c1");
    expect(opens()).toEqual([{ t: "chatopen", chatId: "c1", afterSeq: 0, paged: true }]);
    // Two chunks of one replay: nothing shows until the last one is in.
    say({ t: "chatevents", chatId: "c1", events: [user(10, "ten")], replay: true, partial: true });
    expect(getChatSession("c1")).toBeUndefined();
    say({ t: "chatevents", chatId: "c1", events: [user(11, "eleven")], replay: true, hasMore: true, firstSeq: 10 });
    expect(texts()).toEqual(["ten", "eleven"]);
    expect(getChatSession("c1")?.older).toEqual({ has: true, firstSeq: 10, loading: false });
  });

  it("does not page an older desktop", () => {
    ready();
    chats([info("idle")]);
    followChat("c1");
    expect(opens()).toEqual([{ t: "chatopen", chatId: "c1", afterSeq: 0 }]);
  });

  it("fetches an older page and puts it in front", () => {
    say({ t: "ready", deviceName: "Phone", hostName: "PC", caps: ["chat", "chatPaging"] });
    chats([info("idle")]);
    followChat("c1");
    say({ t: "chatevents", chatId: "c1", events: [user(10, "ten")], replay: true, hasMore: true, firstSeq: 10 });
    link.sent = [];
    chatsModule.loadOlderChat("c1");
    chatsModule.loadOlderChat("c1");
    expect(link.sent).toEqual([{ t: "chatolder", chatId: "c1", beforeSeq: 10 }]);
    expect(getChatSession("c1")?.older.loading).toBe(true);
    say({ t: "chatolder", chatId: "c1", events: [user(1, "one")], partial: true, hasMore: true, firstSeq: 1 });
    say({ t: "chatolder", chatId: "c1", events: [user(2, "two")], hasMore: false, firstSeq: 1 });
    expect(texts()).toEqual(["one", "two", "ten"]);
    expect(getChatSession("c1")?.older).toEqual({ has: false, firstSeq: 1, loading: false });
    // A live event after it still lands at the end, and a reconnect resumes from it.
    say({ t: "chatevents", chatId: "c1", events: [user(11, "eleven")], replay: false });
    expect(texts()).toEqual(["one", "two", "ten", "eleven"]);
    link.sent = [];
    say({ t: "ready", deviceName: "Phone", hostName: "PC", caps: ["chat", "chatPaging"] });
    chats([info("idle")]);
    expect(opens()).toEqual([{ t: "chatopen", chatId: "c1", afterSeq: 11, paged: true }]);
  });
});

describe("the send queue", () => {
  it("retries an unacknowledged prompt with the same receipt after reconnect", async () => {
    const modernReady = () => say({ t: "ready", deviceName: "Phone", hostName: "PC", caps: ["chat", "chatPromptAck"] });
    modernReady();
    chats([info("idle")]);
    const stop = followChat("c1");
    say({ t: "chatevents", chatId: "c1", events: [], replay: true });
    sendChatPrompt("c1", "A");
    sendChatPrompt("c1", "B");
    await Promise.resolve();
    const first = prompts()[0] as Extract<ClientMsg, { t: "chatprompt" }>;
    expect(first.requestId).toMatch(/^\d+-/);
    modernReady();
    chats([info("idle")]);
    say({ t: "chatevents", chatId: "c1", events: [], replay: true });
    expect(prompts()).toEqual([first, first]);
    say({ t: "chatpromptack", chatId: "c1", requestId: first.requestId! });
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "user", text: "A" }, { seq: 2, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: false });
    expect(prompts()).toHaveLength(3);
    expect(prompts()[2]).toMatchObject({ text: "B", requestId: expect.any(String) });
    expect((prompts()[2] as ClientMsg & { requestId: string }).requestId).not.toBe(first.requestId);
    stop();
  });
  it("requeues only the chat named by a correlated refusal", async () => {
    say({ t: "ready", deviceName: "Phone", hostName: "PC", caps: ["chat", "chatPromptAck"] });
    chats([info("idle"), info("idle", { chatId: "c2", tabId: "t2" })]);
    sendChatPrompt("c1", "A");
    sendChatPrompt("c2", "B");
    await Promise.resolve();
    const second = prompts()[1] as Extract<ClientMsg, { t: "chatprompt" }>;
    say({ t: "chatpromptack", chatId: "c2", requestId: second.requestId!, message: "agent_busy" });
    expect(getChatSession("c2")?.queued.map((q) => q.text)).toEqual(["B"]);
    expect(getChatSession("c1")?.sentText).toBe("A");
  });
  it("preserves an uncertain delivery to an old server without retrying automatically", async () => {
    ready();
    chats([info("idle")]);
    sendChatPrompt("c1", "A");
    await Promise.resolve();
    ready();
    chats([info("idle")]);
    say({ t: "chatevents", chatId: "c1", events: [], replay: true });
    expect(getChatSession("c1")?.queued.map((q) => q.text)).toEqual(["A"]);
    expect(getChatSession("c1")?.deliveryUncertain).toBe(true);
    expect(prompts()).toHaveLength(1);
    expect(link.toasts).toHaveLength(1);
  });
  it("holds a message while the agent works and sends it when it is idle", async () => {
    ready();
    chats([info("busy")]);
    const stop = followChat("c1");
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "user", text: "primo" }], replay: true });
    sendChatPrompt("c1", "  dopo  ");
    expect(prompts()).toEqual([]);

    // The list says idle before the turn's end reached the phone: the phone's own events still say busy, so it waits.
    chats([info("idle")]);
    await Promise.resolve();
    expect(prompts()).toEqual([]);

    say({ t: "chatevents", chatId: "c1", events: [{ seq: 2, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: false });
    await Promise.resolve();
    expect(prompts()).toEqual([{ t: "chatprompt", chatId: "c1", text: "dopo" }]);
    stop();
  });

  it("puts a prompt the desktop refused as busy back first and resends it after the turn", async () => {
    ready();
    chats([info("idle")]);
    const stop = followChat("c1");
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: true });
    sendChatPrompt("c1", "uno");
    sendChatPrompt("c1", "due");
    await Promise.resolve();
    expect(prompts()).toHaveLength(1);

    // The refusal names no chat: it belongs to the one message in flight.
    say({ t: "error", message: "agent_busy: still working", fatal: false });
    expect(getChatSession("c1")?.queued.map((q) => q.text)).toEqual(["uno", "due"]);
    // Not again until the agent has moved on.
    chats([info("idle")]);
    await Promise.resolve();
    expect(prompts()).toHaveLength(1);

    say({ t: "chatevents", chatId: "c1", events: [{ seq: 2, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: false });
    await Promise.resolve();
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toEqual({ t: "chatprompt", chatId: "c1", text: "uno" });
    expect(link.toasts).toEqual([]);
    stop();
  });

  it("says so when a busy refusal can't be tied to a message", () => {
    ready();
    chats([info("idle")]);
    say({ t: "error", message: "agent_busy", fatal: false });
    expect(link.toasts).toHaveLength(1);
  });

  it("keeps following a chat with queued messages after its screen closes", () => {
    ready();
    chats([info("busy")]);
    const stop = followChat("c1");
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "user", text: "primo" }], replay: true });
    sendChatPrompt("c1", "dopo");
    stop();
    expect(link.sent.some((m) => (m as ClientMsg).t === "chatclose")).toBe(false);
  });

  it("sends the next queued message only after the previous one has started its turn", async () => {
    ready();
    chats([info("idle")]);
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: true });
    sendChatPrompt("c1", "uno");
    sendChatPrompt("c1", "due");
    await Promise.resolve();
    expect(prompts()).toHaveLength(1);

    // The desktop says idle again but nothing new happened yet: still one.
    chats([info("idle")]);
    expect(prompts()).toHaveLength(1);

    // The turn ran and ended: now the second goes.
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 2, at: 0, kind: "user", text: "uno" }, { seq: 3, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: false });
    await Promise.resolve();
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toEqual({ t: "chatprompt", chatId: "c1", text: "due" });
  });

  it("sends an attachment-only message with its files", async () => {
    ready();
    chats([info("idle")]);
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: true });
    const files = [{ id: "u1", name: "a.png", mime: "image/png" }];
    sendChatPrompt("c1", "  ", files);
    await Promise.resolve();
    expect(prompts()).toEqual([{ t: "chatprompt", chatId: "c1", text: "", attachments: files }]);
    sendChatPrompt("c1", "");
    expect(getChatSession("c1")?.queued).toEqual([]);
  });

  it("keeps a message the link refused and sends it after the next ready", async () => {
    ready();
    chats([info("idle")]);
    say({ t: "chatevents", chatId: "c1", events: [{ seq: 1, at: 0, kind: "turnEnd", stopReason: "end_turn" }], replay: true });
    link.online = false;
    sendChatPrompt("c1", "perso");
    await new Promise((r) => setTimeout(r, 0));
    expect(prompts()).toEqual([]);

    link.online = true;
    ready();
    chats([info("idle")]);
    await new Promise((r) => setTimeout(r, 0));
    expect(prompts()).toEqual([{ t: "chatprompt", chatId: "c1", text: "perso" }]);
  });
});

describe("plain commands", () => {
  it("cancel goes straight out", () => {
    cancelChat("c1");
    expect(link.sent).toEqual([{ t: "chatcancel", chatId: "c1" }]);
  });
});

describe("picking the new chat", () => {
  const pick = (list: ChatInfo[], known: string[], expect?: { agent: string; cwd?: string }) => chatsModule.pickNewChat(list, new Set(known), expect)?.chatId;
  const a = info("idle", { chatId: "a", agent: "claude", cwd: "C:\\Work\\app\\" });
  const b = info("idle", { chatId: "b", agent: "codex", cwd: "/x" });
  const c = info("idle", { chatId: "c", agent: "claude", cwd: "/other" });

  it("takes the first unknown chat without an expectation", () => {
    expect(pick([a, b, c], ["a"])).toBe("b");
    expect(pick([a], ["a"])).toBeUndefined();
  });
  it("keeps to the asked agent and prefers the asked folder", () => {
    expect(pick([b, c, a], [], { agent: "claude", cwd: "c:/work/APP" })).toBe("a");
    expect(pick([b, c], [], { agent: "claude", cwd: "/nowhere" })).toBe("c");
    expect(pick([b], [], { agent: "claude" })).toBeUndefined();
  });
});

describe("/clear", () => {
  it("keeps the wait up while the chat is out of the list, until the fresh chat is on screen", () => {
    ready();
    chats([info("idle")]);
    chatsModule.clearChat("c1");
    expect(link.sent).toContainEqual({ t: "chatclear", chatId: "c1" });
    chats([]);
    expect(chatsModule.recentClearTab()).toBe("t1");
    chats([info("idle", { chatId: "c2" })]);
    expect(chatsModule.recentClearTab()).toBe("t1");
    chatsModule.consumeClear();
    expect(chatsModule.recentClearTab()).toBeNull();
  });

  it("ends the wait when a renewed chat leaves the list and comes back under its id with a new session", () => {
    vi.useFakeTimers();
    try {
      ready();
      chats([info("idle", { sessionId: "s1" })]);
      chatsModule.clearChat("c1");
      // The desktop drops the chat while the new session starts (nothing on screen holds it: the wait screen shows).
      chats([]);
      expect(chatsModule.recentClearTab()).toBe("t1");
      chats([info("idle", { sessionId: "s2" })]);
      expect(chatsModule.recentClearTab()).toBeNull();
      vi.advanceTimersByTime(60_000);
      expect(link.toasts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up with a toast when the desktop never brings the chat back", () => {
    vi.useFakeTimers();
    try {
      ready();
      chats([info("idle")]);
      chatsModule.clearChat("c1");
      vi.advanceTimersByTime(44_000);
      expect(chatsModule.recentClearTab()).toBe("t1");
      vi.advanceTimersByTime(1_000);
      expect(chatsModule.recentClearTab()).toBeNull();
      expect(link.toasts).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the wait at once when the message can't leave the phone", async () => {
    link.online = false;
    ready();
    chats([info("idle")]);
    chatsModule.clearChat("c1");
    await vi.waitFor(() => expect(link.toasts).toHaveLength(1));
    expect(chatsModule.recentClearTab()).toBeNull();
  });

  it("shows a saved chat in the tab of the one on screen", () => {
    ready();
    chats([info("idle", { sessionId: "s1" })]);
    chatsModule.resumeInChat("c1", { cwd: "/y", sessionId: "s9", cli: "codex" }, "Old one");
    expect(link.sent).toContainEqual(expect.objectContaining({ t: "resume", cwd: "/y", sessionId: "s9", cli: "codex", view: "chat", inChat: "c1" }));
    // The app follows the resumed session by its id, which may already be open in another tab.
    expect(chatsModule.recentClearTab()).toBeNull();
  });

  it("a new chat replaces an idle one, and leaves a working one in the background", () => {
    ready();
    chats([info("idle")]);
    chatsModule.newChatInTab(info("idle"), false);
    expect(link.sent).toContainEqual({ t: "chatclear", chatId: "c1" });
    link.sent = [];
    chatsModule.newChatInTab(info("busy"), true);
    expect(link.sent).toContainEqual(expect.objectContaining({ t: "newchat", cli: "claude", cwd: "/x", inChat: "c1" }));
    expect(link.sent).not.toContainEqual({ t: "chatclear", chatId: "c1" });
  });
});
