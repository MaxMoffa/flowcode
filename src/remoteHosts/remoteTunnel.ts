import { invoke } from "@tauri-apps/api/core";
import { loopbackPort } from "../../shared/loopback";
import { serviceUrl } from "../web/baseUrl";
import { isWeb } from "../web/isWeb";

type TunnelArgs = { id: string; port?: number; chatId?: string; pageId?: string };

/** The tunnels this window asked for lately: the other PC closes one after 10 idle minutes and a new link drops them all, while the pages opened through them keep the address. */
const known = new Map<string, { args: TunnelArgs; used: number }>();
/** How long an address nobody asked about again is still kept alive. */
const KEEP_MS = 60 * 60_000;
const TOUCH_MS = 4 * 60_000;
let touching: ReturnType<typeof setInterval> | null = null;

/** Asks the other PC for the tunnel (idempotent: a repeat is a keepalive, a closed one comes back on the same local port when it is free) and remembers it. */
async function openTunnel(args: TunnelArgs): Promise<number> {
  known.set(JSON.stringify(args), { args, used: Date.now() });
  if (!touching) touching = setInterval(() => refreshTunnels(), TOUCH_MS);
  return invoke<number>("remote_host_tunnel", args);
}

/** Re-asks the tunnels of `hostId` (all hosts when omitted) used within the last hour: after a new link, or to keep them from idling out. Tunnels not used for longer are forgotten. */
export function refreshTunnels(hostId?: string) {
  // The web build's tunnels are plain same-origin URLs the host serves on demand: nothing to keep alive.
  if (isWeb) return;
  const now = Date.now();
  for (const [key, entry] of known) {
    if (now - entry.used > KEEP_MS) known.delete(key);
    else if (!hostId || entry.args.id === hostId) void invoke<number>("remote_host_tunnel", entry.args).catch(() => {});
  }
  if (known.size === 0 && touching) {
    clearInterval(touching);
    touching = null;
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
  u.hostname = "localhost";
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
