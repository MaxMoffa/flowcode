import { describe, expect, it, vi } from "vitest";
import { windowSnapshot, type WindowSnapshotState } from "./windowSnapshot";
import { makeTermTab } from "../tabs/tabState";

describe("window session snapshot", () => {
  it("keeps restored scrollback and skips virgin terminals and transient tabs", () => {
    const serialize = vi.fn(() => "new shell prompt");
    const state: WindowSnapshotState = {
      tabs: [makeTermTab("virgin", "/work"), makeTermTab("restored", "/work"), { ...makeTermTab("dialog", "/work"), dialog: true }, { kind: "editor", id: "e", path: "/work/a", label: "a" }],
      activeTabId: "e", tabGroups: [], restoreContent: true, restoredTabIds: new Set(["restored"]),
      terminals: new Map([["restored", { wasUsed: () => false, serialize, getPtyId: () => null, serializedSeq: () => 0 }]]),
      restoredContent: new Map([["restored", "original scrollback"]]), shellOf: () => "bash",
    };
    const snapshot = windowSnapshot(state);
    expect(snapshot.activeIndex).toBe(1);
    expect(snapshot.tabs).toEqual([
      expect.objectContaining({ kind: "terminal", content: "original scrollback", shell: "bash" }),
      { kind: "editor", path: "/work/a", label: "a" },
    ]);
    expect(serialize).not.toHaveBeenCalled();
  });
  it("saves the running session and the seq of the serialized text", () => {
    let seq = 0;
    const state: WindowSnapshotState = {
      tabs: [makeTermTab("used", "/work"), makeTermTab("restored", "/work")],
      activeTabId: "used", tabGroups: [], restoreContent: true, restoredTabIds: new Set(["restored"]),
      terminals: new Map([
        ["used", { wasUsed: () => true, serialize: () => ((seq = 7), "text"), getPtyId: () => "p1", serializedSeq: () => seq }],
        ["restored", { wasUsed: () => false, serialize: () => "", getPtyId: () => "p2", serializedSeq: () => 3 }],
      ]),
      restoredContent: new Map([["restored", "old"]]), shellOf: () => undefined,
    };
    const [used, restored] = windowSnapshot(state).tabs;
    expect(used).toMatchObject({ content: "text", ptyId: "p1", seq: 7 });
    expect(restored).toMatchObject({ content: "old", ptyId: "p2", seq: undefined });
  });
  it("saves the session a terminal is still taking over", () => {
    const state: WindowSnapshotState = {
      tabs: [makeTermTab("mounted", "/work"), makeTermTab("unmounted", "/work")],
      activeTabId: "mounted", tabGroups: [], restoreContent: true, restoredTabIds: new Set(["mounted", "unmounted"]),
      terminals: new Map([["mounted", { wasUsed: () => true, serialize: () => "text", getPtyId: () => null, serializedSeq: () => 5 }]]),
      restoredContent: new Map(), shellOf: () => undefined,
      attaching: new Map([["mounted", { ptyId: "p1", snapshot: "text", afterSeq: 5 }], ["unmounted", { ptyId: "p2", snapshot: "other", afterSeq: 9 }]]),
    };
    const [mounted, unmounted] = windowSnapshot(state).tabs;
    expect(mounted).toMatchObject({ content: "text", ptyId: "p1", seq: 5 });
    expect(unmounted).toMatchObject({ content: "other", ptyId: "p2", seq: 9 });
  });
  it("never saves the chat to rejoin", () => {
    const state: WindowSnapshotState = {
      tabs: [{ kind: "chat", id: "c", agent: "claude", cwd: "/work", label: "Claude", sessionId: "s", rejoinChatId: "chat-1" }],
      activeTabId: "c", tabGroups: [], restoreContent: true, restoredTabIds: new Set(), terminals: new Map(), restoredContent: new Map(), shellOf: () => undefined,
    };
    expect(windowSnapshot(state).tabs[0]).not.toHaveProperty("rejoinChatId");
  });
  it("does not restore a chat that nobody spoke to as an existing session", () => {
    const state: WindowSnapshotState = {
      tabs: [{ kind: "chat", id: "c", agent: "claude", cwd: "/work", label: "Claude", talked: false, sessionId: "not-on-disk", lastActiveAt: 100 }],
      activeTabId: "c", tabGroups: [], restoreContent: true, restoredTabIds: new Set(), terminals: new Map(), restoredContent: new Map(), shellOf: () => undefined,
    };
    expect(windowSnapshot(state).tabs[0]).toMatchObject({ kind: "chat", sessionId: undefined, lastActiveAt: undefined });
  });
});
