/** Where the page's own server is, as an address. Standalone (a browser tab on the container, or the desktop app)
 * that is `location` exactly as before; inside Flow's frame the page lives under the proxy's ticketed prefix
 * (`/space/<id>/~<ticket>/`, space contract 6.1) and every request to the host has to carry it. One helper, so the
 * WebSocket, the uploads, the preview tunnels and the icons all agree. */

/** `/space/<id>/~<ticket>` at the start of a path: the frame proxy's root for this page. Same shape as the SDK's. */
const FRAME_ROOT = /^(\/space\/[A-Za-z0-9_-]{1,64}\/~[A-Za-z0-9_-]{43})(?:\/|$)/;

/** The prefix every request must carry: `""` standalone, the ticket's root inside Flow's frame. */
export function pathPrefix(pathname: string = typeof location === "undefined" ? "" : (location.pathname ?? "")): string {
  return FRAME_ROOT.exec(pathname)?.[1] ?? "";
}

/** `path` as a root-relative address on this page's server: `/<path>` standalone, `<prefix>/<path>` in Flow's frame. */
export function servicePath(path: string): string {
  return `${pathPrefix()}/${path.replace(/^\/+/, "")}`;
}

/** `path` ("ws", "/upload?x=1", "t/port/3000/a") on this page's server, absolute: `http://host/<prefix>/<path>`. */
export function serviceUrl(path: string): string {
  return `${location.origin}${servicePath(path)}`;
}

/** The same, for the socket: `ws(s)://host/<prefix>/<path>`. */
export function serviceWsUrl(path: string): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${pathPrefix()}/${path.replace(/^\/+/, "")}`;
}

/** The address a device reaches the host at directly (`FLOW_PUBLIC_URL`, learnt from the manifest inside Flow). */
let publicBase: string | null = null;

export function setPublicBase(url: string | null) {
  publicBase = url ? url.replace(/\/+$/, "") : null;
}

/** An address to hand to something that cannot go through Flow's frame (a preview opened in a browser tab):
 * the host's public address when it has one, else the same as `serviceUrl`. Standalone: `serviceUrl`. */
export function directUrl(path: string): string {
  return publicBase ? `${publicBase}/${path.replace(/^\/+/, "")}` : serviceUrl(path);
}
