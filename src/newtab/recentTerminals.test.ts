import { beforeEach, describe, expect, it, vi } from "vitest";

/** What "localStorage" holds, as the list store would read it back. */
let saved: unknown[] = [];
vi.mock("../lib/createListStore", () => ({
  createListStore: (_key: string, validate: (x: unknown) => boolean) => {
    let cache = saved.filter(validate);
    return { get: () => cache, set: (next: unknown[]) => (cache = next), subscribe: () => () => {} };
  },
}));

describe("recentTerminals", () => {
  beforeEach(() => {
    saved = [];
    vi.resetModules();
  });

  it("still reads entries saved before kind and agent existed", async () => {
    saved = [{ cwd: "/a/proj", name: "proj", command: "npm test", at: 1 }];
    const { listRecentTerminals } = await import("./recentTerminals");
    expect(listRecentTerminals()).toHaveLength(1);
  });

  it("records an agent with no command and replaces the folder's earlier entry", async () => {
    const { recordRecentTerminal, recordRecentAgent, listRecentTerminals } = await import("./recentTerminals");
    recordRecentTerminal("/a/proj", undefined, "npm test");
    recordRecentAgent("/a/proj", undefined, "chat", "claude");
    const [entry, ...rest] = listRecentTerminals();
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({ cwd: "/a/proj", command: "", kind: "chat", agent: "claude" });
  });

  it("treats the host pseudo-shell as the default shell", async () => {
    const { recordRecentTerminal, recordRecentAgent, listRecentTerminals } = await import("./recentTerminals");
    recordRecentTerminal("/a/proj", undefined, "npm test");
    recordRecentAgent("/a/proj", "host", "chat", "claude");
    const list = listRecentTerminals();
    expect(list).toHaveLength(1);
    expect(list[0].shell).toBeUndefined();
  });

  it("dedups Windows paths by separator, case and trailing slash", async () => {
    const { recordRecentTerminal, listRecentTerminals } = await import("./recentTerminals");
    recordRecentTerminal("C:\\Users\\Me\\Proj", undefined, "a");
    recordRecentTerminal("c:/users/me/proj\\", undefined, "b");
    expect(listRecentTerminals()).toHaveLength(1);
  });

  it("describes a chat entry by its agent", async () => {
    const { recentDetail } = await import("./recentDetail");
    const t = (key: string, vars?: Record<string, string | number>) => `${key}:${vars?.agent}`;
    expect(recentDetail({ command: "ls", kind: "command" }, t as never)).toBe("ls");
    expect(recentDetail({ command: "", kind: "chat", agent: "claude" }, t as never)).toMatch(/^newTab\.recentChat:/);
  });
});
