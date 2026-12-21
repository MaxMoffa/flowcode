import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useI18n, type MessageKey } from "../../i18n";
import { paint, type AnnotationMark } from "./marks";
import "./annotate.css";

type Tool = "pen" | "hl" | "arrow" | "rect" | "ell" | "text";

const COLORS = ["#ff3b30", "#ff9f0a", "#ffd60a", "#30d158", "#0a84ff", "#ffffff"];
const WIDTHS = [3, 6, 11];
const TOOLS: Tool[] = ["pen", "hl", "arrow", "rect", "ell", "text"];
const TOOL_KEYS: Record<string, Tool> = { p: "pen", h: "hl", a: "arrow", r: "rect", o: "ell", t: "text" };
const ICON: Record<string, string> = {
  pen: "M4 20l4-1L19 8l-3-3L5 16l-1 4z M14 7l3 3",
  hl: "M9 15l-4 5h6l1-2 M8 13l7-9 5 4-7 9-5-4z",
  arrow: "M5 19L19 5 M10 5h9v9",
  text: "M5 6V5h14v1 M12 5v14 M9 19h6",
  undo: "M9 14L4 9l5-5 M4 9h10a6 6 0 010 12h-3",
  redo: "M15 14l5-5-5-5 M20 9H10a6 6 0 000 12h3",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13",
};

function Icon({ k }: { k: string }) {
  if (k === "rect") return <svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="1.5" /></svg>;
  if (k === "ell") return <svg viewBox="0 0 24 24"><ellipse cx="12" cy="12" rx="8.5" ry="6.5" /></svg>;
  return <svg viewBox="0 0 24 24"><path d={ICON[k]} /></svg>;
}

function cloneMark(m: AnnotationMark): AnnotationMark {
  return "pts" in m ? { ...m, pts: m.pts.slice() } : { ...m };
}

