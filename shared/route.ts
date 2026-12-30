/** The path a connection is on, as the Rust side reports it (remote-net/src/route.rs). Shared by the desktop and the phone. */
export interface Route {
  kind: "direct" | "relay";
  /** Direct paths only. */
  net?: "lan" | "tailscale" | "internet";
  /** Relayed paths only: one of iroh's public relays, the user's own, or a public one while the own does not answer. */
  relay?: "public" | "own" | "backup";
  /** The peer's IP address, or the relay's host name. */
  addr: string;
  rttMs: number;
  /** No relay answers this device: the link lives on the direct path alone. */
  offline: boolean;
}

export type RouteTone = "lan" | "tailscale" | "internet" | "public" | "own" | "backup";

/** The one word the UI picks its text and colour by. */
export const routeTone = (r: Route): RouteTone => (r.kind === "relay" ? (r.relay ?? "public") : (r.net ?? "internet"));

export type RelayRegion = "useast" | "uswest" | "europe" | "asia";

const REGIONS: Record<string, RelayRegion> = { use: "useast", usw: "uswest", euc: "europe", euw: "europe", aps: "asia" };

/** Where one of iroh's public relays is ("euc1-1.relay.n0.iroh.link"), or null for any other host. */
export function relayRegion(host: string): RelayRegion | null {
  const m = /^([a-z]{3})\d+-\d+\.relay\.(?:[a-z0-9-]+\.)*iroh\.(?:link|network)$/.exec(host);
  return (m && REGIONS[m[1]]) ?? null;
}
