import { useEffect, useMemo, useState } from "react";
import type { AgentCli } from "../../shared/agentRegistry";
import { fetchHostAgents, useSignedIn, type HostAgentsReport } from "../settings/hostAgents";
import { agentReadiness, initialAgent, RECHECK_AFTER_MS, type AgentReadiness } from "./hostAgentStates";
import { useHost, useHostState } from "./remoteHosts";

/** Each offered agent's state on a host, and the one chosen (`picked`, else the initial choice). */
export function useHostAgentStates(hostId: string, offered: readonly AgentCli[], picked: AgentCli | null, defaultAgent: string | null | undefined) {
  const host = useHost(hostId);
  const loggedIn = useHostState(hostId).defaultLoggedIn as Partial<Record<string, boolean>> | null;
  const signedIn = useSignedIn(hostId);
  const online = host?.status === "online";
  const canAsk = !!host?.caps.includes("agentAdmin");
  const [report, setReport] = useState<HostAgentsReport | null>(null);
  // The second, forced, question was answered (or failed): from then on the report is believed.
  const [rechecked, setRechecked] = useState(false);

  useEffect(() => {
    if (!canAsk || !online) return;
    let live = true;
    fetchHostAgents(hostId).then(
      (r) => live && setReport(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hostId, canAsk, online]);

  const reported: Partial<Record<AgentCli, AgentReadiness>> = {};
  for (const cli of offered) reported[cli] = agentReadiness(report?.agents.find((a) => !a.wsl && a.id === cli), loggedIn?.[cli], signedIn(cli));
  const chosen = picked ?? initialAgent(defaultAgent, offered, reported);
  const doubtful = !rechecked && !!chosen && reported[chosen] === "missing" && !!report && Date.now() - report.checkedAtMs > RECHECK_AFTER_MS;

  useEffect(() => {
    if (!doubtful || !online) return;
    let live = true;
    fetchHostAgents(hostId, true).then(
      (r) => {
        if (!live) return;
        setReport(r);
        setRechecked(true);
      },
      () => live && setRechecked(true),
    );
    return () => {
      live = false;
    };
  }, [hostId, doubtful, online]);

  const states = useMemo(
    () => (doubtful && chosen ? { ...reported, [chosen]: "unknown" as const } : reported),
    // `reported` is made anew on each render: its content is what counts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(reported), doubtful, chosen],
  );
  return { states, chosen, report, setReport };
}
