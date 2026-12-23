// What the launcher knows about each agent of a host, and what its main button then does. Pure, so it is testable
// without a host.
import type { AgentCli } from "../../shared/agentRegistry";
import type { HostAgentVersion } from "../../shared/remote-types";

/** "unknown" = the host has not said (or cannot say): treated as ready, so nothing is ever blocked on a guess. */
export type AgentReadiness = "ready" | "signin" | "missing" | "unknown";

/** A "missing" older than this is asked for again before it is believed: the host's report can be hours old. */
export const RECHECK_AFTER_MS = 60_000;

/** `version`: the agent's line in the host's report (undefined without one); `loggedIn`: what the host said, if it did. */
export function agentReadiness(version: HostAgentVersion | undefined, loggedIn: boolean | undefined, signedInHere: boolean): AgentReadiness {
  if (version && !(version.present ?? !!version.installed)) return "missing";
  if (loggedIn === false && !signedInHere) return "signin";
  return version ? "ready" : "unknown";
}

const usable = (s: AgentReadiness | undefined) => s === "ready" || s === "unknown";

/** The user's default agent if the host offers it, else the first ready one, else the first offered. */
export function initialAgent(defaultAgent: string | null | undefined, offered: readonly AgentCli[], states: Partial<Record<AgentCli, AgentReadiness>>): AgentCli | null {
  return offered.find((a) => a === defaultAgent) ?? offered.find((a) => usable(states[a])) ?? offered[0] ?? null;
}

export type PrimaryAction = { kind: "open" } | { kind: "signin" } | { kind: "install" } | { kind: "use"; agent: AgentCli } | { kind: "blocked" };

/** What the launcher's main button does for `agent`; `canInstall`: this person may install it here. */
export function primaryAction(agent: AgentCli, offered: readonly AgentCli[], states: Partial<Record<AgentCli, AgentReadiness>>, canInstall: boolean): PrimaryAction {
  const state = states[agent] ?? "unknown";
  if (usable(state)) return { kind: "open" };
  if (state === "signin") return { kind: "signin" };
  if (canInstall) return { kind: "install" };
  const other = offered.find((a) => a !== agent && usable(states[a] ?? "unknown"));
  return other ? { kind: "use", agent: other } : { kind: "blocked" };
}
