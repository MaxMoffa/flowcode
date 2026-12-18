import { describe, expect, it } from "vitest";
import { parseProfileOp } from "./profileOps";

describe("parseProfileOp accounts", () => {
  it("reads accountRemove, with an empty ref as the default profile", () => {
    expect(parseProfileOp({ op: "accountRemove", ref: "w@claude.a2", cli: "claude" })).toEqual({ op: "accountRemove", ref: "w@claude.a2", cli: "claude" });
    expect(parseProfileOp({ op: "accountRemove", ref: "", cli: "codex" })).toEqual({ op: "accountRemove", ref: null, cli: "codex" });
    expect(parseProfileOp({ op: "accountRemove", cli: "codex" })).toBeNull();
    expect(parseProfileOp({ op: "accountRemove", ref: "x", cli: "nope" })).toBeNull();
  });

  it("reads entriesSet and rejects a malformed list", () => {
    const entries = [{ cli: "claude", account: "main", rotate: true }, { cli: "claude", account: "a2", rotate: false }];
    expect(parseProfileOp({ op: "entriesSet", id: "", entries })).toEqual({ op: "entriesSet", id: null, entries });
    expect(parseProfileOp({ op: "entriesSet", id: "w", entries: [{ cli: "claude", account: "../x", rotate: true }] })).toBeNull();
    expect(parseProfileOp({ op: "entriesSet", id: "w", entries: [{ cli: "claude", account: "main" }] })).toBeNull();
    expect(parseProfileOp({ op: "entriesSet", id: "w" })).toBeNull();
  });
});
