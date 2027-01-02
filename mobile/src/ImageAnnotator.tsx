import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { paint, renderAnnotated, type AnnotationMark } from "../../src/chat/annotate/marks";
import { annotatedName, annotatedType, drawingSize, fitIn, isTiny, sameMarks, toImage, toStage } from "./annotateLogic";
import { useBackHandler, useEscape } from "./back";
import { tapFeedback } from "./haptics";
import { t, type Key } from "./i18n";
import { CloseIcon, Svg } from "./icons";
import { AT_REST, zoomAt, type Pt, type Size, type Transform } from "./imageViewerLogic";
import { showToast } from "./remote";
import "./image-annotator.css";

type Tool = AnnotationMark["t"];

const TOOLS: { id: Tool; label: Key; icon: ReactNode }[] = [
  { id: "pen", label: "annPen", icon: <path d="M4 20l4-1L19 8l-3-3L5 16l-1 4zM14 7l3 3" /> },
  { id: "hl", label: "annHighlighter", icon: <path d="M9 15l-4 5h6l1-2M8 13l7-9 5 4-7 9-5-4z" /> },
  { id: "arrow", label: "annArrow", icon: <path d="M5 19L19 5M10 5h9v9" /> },
  { id: "rect", label: "annRect", icon: <rect x="4" y="6" width="16" height="12" rx="1.5" /> },
  { id: "ell", label: "annEllipse", icon: <ellipse cx="12" cy="12" rx="8.5" ry="6.5" /> },
  { id: "text", label: "annText", icon: <path d="M5 6V5h14v1M12 5v14M9 19h6" /> },
];
const COLORS: { hex: string; label: Key }[] = [
  { hex: "#ff3b30", label: "annRed" },
  { hex: "#ff9f0a", label: "annOrange" },
  { hex: "#ffd60a", label: "annYellow" },
  { hex: "#30d158", label: "annGreen" },
  { hex: "#0a84ff", label: "annBlue" },
  { hex: "#ffffff", label: "annWhite" },
];
const WIDTHS = [3, 6, 11];
/** Space kept free around the picture at rest. */
const MARGIN = 6;
const INPUT_W = 200;

const middle = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The controls leave the focus where it is: picking a colour while writing must not close the keyboard. */
const keepFocus = { onPointerDown: (e: ReactPointerEvent) => e.preventDefault(), onMouseDown: (e: React.MouseEvent) => e.preventDefault() };

/**
 * Full-screen editor to draw on a picture with a finger, the phone's side of the desktop's `ImageAnnotator` (same marks, same look).
 * One finger draws, two zoom and move the picture. `onDone` gets the marks and the picture with them on it (null without marks).
 */
