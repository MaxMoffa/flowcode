import { describe, expect, it } from "vitest";
import { isHandoff, itemsFromEvents, prevSessionId, rotationClis, topParts } from "./handoffSegments";
import { BRIEF_REQUEST_TAG } from "../../shared/handoff";
import type { ChatRotation } from "./remote";

const rot = (over: Record<string, unknown> = {}): ChatRotation => ({ at: 1, reason: "manual", from: "A", to: "B", ...over }) as ChatRotation;
const user = (seq: number, text: string) => ({ seq, at: 0, kind: "user", text });
const agent = (seq: number, text: string) => ({ seq, at: 0, kind: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });

describe("handoff rotations", () => {
  it("reads the previous session and the agents", () => {
    expect(prevSessionId(rot({ prevSession: "s1" }))).toBe("s1");
    expect(prevSessionId(rot({ prevSession: { sessionId: "s2", cli: "codex" } }))).toBe("s2");
    expect(rotationClis(rot({ prevSession: { sessionId: "s2", cli: "codex" }, toCli: "claude" }))).toEqual({ from: "codex", to: "claude" });
    expect(prevSessionId(rot())).toBeUndefined();
  });
  it("tells an agent change from an account switch", () => {
    expect(isHandoff(rot())).toBe(false);
    expect(isHandoff(rot({ fromCli: "claude", toCli: "claude" }))).toBe(false);
    expect(isHandoff(rot({ fromCli: "claude", toCli: "codex" }))).toBe(true);
    expect(isHandoff(rot({ prevSession: "s1" }))).toBe(true);
  });
});

describe("topParts", () => {
  const r1 = rot({ at: 1, prevSession: "s1", fromCli: "claude", toCli: "codex" });
  const r2 = rot({ at: 2, prevSession: "s2", fromCli: "codex", toCli: "gemini" });
  it("orders segment, divider, segment, divider", () => {
    const prior = new Map([["s1", []], ["s2", null]]);
    const parts = topParts([r1, r2], prior);
    expect(parts.map((p) => (p.kind === "segment" ? `seg:${p.key}:${p.items === null ? "null" : "ok"}` : "div"))).toEqual(["seg:prior-s1:ok", "div", "seg:prior-s2:null", "div"]);
  });
  it("skips a segment still loading", () => {
    expect(topParts([r1], new Map()).map((p) => p.kind)).toEqual(["divider"]);
    expect(topParts([r1]).map((p) => p.kind)).toEqual(["divider"]);
  });
});

describe("itemsFromEvents", () => {
  it("drops brief-request turns", () => {
    const items = itemsFromEvents([user(1, "hi"), agent(2, "hello"), user(3, `${BRIEF_REQUEST_TAG}\nwrite`), agent(4, "## brief")]);
    expect(items.map((i) => i.type)).toEqual(["user", "agent"]);
  });
});
