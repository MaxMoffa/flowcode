import { describe, expect, it } from "vitest";
import type { RemoteEntry } from "../../shared/remoteEntries";
import { placeGroup, placeTab } from "../tabs/tabGroups";
import { applyDraft, dragGroup, dragTab, groupMoveOp, stepItems, stripGroups, stripItems, tabMoveOp, windowEntries, type MoveOp, type StripItem } from "./remoteReorder";

/** "a:G b:G c": terminals a, b (group G) and c, at the odd positions of their PC's strip (a file tab sits before each). */
const strip = (spec: string, window = "w1", collapsed = false): RemoteEntry[] =>
  spec.split(" ").map((s, i) => {
    const [id, group] = s.split(":");
    return { key: id, kind: "pty", tab: { ptyId: id, tabId: id, window, label: id, cwd: "/", cols: 80, rows: 24, order: i * 2 + 1, ...(group ? { group: { id: group, name: group, color: "blue", collapsed } } : {}) } };
  });
const show = (items: readonly StripItem[]) => items.map((i) => (i.group ? `${i.id}:${i.group}` : i.id)).join(" ");

/** What the PC's window does with the message, on its full strip (files included). */
function host(entries: RemoteEntry[], key: string, op: MoveOp): string {
  const items = stripItems(entries).flatMap((i): StripItem[] => [{ id: `file-${i.id}`, group: undefined }, i]);
  // A file can't sit inside a group: the PC keeps groups in one piece, so those before a non-first member go first.
  const full = [...items];
  const target = full[op.index].id;
  const next = op.wholeGroup ? placeGroup(full, full.find((i) => i.id === key)!.group!, target) : placeTab(full, stripGroups(entries), key, target, op.group || undefined);
  return show(next.filter((i) => !i.id.startsWith("file-")));
}

describe("tab moves", () => {
  const cases: [string, string, string, string][] = [
    ["a b c", "a", "c", "b c a"],
    ["a b c", "c", "a", "c a b"],
    ["a b c", "b", "c", "a c b"],
    ["a b c:G", "a", "c", "b c:G a:G"],
  ];
  it.each(cases)("%s: %s over %s", (spec, id, over, result) => {
    const entries = strip(spec);
    const { items } = dragTab(stripItems(entries), stripGroups(entries), id, { kind: "tab", id: over, rightHalf: true });
    expect(show(items)).toBe(result);
    expect(host(entries, id, tabMoveOp(entries, items, id)!)).toBe(result);
  });
  it("sends the PC's own position of the tab it lands by", () => {
    const entries = strip("a b c");
    expect(tabMoveOp(entries, [{ id: "b" }, { id: "c" }, { id: "a" }], "a")).toEqual({ kind: "move", index: 5, group: "" });
  });
  it("only leaves the group when it stays in place", () => {
    const entries = strip("a:G b:G c");
    const op = tabMoveOp(entries, [{ id: "a", group: "G" }, { id: "b" }, { id: "c" }], "b");
    expect(op).toEqual({ kind: "move", index: 3, group: "" });
  });
  it("is nothing when the tab came back", () => {
    const entries = strip("a b");
    expect(tabMoveOp(entries, stripItems(entries), "a")).toBeNull();
  });
  it("a collapsed group takes the tab on release", () => {
    const entries = strip("a:G b:G", "w1", true).concat(strip("c"));
    const out = dragTab(stripItems(entries), stripGroups(entries), "c", { kind: "chip", group: "G", rightHalf: false });
    expect(out.into).toBe("G");
    expect(show(out.items)).toBe("a:G b:G c");
  });
});

describe("group moves", () => {
  it("goes past a tab and back", () => {
    const entries = strip("a:G b:G c d");
    const right = dragGroup(stripItems(entries), "G", { kind: "tab", id: "c", rightHalf: true });
    expect(show(right)).toBe("c a:G b:G d");
    expect(groupMoveOp(entries, right, "G")).toEqual({ kind: "move", index: 5, wholeGroup: true });
    const back = strip("c a:G b:G d");
    const left = dragGroup(stripItems(back), "G", { kind: "tab", id: "c", rightHalf: false });
    expect(show(left)).toBe("a:G b:G c d");
    expect(groupMoveOp(back, left, "G")).toEqual({ kind: "move", index: 1, wholeGroup: true });
  });
});

describe("the shown strip", () => {
  it("keeps other windows where they are", () => {
    const entries = [...strip("x", "w0"), ...strip("a b"), ...strip("y", "w2")];
    expect(windowEntries(entries, "a").map((e) => e.key)).toEqual(["a", "b"]);
    expect(applyDraft(entries, [{ id: "b" }, { id: "a" }]).map((e) => e.key)).toEqual(["x", "b", "a", "y"]);
  });
  it("skips tabs that went and keeps new ones", () => {
    expect(applyDraft(strip("a c"), [{ id: "b" }, { id: "c" }, { id: "a" }]).map((e) => e.key)).toEqual(["c", "a"]);
    expect(applyDraft(strip("a b n"), [{ id: "b" }, { id: "a" }]).map((e) => e.key)).toEqual(["b", "a", "n"]);
  });
  it("steps over a collapsed group", () => {
    const entries = [...strip("c"), ...strip("a:G b:G", "w1", true), ...strip("d")];
    expect(show(stepItems(entries, "d", -1)!)).toBe("d c a:G b:G");
    expect(stepItems(entries, "c", -1)).toBeNull();
  });
});
