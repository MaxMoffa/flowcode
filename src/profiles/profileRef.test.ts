import { describe, expect, it } from "vitest";
import { baseProfileId, entryForRef, parseProfileRef, profileById, type ProfileEntry } from "./profiles";

describe("parseProfileRef", () => {
  it("treats a plain id as a main account", () => {
    expect(parseProfileRef("work")).toEqual({ base: "work" });
    expect(parseProfileRef(undefined)).toEqual({ base: undefined });
    expect(parseProfileRef(null)).toEqual({ base: undefined });
    expect(parseProfileRef("")).toEqual({ base: undefined });
  });

  it("splits an extra account ref", () => {
    expect(parseProfileRef("work@claude.a2")).toEqual({ base: "work", cli: "claude", account: "a2" });
  });

  it("maps an empty base to the default profile", () => {
    expect(parseProfileRef("@codex.a3")).toEqual({ base: undefined, cli: "codex", account: "a3" });
  });

  it("leaves a malformed suffix inside the id", () => {
    expect(parseProfileRef("work@nope.a2")).toEqual({ base: "work@nope.a2" });
    expect(parseProfileRef("work@claude.main")).toEqual({ base: "work@claude.main" });
    expect(parseProfileRef("work@claude.a")).toEqual({ base: "work@claude.a" });
  });
});

describe("baseProfileId / profileById / entryForRef", () => {
  const entry = (cli: ProfileEntry["cli"], account: string, ref: string | null): ProfileEntry => ({ cli, account, ref, rotate: true, logged_in: true, ident: null });
  const state = {
    profiles: [
      {
        id: "work",
        name: "Work",
        color: "#fff",
        dir: "",
        logged_in: {} as never,
        entries: [entry("claude", "main", "work"), entry("claude", "a2", "work@claude.a2")],
      },
    ],
    project_defaults: {},
    default_logged_in: null,
    default_entries: [entry("codex", "main", null)],
  };

  it("finds the base profile behind a ref", () => {
    expect(baseProfileId("work@claude.a2")).toBe("work");
    expect(baseProfileId("@claude.a2")).toBeUndefined();
    expect(profileById(state, "work@claude.a2")?.name).toBe("Work");
    expect(profileById(state, "@claude.a2")).toBeUndefined();
  });

  it("resolves the entry a ref launches", () => {
    expect(entryForRef(state, "work@claude.a2", "claude")?.account).toBe("a2");
    expect(entryForRef(state, "work", "claude")?.account).toBe("main");
    expect(entryForRef(state, "work@claude.a2", "codex")).toBeUndefined();
    expect(entryForRef(state, undefined, "codex")?.account).toBe("main");
  });
});