/** Full-screen editor to draw on an image; the marks are vectors in the image's pixel space. */
export function ImageAnnotator({ src, name, marks, onDone, onCancel }: {
  src: string;
  name: string;
  marks: AnnotationMark[];
  onDone: (marks: AnnotationMark[]) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const list = useRef<AnnotationMark[]>(marks.map(cloneMark));
  const redoStack = useRef<AnnotationMark[]>([]);
  const cur = useRef<AnnotationMark | null>(null);
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(WIDTHS[1]);
  const [, bump] = useState(0);
  const [ready, setReady] = useState(false);
  const [text, setText] = useState<{ x: number; y: number; px: number; py: number } | null>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const live = useRef({ tool, color, width });
  live.current = { tool, color, width };

  const draw = useCallback(() => {
    const img = imgRef.current;
    const x = canvas.current?.getContext("2d");
    if (img && x) paint(x, img, list.current, cur.current);
  }, []);
  const changed = useCallback(() => {
    draw();
    bump((n) => n + 1);
  }, [draw]);

  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      imgRef.current = img;
      const c = canvas.current;
      if (c) {
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
      }
      setReady(true);
      draw();
    };
    img.src = src;
  }, [src, draw]);

  const push = useCallback((m: AnnotationMark) => {
    list.current.push(m);
    redoStack.current = [];
    changed();
  }, [changed]);
  const undo = useCallback(() => {
    const m = list.current.pop();
    if (m) {
      redoStack.current.push(m);
      changed();
    }
  }, [changed]);
  const redo = useCallback(() => {
    const m = redoStack.current.pop();
    if (m) {
      list.current.push(m);
      changed();
    }
  }, [changed]);
  const clear = useCallback(() => {
    if (list.current.length === 0) return;
    redoStack.current = [...list.current].reverse();
    list.current = [];
    changed();
  }, [changed]);
  const done = useCallback(() => onDone(list.current.slice()), [onDone]);

  useEffect(() => {
    root.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLInputElement | null;
      if (target?.tagName === "INPUT" && target.type === "text") return;
      const k = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      let used = true;
      if (e.key === "Escape") onCancel();
      else if (e.key === "Enter") done();
      else if (mod && k === "z") (e.shiftKey ? redo : undo)();
      else if (mod && k === "y") redo();
      else if (!mod && !e.altKey && TOOL_KEYS[k]) setTool(TOOL_KEYS[k]);
      else if (!mod && !e.altKey && k >= "1" && k <= "6") setColor(COLORS[Number(k) - 1]);
      else used = false;
      if (used) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onCancel, done, undo, redo]);

  function point(e: ReactPointerEvent): [number, number] {
    const c = canvas.current!;
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height];
  }
  function onDown(e: ReactPointerEvent<HTMLCanvasElement>) {
    if (!ready || e.button !== 0) return;
    const p = point(e);
    const { tool: tl, color: c, width: w } = live.current;
    if (tl === "text") {
      const s = stage.current!.getBoundingClientRect();
      setText({ x: p[0], y: p[1], px: e.clientX - s.left, py: e.clientY - s.top - 14 });
      e.preventDefault();
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    cur.current = tl === "pen" || tl === "hl" ? { t: tl, c, w, pts: [p] } : { t: tl, c, w, a: p, b: p };
  }
  function onMove(e: ReactPointerEvent<HTMLCanvasElement>) {
    const m = cur.current;
    if (!m) return;
    const p = point(e);
    if ("pts" in m) m.pts.push(p);
    else if ("b" in m) m.b = p;
    draw();
  }
  function onUp() {
    const m = cur.current;
    if (!m) return;
    cur.current = null;
    const tiny = "pts" in m ? m.pts.length < 2 : "b" in m ? Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1]) < 6 : true;
    if (tiny) draw();
    else push(m);
  }

  useEffect(() => {
    if (text) textRef.current?.focus();
  }, [text]);
  function commitText(ok: boolean) {
    const at = text;
    const input = textRef.current;
    if (!at || !input) return;
    const v = input.value.trim();
    textRef.current = null;
    setText(null);
    if (ok && v) push({ t: "text", c: color, w: width, x: at.x, y: at.y, s: v });
  }

  const label = (k: string) => t(`chat.annotate.${k}` as MessageKey);
  return createPortal(
    <div ref={root} tabIndex={-1} className="chat-annotate" role="dialog" aria-modal="true" aria-label={t("chat.annotate.title")} onClick={(e) => e.stopPropagation()}>
      <div className="chat-annotate-top">
        <b className="chat-annotate-name" title={name}>{name}</b>
        <span className="chat-annotate-sp" />
        <button type="button" className="chat-annotate-btn" onClick={onCancel}>{t("chat.annotate.cancel")}</button>
        <button type="button" className="chat-annotate-btn is-primary" onClick={done}>{t("chat.annotate.done")}</button>
      </div>
      <div ref={stage} className="chat-annotate-stage">
        <canvas ref={canvas} className="chat-annotate-canvas" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} />
        {text && (
          <input ref={textRef} className="chat-annotate-text" type="text" placeholder={t("chat.annotate.textPlaceholder")}
            style={{ left: text.px, top: text.py, color: color === "#ffffff" ? "#111" : color }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") commitText(true);
              else if (e.key === "Escape") commitText(false);
            }}
            onBlur={() => commitText(true)} />
        )}
      </div>
      <div className="chat-annotate-bar">
        {TOOLS.map((k) => (
          <button key={k} type="button" className={"chat-annotate-tl" + (tool === k ? " is-on" : "")} title={label(k)} aria-label={label(k)} onClick={() => setTool(k)}><Icon k={k} /></button>
        ))}
        <span className="chat-annotate-sep" />
        {COLORS.map((c, i) => (
          <button key={c} type="button" className={"chat-annotate-col" + (color === c ? " is-on" : "")} style={{ background: c }} title={String(i + 1)} aria-label={c} onClick={() => setColor(c)} />
        ))}
        <label className="chat-annotate-pick" title={label("color")}>
          <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
        </label>
        <span className="chat-annotate-sep" />
        {WIDTHS.map((w) => (
          <button key={w} type="button" className={"chat-annotate-wd" + (width === w ? " is-on" : "")} title={label("width")} aria-label={label("width")} onClick={() => setWidth(w)}>
            <i style={{ width: w + 2, height: w + 2 }} />
          </button>
        ))}
        <span className="chat-annotate-sep" />
        <button type="button" className="chat-annotate-tl" title={label("undo")} aria-label={label("undo")} disabled={list.current.length === 0} onClick={undo}><Icon k="undo" /></button>
        <button type="button" className="chat-annotate-tl" title={label("redo")} aria-label={label("redo")} disabled={redoStack.current.length === 0} onClick={redo}><Icon k="redo" /></button>
        <button type="button" className="chat-annotate-tl" title={label("clear")} aria-label={label("clear")} disabled={list.current.length === 0} onClick={clear}><Icon k="trash" /></button>
      </div>
    </div>,
    document.body,
  );
}
