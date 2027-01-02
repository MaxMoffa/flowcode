/** Hand-drawn marks on an image, in the image's natural pixel space. */
export type AnnotationMark =
  | { t: "pen" | "hl"; c: string; w: number; pts: [number, number][] }
  | { t: "arrow" | "rect" | "ell"; c: string; w: number; a: [number, number]; b: [number, number] }
  | { t: "text"; c: string; w: number; x: number; y: number; s: string };

/** Widths are tuned for a ~1000px image; bigger/smaller images scale them. */
export function markScale(width: number, height: number): number {
  return Math.max(0.6, Math.max(width, height) / 1000);
}

/** Draws one mark; `scale` is `markScale` of the image. */
export function drawMark(x: CanvasRenderingContext2D, m: AnnotationMark, scale: number): void {
  const w = m.w * scale;
  x.save();
  x.lineCap = "round";
  x.lineJoin = "round";
  x.strokeStyle = m.c;
  x.fillStyle = m.c;
  x.lineWidth = w;
  x.shadowColor = "rgba(0,0,0,.35)";
  x.shadowBlur = m.t === "hl" ? 0 : 2 * scale;
  if (m.t === "pen" || m.t === "hl") {
    if (m.t === "hl") {
      x.globalAlpha = 0.38;
      x.lineWidth = w * 3.2;
      x.lineCap = "square";
    }
    x.beginPath();
    m.pts.forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])));
    x.stroke();
  } else if (m.t === "rect") {
    x.strokeRect(Math.min(m.a[0], m.b[0]), Math.min(m.a[1], m.b[1]), Math.abs(m.b[0] - m.a[0]), Math.abs(m.b[1] - m.a[1]));
  } else if (m.t === "ell") {
    x.beginPath();
    x.ellipse((m.a[0] + m.b[0]) / 2, (m.a[1] + m.b[1]) / 2, Math.abs(m.b[0] - m.a[0]) / 2, Math.abs(m.b[1] - m.a[1]) / 2, 0, 0, Math.PI * 2);
    x.stroke();
  } else if (m.t === "arrow") {
    const [ax, ay] = m.a;
    const [bx, by] = m.b;
    const ang = Math.atan2(by - ay, bx - ax);
    const h = (10 + m.w * 2.4) * scale;
    x.beginPath();
    x.moveTo(ax, ay);
    x.lineTo(bx - Math.cos(ang) * h * 0.6, by - Math.sin(ang) * h * 0.6);
    x.stroke();
    x.beginPath();
    x.moveTo(bx, by);
    x.lineTo(bx - h * Math.cos(ang - 0.45), by - h * Math.sin(ang - 0.45));
    x.lineTo(bx - h * Math.cos(ang + 0.45), by - h * Math.sin(ang + 0.45));
    x.closePath();
    x.fill();
  } else if ("s" in m) {
    const fs = (14 + m.w * 2.2) * scale;
    x.font = `700 ${fs}px "Segoe UI",sans-serif`;
    x.textBaseline = "middle";
    x.shadowBlur = 0;
    x.lineWidth = Math.max(3 * scale, fs / 5);
    x.strokeStyle = m.c === "#ffffff" ? "#111" : "#fff";
    x.strokeText(m.s, m.x, m.y);
    x.fillText(m.s, m.x, m.y);
  }
  x.restore();
}

/** What marks are drawn on: an image, or a canvas holding a smaller copy of it (the phone). */
export type MarkBase = HTMLImageElement | HTMLCanvasElement;
const baseSize = (img: MarkBase) => ("naturalWidth" in img ? { w: img.naturalWidth, h: img.naturalHeight } : { w: img.width, h: img.height });

/** What the agent reads right before the copy of `name` with the marks on it. In English whatever the app's language, like its other prompts. */
export const annotatedNote = (name: string) => `The next image is ${name} with my hand-drawn annotations on it (the previous image is the original).`;

/** Draws the image and its marks on a canvas already sized to the image. */
export function paint(x: CanvasRenderingContext2D, img: MarkBase, marks: AnnotationMark[], extra?: AnnotationMark | null): void {
  const { w, h } = baseSize(img);
  const scale = markScale(w, h);
  x.clearRect(0, 0, w, h);
  x.drawImage(img, 0, 0, w, h);
  for (const m of marks) drawMark(x, m, scale);
  if (extra) drawMark(x, extra, scale);
}

/** The image with its marks drawn on it, at its natural size, as a PNG unless `type` says JPEG. */
export function renderAnnotated(img: MarkBase, marks: AnnotationMark[], type: "image/png" | "image/jpeg" = "image/png"): Promise<Blob> {
  const canvas = document.createElement("canvas");
  const { w, h } = baseSize(img);
  canvas.width = w;
  canvas.height = h;
  const x = canvas.getContext("2d");
  if (!x) return Promise.reject(new Error("canvas unavailable"));
  paint(x, img, marks);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not encode the image"))), type, 0.9));
}
