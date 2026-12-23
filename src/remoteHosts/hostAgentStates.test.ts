import { describe, expect, it } from "vitest";
import type { HostAgentVersion } from "../../shared/remote-types";
import { agentReadiness, initialAgent, primaryAction } from "./hostAgentStates";

const version = (installed: string | null, present?: boolean) => ({ id: "claude", installed, present }) as HostAgentVersion;

describe("agentReadiness", () => {
  it("is missing only when the binary is not there", () => {
    expect(agentReadiness(version(null), undefined, false)).toBe("missing");
    expect(agentReadiness(version(null, false), true, true)).toBe("missing");
    // Present but its version could not be read, and an older host without `present`.
    expect(agentReadiness(version(null, true), undefined, false)).toBe("ready");
    expect(agentReadiness(version("1.0"), undefined, false)).toBe("ready");
  });
  it("asks for the sign-in only when the host says signed out and none was done here", () => {
    expect(agentReadiness(version("1.0"), false, false)).toBe("signin");
    expect(agentReadiness(version("1.0"), false, true)).toBe("ready");
    expect(agentReadiness(undefined, false, false)).toBe("signin");
  });
  it("is unknown without a report", () => {
    expect(agentReadiness(undefined, undefined, false)).toBe("unknown");
    expect(agentReadiness(undefined, true, false)).toBe("unknown");
  });
});

describe("initialAgent", () => {
  it("is the default, else the first ready, else the first offered", () => {
    expect(initialAgent("codex", ["claude", "codex"], { codex: "missing" })).toBe("codex");
    expect(initialAgent("gemini", ["claude", "codex"], { claude: "signin", codex: "ready" })).toBe("codex");
    expect(initialAgent(null, ["claude", "codex"], { claude: "signin", codex: "missing" })).toBe("claude");
    expect(initialAgent(null, [], {})).toBeNull();
  });
});

describe("primaryAction", () => {
  const offered = ["claude", "codex"] as const;
  it("opens a ready or unknown agent", () => {
    expect(primaryAction("claude", offered, { claude: "ready" }, false)).toEqual({ kind: "open" });
    expect(primaryAction("claude", offered, {}, false)).toEqual({ kind: "open" });
  });
  it("signs in or installs when it can", () => {
    expect(primaryAction("claude", offered, { claude: "signin" }, false)).toEqual({ kind: "signin" });
    expect(primaryAction("claude", offered, { claude: "missing" }, true)).toEqual({ kind: "install" });
  });
  it("otherwise offers another ready agent, or nothing", () => {
    expect(primaryAction("claude", offered, { claude: "missing", codex: "ready" }, false)).toEqual({ kind: "use", agent: "codex" });
    expect(primaryAction("claude", offered, { claude: "missing", codex: "signin" }, false)).toEqual({ kind: "blocked" });
  });
});
