import { describe, expect, it } from "vitest";
import { briefRequest } from "../../shared/handoff";
import type { RotationMarker } from "../tabs/types";
import type { ChatItem } from "./chatModel";
import { briefOutcome, canHandOver, priorMarkers } from "./handoffFlow";

const user = (text: string): ChatItem => ({ type: "user", id: `u-${text.length}`, text });
const agent = (text: string): ChatItem => ({ type: "agent", id: `a-${text.length}`, text });

describe("briefOutcome", () => {
  it("is pending until the agent answers", () => {
    expect(briefOutcome([user("hi"), user(briefRequest("Codex"))]).state).toBe("pending");
  });
  it("returns the brief", () => {
    expect(briefOutcome([user(briefRequest("Codex")), agent("**Goal** x")])).toEqual({ state: "ready", brief: "**Goal** x" });
  });
  it("reports an error after the request", () => {
    const items: ChatItem[] = [user(briefRequest("Codex")), { type: "error", id: "e", message: "boom" }];
    expect(briefOutcome(items).state).toBe("error");
  });
});

describe("priorMarkers", () => {
  const m = (at: number, prev: boolean): RotationMarker => ({ at, reason: "manual", fromCli: "claude", toCli: "codex", ...(prev ? { prevSession: { cli: "claude", sessionId: `s${at}`, cwd: "/p" } } : {}) });
  it("keeps handoffs only, oldest first", () => {
    expect(priorMarkers([m(30, true), m(10, true), m(20, false)]).map((x) => x.at)).toEqual([10, 30]);
    expect(priorMarkers(undefined)).toEqual([]);
  });
});

describe("canHandOver", () => {
  it("refuses while a turn runs or a permission is open", () => {
    expect(canHandOver("idle", [])).toBe(true);
    expect(canHandOver("busy", [])).toBe(false);
  });
});
