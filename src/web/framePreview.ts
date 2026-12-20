// The web build's Browser panel shows pages in an iframe, and only pages the host itself serves can go there: a dev
// server of the container (`localhost:<port>`, through `/t/port/<port>/`) and the files of a chat or a browser page
// (`/t/chat/<id>/`, `/t/page/<id>/`). Other sites refuse to be framed and keep opening in a new browser tab.
// The pages keep the address the user knows (`http://localhost:5173/x`) or the host's own (`<root>/t/...`); these
// helpers turn it into what the frame loads, what a new tab opens and what the address bar shows.
import { loopbackPort } from "../../shared/loopback";
import { directUrl, pathPrefix, serviceUrl } from "./baseUrl";

const TUNNEL = /^\/t\/(port|chat|page)\/([^/]+)(\/.*)?$/;

/** `/t/...?q#h` when `url` is a tunnel address on this page's own server (under the frame prefix inside Flow), else null. */
function ownTunnelPath(url: string): string | null {
  try {
    const u = new URL(url, location.href);
    if (u.origin !== location.origin) return null;
    const prefix = pathPrefix();
    if (prefix && !u.pathname.startsWith(`${prefix}/`)) return null;
    const rest = u.pathname.slice(prefix.length);
    return TUNNEL.test(rest) ? `${rest}${u.search}${u.hash}` : null;
  } catch {
    return null;
  }
}

/** `/t/port/<port>/...` for a loopback address, else null. */
function loopbackTunnelPath(url: string): string | null {
  const port = loopbackPort(url);
  if (port === null) return null;
  const u = new URL(url);
  return `/t/port/${port}${u.pathname}${u.search}${u.hash}`;
}

const tunnelPathOf = (url: string): string | null => ownTunnelPath(url) ?? loopbackTunnelPath(url);

/** What the panel's frame loads for `url`, or null when the host does not serve it (an outside site). */
export function frameSrc(url: string): string | null {
  const path = tunnelPathOf(url);
  return path === null ? null : serviceUrl(path);
}

/** Whether the frame's page is a dev server (it needs its origin: cookies, root-absolute modules) rather than files
 * (sandboxed by the host, see `FILES_CSP`). */
export function isPortPage(url: string): boolean {
  return tunnelPathOf(url)?.startsWith("/t/port/") ?? false;
}

/** The address to hand to a new browser tab: tunnel addresses go through the host's direct address (inside Flow the
 * frame's ticketed path only works in the frame). Anything else comes back unchanged. */
export function directOf(url: string): string {
  const path = tunnelPathOf(url);
  return path === null ? url : directUrl(path);
}

/** Where the frame reports it is (`location.href` of a same-origin page), as the page keeps it: a dev server's page
 * goes back to `http://localhost:<port>/...`, the address the rest of the app knows. */
export function pageUrlOf(frameHref: string): string {
  const shown = displayOf(frameHref);
  return /^http:\/\/localhost:\d+\//.test(shown) ? shown : frameHref;
}

/** What the address bar shows:`localhost:<port>/...` for a dev server, the file's path for chat and page files. */
export function displayOf(url: string): string {
  const path = ownTunnelPath(url);
  if (path === null) return url;
  const m = TUNNEL.exec(path.split(/[?#]/)[0]);
  if (!m) return url;
  const tail = path.slice(`/t/${m[1]}/${m[2]}`.length) || "/";
  if (m[1] === "port") return `http://localhost:${m[2]}${tail}`;
  try {
    return decodeURIComponent(tail.split(/[?#]/)[0].replace(/^\//, ""));
  } catch {
    return tail;
  }
}
