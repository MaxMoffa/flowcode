import { adoptHost, ensureRemoteHosts, setActiveHost } from "../remoteHosts/remoteHosts";
import { pathPrefix } from "./baseUrl";
import { hostLink } from "./hostLink";
import { WEB_HOST_ID } from "./isWeb";

/** Web build startup: the container is the one host, already in front (no pairing, no "this PC"). */
export async function bootWeb() {
  // Inside Flow's frame the page first hears from Flow (theme, kept UI state) and only then renders. The check is
  // cheap and decides whether the protocol client is loaded at all: a plain browser tab never does.
  if (window.parent !== window || pathPrefix() !== "") {
    try {
      await (await import("./flowSpace/boot")).bootFlow();
    } catch {
      // Flow's side failed: carry on as a standalone page.
    }
  }
}

let hostStarted = false;
/** Connects the page to its container once the user is known (the gate calls it after sign-in; the socket needs the session). */
export function startWebHost() {
  if (hostStarted) return;
  hostStarted = true;
  const link = hostLink();
  // Listening first: frames that arrive before the first view mounts must not be lost.
  ensureRemoteHosts();
  adoptHost(link.hostInfo());
  setActiveHost(WEB_HOST_ID);
  link.start();
}
