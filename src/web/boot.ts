import { adoptHost, ensureRemoteHosts, setActiveHost } from "../remoteHosts/remoteHosts";
import { hostLink } from "./hostLink";
import { WEB_HOST_ID } from "./isWeb";

/** Web build startup: the container is the one host, already in front (no pairing, no "this PC"). */
export function bootWeb() {
  const link = hostLink();
  // Listening first: frames that arrive before the first view mounts must not be lost.
  ensureRemoteHosts();
  adoptHost(link.hostInfo());
  setActiveHost(WEB_HOST_ID);
  link.start();
}
