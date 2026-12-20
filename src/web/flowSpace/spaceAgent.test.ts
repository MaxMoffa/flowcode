import { describe, expect, it, vi } from "vitest";
import type { RemoteEntry } from "../../remoteHosts/remoteHosts";
import type { ChatItem } from "../../chat/chatModel";
import { clean, clip, scrub } from "./redact";
import { actionsWithinLimits, buildActions, buildView, createViewPusher, guardWrites, MAX_ACTIONS, MAX_PARAMS, type AgentDeps } from "./spaceAgent";
import { feedTerminal, plain, terminalTail } from "./terminalFeed";

const chat = (over: Record<string, unknown> = {}): RemoteEntry => ({ key: "chat:c1", kind: "chat", chat: { chatId: "c1", tabId: "chat-1", agent: "claude", label: "Fix it", cwd: "/w/app", sessionId: "s1", status: "busy", ...over } as never });
const pty = (over: Record<string, unknown> = {}): RemoteEntry => ({ key: "pty:p1", kind: "pty", tab: { ptyId: "p1", tabId: "tab-9", cwd: "/w/app", label: "sh", ...over } as never });

function fakeDeps(entries: RemoteEntry[], over: Partial<AgentDeps> = {}) {
  const sent: string[] = [];
  const items: ChatItem[] = [];
  const api = { send: vi.fn(), setModel: vi.fn(), setMode: vi.fn(), items: () => items };
  const deps = {
    entries: () => entries,
    activeKey: () => entries[0]?.key ?? null,
    caps: () => ["newTabShell"],
    select: vi.fn(),
    start: vi.fn(),
    rename: vi.fn(async () => true),
    closeEntry: vi.fn(),
    input: vi.fn(async (_id: string, data: string) => (sent.push(data), true)),
    chat: vi.fn(() => api),
    tail: vi.fn((): string | null => "line1\nline2"),
    git: { toplevel: vi.fn(async () => "/w/app"), status: vi.fn(async () => ({ branch: "main", head: null, upstream: "origin/main", ahead: 1, behind: 0, staged: [{ path: "a.ts", orig_path: null, status: "M" }], unstaged: [], untracked: [], conflicted: [] })) },
    panels: { current: () => ({ sidebar: null, browser: false }), show: vi.fn() },
    settle: vi.fn(async () => {}),
    ...over,
  } satisfies AgentDeps;
  return { deps: deps as AgentDeps, api, sent, items };
}
const live = () => ({ name: "Flow", signal: new AbortController().signal });
const run = async (deps: AgentDeps, name: string, args: Record<string, unknown>) => buildActions(deps).find((a) => a.name === name)!.run(args, live());

describe("the view", () => {
  it("is never empty, even with no tab", () => {
    const view = buildView({ entries: () => [], activeKey: () => null, chat: () => undefined, panels: { current: () => ({ sidebar: null, browser: false }), show: () => {} } });
    expect(Object.keys(view).length).toBeGreaterThan(0);
    expect(view).toMatchObject({ section: "tabs", title: "Flowcode", tabs: [] });
  });

  it("lists the tabs with id, kind and state, and the open chat's last messages", () => {
    const items: ChatItem[] = Array.from({ length: 9 }, (_, i) => ({ type: i % 2 ? "agent" : "user", id: String(i), text: `message ${i}` }) as ChatItem);
    const { deps } = fakeDeps([chat(), pty({ status: "waiting" })], { chat: () => ({ send: () => {}, items: () => items }) });
    const view = buildView(deps) as { title: string; tabs: { id: string; kind: string; state: string }[]; chat: { agent: string; messages: { role: string; text: string }[] }; activeTab: string };
    expect(view.title).toBe("Fix it");
    expect(view.activeTab).toBe("chat-1");
    expect(view.tabs.map((t) => [t.id, t.kind, t.state])).toEqual([["chat-1", "chat", "busy"], ["tab-9", "terminal", "waiting"]]);
    expect(view.chat.agent).toBe("claude");
    expect(view.chat.messages).toHaveLength(6);
    expect(view.chat.messages[view.chat.messages.length - 1]).toEqual({ role: "user", text: "message 8" });
  });

  it("keeps secrets out of the messages", () => {
    const items = [{ type: "user", id: "1", text: "use ghp_16C7e42F292c6912E7710c838347Ae178B4a please" }] as ChatItem[];
    const { deps } = fakeDeps([chat()], { chat: () => ({ send: () => {}, items: () => items }) });
    expect(JSON.stringify(buildView(deps))).not.toContain("ghp_16C7");
  });

  it("calls the real timers unbound (a browser's setTimeout throws when `this` is not the window)", () => {
    const strict = function (this: unknown, fn: () => void) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      fn();
      return 0;
    };
    vi.stubGlobal("setTimeout", strict);
    try {
      const push = vi.fn();
      const p = createViewPusher(push, 300);
      p.schedule();
      expect(() => p.schedule()).not.toThrow();
      expect(push).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is pushed at once, then debounced, and at once after a route", () => {
    vi.useFakeTimers();
    const push = vi.fn();
    const p = createViewPusher(push, 300);
    p.schedule();
    expect(push).toHaveBeenCalledTimes(1);
    p.schedule();
    p.schedule();
    expect(push).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300);
    expect(push).toHaveBeenCalledTimes(2);
    p.now();
    expect(push).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });
});

