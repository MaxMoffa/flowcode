import type { ChatRotation } from "../../shared/remote-types";
import { AGENT_CLIS, type AgentCli } from "../agents/cliInfo";
import type { RotationMarker } from "../tabs/types";

export const asCli = (v: string | undefined, fallback: AgentCli): AgentCli => ((AGENT_CLIS as readonly string[]).includes(v ?? "") ? (v as AgentCli) : fallback);

/** The account switches of another PC's chat as this app's timeline draws them. */
export function markersOf(rotations: ChatRotation[] | undefined, agent: AgentCli, cwd: string): RotationMarker[] | undefined {
  return rotations?.map((r) => {
    const fromCli = asCli(r.fromCli, agent);
    return {
      at: r.at,
      reason: r.reason,
      afterUser: r.afterUser,
      resetAt: r.resetAt,
      failed: r.failed,
      fromCli,
      toCli: asCli(r.toCli, agent),
      names: { from: r.from, to: r.to },
      prevSession: r.prevSession ? { cli: asCli(r.prevSession.cli, fromCli), sessionId: r.prevSession.sessionId, cwd } : undefined,
    };
  });
}
