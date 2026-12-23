import type { HostAgentVersion } from "../../shared/remote-types";
import type { ProviderAuthState, ProviderAuthTransport } from "../../shared/providerAuth";
import { createStore } from "../lib/externalStore";
import { hostRequest } from "../remoteHosts/hostRequest";
import { onHostLeavesOnline, onHostMessages, sendToHost } from "../remoteHosts/remoteHosts";

export interface HostAgentsReport {
  agents: HostAgentVersion[];
  checkedAtMs: number;
  offline: boolean;
}

let sequence = 0;

/** Sign-ins completed from this window, by `host:agent`: the host's own list of them is read only now and then. */
const signedIn = createStore<Readonly<Record<string, boolean>>>({});
export const markSignedIn = (hostId: string, cli: string) => signedIn.update((prev) => ({ ...prev, [`${hostId}:${cli}`]: true }));
export function useSignedIn(hostId: string): (cli: string) => boolean {
  const all = signedIn.use();
  return (cli) => !!all[`${hostId}:${cli}`];
}

/** The agents of a Docker host and their versions (`force` skips the host's 12 hour cache). Rejects with the host's error. */
export async function fetchHostAgents(hostId: string, force = false): Promise<HostAgentsReport> {
  const m = await hostRequest(hostId, "agentversions", (requestId) => ({ t: "agentversions", requestId, force }), force ? 60_000 : 30_000);
  return { agents: m.agents, checkedAtMs: m.checkedAtMs, offline: m.offline };
}

export interface HostAgentOpResult {
  ok: boolean;
  error?: string;
  /** The list the host sends after a finished op (null when it never came). */
  report: HostAgentsReport | null;
}

/**
 * Installs, updates (`install` of a newer version) or removes an agent in the host's shared install.
 * `agentop` lines and the end arrive under one requestId, then an `agentversions` with the new list, so this listens
 * instead of waiting for a single reply.
 */
export function runHostAgentOp(
  hostId: string,
  op: { kind: "install"; id: string; version?: string } | { kind: "uninstall"; id: string },
  onLine: (line: string) => void,
): Promise<HostAgentOpResult> {
  return new Promise((resolve) => {
    const requestId = `agentop-${Date.now()}-${++sequence}`;
    let result: { ok: boolean; error?: string } | null = null;
    let finished = false;
    let tail: ReturnType<typeof setTimeout> | undefined;
    const finish = (report: HostAgentsReport | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(tail);
      stop();
      stopLink();
      resolve(result ? { ...result, report } : { ok: false, error: error ?? "offline", report });
    };
    const stop = onHostMessages(hostId, (msgs) => {
      for (const m of msgs) {
        if (m.t === "agentop" && m.requestId === requestId) {
          if (m.line) onLine(m.line);
          if (m.done) {
            result = { ok: m.ok !== false && !m.error, error: m.error };
            if (!result.ok) finish(null);
            // The new list follows; don't wait forever for it.
            else tail = setTimeout(() => finish(null), 8_000);
          }
        } else if (m.t === "agentversions" && m.requestId === requestId && result) {
          finish(m.error ? null : { agents: m.agents, checkedAtMs: m.checkedAtMs, offline: m.offline });
        }
      }
    });
    const stopLink = onHostLeavesOnline(hostId, () => finish(null, "offline"));
    const msg =
      op.kind === "install"
        ? ({ t: "agentinstall", requestId, id: op.id, version: op.version } as const)
        : ({ t: "agentuninstall", requestId, id: op.id } as const);
    void sendToHost(hostId, msg).then((ok) => {
      if (!ok) finish(null, "offline");
    });
  });
}

/** The sign-in transport of `ProviderAuthDialog` over the host link (same `providerauth` messages as the phone). */
export function hostProviderAuthTransport(hostId: string): ProviderAuthTransport {
  return async (request) => {
    const m = await hostRequest(hostId, "providerauth", (requestId) => ({ t: "providerauth", requestId, request: { ...request, remote: true } }), 75_000);
    if (!m.state) throw new Error("Invalid sign-in response.");
    return m.state as ProviderAuthState;
  };
}