export function ImageAnnotator({ file, name, marks, onDone, onCancel }: {
  file: File;
  name: string;
  marks?: AnnotationMark[];
  onDone: (marks: AnnotationMark[], drawn: File | null) => void;
  onCancel: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const initial = useRef(marks ?? []);
  const list = useRef<AnnotationMark[]>(initial.current.slice());
  const undone = useRef<AnnotationMark[]>([]);
  const current = useRef<AnnotationMark | null>(null);
  const pointers = useRef(new Map<number, Pt>());
  const pinch = useRef<{ d: number; s: number; mid: Pt } | null>(null);
  const tf = useRef<Transform>(AT_REST);
  const frame = useRef(0);
  const [base, setBase] = useState<HTMLCanvasElement | null>(null);
  const [view, setView] = useState<Size>({ w: 0, h: 0 });
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[0].hex);
  const [width, setWidth] = useState(WIDTHS[1]);
  const [hueOpen, setHueOpen] = useState(false);
  const [hue, setHue] = useState(290);
  /** Where a text is being written, in the picture's pixels. */
  const [writing, setWriting] = useState<[number, number] | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [, refresh] = useState(0);

  const size: Size = base ? { w: base.width, h: base.height } : { w: 0, h: 0 };
  const fit = fitIn(size, { w: view.w - 2 * MARGIN, h: view.h - 2 * MARGIN });

  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  // The picture is brought down to what is uploaded anyway: a 12 MP photo redrawn at every move would stutter.
  useEffect(() => {
    let live = true;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (!live) return;
      const s = drawingSize({ w: img.naturalWidth, h: img.naturalHeight });
      const c = document.createElement("canvas");
      c.width = s.w;
      c.height = s.h;
      const x = s.w > 0 && s.h > 0 ? c.getContext("2d") : null;
      if (!x) {
        showToast(t("annFailed"));
        return cancel.current();
      }
      x.drawImage(img, 0, 0, s.w, s.h);
      setBase(c);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      if (!live) return;
      showToast(t("annFailed"));
      cancel.current();
    };
    img.src = url;
    return () => {
      live = false;
      cancelAnimationFrame(frame.current);
    };
  }, [file]);

  const draw = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const x = canvas.current?.getContext("2d");
      if (x && base) paint(x, base, list.current, current.current);
    });
  }, [base]);
  useEffect(draw, [draw]);

  const place = () => {
    const { s, x, y } = tf.current;
    if (canvas.current) canvas.current.style.transform = `translate(-50%, -50%) translate(${x}px, ${y}px) scale(${s})`;
  };
  // The keyboard or a turn of the phone changes the room: the picture fits it again, the writing box follows.
  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => setView({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  useLayoutEffect(() => {
    tf.current = zoomAt(tf.current, tf.current.s, { x: 0, y: 0 }, fit, view);
    place();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fit.w, fit.h, view.w, view.h]);

  const changed = () => {
    draw();
    refresh((n) => n + 1);
  };
  const push = (m: AnnotationMark) => {
    list.current.push(m);
    undone.current = [];
    changed();
  };
  const undo = () => {
    const m = list.current.pop();
    if (m) undone.current.push(m);
    changed();
  };
  const redo = () => {
    const m = undone.current.pop();
    if (m) list.current.push(m);
    changed();
  };
  const clear = () => {
    undone.current = list.current.reverse();
    list.current = [];
    changed();
  };

  /** Ends the writing: what was typed becomes a mark, unless `keep` is false or there is nothing. */
  const endText = (keep = true) => {
    const text = input.current?.value.trim();
    if (!writing) return;
    setWriting(null);
    if (keep && text) push({ t: "text", c: color, w: width, x: writing[0], y: writing[1], s: text });
  };
  useLayoutEffect(() => {
    if (writing) input.current?.focus();
  }, [writing]);

  const askClose = () => {
    if (busy) return;
    if (asking) setAsking(false);
    else if (writing) endText(false);
    else if (sameMarks(list.current, initial.current)) onCancel();
    else setAsking(true);
  };
  useBackHandler(true, askClose);
  useEscape(true, askClose);
  useEffect(() => root.current?.focus({ preventScroll: true }), []);

  const done = async () => {
    if (!base || busy) return;
    tapFeedback();
    endText();
    if (sameMarks(list.current, initial.current) && initial.current.length > 0) return onCancel();
    const all = list.current.slice();
    if (all.length === 0) return onDone(all, null);
    setBusy(true);
    try {
      const type = annotatedType(file.type);
      const blob = await renderAnnotated(base, all, type);
      onDone(all, new File([blob], annotatedName(name, type), { type }));
    } catch {
      setBusy(false);
      showToast(t("annFailed"));
    }
  };

  const point = (e: ReactPointerEvent): Pt => {
    const r = stage.current!.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };
  const down = (e: ReactPointerEvent) => {
    if (!base || busy || e.target === input.current) return;
    e.preventDefault();
    if (writing) return endText();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = point(e);
    pointers.current.set(e.pointerId, p);
    if (pointers.current.size === 2) {
      // A second finger means zoom: the stroke the first one began is taken back.
      current.current = null;
      draw();
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), s: tf.current.s, mid: middle(a, b) };
    } else if (pointers.current.size === 1 && tool !== "text") {
      const at = toImage(p, tf.current, fit, size);
      current.current = tool === "pen" || tool === "hl" ? { t: tool, c: color, w: width, pts: [at] } : { t: tool, c: color, w: width, a: at, b: at };
    }
  };
  const move = (e: ReactPointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const p = point(e);
    pointers.current.set(e.pointerId, p);
    if (pinch.current) {
      if (pointers.current.size < 2) return;
      const [a, b] = [...pointers.current.values()];
      const mid = middle(a, b);
      tf.current = { ...tf.current, x: tf.current.x + mid.x - pinch.current.mid.x, y: tf.current.y + mid.y - pinch.current.mid.y };
      pinch.current.mid = mid;
      tf.current = zoomAt(tf.current, (pinch.current.s * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.current.d, mid, fit, view);
      place();
      return;
    }
    const m = current.current;
    if (!m) return;
    const at = toImage(p, tf.current, fit, size);
    if ("pts" in m) m.pts.push(at);
    else if ("b" in m) m.b = at;
    draw();
  };
  const up = (e: ReactPointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pinch.current) {
      // The finger left behind must not start drawing.
      if (pointers.current.size === 0) pinch.current = null;
      return;
    }
    const cancelled = e.type === "pointercancel";
    if (tool === "text" && !cancelled) return setWriting(toImage(point(e), tf.current, fit, size));
    const m = current.current;
    current.current = null;
    if (!m || cancelled || isTiny(m)) draw();
    else push(m);
  };

  const pickTool = (id: Tool) => {
    tapFeedback();
    endText();
    setTool(id);
  };
  const custom = !COLORS.some((c) => c.hex === color);
  const tuned = (h: number) => `hsl(${h} 90% 55%)`;
  const at = writing ? toStage(writing, tf.current, fit, size, view) : null;
  const action = (label: Key, run: () => void, disabled: boolean, icon: ReactNode) => (
    <button type="button" className="img-ann-round" aria-label={t(label)} disabled={disabled || busy} {...keepFocus} onClick={() => { tapFeedback(); run(); }}>
      {icon}
    </button>
  );

  return createPortal(
    <div ref={root} tabIndex={-1} className="img-ann" role="dialog" aria-modal="true" aria-label={t("annTitle")}>
      <div className="img-ann-top">
        {action("annClose", askClose, false, <CloseIcon />)}
        <span className="img-ann-gap" />
        {action("annUndo", undo, list.current.length === 0, <Svg><path d="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" /></Svg>)}
        {action("annRedo", redo, undone.current.length === 0, <Svg><path d="M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3" /></Svg>)}
        <button type="button" className="img-ann-done" disabled={!base || busy} {...keepFocus} onClick={() => void done()}>{t("annDone")}</button>
      </div>
      <div className="img-ann-stage" ref={stage} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        {base ? <canvas ref={canvas} width={base.width} height={base.height} style={{ width: fit.w, height: fit.h }} /> : <span className="img-ann-spin" role="status" aria-label={t("chatImgLoading")} />}
        {at && (
          <input
            ref={input}
            type="text"
            className="img-ann-text"
            placeholder={t("annTextHint")}
            maxLength={200}
            enterKeyHint="done"
            autoComplete="off"
            style={{ width: INPUT_W, left: Math.max(6, Math.min(view.w - INPUT_W - 6, at.x)), top: Math.max(6, Math.min(view.h - 48, at.y - 21)), color: color === "#ffffff" ? "#111" : color }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) endText();
            }}
            onBlur={() => endText()}
          />
        )}
      </div>
      <div className="img-ann-bar">
        {hueOpen && (
          <input type="range" className="img-ann-hue" min={0} max={359} value={hue} aria-label={t("annOtherColor")} style={{ "--ann-c": tuned(hue) } as CSSProperties}
            onChange={(e) => {
              const h = Number(e.target.value);
              setHue(h);
              setColor(tuned(h));
            }} />
        )}
        <div className="img-ann-row">
          {COLORS.map((c) => (
            <button key={c.hex} type="button" className="img-ann-color" aria-label={t(c.label)} aria-pressed={color === c.hex} {...keepFocus}
              onClick={() => {
                tapFeedback();
                setColor(c.hex);
                setHueOpen(false);
              }}>
              <i style={{ background: c.hex }} />
            </button>
          ))}
          <button type="button" className="img-ann-color is-any" aria-label={t("annOtherColor")} aria-pressed={custom} aria-expanded={hueOpen} {...keepFocus}
            onClick={() => {
              tapFeedback();
              setHueOpen(!hueOpen);
              if (!hueOpen) setColor(tuned(hue));
            }}>
            <i style={custom ? { background: color } : undefined} />
          </button>
          <button type="button" className="img-ann-width" aria-label={t("annWidth", { n: WIDTHS.indexOf(width) + 1 })} {...keepFocus}
            onClick={() => {
              tapFeedback();
              setWidth(WIDTHS[(WIDTHS.indexOf(width) + 1) % WIDTHS.length]);
            }}>
            <i style={{ width: width * 1.5 + 4, height: width * 1.5 + 4 }} />
          </button>
        </div>
        <div className="img-ann-row">
          {TOOLS.map((k) => (
            <button key={k.id} type="button" className="img-ann-tool" aria-label={t(k.label)} aria-pressed={tool === k.id} {...keepFocus} onClick={() => pickTool(k.id)}>
              <Svg size={22}>{k.icon}</Svg>
            </button>
          ))}
          <button type="button" className="img-ann-tool" aria-label={t("annClear")} disabled={list.current.length === 0} {...keepFocus} onClick={() => { tapFeedback(); clear(); }}>
            <Svg size={22}><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /></Svg>
          </button>
        </div>
        <div className="img-ann-label" aria-hidden="true">{t(TOOLS.find((k) => k.id === tool)!.label)}</div>
      </div>
      {asking && (
        <div className="img-ann-ask" onClick={(e) => e.target === e.currentTarget && setAsking(false)}>
          <div role="alertdialog" aria-modal="true" aria-label={t("annDiscardTitle")}>
            <b>{t("annDiscardTitle")}</b>
            <p>{t("annDiscardText")}</p>
            <button type="button" className="is-danger" onClick={onCancel}>{t("annDiscard")}</button>
            <button type="button" onClick={() => setAsking(false)}>{t("annKeep")}</button>
          </div>
        </div>
      )}
    </div>,
    document.getElementById("root") ?? document.body,
  );
}