describe("the action registry", () => {
  const { deps } = fakeDeps([chat(), pty()]);
  const list = buildActions(deps);

  it("honours the contract's limits and has every kind the plan needs", () => {
    expect(list.length).toBeLessThanOrEqual(MAX_ACTIONS);
    for (const a of list) expect(Object.keys(a.params ?? {}).length).toBeLessThanOrEqual(MAX_PARAMS);
    expect(actionsWithinLimits(list)).toBe(true);
    expect(new Set(list.map((a) => a.kind))).toEqual(new Set(["look", "move", "edit", "out", "delete"]));
  });

  it("makes starting a session and any shell command an out action (agent-host, 9.2)", () => {
    const kind = (n: string) => list.find((a) => a.name === n)?.kind;
    expect(kind("start_session")).toBe("out");
    expect(kind("run_command")).toBe("out");
    expect(kind("git_push")).toBe("out");
    expect(kind("close_tab")).toBe("delete");
  });
});

describe("the actions call what the buttons call", () => {
  it("activate_tab selects the entry", async () => {
    const { deps } = fakeDeps([chat(), pty()]);
    await run(deps, "activate_tab", { tab: "tab-9" });
    expect(deps.select).toHaveBeenCalledWith("pty:p1");
    await expect(run(deps, "activate_tab", { tab: "nope" })).rejects.toThrow(/no tab/);
  });

  it("open_folder shows the tab of the folder, else starts a new one", async () => {
    const { deps } = fakeDeps([chat()]);
    await run(deps, "open_folder", { folder: "/w/app/" });
    expect(deps.select).toHaveBeenCalledWith("chat:c1");
    await run(deps, "open_folder", { folder: "/other" });
    expect(deps.start).toHaveBeenCalledWith({ cwd: "/other" });
  });

  it("switches panels", async () => {
    const { deps } = fakeDeps([]);
    await run(deps, "open_history", {});
    expect(deps.panels.show).toHaveBeenCalledWith("history");
    await run(deps, "switch_panel", { panel: "browser" });
    expect(deps.panels.show).toHaveBeenCalledWith("browser");
    await expect(run(deps, "switch_panel", { panel: "x" })).rejects.toThrow();
  });

  it("read_terminal answers with the tail, bringing the tab forward when nothing was seen", async () => {
    const tail = vi.fn<(id: string, n: number) => string | null>().mockReturnValueOnce(null).mockReturnValueOnce("out");
    const { deps } = fakeDeps([pty()], { tail });
    expect(await run(deps, "read_terminal", { tab: "tab-9", lines: 5 })).toBe("out");
    expect(deps.select).toHaveBeenCalledWith("pty:p1");
    expect(tail).toHaveBeenLastCalledWith("p1", 5);
    await expect(run(deps, "read_terminal", { tab: "chat-1" })).rejects.toThrow(/chat/);
  });

  it("git_changes summarizes the status of the repository", async () => {
    const { deps } = fakeDeps([]);
    const out = (await run(deps, "git_changes", { folder: "/w/app/src" })) as { branch: string; ahead: number; staged: string[] };
    expect(deps.git.toplevel).toHaveBeenCalledWith("/w/app/src");
    expect(out).toMatchObject({ branch: "main", ahead: 1, staged: ["M a.ts"] });
  });

  it("send_prompt, set_model and set_mode go through the chat's own functions", async () => {
    const { deps, api } = fakeDeps([chat()]);
    await run(deps, "send_prompt", { tab: "chat-1", text: " hello " });
    expect(api.send).toHaveBeenCalledWith("hello");
    await run(deps, "set_model", { tab: "chat-1", model: "opus" });
    expect(api.setModel).toHaveBeenCalledWith("opus");
    await run(deps, "set_mode", { tab: "chat-1", mode: "plan" });
    expect(api.setMode).toHaveBeenCalledWith("plan");
    await expect(run(deps, "send_prompt", { tab: "chat-1", text: "  " })).rejects.toThrow(/empty/);
  });

  it("send_prompt brings an unopened chat forward and waits for its view", async () => {
    const api = { send: vi.fn(), items: () => [] };
    const lookup = vi.fn().mockReturnValueOnce(undefined).mockReturnValue(api);
    const { deps } = fakeDeps([chat()], { chat: lookup });
    await run(deps, "send_prompt", { tab: "chat-1", text: "go" });
    expect(deps.select).toHaveBeenCalledWith("chat:c1");
    expect(api.send).toHaveBeenCalledWith("go");
  });

  it("rename_tab sends the rename of the entry's kind", async () => {
    const { deps } = fakeDeps([chat(), pty()]);
    await run(deps, "rename_tab", { tab: "tab-9", name: "build" });
    expect(deps.rename).toHaveBeenCalledWith(expect.objectContaining({ kind: "pty" }), "build");
  });

  it("start_session and open_folder use the new-tab path; close_tab the close handler", async () => {
    const { deps } = fakeDeps([chat()]);
    await run(deps, "start_session", { agent: "codex", folder: "/w/x" });
    expect(deps.start).toHaveBeenCalledWith({ cwd: "/w/x", agent: "codex" });
    await run(deps, "close_tab", { tab: "chat-1" });
    expect(deps.closeEntry).toHaveBeenCalledWith(expect.objectContaining({ key: "chat:c1" }));
  });

  it("run_command types one line and Enter into the terminal; git_push reuses a plain terminal or opens one", async () => {
    const { deps, sent } = fakeDeps([pty()]);
    await run(deps, "run_command", { tab: "tab-9", command: "ls -la\nrm x" });
    expect(deps.input).toHaveBeenCalledWith("p1", "ls -la rm x\r");
    await run(deps, "git_push", { folder: "/w/app" });
    expect(sent[sent.length - 1]).toBe("git push\r");
    await run(deps, "git_push", { folder: "/elsewhere" });
    expect(deps.start).toHaveBeenCalledWith({ cwd: "/elsewhere", command: "git push" });
  });
});

