// The one definition of "this address is the machine's own" for both apps (desktop and phone).
//
// A host is loopback (local) when it is, case-insensitively:
//   - `localhost` or any `*.localhost` name,
//   - an IPv4 address in 127.0.0.0/8,
//   - `[::1]` (IPv6 loopback),
//   - `0.0.0.0` and `[::]`: the "every interface" addresses a server prints when it listens
//     on all interfaces. They can't be browsed to, but they mean "a server on this machine",
//     so they are treated as local (callers that load the page rewrite them to `localhost`).
// IPv6 hosts are accepted with or without their brackets (`new URL(..).hostname` keeps them).

const IPV4_LOOPBACK = /^127(?:\.\d{1,3}){3}$/;

/** Whether `host` (a hostname, no port) names the machine itself. See the file header for the rules. */
export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "") return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "0.0.0.0" || h === "::" || h === "::1") return true;
  return IPV4_LOOPBACK.test(h);
}

/** The port an http(s) address on a loopback host names (80 for http and 443 for https when it has none), or null for any other address (external host, other scheme, bad URL or port). */
export function loopbackPort(url: string): number | null {
  try {
    const u = new URL(url);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !isLoopbackHost(u.hostname)) return null;
    // `u.port` is empty for the scheme's default port.
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}
