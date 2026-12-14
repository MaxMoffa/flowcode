import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { metricText, parseClaudeUsage, unrecognizedClaudeLines, usageBarMetric, usageFetcherFor } from "./usage";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockInvoke = vi.mocked(invoke);
beforeEach(() => {
  mockInvoke.mockReset();
});

describe("subscription usage", () => {
  it("shows OpenCode Go windows ahead of a Console budget for the same profile", async () => {
    const spend = { cost: 0, tokens: 10, sessions: 1 };
    mockInvoke.mockImplementation(async (command) => {
      if (command === "provider_auth") return { installed: true, authenticated: true };
      if (command === "cli_spend") return { today: spend, week: spend, month: spend, unpricedModels: [] };
      if (command === "opencode_console") return {
        workspace: "Personal",
        usageUrl: "https://opencode.ai/",
        budgets: [{ limit: 10, spent: 10, resetsAt: null }],
        windows: [
          { period: "fiveHours", percentUsed: 0, resetsAt: null },
          { period: "week", percentUsed: 78, resetsAt: 1796083200000 },
          { period: "month", percentUsed: 40, resetsAt: null },
        ],
      };
      throw new Error(`Unexpected command: ${command}`);
    });
    const result = await usageFetcherFor("opencode")!("work");

    expect(mockInvoke).toHaveBeenCalledWith("opencode_console", { profile: "work" });
    expect(result.metrics.slice(0, 4).map(({ kind, percent }) => [kind, percent])).toEqual([
      ["session", 0], ["week", 0.78], ["month", 0.4], ["budget", 1],
    ]);
    expect(usageBarMetric(result.metrics)).toBe(result.metrics[0]);
    expect(metricText(result.metrics[1]).label).toContain("OpenCode Go");
    expect(metricText(result.metrics[1]).detail).toBeDefined();
    expect(result.metrics[1].resets).toBeDefined();
    expect(result.metrics[4]).toMatchObject({ kind: "spend", tokens: 10 });
  });

  it("shows the windows ClinePass reports, then the local spend", async () => {
    const spend = { cost: 0, tokens: 7, sessions: 1 };
    mockInvoke.mockImplementation(async (command: string) =>
      command === "cli_spend"
        ? { today: spend, week: spend, month: spend, unpricedModels: [] }
        : { status: "available", windows: [{ period: "month", percentUsed: 100, resetsAt: "2026-12-01T00:00:00Z" }] },
    );
    const result = await usageFetcherFor("cline")!();

    expect(mockInvoke).toHaveBeenCalledWith("cline_usage", { profile: null, shell: expect.anything() });
    expect(result.ok).toBe(true);
    // Free models: tokens, not "$0".
    expect(result.metrics.slice(1)).toMatchObject([{ kind: "spend", tokens: 7 }, { kind: "spend" }, { kind: "spend" }]);
    expect(result.metrics.slice(1).every((m) => m.kind === "spend" && m.cost === undefined)).toBe(true);
    expect(result.metrics[0]).toMatchObject({ kind: "month", percent: 1 });
    expect(metricText(result.metrics[0]).detail).toBeDefined();
  });

  it("tells an expired account token from a rejected one", async () => {
    mockInvoke.mockResolvedValue({ status: "expired" });
    const result = await usageFetcherFor("cline")!();

    expect(result.ok).toBe(false);
    expect(metricText(result.metrics[0]).label).toContain("cline auth cline");
  });

  it("leaves the ClinePass bar blank when the credentials are rejected", async () => {
    mockInvoke.mockResolvedValue({ status: "rejectedCredentials" });
    const result = await usageFetcherFor("cline")!();

    expect(result.ok).toBe(false);
    expect(usageBarMetric(result.metrics)).toBeUndefined();
    expect(metricText(result.metrics[0]).label).toContain("cline auth");
  });
});

describe("mayProbeCodexStatus", () => {
  it("probes only with a plan login", async () => {
    const { mayProbeCodexStatus } = await import("./codexStatus");
    expect(mayProbeCodexStatus("subscription")).toBe(true);
    expect(mayProbeCodexStatus("unknown")).toBe(false);
    expect(mayProbeCodexStatus("api")).toBe(false);
  });
});

describe("codex usage poll when signed out", () => {
  it("reports loggedOut without spawning a terminal", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => (cmd === "cli_billing_mode" ? "unknown" : undefined) as never);
    const usage = await usageFetcherFor("codex-cli")!();
    expect(usage.metrics[0].kind).toBe("loggedOut");
    expect(mockInvoke.mock.calls.every(([cmd]) => cmd === "cli_billing_mode")).toBe(true);
  });
});

