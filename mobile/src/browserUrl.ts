// Addresses of the in-app browser: what the user types becomes a "page", and a
// page becomes the URL of the iframe: a loopback port of the desktop goes through
// the phone's tunnel (`tunnelSrc`), files through the `flowcode-remote` scheme
// (`/f/<ptyId>/...` a file of that terminal's working folder, `/c/<chatId>/...`
// a file of a chat, `/b/<pageId>/...` a file of a desktop browser page).
import { convertFileSrc } from "@tauri-apps/api/core";
import { pluginFileUrl } from "../../shared/agentViewBridge";
import { isLoopbackHost, loopbackPort } from "../../shared/loopback";
import type { BrowserOp, BrowserTabPage } from "../../shared/remote-types";

export type Page =
  | { kind: "port"; port: number; path: string }
  | { kind: "file"; ptyId: string; path: string }
  | { kind: "chatFile"; chatId: string; path: string }
  /** A file of a desktop browser tab (`/b/<pageId>/<name>`), served from the file's folder. */
  | { kind: "deskFile"; pageId: string; name: string }
  /** An outside web site: shown in the native view, or as a placeholder without it. */
  | { kind: "external"; url: string };

/** `host:port` with an optional `/path?query#hash` after it, or a bare port. */
const HOST_PORT = /^(?:(\[[^\]]*\]|[^/:?#\s]+):)?(\d+)((?:[/?#].*)?)$/;

function portPage(port: string, rest: string): Page | null {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  // The path keeps its leading slash; a bare `?x=1` becomes `/?x=1`.
  return { kind: "port", port: n, path: rest === "" || rest[0] !== "/" ? "/" + rest : rest };
}

/** A loopback address, or a relative file when a chat or terminal provides its root. */
export function parseTyped(input: string, ptyId: string | null, chatId: string | null = null): Page | null {
  let s = input.trim().replace(/^:(?=\d)/, "");
  if (!s) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(s);
  if (scheme) {
    if (!/^https?$/i.test(scheme[1])) return null;
    s = s.slice(scheme[0].length);
  } else if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) {
    return null; // mailto:, javascript:, data:, C:\...
  }
  const m = HOST_PORT.exec(s);
  if (m) {
    const host = m[1]?.toLowerCase();
    if (host !== undefined && !isLoopbackHost(host)) return null;
    // A bare number is a port only if it is not a file such as "404".
    return portPage(m[2], m[3]);
  }
  if (scheme) {
    // http://localhost/x (no port): the scheme's default port (80 / 443), like on the desktop.
    const port = loopbackPort(`${scheme[0]}${s}`);
    const restAt = s.search(/[/?#]/);
    return port === null ? null : portPage(String(port), restAt < 0 ? "" : s.slice(restAt));
  }
  if (!ptyId && !chatId) return null;
  const path = s.replace(/^\.?\//, "");
  if (!path || path.startsWith("/") || path.split(/[/\\]/).includes("..")) return null;
  return chatId
    ? { kind: "chatFile", chatId, path: path.replace(/\\/g, "/") }
    : { kind: "file", ptyId: ptyId!, path: path.replace(/\\/g, "/") };
}

/** Endings that make a bare `name.tld` a web site rather than a file of the folder. */
const WEB_TLDS = new Set("com org net io dev app it ai co eu me edu gov uk de fr es info xyz cloud site online tech page".split(" "));
/** `dotted.host[:port]`, capturing the last label. */
const WEB_AUTHORITY = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,})\.?(?::\d+)?$/i;

/** The address field's parser: `parseTyped`, plus outside web sites when `allowExternal` (the native view). */
export function parseAddress(input: string, ptyId: string | null, chatId: string | null, allowExternal: boolean): Page | null {
  if (allowExternal) {
    const s = input.trim();
    const explicit = /^https?:\/\//i.test(s);
    const authority = s.split(/[/?#]/)[0];
    const site = !explicit && !s.includes("://") && WEB_TLDS.has(WEB_AUTHORITY.exec(authority.slice(authority.lastIndexOf("@") + 1))?.[1].toLowerCase() ?? "");
    if (explicit || site) {
      try {
        const url = new URL(explicit ? s : `https://${s}`);
        // Credentials in an address are a classic disguise of the real host.
        if (url.username || url.password) return null;
        if (!isLoopbackHost(url.hostname)) return { kind: "external", url: url.href };
      } catch {
        // Not a URL after all: `parseTyped` decides.
      }
    }
  }
  return parseTyped(input, ptyId, chatId);
}

/** What the address field shows for the native view's address. `ports` maps a phone (tunnel) port back to the desktop's. */
export function displayUrl(url: string, ports: ReadonlyMap<number, number>): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
  if (!isLoopbackHost(parsed.hostname)) return url.replace(/^https:\/\//i, "").replace(/\/$/, "");
  const local = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const path = parsed.pathname + parsed.search + parsed.hash;
  return `localhost:${ports.get(local) ?? local}${path === "/" ? "" : path}`;
}

/** The page of a tapped web link, when it is a loopback address of the desktop. */
export function localLinkPage(url: string): Page | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parseTyped(parsed.toString(), null);
  } catch { return null; }
}

/** Encodes one path segment of an address the user typed or a link carried: valid `%XX` escapes stay as they are (no double encoding), everything else unsafe is encoded (`100%` becomes `100%25`). */
function encodeTypedSegment(seg: string): string {
  return seg
    .split(/(%[0-9a-fA-F]{2})/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      try {
        return encodeURIComponent(part);
      } catch {
        // A lone surrogate cannot be encoded.
        return encodeURIComponent(part.replace(/[\uD800-\uDFFF]/g, "�"));
      }
    })
    .join("");
}

/** `/path?query#hash` of a port page, percent-encoded: the path may already be encoded and a hash (e.g. `/#/settings` of a hash router) is a fragment, never part of the path. */
function portPath(page: Extract<Page, { kind: "port" }>): string {
  const hashAt = page.path.indexOf("#");
  const hash = hashAt >= 0 ? page.path.slice(hashAt) : "";
  const beforeHash = hashAt >= 0 ? page.path.slice(0, hashAt) : page.path;
  const queryAt = beforeHash.indexOf("?");
  const query = queryAt >= 0 ? beforeHash.slice(queryAt) : "";
  const pathname = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  return `/${pathname.replace(/^\/+/, "").split("/").map(encodeTypedSegment).join("/")}${query}${hash}`;
}

/** The URL of a dev-server page: the phone's loopback tunnel to the desktop's port (`preview_tunnel`), a real origin of its own. The native view uses `localhost`, the same origin the PC's browser has. */
export function tunnelSrc(page: Extract<Page, { kind: "port" }>, localPort: number, host = "127.0.0.1"): string {
  return `http://${host}:${localPort}${portPath(page)}`;
}

/** Identifies a page for comparisons (is this page already open?): a dev-server page by port and path, any other by its URL. */
export function pageKey(page: Page): string {
  if (page.kind === "external") return page.url;
  return page.kind === "port" ? `${page.port}${portPath(page)}` : pageSrc(page);
}

/** The iframe URL of a file page, served by the `flowcode-remote` scheme. `base` builds the scheme URL of a path (injectable for tests). Dev-server pages load through `tunnelSrc`, never through the scheme. */
export function pageSrc(page: Exclude<Page, { kind: "port" | "external" }>, base: (path: string) => string = (p) => convertFileSrc(p, "flowcode-remote")): string {
  // A file of the desktop: the path is a literal file name (`%` and `#` are part of it and get
  // encoded). Only a `?` starts a query, and everything after it, hash included, is kept as is.
  if (page.kind === "deskFile") return pluginFileUrl(base("b"), `${page.pageId}/${page.name}`);
  const [pathPart, ...q] = page.path.split("?");
  const query = q.length ? "?" + q.join("?") : "";
  const prefix = page.kind === "chatFile" ? "c" : "f";
  const id = page.kind === "chatFile" ? page.chatId : page.ptyId;
  return pluginFileUrl(base(prefix), `${id}/${pathPart.replace(/^\/+/, "")}`) + query;
}

/** A short label for the address field. */
export function pageLabel(page: Page): string {
  if (page.kind === "deskFile") return page.name;
  if (page.kind === "external") return page.url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  return page.kind === "port" ? `localhost:${page.port}${page.path === "/" ? "" : page.path}` : page.path;
}

/** A served file is an artifact and must not share the origin of the app; a dev server needs its own. */
export function sandboxFor(page: Page): string {
  return page.kind === "port" ? "allow-scripts allow-same-origin allow-forms allow-modals" : "allow-scripts";
}

/** A desktop tab as the phone shows it: an iframe page, or a placeholder for a PDF. */
export function deskPageToPage(p: BrowserTabPage): Page | { kind: "pdf"; src: string } {
  if (p.kind === "pdf") return { kind: "pdf", src: p.src };
  if (p.kind === "file") return { kind: "deskFile", pageId: p.id, name: p.path.split(/[/\\]/).filter(Boolean).pop() ?? p.path };
  return localLinkPage(p.url) ?? { kind: "external", url: p.url };
}

/** The request that makes the desktop open a page the phone visits; null for a desktop tab (it already exists). */
export function pageToOp(page: Page, nonce: string): BrowserOp | null {
  switch (page.kind) {
    case "port":
      return { op: "openUrl", url: `http://localhost:${page.port}${page.path}`, nonce };
    case "external":
      return { op: "openUrl", url: page.url, nonce };
    case "chatFile":
      return { op: "openFile", root: { chatId: page.chatId }, path: page.path, nonce };
    case "file":
      return { op: "openFile", root: { ptyId: page.ptyId }, path: page.path, nonce };
    default:
      return null;
  }
}
