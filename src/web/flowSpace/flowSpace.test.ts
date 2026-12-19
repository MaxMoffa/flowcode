import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readString, writeString } from "../../lib/storage";
import * as storage from "../../lib/storage";
import { cleanStored, hydrateStorage } from "./boot";
import { isFlowShortcut } from "./flowState";
import { parseRoute, routeOfEntry, summarize, visitRefOfEntry } from "./useSpace";
import type { RemoteEntry } from "../../remoteHosts/remoteHosts";

const key = (code: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>> = {}) => ({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, code, ...mods });

describe("shortcuts of Flow", () => {
  it("claims Ctrl J, Ctrl K and Alt N only", () => {
    expect(isFlowShortcut(key("KeyJ", { ctrlKey: true }))).toBe(true);
    expect(isFlowShortcut(key("KeyK", { metaKey: true }))).toBe(true);
    expect(isFlowShortcut(key("KeyN", { altKey: true }))).toBe(true);
    // Everything else still reaches Flowcode and the terminal.
    expect(isFlowShortcut(key("KeyK", { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isFlowShortcut(key("KeyN", { altKey: true, ctrlKey: true }))).toBe(false);
    expect(isFlowShortcut(key("KeyC", { ctrlKey: true }))).toBe(false);
    expect(isFlowShortcut(key("KeyW", { ctrlKey: true }))).toBe(false);
    expect(isFlowShortcut(key("KeyJ"))).toBe(false);
  });
});

describe("routes of the address of Flow", () => {
  it("maps the intents and the deep routes of /flow/resolve", () => {
    expect(parseRoute("/new-chat")).toEqual({ kind: "intent" });
    expect(parseRoute("/new-terminal")).toEqual({ kind: "intent" });
    expect(parseRoute("/open-folder")).toEqual({ kind: "intent" });
    expect(parseRoute("/tab/tab-3")).toEqual({ kind: "tab", tabId: "tab-3" });
    expect(parseRoute("/chat/claude/abc-1")).toEqual({ kind: "chat", cli: "claude", session: "abc-1" });
    expect(parseRoute("/folder/9f2c")).toEqual({ kind: "folder", hash: "9f2c" });
    for (const other of ["/", "", "/chat/claude", "/tab", "/nope/1/2", "/tab/a/b"]) expect(parseRoute(other), other).toEqual({ kind: "none" });
  });

  const chat = (status?: string, sessionId: string | null = "s1"): RemoteEntry => ({ key: "c", kind: "chat", chat: { chatId: "c1", tabId: "chat-1", agent: "claude", label: "Fix it", cwd: "/w", sessionId: sessionId ?? undefined, status } as never });
  const pty = (status?: string): RemoteEntry => ({ key: "p", kind: "pty", tab: { ptyId: "p1", tabId: "tab-9", cwd: "/w", label: "sh", status } as never });

  it("gives every tab the route Flow resolves back to it", () => {
    expect(routeOfEntry(chat())).toBe("/chat/claude/s1");
    expect(routeOfEntry(chat(undefined, null))).toBe("/tab/chat-1");
    expect(routeOfEntry(pty())).toBe("/tab/tab-9");
    expect(routeOfEntry(undefined)).toBe("/");
    expect(visitRefOfEntry(chat())).toBe("chat:claude:s1");
    expect(visitRefOfEntry(pty())).toBeNull();
    expect(visitRefOfEntry(chat(undefined, null))).toBeNull();
  });

  it("summarises who needs the user", () => {
    expect(summarize([])).toEqual({ state: "ok", label: "", waiting: 0 });
    expect(summarize([chat("busy"), pty("idle")])).toMatchObject({ state: "sync", label: "1 agent working" });
    expect(summarize([chat("busy"), chat("waiting"), pty("waiting")])).toMatchObject({ state: "wait", waiting: 2, label: "2 agents waiting for you" });
  });
});

describe("what Flow kept", () => {
  it("keeps only strings", () => {
    expect(cleanStored({ a: "1", b: 2, c: null, d: "x" })).toEqual({ a: "1", d: "x" });
    for (const bad of [undefined, null, "str", 3, ["a"]]) expect(cleanStored(bad)).toEqual({});
  });
});

describe("the page never touches the browser storage outside lib/storage.ts", () => {
  it("has no direct use in the sources", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !path.replace(/\\/g, "/").endsWith("src/lib/storage.ts")) {
          // Code only: comments may name it.
          const code = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
          if (/\b(localStorage|sessionStorage)\b/.test(code)) hits.push(path);
        }
      }
    };
    walk(join(process.cwd(), "src"));
    expect(hits).toEqual([]);
  });
});

describe("hydration never writes before Flow's store answered", () => {
  let undo: () => void = () => {};
  afterEach(() => {
    undo();
    vi.useRealTimers();
  });
  const install = async (get: () => Promise<{ ok: true; value: unknown } | { ok: false }>, persist: (all: Record<string, string>) => void) => {
    await hydrateStorage(get, persist, 5000);
    undo = () => storage.installSpaceStorage({}, null)();
  };

  it("timeout: works in memory, writes nothing", async () => {
    const persist = vi.fn();
    await install(async () => ({ ok: false }), persist);
    writeString("flowcode.a", "1");
    expect(readString("flowcode.a")).toBe("1");
    expect(persist).not.toHaveBeenCalled();
  });

  it("answered with no value: an empty store, so it writes", async () => {
    const persist = vi.fn();
    await install(async () => ({ ok: true, value: undefined }), persist);
    writeString("flowcode.a", "1");
    expect(persist).toHaveBeenCalledWith({ "flowcode.a": "1" });
  });

  it("late answer: merges under what the user changed, then writes", async () => {
    vi.useFakeTimers();
    const persist = vi.fn();
    let calls = 0;
    await install(async () => (++calls === 1 ? { ok: false } : { ok: true, value: { "flowcode.a": "kept", "flowcode.b": "kept", bad: 3 } }), persist);
    writeString("flowcode.a", "mine");
    expect(persist).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(readString("flowcode.a")).toBe("mine");
    expect(readString("flowcode.b")).toBe("kept");
    expect(persist).toHaveBeenLastCalledWith({ "flowcode.a": "mine", "flowcode.b": "kept" });
    writeString("flowcode.c", "2");
    expect(persist).toHaveBeenLastCalledWith({ "flowcode.a": "mine", "flowcode.b": "kept", "flowcode.c": "2" });
    expect(calls).toBe(2);
  });

  it("a second failure leaves it in memory", async () => {
    vi.useFakeTimers();
    const persist = vi.fn();
    await install(async () => ({ ok: false }), persist);
    await vi.advanceTimersByTimeAsync(20000);
    writeString("k", "v");
    expect(persist).not.toHaveBeenCalled();
  });
});
