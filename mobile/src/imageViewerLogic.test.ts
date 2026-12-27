import { describe, expect, it } from "vitest";
import { AT_REST, clampTo, dismisses, doubleTapScale, imageFileName, maxScale, swipeTarget, zoomAt } from "./imageViewerLogic";

const stage = { w: 400, h: 800 };
const wide = { w: 400, h: 200 };

describe("image viewer geometry", () => {
  it("keeps the point under the fingers still while zooming", () => {
    const p = { x: 50, y: 0 };
    const t = zoomAt(AT_REST, 3, p, wide, stage);
    expect((p.x - t.x) / t.s).toBeCloseTo(50);
    const more = zoomAt(t, 5, p, wide, stage);
    expect((p.x - more.x) / more.s).toBeCloseTo(50);
  });

  it("stops at the picture's edges, not the stage's", () => {
    // 200 high at 2x is 400: less than the stage, so it can't move vertically.
    expect(clampTo({ s: 2, x: 999, y: 300 }, wide, stage)).toEqual({ s: 2, x: 200, y: 0 });
  });

  it("goes back to rest at 1x and never past the maximum", () => {
    expect(zoomAt({ s: 2, x: 40, y: 0 }, 0.5, { x: 9, y: 9 }, wide, stage)).toEqual(AT_REST);
    expect(zoomAt(AT_REST, 99, { x: 0, y: 0 }, wide, stage).s).toBe(6);
  });

  it("lets a very long screenshot fill the width", () => {
    const long = { w: 40, h: 800 };
    expect(doubleTapScale(long, stage)).toBe(10);
    expect(maxScale(long, stage)).toBe(20);
    expect(doubleTapScale(wide, stage)).toBe(2.5);
  });

  it("changes picture on distance or a flick, within the ends", () => {
    expect(swipeTarget(1, 3, -80, 0)).toBe(2);
    expect(swipeTarget(1, 3, 20, 0.9)).toBe(0);
    expect(swipeTarget(1, 3, -20, 0.9)).toBe(1);
    expect(swipeTarget(2, 3, -200, -2)).toBe(2);
  });

  it("closes on a long or quick pull down only", () => {
    expect(dismisses(100, 0)).toBe(true);
    expect(dismisses(30, 1)).toBe(true);
    expect(dismisses(30, 0)).toBe(false);
    expect(dismisses(-200, 1)).toBe(false);
  });

  it("names files by type when the name has no extension", () => {
    expect(imageFileName("a.png", "image/jpeg")).toBe("a.png");
    expect(imageFileName("immagine", "image/jpeg")).toBe("immagine.jpg");
    expect(imageFileName("logo", "image/svg+xml")).toBe("logo.svg");
  });
});
