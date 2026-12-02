import { describe, expect, it } from "vitest";
import { applyHibernationEvent, hibernateNoticeKey, hibernateReasonKey } from "./hibernation";

describe("hibernation", () => {
  it("words known reasons and falls back for unknown ones", () => {
    expect(hibernateReasonKey("children")).toBe("tabs.hibernate.why.children");
    expect(hibernateReasonKey("codexUnverified")).toBe("tabs.hibernate.why.codexUnverified");
    expect(hibernateReasonKey("nope")).toBe("tabs.hibernate.why.error");
    expect(hibernateReasonKey(null)).toBe("tabs.hibernate.why.error");
  });

  it("words only known notices", () => {
    expect(hibernateNoticeKey("noComeback")).toBe("tabs.hibernate.notice.noComeback");
    expect(hibernateNoticeKey("dropped")).toBe("tabs.hibernate.notice.dropped");
    expect(hibernateNoticeKey("x")).toBeNull();
    expect(hibernateNoticeKey(null)).toBeNull();
  });

  it("tracks paused ptys and keeps the same map when nothing changes", () => {
    const empty = new Map<string, "asleep" | "waking">();
    const asleep = applyHibernationEvent(empty, { ptyId: "a", state: "asleep" });
    expect(asleep.get("a")).toBe("asleep");
    expect(applyHibernationEvent(asleep, { ptyId: "a", state: "asleep" })).toBe(asleep);
    const waking = applyHibernationEvent(asleep, { ptyId: "a", state: "waking" });
    expect(waking.get("a")).toBe("waking");
    const awake = applyHibernationEvent(waking, { ptyId: "a", state: "awake" });
    expect(awake.has("a")).toBe(false);
    expect(applyHibernationEvent(awake, { ptyId: "a", state: "awake" })).toBe(awake);
  });
});
