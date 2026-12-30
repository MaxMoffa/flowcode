// What the UI says about the connection path, apart from the drawing.
import { relayRegion, routeTone, type RelayRegion, type Route } from "../../shared/route";
import { t, type Key } from "./i18n";

const REGION: Record<RelayRegion, Key> = { useast: "regionUsEast", uswest: "regionUsWest", europe: "regionEurope", asia: "regionAsia" };

const TITLE: Record<ReturnType<typeof routeTone>, Key> = {
  lan: "routeTitleLan",
  tailscale: "routeTitleTailscale",
  internet: "routeTitleInternet",
  public: "routeTitlePublic",
  own: "routeTitleOwn",
  backup: "routeTitleBackup",
};

export const routeTitle = (r: Route): string => t(TITLE[routeTone(r)]);

function regionName(host: string): string | null {
  const region = relayRegion(host);
  return region && t(REGION[region]);
}

/** The few words next to the computer's name, for a relayed path. */
export function routeShortLabel(r: Route): string {
  const tone = routeTone(r);
  if (tone === "own") return t("routeShortOwn");
  if (tone === "backup") return t("routeShortBackup");
  const region = regionName(r.addr);
  return region ? t("routeShortPublic", { region }) : t("routeShortPublicUnknown");
}

/** The relay's name in the diagram. */
export function relayNodeName(r: Route): string {
  if (r.relay === "own") return t("routeNodeOwn");
  const region = regionName(r.addr);
  return region ? `iroh ${region}` : "iroh";
}

/** `ownHost`: the computer's self-hosted relay, named when it is the one not answering. */
export function routeWhy(r: Route, computer: string, ownHost: string | null): string {
  switch (routeTone(r)) {
    case "tailscale":
      return t("routeWhyTailscale");
    case "lan":
      return r.offline ? t("routeWhyOffline", { host: computer }) : t("routeWhyDirect");
    case "internet":
      return t("routeWhyDirect");
    case "backup":
      return ownHost ? t("routeWhyBackup", { host: ownHost }) : t("routeWhyBackupUnnamed");
    default:
      return t("routeWhyRelay");
  }
}
