import { describe, expect, it } from "vitest";
import { handoffPrompt } from "./handoffPrompt";

describe("handoffPrompt", () => {
  it("names the limit and appends the resume text", () => {
    const text = handoffPrompt("Claude Code", true, "/t/a.jsonl", " go on ");
    expect(text).toContain("ran with Claude Code and stopped at a usage limit");
    expect(text).toContain("/t/a.jsonl");
    expect(text.endsWith("\n\ngo on")).toBe(true);
  });
  it("omits the resume text for a manual handoff", () => {
    const text = handoffPrompt("Codex", false, "/t/b", "go on");
    expect(text).toContain("ran with Codex.");
    expect(text).not.toContain("go on");
  });
});
