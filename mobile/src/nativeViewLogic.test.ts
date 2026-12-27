import { describe, expect, it } from "vitest";
import { createQueue, createVeil, loadAction, type Loaded } from "./nativeViewLogic";

const last: Loaded = { src: "http://a/", key: "t1", reload: 1 };
const ok = { dead: false, forced: false };
const next = (over: Partial<{ src: string | null; key: string; reload: number }> = {}) => ({ ...last, ...over });

describe("loadAction", () => {
  it("opens, keeping the history within a tab", () => {
    expect(loadAction(null, next(), ok)).toEqual({ type: "open", clear: true });
    expect(loadAction(last, next({ src: "http://b/" }), ok)).toEqual({ type: "open", clear: false });
    expect(loadAction(last, next({ src: "http://b/", key: "t2" }), ok)).toEqual({ type: "open", clear: true });
  });
  it("ignores a pending address and closes without one", () => {
    expect(loadAction(last, next({ src: "", reload: 2 }), ok)).toEqual({ type: "none" });
    expect(loadAction(last, next({ src: null }), ok)).toEqual({ type: "close" });
    expect(loadAction(null, next({ src: null }), ok)).toEqual({ type: "none" });
  });
  it("tells a reload from asking for the address again", () => {
    expect(loadAction(last, next(), ok)).toEqual({ type: "keep" });
    expect(loadAction(last, next({ key: "t2" }), ok)).toEqual({ type: "keep" });
    expect(loadAction(last, next({ reload: 2 }), ok)).toEqual({ type: "reload" });
    expect(loadAction(last, next({ reload: 2 }), { dead: true, forced: false })).toEqual({ type: "open", clear: false });
    expect(loadAction(last, next({ reload: 2 }), { dead: false, forced: true })).toEqual({ type: "open", clear: false });
    expect(loadAction(last, next({ reload: 2, key: "t2" }), ok)).toEqual({ type: "open", clear: true });
  });
});

describe("createQueue", () => {
  it("keeps the order, past a failure", async () => {
    const queue = createQueue();
    const seen: number[] = [];
    const slow = queue(async () => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push(1);
      throw new Error("x");
    });
    const fast = queue(async () => void seen.push(2));
    await expect(slow).rejects.toThrow("x");
    await fast;
    expect(seen).toEqual([1, 2]);
  });
});

function veil(picture: string | null = "data:x") {
  const log: string[] = [];
  const queue = createQueue();
  const v = createVeil({
    freeze: () => queue(async () => (log.push("freeze"), picture)),
    setVisible: (on) => queue(async () => void log.push(on ? "on" : "off")),
    setPicture: (p) => void log.push(p ? "picture" : "drop"),
    painted: async () => {},
  });
  return { v, log, settled: () => queue(async () => {}) };
}

describe("createVeil", () => {
  it("shows the picture before hiding, and drops it after showing", async () => {
    const { v, log } = veil();
    await v.show();
    await v.hide();
    await v.show();
    expect(log).toEqual(["on", "drop", "freeze", "picture", "off", "on", "drop"]);
  });
  it("a quick cover and uncover ends shown", async () => {
    const { v, log, settled } = veil();
    await v.show();
    log.length = 0;
    void v.hide();
    void v.show();
    await settled();
    await settled();
    expect(log).not.toContain("off");
    expect(log[log.length - 1]).toBe("drop");
  });
  it("hides without a picture when instant or when freeze has none", async () => {
    const instant = veil();
    await instant.v.show();
    await instant.v.hide(true);
    expect(instant.log).toEqual(["on", "drop", "off"]);
    const none = veil(null);
    await none.v.show();
    await none.v.hide();
    expect(none.log).toEqual(["on", "drop", "freeze", "off"]);
  });
  it("an instant hide cuts a running one short", async () => {
    const { v, log, settled } = veil();
    await v.show();
    log.length = 0;
    void v.hide();
    void v.hide(true);
    await settled();
    await settled();
    expect(log).toEqual(["freeze", "off"]);
  });
});
