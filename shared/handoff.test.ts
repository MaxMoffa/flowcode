import { describe, expect, it } from "vitest";
import { BRIEF_REQUEST_TAG, briefReply, briefRequest, handoffPrompt, isBriefRequest, parseHandoffPrompt, withoutBriefTurns } from "./handoff";

describe("handoff prompt", () => {
  it("round-trips brief and transcript", () => {
    const text = handoffPrompt({ fromName: "Claude", atLimit: false, transcript: "C:\\t\\a.jsonl", brief: "**Goal** fix it\n**Open** tests" });
    expect(parseHandoffPrompt(text)).toEqual({ from: "Claude", brief: "**Goal** fix it\n**Open** tests", transcript: "C:\\t\\a.jsonl" });
  });
  it("works without a brief", () => {
    const text = handoffPrompt({ fromName: "Codex", atLimit: true, transcript: "/x/r.jsonl", resume: "continue" });
    expect(parseHandoffPrompt(text)).toEqual({ from: "Codex", transcript: "/x/r.jsonl" });
  });
  it("recognises the legacy prompt", () => {
    const legacy = "The previous session of this task ran with Claude and stopped at a usage limit. Its full transcript is at: /a/b.jsonl\nRead what you need from it and continue the work from where it stopped.";
    expect(parseHandoffPrompt(legacy)).toEqual({ from: "Claude", transcript: "/a/b.jsonl" });
  });
  it("ignores ordinary messages", () => {
    expect(parseHandoffPrompt("fix the bug")).toBeNull();
  });
});

describe("brief turns", () => {
  const items = [
    { type: "user", text: "hi" },
    { type: "agent", text: "hello" },
    { type: "user", text: briefRequest("Codex") },
    { type: "agent", text: "**Goal** x" },
    { type: "tool" },
    { type: "agent", text: "**Open** y" },
  ];
  it("detects the request", () => {
    expect(isBriefRequest(`  ${BRIEF_REQUEST_TAG}\nx`)).toBe(true);
    expect(isBriefRequest("hi")).toBe(false);
  });
  it("hides the request turn", () => {
    expect(withoutBriefTurns(items)).toEqual(items.slice(0, 2));
    expect(withoutBriefTurns([...items, { type: "user", text: "next" }]).map((i) => i.type)).toEqual(["user", "agent", "user"]);
  });
  it("reads the reply", () => {
    expect(briefReply(items)).toBe("**Goal** x\n\n**Open** y");
    expect(briefReply(items.slice(0, 3))).toBeNull();
  });
});
