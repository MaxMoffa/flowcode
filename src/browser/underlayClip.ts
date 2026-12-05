// Pure geometry of the "page under the interface" mode (useUnderlay.ts): the
// clip-path that cuts the native view's rect out of an ancestor of the viewport
// while keeping the DOM overlays drawn over the page.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** Corner radii: top-left, top-right, bottom-right, bottom-left. */
export type Radii = [number, number, number, number];

const n = (v: number) => String(Math.round(v * 100) / 100);
const clampR = (r: number, b: Box) => Math.max(0, Math.min(r, b.w / 2, b.h / 2));

/** Clockwise rounded rect: adds to the painted area (nonzero winding). */
function cwRect(b: Box, radius: number): string {
  const r = clampR(radius, b);
  const { x, y, w, h } = b;
  if (r <= 0) return `M${n(x)} ${n(y)}H${n(x + w)}V${n(y + h)}H${n(x)}Z`;
  const a = `A${n(r)} ${n(r)} 0 0 1 `;
  return (
    `M${n(x + r)} ${n(y)}H${n(x + w - r)}${a}${n(x + w)} ${n(y + r)}V${n(y + h - r)}${a}${n(x + w - r)} ${n(y + h)}` +
    `H${n(x + r)}${a}${n(x)} ${n(y + h - r)}V${n(y + r)}${a}${n(x + r)} ${n(y)}Z`
  );
}

/** Counter-clockwise rounded rect with per-corner radii: cuts a hole (nonzero winding). */
function ccwRect(b: Box, radii: Radii): string {
  const [tl, tr, br, bl] = radii.map((r) => clampR(r, b));
  const { x, y, w, h } = b;
  const arc = (r: number, ex: number, ey: number) => (r > 0 ? `A${n(r)} ${n(r)} 0 0 0 ${n(ex)} ${n(ey)}` : "");
  return (
    `M${n(x + tl)} ${n(y)}${arc(tl, x, y + tl)}V${n(y + h - bl)}${arc(bl, x + bl, y + h)}` +
    `H${n(x + w - br)}${arc(br, x + w, y + h - br)}V${n(y + tr)}${arc(tr, x + w - tr, y)}Z`
  );
}

/**
 * The clip-path of an ancestor at `own` (its border box, client px): everything (plus `margin`
 * around it, so shadows and overflow stay), minus `hole` (the native view), plus `keep` (DOM
 * overlays over the page that this ancestor paints). All in client px; the path is made relative.
 */
export function clipPathFor(own: Box, hole: Box, radii: Radii, keep: (Box & { r: number })[], margin = 64): string {
  const rel = (b: Box): Box => ({ x: b.x - own.x, y: b.y - own.y, w: b.w, h: b.h });
  const outer = cwRect({ x: -margin, y: -margin, w: own.w + 2 * margin, h: own.h + 2 * margin }, 0);
  const cut = ccwRect(rel(hole), radii);
  const kept = keep.map((k) => cwRect(rel(k), k.r)).join("");
  return `path(nonzero, "${outer}${cut}${kept}")`;
}

/** Alpha of a computed CSS colour (`rgb()`, `rgba()`, `color(... / a)`, `transparent`...). */
export function colorAlpha(c: string): number {
  const s = c.trim();
  if (!s || s === "transparent") return 0;
  const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(s);
  if (slash) return Number(slash[1]) / (slash[2] ? 100 : 1);
  const rgba = /^rgba\(\s*[^,]+,[^,]+,[^,]+,\s*([\d.]+)(%?)\s*\)$/.exec(s);
  if (rgba) return Number(rgba[1]) / (rgba[2] ? 100 : 1);
  return 1;
}
