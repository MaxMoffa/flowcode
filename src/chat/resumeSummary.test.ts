import { describe, expect, it } from "vitest";
import { parseResumeSummary, summaryPeek } from "./resumeSummary";

const CLAUDE = [
  "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.",
  "",
  "<system-reminder>",
  "<tools-used-before-summary>Bash, Edit</tools-used-before-summary>",
  "</system-reminder>",
  "Summary:",
  "1. Primary Request and Intent:",
  "   The user wants idle chats to hibernate.",
  "",
  "2. Files and Code Sections:",
  "   - src-tauri/src/chat.rs",
  "",
  "If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: C:\\Users\\me\\.claude\\projects\\p\\0c0c2500-26bd-41a9-8119-a75a42f857f7.jsonl",
  "Continue the conversation from where it left off without asking the user any further questions.",
].join("\n");

describe("parseResumeSummary", () => {
  it("ignores ordinary messages", () => {
    expect(parseResumeSummary("fix the bug")).toBeNull();
    expect(parseResumeSummary("Is this session being continued from a previous conversation?")).toBeNull();
  });

  it("keeps only the summary and finds the transcript", () => {
    const r = parseResumeSummary(CLAUDE)!;
    expect(r.summary.startsWith("1. Primary Request and Intent:")).toBe(true);
    expect(r.summary).toContain("src-tauri/src/chat.rs");
    expect(r.summary).not.toContain("system-reminder");
    expect(r.summary).not.toContain("Continue the conversation");
    expect(r.summary).not.toContain("If you need specific details");
    expect(r.transcript).toBe("C:\\Users\\me\\.claude\\projects\\p\\0c0c2500-26bd-41a9-8119-a75a42f857f7.jsonl");
  });

  it("handles the older format", () => {
    const r = parseResumeSummary(
      "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below:\n<analysis>thinking</analysis>\n<summary>\nThe user asked X.\n</summary>\nPlease continue the conversation from where we left it off.",
    )!;
    expect(r.summary).toBe("The user asked X.");
    expect(r.transcript).toBeUndefined();
  });
});

describe("summaryPeek", () => {
  it("drops headings and markdown, and cuts on a word", () => {
    expect(summaryPeek("1. **Primary Request and Intent:**\n   The user wants `idle` chats to hibernate.")).toBe("The user wants idle chats to hibernate.");
    const long = summaryPeek("word ".repeat(100), 30);
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBeLessThanOrEqual(31);
  });
});
