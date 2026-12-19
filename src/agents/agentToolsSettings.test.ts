import { describe, expect, it, vi } from "vitest";
import * as cliInfo from "./cliInfo";
import { readAgentToolsConfig, toolsConfig, type AgentToolsSettings } from "./agentToolsSettings";

const defaults: AgentToolsSettings = { enabled: true, open: true, openAutoAllow: true, call: true, delegate: true, delegateAgents: null, maxParallel: 3, shellIntegration: true, messages: true, messagesAccept: "ask" };

describe("agent tools config", () => {
  it("never waits for the CLI checks: the first chat gets every agent, the next the checked list", async () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) });
    const probe = vi.spyOn(cliInfo, "defaultCliStatus").mockImplementation(async (cli) => ({ installed: cli !== "codex", logged_in: cli === "claude" }));
    try {
      expect((await readAgentToolsConfig()).delegateAgents).toEqual([...cliInfo.AGENT_CLIS]);
      expect(probe).toHaveBeenCalledTimes(cliInfo.AGENT_CLIS.length);
      await new Promise((r) => setTimeout(r, 0));
      expect((await readAgentToolsConfig()).delegateAgents).toEqual(["claude"]);
    } finally {
      probe.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("allows every agent by default", () => {
    expect(toolsConfig(defaults)).toEqual({ enabled: true, open: true, openAutoAllow: true, call: true, delegate: true, browserControl: true, delegateAgents: ["claude", "codex", "vibe", "gemini", "opencode", "cline"], maxParallel: 3, shellIntegration: true, messages: true, acpV2: false });
  });
  it("offers only the available agents by default, but the chosen ones as they are", () => {
    expect(toolsConfig(defaults, ["claude", "codex"]).delegateAgents).toEqual(["claude", "codex"]);
    expect(toolsConfig({ ...defaults, delegateAgents: ["gemini"] }, ["claude"]).delegateAgents).toEqual(["gemini"]);
  });
  it("sends everything off when the master switch is off", () => {
    expect(toolsConfig({ ...defaults, enabled: false })).toMatchObject({ enabled: false, open: false, openAutoAllow: false, call: false, delegate: false, delegateAgents: [] });
  });
  it("sends the chosen agents only, and none when delegation is off", () => {
    expect(toolsConfig({ ...defaults, delegateAgents: ["codex"] }).delegateAgents).toEqual(["codex"]);
    expect(toolsConfig({ ...defaults, delegate: false }).delegateAgents).toEqual([]);
  });
  it("passes the call switch, off with the master switch", () => {
    expect(toolsConfig({ ...defaults, call: false }).call).toBe(false);
    expect(toolsConfig(defaults).call).toBe(true);
  });
  it("passes the shell integration switch, off with the master switch", () => {
    expect(toolsConfig({ ...defaults, shellIntegration: false }).shellIntegration).toBe(false);
    expect(toolsConfig(defaults).shellIntegration).toBe(true);
    expect(toolsConfig({ ...defaults, enabled: false }).shellIntegration).toBe(false);
  });
  it("passes the messages switch, off with the master switch", () => {
    expect(toolsConfig({ ...defaults, messages: false }).messages).toBe(false);
    expect(toolsConfig(defaults).messages).toBe(true);
    expect(toolsConfig({ ...defaults, enabled: false }).messages).toBe(false);
  });
  it("auto-allows opening only when opening is on", () => {
    expect(toolsConfig({ ...defaults, open: false }).openAutoAllow).toBe(false);
  });
});
