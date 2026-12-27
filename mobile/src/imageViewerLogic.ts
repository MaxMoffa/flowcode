// The geometry behind the image viewer's gestures, free of React and the DOM.
// Points are relative to the stage's centre; a transform is applied around it.

export interface Pt {
  x: number;
  y: number;
}
export interface Size {
  w: number;
  h: number;
}
export interface Transform {
  s: number;
  x: number;
  y: number;
}

export const AT_REST: Transform = { s: 1, x: 0, y: 0 };
const MAX_SCALE = 6;
const DOUBLE_TAP_SCALE = 2.5;
const SWIPE_PX = 60;
const SWIPE_SPEED = 0.4;
const DISMISS_PX = 90;
const DISMISS_SPEED = 0.6;

/** How far a picture can be enlarged: a very long screenshot must still reach twice the stage's width. */
export const maxScale = (fit: Size, stage: Size) => Math.max(MAX_SCALE, fit.w > 0 ? (2 * stage.w) / fit.w : 0);

/** A double tap fills the stage's width when that is more than the usual step. */
export const doubleTapScale = (fit: Size, stage: Size) => Math.max(DOUBLE_TAP_SCALE, fit.w > 0 ? stage.w / fit.w : 0);

/** Keeps the picture's own edges (`fit` is its size at rest) from coming inside the stage; an axis with no overflow stays centred. */
export function clampTo(t: Transform, fit: Size, stage: Size): Transform {
  const mx = Math.max(0, (fit.w * t.s - stage.w) / 2);
  const my = Math.max(0, (fit.h * t.s - stage.h) / 2);
  return { s: t.s, x: Math.max(-mx, Math.min(mx, t.x)), y: Math.max(-my, Math.min(my, t.y)) };
}

/** Scales to `scale` with the point under `p` staying where it is. */
export function zoomAt(t: Transform, scale: number, p: Pt, fit: Size, stage: Size): Transform {
  const s = Math.max(1, Math.min(maxScale(fit, stage), scale));
  if (s === 1) return AT_REST;
  const k = s / t.s;
  return clampTo({ s, x: p.x - (p.x - t.x) * k, y: p.y - (p.y - t.y) * k }, fit, stage);
}

/** Where a horizontal swipe ends: far enough, or a flick in the same direction. */
export function swipeTarget(index: number, count: number, dx: number, speed: number): number {
  const step = dx < -SWIPE_PX || (dx < 0 && speed < -SWIPE_SPEED) ? 1 : dx > SWIPE_PX || (dx > 0 && speed > SWIPE_SPEED) ? -1 : 0;
  return Math.max(0, Math.min(count - 1, index + step));
}

export const dismisses = (dy: number, speed: number) => dy > DISMISS_PX || (dy > 0 && speed > DISMISS_SPEED);

/** A file name with an extension, from the picture's name and type. */
export function imageFileName(name: string, mime: string): string {
  if (/\.[a-z0-9]{2,4}$/i.test(name)) return name;
  const sub = mime.split("/")[1] ?? "png";
  return `${name}.${sub.replace("jpeg", "jpg").replace("x-icon", "ico").replace(/\+.*/, "")}`;
}
