import { relayRegion, routeTone, type Route } from "../../shared/route";
import { t } from "../i18n";

/** "US East" for one of iroh's public relays, null for any other host. */
export function regionName(host: string): string | null {
  const region = relayRegion(host);
  return region && t(`remoteHosts.region.${region}`);
}

/** The relay's name as the header pill writes it, next to the PC's. */
export function shortRouteLabel(r: Route): string {
  const tone = routeTone(r);
  if (tone === "own") return t("remoteHosts.route.short.own");
  if (tone === "backup") return t("remoteHosts.route.short.backup");
  const region = regionName(r.addr);
  return region ? t("remoteHosts.route.short.region", { region }) : t("remoteHosts.route.short.public");
}

/** The path in words, mid-sentence: "local network". */
export function pathWords(r: Route): string {
  const tone = routeTone(r);
  const region = tone === "public" ? regionName(r.addr) : null;
  return region ? t("remoteHosts.route.words.region", { region }) : t(`remoteHosts.route.words.${tone}`);
}

/** The path and its latency: "local network, 3 ms". */
export const routeWords = (r: Route): string => `${pathWords(r)}, ${Math.round(r.rttMs)} ms`;

const lastRoutes = new Map<string, Route>();

/** A link being made again has no path: the card names the one seen last. */
export function lastRoute(hostId: string, route: Route | undefined): Route | undefined {
  if (route) lastRoutes.set(hostId, route);
  return lastRoutes.get(hostId);
}
