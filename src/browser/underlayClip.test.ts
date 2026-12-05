import { describe, expect, it } from "vitest";
import { clipPathFor, colorAlpha } from "./underlayClip";

/** Winding number of (px, py) for a path made only of M / H / V / Z (no arcs). */
function winding(d: string, px: number, py: number): number {
  const tokens = d.match(/[MHVZ]|-?[\d.]+/g) ?? [];
  const edges: [number, number, number, number][] = [];
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < tokens.length; ) {
    const c = tokens[i++];
    if (c === "M") {
      x = sx = Number(tokens[i++]);
      y = sy = Number(tokens[i++]);
    } else if (c === "H") {
      const nx = Number(tokens[i++]);
      edges.push([x, y, nx, y]);
      x = nx;
    } else if (c === "V") {
      const ny = Number(tokens[i++]);
      edges.push([x, y, x, ny]);
      y = ny;
    } else if (c === "Z") {
      edges.push([x, y, sx, sy]);
      x = sx;
      y = sy;
    } else throw new Error(`unexpected ${c}`);
  }
  // Ray to +x: vertical edges only cross it.
  let w = 0;
  for (const [x1, y1, x2, y2] of edges) {
    if (x1 !== x2 || x1 <= px) continue;
    if (y1 <= py && y2 > py) w += 1;
    else if (y2 <= py && y1 > py) w -= 1;
  }
  return w;
}

const pathOf = (clip: string) => {
  const m = /^path\(nonzero, "(.*)"\)$/.exec(clip);
  if (!m) throw new Error(clip);
  return m[1];
};

describe("clipPathFor", () => {
  const own = { x: 100, y: 50, w: 800, h: 600 };
  const hole = { x: 300, y: 150, w: 400, h: 300 };

  it("cuts the view out and keeps the rest, margin included", () => {
    const d = pathOf(clipPathFor(own, hole, [0, 0, 0, 0], [], 10));
    const inside = (x: number, y: number) => winding(d, x - own.x, y - own.y) !== 0;
    expect(inside(150, 100)).toBe(true);
    expect(inside(95, 45)).toBe(true); // in the margin (shadows, overflow)
    expect(inside(500, 300)).toBe(false); // over the page
    expect(inside(299, 300)).toBe(true);
    expect(inside(701, 300)).toBe(true);
    expect(inside(80, 300)).toBe(false); // beyond the margin
  });

  it("keeps overlay boxes painted, overlapping or not", () => {
    const keep = [
      { x: 320, y: 160, w: 100, h: 80, r: 0 },
      { x: 380, y: 200, w: 100, h: 80, r: 0 },
      { x: 650, y: 400, w: 200, h: 100, r: 0 }, // half outside the view
    ];
    const d = pathOf(clipPathFor(own, hole, [0, 0, 0, 0], keep, 10));
    const inside = (x: number, y: number) => winding(d, x - own.x, y - own.y) !== 0;
    expect(inside(330, 170)).toBe(true);
    expect(inside(400, 220)).toBe(true); // overlap of the first two
    expect(inside(470, 270)).toBe(true);
    expect(inside(600, 300)).toBe(false);
    expect(inside(680, 420)).toBe(true);
    expect(inside(800, 450)).toBe(true);
  });

  it("rounds the corners it is given, clamped to the box", () => {
    const clip = clipPathFor(own, hole, [12, 0, 0, 500], [{ x: 320, y: 160, w: 20, h: 20, r: 40 }], 0);
    expect(clip).toContain("A12 12 0 0 0");
    expect(clip).toContain("A150 150 0 0 0"); // 500 → half the height
    expect(clip).toContain("A10 10 0 0 1"); // keep box radius → half its size
    expect(clip).not.toContain("NaN");
  });
});

describe("colorAlpha", () => {
  it("reads computed colours", () => {
    expect(colorAlpha("transparent")).toBe(0);
    expect(colorAlpha("rgba(0, 0, 0, 0)")).toBe(0);
    expect(colorAlpha("rgba(10, 20, 30, 0.5)")).toBe(0.5);
    expect(colorAlpha("rgb(10, 20, 30)")).toBe(1);
    expect(colorAlpha("color(srgb 0.1 0.2 0.3 / 0.25)")).toBe(0.25);
    expect(colorAlpha("rgb(10 20 30 / 40%)")).toBe(0.4);
    expect(colorAlpha("")).toBe(0);
  });
});
