import { describe, expect, it } from "vitest";
import type { ChatEvent } from "../../src/chat/chatTypes";
import { chatEventBuzz } from "./haptics";

const end: ChatEvent = { kind: "turnEnd", seq: 1, at: 0, stopReason: "end_turn" };
const live = { replay: false, visible: true };

describe("chatEventBuzz", () => {
  it("buzzes for a live answer, error and question", () => {
    expect(chatEventBuzz(end, live)).toBe("arrive");
    expect(chatEventBuzz({ kind: "error", seq: 2, at: 0, message: "x" }, live)).toBe("error");
    expect(chatEventBuzz({ kind: "ask", seq: 3, at: 0, requestId: "r", message: "", schema: {} }, live)).toBe("ask");
  });
  it("is silent for replays, a hidden app and cancelled turns", () => {
    expect(chatEventBuzz(end, { replay: true, visible: true })).toBeNull();
    expect(chatEventBuzz(end, { replay: false, visible: false })).toBeNull();
    expect(chatEventBuzz({ ...end, stopReason: "cancelled" }, live)).toBeNull();
    expect(chatEventBuzz({ kind: "exit", seq: 4, at: 0, code: 0 }, live)).toBeNull();
  });
});
