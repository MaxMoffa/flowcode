import type { ConnAgent, ConnScope, ServerDef } from "./connectorsApi";

/** What the user would type in a terminal (`sh`) or write in a file (`file` + `text`) to get the same result. */
export interface Equivalent {
  sh?: string;
  file?: string;
  text?: string;
}

export interface EquivalentTarget {
  agent: ConnAgent;
  scope: ConnScope;
  profile: string | null;
  project: string | null;
  name: string;
}

export interface EquivalentCtx {
  /** The profile's folder (`ProfileInfo.dir`) when the target is a named profile. */
  profileDir: string | null;
  /** The shell syntax of env prefixes: PowerShell on Windows. */
  windows: boolean;
  /** Marks the line a removal deletes in a file (`← removed`); the caller translates it. */
  removedMark?: string;
}

const quote = (s: string) => (/[\s"'$&|;<>()]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

/** The command line of a local server, `--` separated. */
const commandLine = (def: ServerDef) => [def.command ?? "", ...(def.args ?? [])].map(quote).join(" ").trim();

/** Secrets never appear: an env value is shown as `…`. */
const envFlags = (def: ServerDef, flag: string) => (def.env ?? []).filter(([k]) => k).map(([k]) => `${flag} ${k}=…`);

function envPrefix(t: EquivalentTarget, ctx: EquivalentCtx): string {
  if (!t.profile || !ctx.profileDir || t.scope === "project") return "";
  const dir = `${ctx.profileDir.replace(/[\\/]+$/, "")}${ctx.windows ? "\\" : "/"}`;
  const v = t.agent === "claude" ? ["CLAUDE_CONFIG_DIR", dir + "claude"] : t.agent === "codex" ? ["CODEX_HOME", dir + "codex"] : null;
  if (!v) return "";
  return ctx.windows ? `$env:${v[0]}="${v[1]}"; ` : `${v[0]}=${quote(v[1])} `;
}

const jsonArgs = (def: ServerDef) => (def.args ?? []).map((a) => JSON.stringify(a)).join(", ");

/** The file edit equivalent for agents (or scopes) that have no command for it. */
function fileEdit(op: "add" | "remove", t: EquivalentTarget, def: ServerDef | null, file: string, mark = "← removed"): Equivalent {
  if (op === "remove") return { file, text: t.agent === "codex" ? `[mcp_servers.${t.name}]  ${mark}` : `"${t.name}": { … }  ${mark}` };
  const d = def ?? { kind: "remote" as const };
  const remote = d.kind === "remote";
  if (t.agent === "codex") {
    return {
      file,
      text: `[mcp_servers.${t.name}]\n` + (remote ? `url = "${d.url ?? ""}"` : `command = ${JSON.stringify(d.command ?? "")}\nargs = [${jsonArgs(d)}]`),
    };
  }
  if (t.agent === "opencode") {
    const body = remote
      ? `{ "type": "remote", "url": "${d.url ?? ""}" }`
      : `{ "type": "local", "command": [${[d.command ?? "", ...(d.args ?? [])].map((a) => JSON.stringify(a)).join(", ")}] }`;
    return { file, text: `"mcp": { "${t.name}": ${body} }` };
  }
  const body = remote ? `{ "url": "${d.url ?? ""}" }` : `{ "command": ${JSON.stringify(d.command ?? "")}, "args": [${jsonArgs(d)}] }`;
  return { file, text: `"mcpServers": { "${t.name}": ${body} }` };
}

/** The terminal command (or file edit) that does what Flowcode does for `t`. */
export function equivalentOf(op: "add" | "remove", t: EquivalentTarget, def: ServerDef | null, file: string, ctx: EquivalentCtx): Equivalent[] {
  const pre = envPrefix(t, ctx);
  if (t.agent === "claude") {
    const cd: Equivalent[] = t.scope !== "user" && t.project ? [{ sh: `cd ${quote(t.project)}` }] : [];
    if (op === "remove") return [...cd, { sh: `${pre}claude mcp remove ${t.name} -s ${t.scope}` }];
    const d = def ?? { kind: "remote" as const };
    const line =
      d.kind === "remote"
        ? `${pre}claude mcp add --transport http ${t.name} ${d.url ?? ""} -s ${t.scope}`
        : `${pre}claude mcp add ${t.name} -s ${t.scope}${envFlags(d, "-e").map((f) => " " + f).join("")} -- ${commandLine(d)}`;
    return [...cd, { sh: line }];
  }
  if (t.agent === "codex" && t.scope === "user") {
    if (op === "remove") return [{ sh: `${pre}codex mcp remove ${t.name}` }];
    const d = def ?? { kind: "remote" as const };
    return [
      {
        sh:
          d.kind === "remote"
            ? `${pre}codex mcp add ${t.name} --url ${d.url ?? ""}`
            : `${pre}codex mcp add ${t.name}${envFlags(d, "--env").map((f) => " " + f).join("")} -- ${commandLine(d)}`,
      },
    ];
  }
  return [fileEdit(op, t, def, file, ctx.removedMark)];
}

/** The command that signs an agent in to a remote server, when the agent has one. */
export function loginHint(agent: ConnAgent, name: string): { sh?: string; chat?: string } {
  if (agent === "codex") return { sh: `codex mcp login ${name}` };
  if (agent === "opencode") return { sh: `opencode mcp auth ${name}` };
  if (agent === "claude") return { chat: "/mcp" };
  return {};
}
