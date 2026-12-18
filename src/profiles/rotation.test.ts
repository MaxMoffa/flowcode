import { describe, expect, it } from "vitest";
import type { ProfileEntry } from "./profiles";
import { nextRotationEntry } from "./rotation";

const e = (cli: ProfileEntry["cli"], account: string, extra: Partial<ProfileEntry> = {}): ProfileEntry => ({
  cli,
  account,
  ref: account === "main" ? "work" : `work@${cli}.${account}`,
  rotate: true,
  logged_in: true,
  ident: null,
  ...extra,
});
const free = () => false;
const all = () => true;

describe("nextRotationEntry", () => {
  const list = [e("claude", "main"), e("claude", "a1"), e("codex", "main")];

  it("takes the entry after the current one", () => {
    expect(nextRotationEntry(list, { cli: "claude", ref: "work" }, free, all)).toBe(list[1]);
    expect(nextRotationEntry(list, { cli: "claude", ref: "work@claude.a1" }, free, all)).toBe(list[2]);
  });

  it("wraps around and never returns the current entry", () => {
    expect(nextRotationEntry(list, { cli: "codex", ref: "work" }, free, all)).toBe(list[0]);
    expect(nextRotationEntry([list[0]], { cli: "claude", ref: "work" }, free, all)).toBeUndefined();
  });

  it("skips out-of-rotation, signed-out, blocked and uninstalled entries", () => {
    const l = [e("claude", "main"), e("claude", "a1", { rotate: false }), e("claude", "a2", { logged_in: false }), e("codex", "main"), e("gemini", "main"), e("opencode", "main")];
    const blocked = (x: ProfileEntry) => x.cli === "codex";
    const installed = (cli: string) => cli !== "gemini";
    expect(nextRotationEntry(l, { cli: "claude", ref: "work" }, blocked, installed)).toBe(l[5]);
  });

  it("starts from the top when the current entry is not listed", () => {
    expect(nextRotationEntry(list, { cli: "vibe", ref: "work" }, free, all)).toBe(list[0]);
  });

  it("returns undefined when nothing is free", () => {
    expect(nextRotationEntry(list, { cli: "claude", ref: "work" }, () => true, all)).toBeUndefined();
  });
});
