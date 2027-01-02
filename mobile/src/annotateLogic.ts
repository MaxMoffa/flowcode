// What the drawing editor computes, free of React and the DOM. Stage points are relative to its centre, as in `imageViewerLogic`.
import type { AnnotationMark } from "../../src/chat/annotate/marks";
import type { Pt, Size, Transform } from "./imageViewerLogic";

/** The longest side `prepareAttachment` uploads: drawing on more pixels would be lost work. */
const MAX_SIDE = 2048;

export function drawingSize({ w, h }: Size): Size {
  const k = Math.min(1, MAX_SIDE / Math.max(w, h, 1));
  return { w: w && Math.max(1, Math.round(w * k)), h: h && Math.max(1, Math.round(h * k)) };
}

/** `size` scaled to sit whole inside `room`. */
export function fitIn(size: Size, room: Size): Size {
  if (size.w <= 0 || size.h <= 0 || room.w <= 0 || room.h <= 0) return { w: 0, h: 0 };
  const k = Math.min(room.w / size.w, room.h / size.h);
  return { w: size.w * k, h: size.h * k };
}

/** The picture's pixel under a stage point. */
export function toImage(p: Pt, tf: Transform, fit: Size, size: Size): [number, number] {
  const k = size.w / (fit.w * tf.s);
  return [(p.x - tf.x) * k + size.w / 2, (p.y - tf.y) * k + size.h / 2];
}

/** Where a pixel of the picture is, from the stage's top left corner. */
export function toStage([x, y]: [number, number], tf: Transform, fit: Size, size: Size, view: Size): Pt {
  const k = (fit.w * tf.s) / size.w;
  return { x: (x - size.w / 2) * k + tf.x + view.w / 2, y: (y - size.h / 2) * k + tf.y + view.h / 2 };
}

/** A tap that left nothing worth keeping. */
export const isTiny = (m: AnnotationMark) => ("pts" in m ? m.pts.length < 2 : "b" in m ? Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1]) < 6 : false);

/** Marks are never edited in place once drawn: the same ones in the same order is the same drawing. */
export const sameMarks = (a: AnnotationMark[], b: AnnotationMark[]) => a.length === b.length && a.every((m, i) => m === b[i]);

/** A photo stays a JPEG: as a PNG it would be several times heavier to send. */
export const annotatedType = (type: string) => (type === "image/jpeg" ? "image/jpeg" : "image/png");

export function annotatedName(name: string, type: string): string {
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name} (annotata).${type === "image/jpeg" ? "jpg" : "png"}`;
}
