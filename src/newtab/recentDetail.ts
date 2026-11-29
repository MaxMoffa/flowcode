import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import type { RecentTerminal } from "./recentTerminals";

/** What a Recenti row says next to the folder: the typed command, or for a
 * chat / agent entry (no command) the agent and how it was started. */
export function recentDetail(
  r: Pick<RecentTerminal, "command" | "kind" | "agent">,
  t: (key: "newTab.recentChat" | "newTab.recentAgent", vars?: Record<string, string | number>) => string,
): string {
  if (r.command) return r.command;
  if ((r.kind !== "chat" && r.kind !== "agent") || !r.agent) return "";
  const info = CLI_INFO[r.agent as AgentCli];
  return t(r.kind === "chat" ? "newTab.recentChat" : "newTab.recentAgent", { agent: info?.label ?? r.agent });
}
