import { describe, expect, it } from "vitest";
import { relayRegion, routeTone, type Route } from "./route";

const route = (r: Partial<Route>): Route => ({ kind: "direct", addr: "", rttMs: 1, offline: false, ...r });

describe("route", () => {
  it("reduces a path to one tone", () => {
    expect(routeTone(route({ net: "lan" }))).toBe("lan");
    expect(routeTone(route({ kind: "relay", relay: "backup" }))).toBe("backup");
    expect(routeTone(route({ kind: "relay" }))).toBe("public");
  });
  it("knows only iroh's relays by region", () => {
    expect(relayRegion("euc1-1.relay.n0.iroh.link")).toBe("europe");
    expect(relayRegion("use1-1.relay.n0.iroh.link")).toBe("useast");
    expect(relayRegion("aps1-1.relay.n0.iroh.link")).toBe("asia");
    expect(relayRegion("euc1-1.example.org")).toBeNull();
    expect(relayRegion("relay.example.org")).toBeNull();
  });
});