describe("parseClaudeUsage", () => {
  const expected = [
    { kind: "session", label: "Current session", percent: 0.15, resets: "Dec 14, 8:30pm (Europe/Rome)" },
    { kind: "week", label: "Current week (all models)", percent: 0.26, resets: "Dec 15, 8am (Europe/Rome)" },
    { kind: "week", label: "Current week (Fable)", percent: 0, resets: "Dec 15, 8am (Europe/Rome)" },
  ];

  it("reads the rows of Claude Code before 2.1.346", () => {
    const out = [
      "Current week (all models): 26% used · resets Dec 15, 8am (Europe/Rome)",
      "Current session: 15% used · resets Dec 14, 8:30pm (Europe/Rome)",
      "Current week (Fable): 0% used · resets Dec 15, 8am (Europe/Rome)",
    ].join("\n");
    expect(parseClaudeUsage(out)).toEqual(expected);
  });

  it("reads the rows with an elapsed-time field (2.1.346+)", () => {
    const out = [
      "You are currently using your subscription to power your Claude Code usage",
      "",
      "Current session: 15% used · 1h 5m of 5h · resets Dec 14, 8:30pm (Europe/Rome)",
      "Current week (all models): 26% used · day 7 of 7 · resets Dec 15, 8am (Europe/Rome)",
      "Current week (Fable): 0% used · resets Dec 15, 8am (Europe/Rome)",
      "",
      "Last 24h · 67 requests · 3 sessions",
    ].join("\n");
    expect(parseClaudeUsage(out)).toEqual(expected);
  });

  it("keeps a row without a reset time", () => {
    expect(parseClaudeUsage("Current session: 3% used")).toEqual([
      { kind: "session", label: "Current session", percent: 0.03, resets: undefined },
    ]);
  });

  it("finds no unrecognized rows in the two known formats", () => {
    const current = [
      "You are currently using your subscription to power your Claude Code usage",
      "Current session: 15% used · 1h 5m of 5h · resets Dec 14, 8:30pm (Europe/Rome)",
      "Current week (all models): 26% used · day 7 of 7 · resets Dec 15, 8am (Europe/Rome)",
      "Current week (Fable): 0% used · resets Dec 15, 8am (Europe/Rome)",
      "Last 24h · 67 requests · 3 sessions",
    ].join("\n");
    const older = [
      "Current week (all models): 26% used · resets Dec 15, 8am (Europe/Rome)",
      "Current session: 15% used · resets Dec 14, 8:30pm (Europe/Rome)",
    ].join("\n");
    expect(unrecognizedClaudeLines(current)).toEqual([]);
    expect(unrecognizedClaudeLines(older)).toEqual([]);
  });

  it("returns the rows of a hypothetical future format", () => {
    expect(unrecognizedClaudeLines("Current session: 15% used | resets Dec 14")).toEqual(["Current session: 15% used | resets Dec 14"]);
    expect(unrecognizedClaudeLines("Current week — 26% used")).toEqual(["Current week — 26% used"]);
  });

  it("flags an unreadable row in the fetched usage and keeps the good ones", async () => {
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "cli_billing_mode") return "subscription";
      if (command === "run_claude_usage_probe") return ["Current session: 15% used · resets Dec 14, 8:30pm (Europe/Rome)", "Current week — 26% used"].join("\n");
      throw new Error(`Unexpected command: ${command}`);
    });
    const usage = await usageFetcherFor("claude-code")!();
    expect(usage.ok).toBe(true);
    expect(usage.metrics).toEqual([
      { kind: "session", label: "Current session", percent: 0.15, resets: "Dec 14, 8:30pm (Europe/Rome)" },
      { kind: "unrecognized", count: 1 },
    ]);
    expect(usage.debug).toBeDefined();
    expect(usage.debug).toContain("Current week — 26% used");
  });

  it("reads the logged-out cost summary of Claude Code 2.1.346 as signed out", async () => {
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "cli_billing_mode") return "unknown";
      if (command === "run_claude_usage_probe") {
        return [
          "Estimated cost:        $0.0000",
          "Total duration (API):  0s",
          "Total duration (wall): 0s",
          "Total code changes:    0 lines added, 0 lines removed",
          "Usage:                 0 input, 0 output, 0 cache read, 0 cache write",
        ].join("\n");
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const usage = await usageFetcherFor("claude-code")!();
    expect(usage.metrics).toEqual([{ kind: "loggedOut", command: "claude auth login" }]);
  });
});
