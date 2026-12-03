import { describe, expect, it } from "vitest";
import { issueBody, issueTitle, kindLabel, type DiagEvent } from "./diagnostics";

const event: DiagEvent = { kind: "hang", atMs: Date.UTC(2026, 11, 2, 23, 43), durationS: 360, dump: "hang-1.dmp", detail: "" };

describe("kindLabel", () => {
  it("maps each kind to its GitHub label", () => {
    expect(kindLabel("hang")).toBe("hang");
    expect(kindLabel("slow")).toBe("performance");
    expect(kindLabel("bug")).toBe("bug");
    expect(kindLabel("other")).toBe("feedback");
  });
});

describe("issueTitle", () => {
  it("uses the first line of the note", () => {
    expect(issueTitle("bug", "Crash on paste\nmore text")).toBe("[Bug] Crash on paste");
  });

  it("falls back to a default per kind", () => {
    expect(issueTitle("hang", "  ")).toBe("[Hang] Flowcode stopped responding");
    expect(issueTitle("other", "")).toBe("[Feedback] Feedback");
  });

  it("caps the text at 80 characters", () => {
    const title = issueTitle("slow", "x".repeat(200));
    expect(title).toBe(`[Slow] ${"x".repeat(80)}`);
  });
});

describe("issueBody", () => {
  it("lists the sections with the event and package", () => {
    const body = issueBody({ kind: "hang", note: "It froze", event, packageName: "p.zip", version: "0.44.0" });
    expect(body).toContain("### What happened\n\nIt froze");
    expect(body).toContain("### Detected event");
    expect(body).toContain("2026-12-02 23:43 UTC");
    expect(body).toContain("6 min");
    expect(body).toContain("`hang-1.dmp`");
    expect(body).toContain("Flowcode 0.44.0");
    expect(body).toContain("`p.zip` — drag it into this issue.");
  });

  it("handles no note and no event", () => {
    const body = issueBody({ kind: "bug", note: "", event: null, packageName: "p.zip", version: "1" });
    expect(body).toContain("_No description_");
    expect(body).not.toContain("Detected event");
  });

  it("says when the app never came back", () => {
    const body = issueBody({ kind: "hang", note: "", event: { ...event, durationS: null, dump: null }, packageName: "p.zip", version: "1" });
    expect(body).toContain("did not recover, app closed");
    expect(body).not.toContain("Dump:");
  });
});