describe("the agent stops when the user types", () => {
  it("refuses writes while the user types or after a stop, lets looks and moves through", () => {
    const { deps } = fakeDeps([chat()]);
    let typed = 1000;
    const list = guardWrites(buildActions(deps), () => typed, () => 1500);
    const byName = (n: string) => list.find((a) => a.name === n)!;
    expect(() => byName("send_prompt").run({ tab: "chat-1", text: "x" }, live())).toThrow(/typing/);
    expect(() => byName("close_tab").run({ tab: "chat-1" }, live())).toThrow(/typing/);
    expect(() => byName("activate_tab").run({ tab: "chat-1" }, live())).not.toThrow();
    typed = 0;
    const stopped = new AbortController();
    stopped.abort();
    expect(() => byName("close_tab").run({ tab: "chat-1" }, { name: "Flow", signal: stopped.signal })).toThrow(/Stopped/);
  });
});

describe("redaction", () => {
  it("hides tokens and known secrets, leaves ordinary text", () => {
    expect(scrub("curl -H 'x: s3cret-key' now", ["s3cret-key"])).toBe("curl -H 'x: [hidden]' now");
    for (const token of ["sk-ant-api03-AbCdEfGh1234567890", "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "AKIAIOSFODNN7EXAMPLE1", "eyJhbGciOiJIUzI1NiJ9", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"]) {
      expect(scrub(`export TOKEN=${token} && run`)).toBe("export TOKEN=[hidden] && run");
    }
    expect(scrub("Authorization: Bearer abcdef")).toBe("Authorization: Bearer [hidden]");
    for (const text of ["Run `cargo test --lib headless` in src-tauri/src", "Dockerfile.backend", "sk-learn", "the 2 failing tests of version 0.47.0"]) expect(scrub(text, ["s3cret-key"])).toBe(text);
  });

  it("clips to one short line", () => {
    expect(clip("  a\n b\t c ", 20)).toBe("a b c");
    expect(clip("abcdefghij", 5)).toBe("abcd…");
    expect(clean("echo s3cret-key   now", 40, ["s3cret-key"])).toBe("echo [hidden] now");
  });

  it("the terminal tail is plain text, cut to lines, and a read of it is scrubbed by the action", async () => {
    feedTerminal("pt-1", "\u001b[32mok\u001b[0m\r\nloading 10%\rloading 100%\r\nTOKEN=ghp_16C7e42F292c6912E7710c838347Ae178B4a\r\n");
    expect(plain("\u001b]0;title\u0007hi")).toBe("hi");
    expect(terminalTail("pt-1", 2)).toBe("loading 100%\nTOKEN=ghp_16C7e42F292c6912E7710c838347Ae178B4a");
    expect(terminalTail("never", 5)).toBeNull();
    const { deps } = fakeDeps([pty({ ptyId: "pt-1" })], { tail: terminalTail });
    const out = String(await run(deps, "read_terminal", { tab: "tab-9", lines: 3 }));
    expect(out).toContain("loading 100%");
    expect(out).not.toContain("ghp_16C7");
  });
});
