import { describe, expect, it } from "vitest";
import type { Route } from "../../shared/route";
import { t } from "../i18n";
import { lastRoute, routeWords, shortRouteLabel } from "./routeText";

const relay = (r: Partial<Route>): Route => ({ kind: "relay", addr: "use1-1.relay.n0.iroh.link", rttMs: 141.6, offline: false, ...r });

describe("route text", () => {
  it("names the relay by region, ownership or nothing", () => {
    expect(shortRouteLabel(relay({ relay: "public" }))).toBe(t("remoteHosts.route.short.region", { region: t("remoteHosts.region.useast") }));
    expect(shortRouteLabel(relay({ relay: "public", addr: "relay.example.org" }))).toBe(t("remoteHosts.route.short.public"));
    expect(shortRouteLabel(relay({ relay: "own" }))).toBe(t("remoteHosts.route.short.own"));
    expect(shortRouteLabel(relay({ relay: "backup" }))).toBe(t("remoteHosts.route.short.backup"));
  });
  it("writes the path with its rounded latency", () => {
    expect(routeWords(relay({ kind: "direct", net: "lan", rttMs: 3 }))).toBe(`${t("remoteHosts.route.words.lan")}, 3 ms`);
    expect(routeWords(relay({ relay: "public" }))).toBe(`${t("remoteHosts.route.words.region", { region: t("remoteHosts.region.useast") })}, 142 ms`);
  });
  it("remembers the last path of each PC", () => {
    const route = relay({ relay: "own" });
    expect(lastRoute("a", undefined)).toBeUndefined();
    lastRoute("a", route);
    expect(lastRoute("a", undefined)).toBe(route);
    expect(lastRoute("b", undefined)).toBeUndefined();
  });
});
