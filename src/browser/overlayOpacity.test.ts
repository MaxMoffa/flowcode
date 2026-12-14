import { describe, expect, it } from "vitest";
import { MIN_OPACITY, RECHECK_BURST_MS, isAnimating, opacityCounts } from "./overlayOpacity";

describe("opacityCounts", () => {
  it("keeps visible elements", () => {
    expect(opacityCounts(1, false, false)).toBe(true);
    expect(opacityCounts(MIN_OPACITY, false, false)).toBe(true);
  });
  it("drops transparent elements by default, even when animating", () => {
    expect(opacityCounts(0, false, false)).toBe(false);
    expect(opacityCounts(0, true, false)).toBe(false);
  });
  it("keeps a transparent element that is fading in (underlay)", () => {
    expect(opacityCounts(0, true, true)).toBe(true);
  });
  it("drops a transparent element that is not animating (underlay)", () => {
    expect(opacityCounts(0, false, true)).toBe(false);
  });
});

describe("isAnimating", () => {
  const fake = (states: string[]) => ({ getAnimations: () => states.map((playState) => ({ playState })) }) as unknown as Element;
  it("detects running and pending animations", () => {
    expect(isAnimating(fake(["finished", "running"]))).toBe(true);
    expect(isAnimating(fake(["pending"]))).toBe(true);
  });
  it("is false with none or only finished ones, or without the API", () => {
    expect(isAnimating(fake([]))).toBe(false);
    expect(isAnimating(fake(["finished", "idle"]))).toBe(false);
    expect(isAnimating({} as Element)).toBe(false);
  });
});

describe("RECHECK_BURST_MS", () => {
  it("is ascending", () => {
    expect([...RECHECK_BURST_MS]).toEqual([...RECHECK_BURST_MS].sort((a, b) => a - b));
  });
});
