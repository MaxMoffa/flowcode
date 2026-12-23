import { invoke } from "@tauri-apps/api/core";
import { loopbackPort } from "../../shared/loopback";
import { getBrowser, movePagesToPort } from "../browser/browserStore";
import { dropRemoteEnd, setRemoteEnd } from "../browser/remotePages";
import { serviceUrl } from "../web/baseUrl";
import { isWeb } from "../web/isWeb";
import { onHostLink } from "./remoteHosts";

type TunnelArgs = { id: string; port?: number; chatId?: string; pageId?: string };

/** The tunnels this window asked for lately: the backend closes one after 10 idle minutes and all of a PC's when the user disconnects from it, while the pages opened through them keep the address. `local` is the port it got here. */
interface Known {
  args: TunnelArgs;
  used: number;
  local?: number;
}
const known = new Map<string, Known>();
/** How long an address nobody asked about again, and no page of the panel shows, is still kept alive (it may be open in the system browser). */
const KEEP_MS = 60 * 60_000;
const TOUCH_MS = 4 * 60_000;
let touching: ReturnType<typeof setInterval> | null = null;
let unwatch: (() => void) | null = null;

/** Asks the other PC for the tunnel (idempotent: a repeat is a keepalive, a closed one comes back on the same local port when it is free) and remembers it. */
async function openTunnel(args: TunnelArgs): Promise<number> {
  const key = JSON.stringify(args);
  const entry: Known = known.get(key) ?? { args, used: 0 };
  entry.used = Date.now();
  known.set(key, entry);
  if (!touching) {
    touching = setInterval(() => refreshTunnels(), TOUCH_MS);
    // Disconnecting closes the tunnels: the next link brings them back, so the pages already opened work again.
    unwatch = onHostLink(refreshTunnels);
  }
  return ask(entry);
}

/** Asks the backend for the tunnel and notes what its local port stands for. */
async function ask(entry: Known): Promise<number> {
  const { args, local: before } = entry;
  const local = await invoke<number>("remote_host_tunnel", { ...args });
  entry.local = local;
  if (before !== undefined && before !== local) {
    dropRemoteEnd(before);
    // Unless a server of this PC took the old port meanwhile: a page there is its own.
    if (!getBrowser().servers.some((s) => s.port === before)) movePagesToPort(before, local);
  }
  setRemoteEnd(local, { hostId: args.id, port: args.port ?? null });
  return local;
}

/** The local ports the pages of the Browser panel are on. */
function portsInUse(): Set<number> {
  const urls = getBrowser().pages.map((p) => (p.kind === "url" ? p.url : p.kind === "pdf" ? p.src : ""));
  return new Set(urls.map(loopbackPort).filter((p): p is number => p !== null));
}

/** Re-asks the tunnels of `hostId` (all hosts when omitted) used within the last hour or shown by a page: after a new link, or to keep them from idling out. The others are forgotten. */
export function refreshTunnels(hostId?: string) {
  // The web build's tunnels are plain same-origin URLs the host serves on demand: nothing to keep alive.
  if (isWeb) return;
  const now = Date.now();
  const shown = portsInUse();
  for (const [key, entry] of known) {
    if (entry.local !== undefined && shown.has(entry.local)) entry.used = now;
    if (now - entry.used > KEEP_MS) {
      known.delete(key);
      if (entry.local !== undefined) dropRemoteEnd(entry.local);
    }
    else if (!hostId || entry.args.id === hostId) void ask(entry).catch(() => {});
  }
  if (known.size === 0 && touching) {
    clearInterval(touching);
    touching = null;
    unwatch?.();
    unwatch = null;
  }
}

export { loopbackPort };

/** `url` with its host and port swapped for this PC's end of a tunnel to that port on `hostId` (a local dev server of the other PC then opens here). Other addresses come back unchanged. */
export async function tunnelUrl(hostId: string, url: string): Promise<string> {
  const port = loopbackPort(url);
  if (port === null) return url;
  if (isWeb) {
    const u = new URL(url);
    return serviceUrl(`t/port/${port}${u.pathname}${u.search}${u.hash}`);
  }
  const local = await openTunnel({ id: hostId, port });
  const u = new URL(url);
  // The name stays when it reaches the tunnel here too: cookies, logins and per-subdomain apps (`shop.localhost`) depend on it.
  if (u.hostname !== "127.0.0.1" && !u.hostname.endsWith(".localhost")) u.hostname = "localhost";
  u.port = String(local);
  return u.toString();
}

/** A page of the other PC's chat folder (`relative` to it, forward slashes) as an address that opens here: its files are served over a tunnel by that PC. */
export async function chatFileUrl(hostId: string, chatId: string, relative: string): Promise<string> {
  if (isWeb) return serviceUrl(`t/chat/${encodeURIComponent(chatId)}/${relative.split("/").map(encodeURIComponent).join("/")}`);
  const local = await openTunnel({ id: hostId, chatId });
  return `http://localhost:${local}/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

/** A file of a page of the other PC's browser (`pageId`, the file's `name` in the folder that page is in) as an address that opens here. */
export async function browserPageFileUrl(hostId: string, pageId: string, name: string): Promise<string> {
  if (isWeb) return serviceUrl(`t/page/${encodeURIComponent(pageId)}/${encodeURIComponent(name)}`);
  const local = await openTunnel({ id: hostId, pageId });
  return `http://localhost:${local}/${encodeURIComponent(name)}`;
}
