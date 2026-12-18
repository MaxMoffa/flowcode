import { describe, expect, it } from "vitest";
import {
  collapseFallback,
  dissolveGroup,
  groupAttention,
  groupTabs,
  moveGroupTo,
  moveTabNextTo,
  moveTabToEnd,
  moveTabToGroup,
  nextGroupColor,
  normalizeGroups,
  pruneGroups,
  sanitizeGroups,
  ungroupTab,
  visibleTabs,
  type Groupable,
  type TabGroup,
} from "./tabGroups";

const g = (id: string, collapsed = false): TabGroup => ({ id, name: id, color: "blue", collapsed });
const tabs = (spec: string): Groupable[] =>
  spec.split(" ").map((s) => {
    const [id, group] = s.split(":");
    return group ? { id, group } : { id };
  });
const ids = (list: Groupable[]) => list.map((t) => (t.group ? `${t.id}:${t.group}` : t.id)).join(" ");

describe("normalizeGroups", () => {
  it("keeps the same array when already contiguous", () => {
    const list = tabs("a b:G c:G d");
    expect(normalizeGroups(list, [g("G")])).toBe(list);
  });
  it("pulls members together at the first one", () => {
    expect(ids(normalizeGroups(tabs("a:G b c:G d"), [g("G")]))).toBe("a:G c:G b d");
  });
  it("drops unknown groups", () => {
    expect(ids(normalizeGroups(tabs("a:X b"), []))).toBe("a b");
  });
});

describe("groupTabs", () => {
  it("gathers the picked tabs where the first is", () => {
    expect(ids(groupTabs(tabs("a b c d"), ["b", "d"], "G"))).toBe("a b:G d:G c");
  });
  it("takes tabs out of their old group", () => {
    expect(ids(groupTabs(tabs("a:H b:H c"), ["b", "c"], "G"))).toBe("a:H b:G c:G");
  });
  it("never lands inside another group", () => {
    expect(ids(groupTabs(tabs("a:H b c:H d"), ["b"], "G"))).toBe("a:H c:H b:G d");
  });
});

describe("moving", () => {
  it("moveTabToGroup appends at the group's end", () => {
    expect(ids(moveTabToGroup(tabs("a:G b:G c d"), "d", "G"))).toBe("a:G b:G d:G c");
  });
  it("ungroupTab goes right after the group", () => {
    expect(ids(ungroupTab(tabs("a:G b:G c:G d"), "a"))).toBe("b:G c:G a d");
  });
  it("dissolveGroup keeps positions", () => {
    expect(ids(dissolveGroup(tabs("a:G b:G c"), "G"))).toBe("a b c");
  });
  it("moveTabNextTo joins the target's group", () => {
    expect(ids(moveTabNextTo(tabs("a:G b:G c"), [g("G")], "c", "a", false, "G"))).toBe("a:G c:G b:G");
  });
  it("moveTabNextTo without a group between members joins that group", () => {
    expect(ids(moveTabNextTo(tabs("a:G b:G c"), [g("G")], "c", "b", true, undefined))).toBe("a:G c:G b:G");
  });
  it("moveTabNextTo out of a group", () => {
    expect(ids(moveTabNextTo(tabs("a:G b:G c"), [g("G")], "a", "c", false, undefined))).toBe("b:G c a");
  });
  it("moveTabToEnd leaves the group", () => {
    expect(ids(moveTabToEnd(tabs("a:G b:G c"), "a"))).toBe("b:G c a");
  });
  it("moveGroupTo skips over another group", () => {
    expect(ids(moveGroupTo(tabs("a:G b:G c:H d:H e"), "G", { after: "c" }))).toBe("c:H d:H a:G b:G e");
    expect(ids(moveGroupTo(tabs("e c:H d:H a:G b:G"), "G", { before: "d" }))).toBe("e a:G b:G c:H d:H");
    expect(ids(moveGroupTo(tabs("a:G b c"), "G", "end"))).toBe("b c a:G");
  });
});

describe("visibility", () => {
  it("hides collapsed members", () => {
    expect(ids(visibleTabs(tabs("a:G b:G c"), [g("G", true)]))).toBe("c");
  });
  it("collapseFallback prefers the right, then the left, then nothing", () => {
    const list = tabs("a b:G c:G d");
    expect(collapseFallback(list, [g("G")], "b", "G")?.id).toBe("d");
    expect(collapseFallback(tabs("a b:G c:G"), [g("G")], "c", "G")?.id).toBe("a");
    expect(collapseFallback(tabs("b:G c:G"), [g("G")], "c", "G")).toBeNull();
  });
});

describe("misc", () => {
  it("nextGroupColor picks the first unused", () => {
    expect(nextGroupColor([{ ...g("G"), color: "red" }])).toBe("orange");
  });
  it("pruneGroups drops empty groups only", () => {
    const groups = [g("G"), g("H")];
    expect(pruneGroups(groups, tabs("a:G"))).toEqual([g("G")]);
    expect(pruneGroups(groups, tabs("a:G b:H"))).toBe(groups);
  });
  it("groupAttention priority", () => {
    expect(groupAttention(["busy", "waiting", "done"])).toBe("waiting");
    expect(groupAttention(["idle", "done", "busy"])).toBe("busy");
    expect(groupAttention(["idle", null])).toBeNull();
  });
  it("sanitizeGroups drops malformed entries", () => {
    expect(sanitizeGroups([{ id: "G", name: "x", color: "blue", collapsed: true }, { id: "H", color: "nope" }, null])).toEqual([
      { id: "G", name: "x", color: "blue", collapsed: true },
    ]);
  });
});
