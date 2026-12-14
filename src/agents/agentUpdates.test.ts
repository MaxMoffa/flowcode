import { describe, expect, it } from "vitest";
import { agentKey, compareVersions, hasUpdate, updatable, updatesAvailable, type AgentVersion } from "./agentUpdates";

const agent = (over: Partial<AgentVersion>): AgentVersion => ({
  id: "codex", installed: "0.168.0", latest: "0.171.0", source: "npm", canUpdate: true, command: null,
  notesUrl: null, news: [], wsl: false, wslDistro: null, ...over,
});
const report = (agents: AgentVersion[]) => ({ checkedAtMs: 0, agents, offline: false });

describe("compareVersions", () => {
  it("compares numerically, not as text", () => {
    expect(compareVersions("0.171.0", "0.168.0")).toBeGreaterThan(0);
    expect(compareVersions("1.10.0", "1.9.2")).toBeGreaterThan(0);
    expect(compareVersions("2.4.12", "2.4.15")).toBeLessThan(0);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
  });
  it("treats unparseable different versions as newer", () => {
    expect(compareVersions("nightly", "1.0.0")).toBeGreaterThan(0);
    expect(compareVersions("nightly", "nightly")).toBe(0);
  });
});

describe("hasUpdate", () => {
  it("needs both versions and a newer latest", () => {
    expect(hasUpdate(agent({}))).toBe(true);
    expect(hasUpdate(agent({ latest: "0.168.0" }))).toBe(false);
    expect(hasUpdate(agent({ latest: "0.100.0" }))).toBe(false);
    expect(hasUpdate(agent({ latest: null }))).toBe(false);
    expect(hasUpdate(agent({ installed: null }))).toBe(false);
  });
});

describe("agentKey / updatable", () => {
  it("keeps host and WSL copies apart", () => {
    expect(agentKey(agent({}))).toBe("codex|false|");
    expect(agentKey(agent({ wsl: true, wslDistro: "Ubuntu" }))).toBe("codex|true|Ubuntu");
  });
  it("offers only own, not yet run updates to Update all", () => {
    const a = agent({});
    const b = agent({ id: "claude", canUpdate: false });
    const c = agent({ id: "gemini", latest: "0.0.1" });
    const r = report([a, b, c]);
    expect(updatesAvailable(r).map((x) => x.id)).toEqual(["codex", "claude"]);
    expect(updatable(r, {}).map((x) => x.id)).toEqual(["codex"]);
    expect(updatable(r, { [agentKey(a)]: { phase: "running", lines: [], error: null, from: null } })).toEqual([]);
  });
});
