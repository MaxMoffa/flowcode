import { describe, expect, it } from "vitest";
import { brokenConnectors, type ConnEntry } from "./connectorsApi";

const entry = (over: Partial<ConnEntry>): ConnEntry => ({
  id: "1", name: "srv", agent: "claude", scope: "user", profile: null, wslDistro: null, project: null, file: "f", kind: "local",
  target: "wsl ls", secrets: false, enabled: true, disabledIn: [], needsLogin: false, problem: { kind: "wsl", program: "wsl" }, ...over,
});

describe("brokenConnectors", () => {
  const broken = (over: Partial<ConnEntry>) => brokenConnectors([entry(over)], "claude", "C:\\dev\\app", null).length;
  it("counts an entry of this chat that can't start", () => {
    expect(broken({})).toBe(1);
    expect(broken({ scope: "local", project: "C:/dev/app" })).toBe(1);
  });
  it("skips healthy, switched-off and unrelated ones", () => {
    expect(broken({ problem: undefined })).toBe(0);
    expect(broken({ enabled: false })).toBe(0);
    expect(broken({ disabledIn: ["c:/dev/app/"] })).toBe(0);
    expect(broken({ agent: "codex" })).toBe(0);
    expect(broken({ profile: "work" })).toBe(0);
    expect(broken({ scope: "local", project: "C:/dev/other" })).toBe(0);
  });
});
