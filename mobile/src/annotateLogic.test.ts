import { describe, expect, it } from "vitest";
import { annotatedName, annotatedType, drawingSize, fitIn, isTiny, sameMarks, toImage, toStage } from "./annotateLogic";

const size = { w: 1000, h: 2000 };
const view = { w: 400, h: 600 };
const fit = fitIn(size, view);

describe("the drawing editor's geometry", () => {
  it("draws on the size that is uploaded, never larger than the picture", () => {
    expect(drawingSize({ w: 4000, h: 3000 })).toEqual({ w: 2048, h: 1536 });
    expect(drawingSize({ w: 800, h: 600 })).toEqual({ w: 800, h: 600 });
    expect(drawingSize({ w: 0, h: 0 })).toEqual({ w: 0, h: 0 });
  });
  it("fits the whole picture in the room there is", () => {
    expect(fit).toEqual({ w: 300, h: 600 });
    expect(fitIn(size, { w: 0, h: -12 })).toEqual({ w: 0, h: 0 });
  });
  it("finds the pixel under the finger, zoomed and moved too", () => {
    expect(toImage({ x: 0, y: 0 }, { s: 1, x: 0, y: 0 }, fit, size)).toEqual([500, 1000]);
    expect(toImage({ x: -150, y: -300 }, { s: 1, x: 0, y: 0 }, fit, size)).toEqual([0, 0]);
    const tf = { s: 2.5, x: 40, y: -70 };
    const [x, y] = toImage({ x: 33, y: 120 }, tf, fit, size);
    const back = toStage([x, y], tf, fit, size, view);
    expect(back.x - view.w / 2).toBeCloseTo(33);
    expect(back.y - view.h / 2).toBeCloseTo(120);
  });
});

describe("marks and names", () => {
  it("drops a stray tap but keeps a text", () => {
    expect(isTiny({ t: "pen", c: "#fff", w: 3, pts: [[1, 1]] })).toBe(true);
    expect(isTiny({ t: "rect", c: "#fff", w: 3, a: [0, 0], b: [3, 3] })).toBe(true);
    expect(isTiny({ t: "arrow", c: "#fff", w: 3, a: [0, 0], b: [30, 3] })).toBe(false);
    expect(isTiny({ t: "text", c: "#fff", w: 3, x: 0, y: 0, s: "a" })).toBe(false);
  });
  it("knows when nothing changed", () => {
    const m = { t: "pen" as const, c: "#fff", w: 3, pts: [] };
    expect(sameMarks([m], [m])).toBe(true);
    expect(sameMarks([m], [])).toBe(false);
    expect(sameMarks([m], [{ ...m }])).toBe(false);
  });
  it("keeps a photo a JPEG", () => {
    expect(annotatedType("image/jpeg")).toBe("image/jpeg");
    expect(annotatedType("image/webp")).toBe("image/png");
    expect(annotatedName("foto.estate.jpg", "image/jpeg")).toBe("foto.estate (annotata).jpg");
    expect(annotatedName("schermata", "image/png")).toBe("schermata (annotata).png");
  });
});
