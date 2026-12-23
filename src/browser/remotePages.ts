// Which local ports are this PC's end of a tunnel to another PC (see remoteHosts/remoteTunnel), so a page loaded from one
// is shown as what it is: that PC's page, at that PC's address. The port here is only its way in.
import { createStore } from "../lib/externalStore";
import { loopbackPort } from "../../shared/loopback";

/** The far end of a tunnel: a port of the PC, or (`port: null`) a folder it serves the files of. */
export interface RemoteEnd {
  hostId: string;
  port: number | null;
}

export type RemoteEnds = ReadonlyMap<number, RemoteEnd>;

const ends = createStore<RemoteEnds>(new Map());
export const useRemoteEnds = ends.use;

export function setRemoteEnd(local: number, end: RemoteEnd) {
  const now = ends.get().get(local);
  if (now?.hostId === end.hostId && now.port === end.port) return;
  ends.update((m) => new Map(m).set(local, end));
}

export function dropRemoteEnd(local: number) {
  if (!ends.get().has(local)) return;
  ends.update((m) => {
    const next = new Map(m);
    next.delete(local);
    return next;
  });
}

export interface RemotePage {
  hostId: string;
  /** The port the page loads from on this PC. */
  local: number;
  /** The server's port on the other PC; null for a file. */
  port: number | null;
  /** The address as the other PC knows it; for a file, its path in the folder that is served. */
  address: string;
}

/** The other PC's page behind an address of this one, or null when the address is not a tunnel's. */
export function remotePageOf(url: string, map: RemoteEnds = ends.get()): RemotePage | null {
  const local = loopbackPort(url);
  const end = local === null ? undefined : map.get(local);
  if (local === null || !end) return null;
  const u = new URL(url);
  if (end.port === null) {
    let path = u.pathname.slice(1);
    try {
      path = decodeURIComponent(path);
    } catch {
      /* a stray %: as it is */
    }
    return { hostId: end.hostId, local, port: null, address: path || "index.html" };
  }
  u.port = String(end.port);
  return { hostId: end.hostId, local, port: end.port, address: u.toString() };
}
