import { beforeAll, describe, expect, it } from "vitest";
import type { Route } from "../../shared/route";
import { setLanguage } from "./i18n";
import { relayNodeName, routeShortLabel, routeWhy } from "./routeText";

const route = (r: Partial<Route>): Route => ({ kind: "direct", addr: "", rttMs: 1, offline: false, ...r });
const relayed = (r: Partial<Route>) => route({ kind: "relay", addr: "use1-1.relay.n0.iroh.link", ...r });

describe("route text", () => {
  beforeAll(() => void setLanguage("en"));

  it("labels a relayed path", () => {
    expect(routeShortLabel(relayed({ relay: "public" }))).toBe("Relay US East");
    expect(routeShortLabel(relayed({ addr: "relay.example.org" }))).toBe("Relay iroh");
    expect(routeShortLabel(relayed({ relay: "own" }))).toBe("My relay");
    expect(routeShortLabel(relayed({ relay: "backup" }))).toBe("Backup relay");
    expect(relayNodeName(relayed({ relay: "backup" }))).toBe("iroh US East");
  });

  it("names the silent relay, and the lan path that works without internet", () => {
    expect(routeWhy(relayed({ relay: "backup" }), "Studio", "relay.example.org")).toContain("relay.example.org");
    expect(routeWhy(route({ net: "lan", offline: true }), "Studio", null)).toContain("Studio is on the same network");
    expect(routeWhy(route({ net: "lan" }), "Studio", null)).not.toContain("Studio");
  });
});
