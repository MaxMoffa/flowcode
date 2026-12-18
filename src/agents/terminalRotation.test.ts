import { describe, expect, it } from "vitest";
import { limitVerdict } from "./terminalRotation";

describe("limitVerdict", () => {
  it("ignores a limit on screen at first sight", () => {
    const tracked = new Set<string>();
    const seen = new Set<string>();
    expect(limitVerdict(tracked, seen, "t1", true)).toBe("skip");
    expect(limitVerdict(tracked, seen, "t1", true)).toBe("skip");
  });
  it("reports a limit that appears later once", () => {
    const tracked = new Set<string>();
    const seen = new Set<string>();
    expect(limitVerdict(tracked, seen, "t1", false)).toBe("none");
    expect(limitVerdict(tracked, seen, "t1", true)).toBe("live");
    expect(limitVerdict(tracked, seen, "t1", true)).toBe("skip");
  });
  it("counts a new limit after the notice left the screen", () => {
    const tracked = new Set<string>();
    const seen = new Set<string>();
    limitVerdict(tracked, seen, "t1", false);
    limitVerdict(tracked, seen, "t1", true);
    limitVerdict(tracked, seen, "t1", false);
    expect(limitVerdict(tracked, seen, "t1", true)).toBe("live");
  });
});
