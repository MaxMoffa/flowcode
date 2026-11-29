import { describe, expect, it } from "vitest";
import { equivalentOf, loginHint } from "./connectorCommands";
import { appliesTo, isOn, type ConnEntry } from "./connectorsApi";

const posix = { profileDir: null, windows: false };
const remote = { kind: "remote" as const, url: "https://mcp.linear.app/mcp" };
const local = { kind: "local" as const, command: "npx", args: ["-y", "pkg"], env: [["KEY", "secret"]] as [string, string][] };

describe("equivalentOf", () => {
  it("marks a removed file entry with the caller's text", () => {
    const t = { agent: "opencode" as const, scope: "user" as const, profile: null, project: null, name: "gh" };
    expect(equivalentOf("remove", t, null, "f", { ...posix, removedMark: "<-- gone" })[0].text).toBe('"gh": { … }  <-- gone');
    expect(equivalentOf("remove", t, null, "f", posix)[0].text).toBe('"gh": { … }  ← removed');
  });
  it("builds the claude commands per scope", () => {
    const t = { agent: "claude" as const, scope: "user" as const, profile: null, project: null, name: "linear" };
    expect(equivalentOf("add", t, remote, "f", posix)).toEqual([{ sh: "claude mcp add --transport http linear https://mcp.linear.app/mcp -s user" }]);
    expect(equivalentOf("remove", { ...t, scope: "project", project: "/p/app" }, null, "f", posix)).toEqual([{ sh: "cd /p/app" }, { sh: "claude mcp remove linear -s project" }]);
  });

  it("never shows env values", () => {
    const t = { agent: "claude" as const, scope: "user" as const, profile: null, project: null, name: "x" };
    const [line] = equivalentOf("add", t, local, "f", posix);
    expect(line.sh).toBe("claude mcp add x -s user -e KEY=… -- npx -y pkg");
    expect(JSON.stringify(line)).not.toContain("secret");
  });

  it("prefixes the profile's folder", () => {
    const t = { agent: "codex" as const, scope: "user" as const, profile: "work", project: null, name: "gh" };
    expect(equivalentOf("add", t, remote, "f", { profileDir: "/fc/profiles/work", windows: false })[0].sh).toBe("CODEX_HOME=/fc/profiles/work/codex codex mcp add gh --url https://mcp.linear.app/mcp");
    expect(equivalentOf("remove", { ...t, agent: "claude" }, null, "f", { profileDir: "C:\\fc\\work", windows: true })[0].sh).toBe(
      '$env:CLAUDE_CONFIG_DIR="C:\\fc\\work\\claude"; claude mcp remove gh -s user',
    );
  });

  it("falls back to a file edit where no command exists", () => {
    const t = { agent: "codex" as const, scope: "project" as const, profile: null, project: "/p", name: "gh" };
    expect(equivalentOf("add", t, remote, "/p/.codex/config.toml", posix)).toEqual([{ file: "/p/.codex/config.toml", text: '[mcp_servers.gh]\nurl = "https://mcp.linear.app/mcp"' }]);
    const o = { ...t, agent: "opencode" as const, scope: "user" as const };
    expect(equivalentOf("add", o, local, "f", posix)[0].text).toBe('"mcp": { "gh": { "type": "local", "command": ["npx", "-y", "pkg"] } }');
  });

  it("knows how each agent signs in", () => {
    expect(loginHint("codex", "gh")).toEqual({ sh: "codex mcp login gh" });
    expect(loginHint("claude", "gh")).toEqual({ chat: "/mcp" });
  });
});

const entry = (over: Partial<ConnEntry>): ConnEntry => ({
  id: "i", name: "n", agent: "claude", scope: "user", profile: null, wslDistro: null, project: null, file: "f", kind: "remote",
  target: "https://x", secrets: false, enabled: true, disabledIn: [], needsLogin: false, ...over,
});

describe("connector helpers", () => {
  it("applies globals per profile and project files per folder", () => {
    expect(appliesTo(entry({}), "claude", "/p", null)).toBe(true);
    expect(appliesTo(entry({ profile: "work" }), "claude", "/p", null)).toBe(false);
    expect(appliesTo(entry({ scope: "project", project: "C:\\p\\" }), "claude", "c:/p", "work")).toBe(true);
    expect(appliesTo(entry({ scope: "local", project: "/p", profile: "work" }), "claude", "/p", null)).toBe(false);
    expect(appliesTo(entry({ agent: "codex" }), "claude", "/p", null)).toBe(false);
  });

  it("is off in the file or per project", () => {
    expect(isOn(entry({ enabled: false }), "/p")).toBe(false);
    expect(isOn(entry({ disabledIn: ["C:/p"] }), "c:\\p")).toBe(false);
    expect(isOn(entry({ disabledIn: ["/other"] }), "/p")).toBe(true);
  });
});
