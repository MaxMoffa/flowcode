import { describe, expect, it } from "vitest";
import { accountRows, defaultUsageRef } from "./usageAccounts";
import type { ProfileEntry, ProfileInfo } from "./profiles";

const entry = (cli: ProfileEntry["cli"], account: string, ref: string | null): ProfileEntry => ({ cli, account, ref, rotate: true, logged_in: true, ident: null });
const work = {
  id: "work",
  name: "Work",
  color: "#fff",
  dir: "",
  logged_in: {},
  entries: [entry("claude", "a2", "work@claude.a2"), entry("codex", "main", "work"), entry("claude", "main", "work")],
} as unknown as ProfileInfo;
const source = { profiles: [work], default_entries: [entry("claude", "main", null), entry("claude", "a2", "@claude.a2")] };

describe("accountRows", () => {
  it("lists the default profile's accounts first, then the named ones", () => {
    const rows = accountRows(source, "claude");
    expect(rows.map((r) => r.entry.ref)).toEqual([null, "@claude.a2", "work@claude.a2", "work"]);
    expect(rows[0].profileId).toBeUndefined();
    expect(rows[2].profileId).toBe("work");
  });
  it("skips other agents", () => {
    expect(accountRows(source, "codex").map((r) => r.entry.ref)).toEqual(["work"]);
  });
});

describe("defaultUsageRef", () => {
  it("keeps the tab's ref when it names this agent", () => {
    expect(defaultUsageRef("work@claude.a2", "claude", source)).toBe("work@claude.a2");
  });
  it("keeps a main ref when the profile has a main account of the agent", () => {
    expect(defaultUsageRef("work", "codex", source)).toBe("work");
  });
  it("takes the profile's first account of the agent when the tab runs another one", () => {
    expect(defaultUsageRef("work@codex.a2", "claude", source)).toBe("work@claude.a2");
  });
  it("falls back to the tab's ref without entries", () => {
    expect(defaultUsageRef("work", "gemini", source)).toBe("work");
    expect(defaultUsageRef(undefined, "claude", source)).toBeUndefined();
  });
});
