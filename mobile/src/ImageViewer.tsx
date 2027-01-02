import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { ChatImageRef } from "../../src/chat/chatTypes";
import { useBackHandler, useEscape } from "./back";
import { retryChatImage, useChatImage } from "./chatImages";
import { tapFeedback } from "./haptics";
import { t } from "./i18n";
import { CloseIcon, Svg } from "./icons";
import { imageFile, saveImage, shareImage } from "./imageActions";
import { AT_REST, clampTo, dismisses, doubleTapScale, swipeTarget, zoomAt, type Pt, type Size, type Transform } from "./imageViewerLogic";
import { showToast } from "./remote";
import "./image-viewer.css";

export interface ViewerItem {
  image: ChatImageRef;
  chatId?: string;
}

export const nameOf = (image: ChatImageRef) => image.name ?? (image.path ? image.path.split(/[\\/]/).pop() : undefined) ?? t("chatImgDefaultName");

const DOUBLE_TAP_MS = 300;
const TAP_SLOP = 10;
const CLOSE_MS = 180;
/** Fewer pictures than this need no thumbnails: a swipe reaches them all. */
const FILM_MIN = 3;
/** A finger that rested this long before lifting has no momentum left. */
const STILL_MS = 60;

const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** One picture of the strip, or what stands in for it. */
function Slide({ item, position, picRef, onReady }: { item: ViewerItem; position: number; picRef: (el: HTMLDivElement | null) => void; onReady?: () => void }) {
  const { src, state } = useChatImage(item.image, item.chatId);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!retrying) return;
    const timer = setTimeout(() => setRetrying(false), 1500);
    return () => clearTimeout(timer);
  }, [retrying]);
  return (
    <div className="img-viewer-slide" style={{ left: `calc(${position} * (100% + 16px))` }}>
      {src ? (
        <div className="img-viewer-pic" ref={picRef}>
          <img src={src} alt={nameOf(item.image)} draggable={false} onLoad={onReady} />
        </div>
      ) : state === "loading" || retrying ? (
        <span className="img-viewer-spin" role="status" aria-label={t("chatImgLoading")} />
      ) : (
        <div className="img-viewer-state">
          <span>{t("chatImgMissing")}</span>
          <button
            type="button"
            onClick={() => {
              tapFeedback();
              setRetrying(true);
              retryChatImage(item.image, item.chatId);
            }}
          >
            {t("chatImgRetry")}
          </button>
        </div>
      )}
    </div>
  );
}

/** A thumbnail; its picture is asked for only once it is near the visible part of the row. */
function FilmThumb({ item, current, label, onPick }: { item: ViewerItem; current: boolean; label: string; onPick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const seen = new IntersectionObserver((entries) => setNear(entries[entries.length - 1].isIntersecting), { root: el.parentElement, rootMargin: "0px 120px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, []);
  useEffect(() => {
    if (current) ref.current?.scrollIntoView({ inline: "center", block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  }, [current]);
  return (
    <button type="button" ref={ref} aria-label={label} aria-current={current || undefined} onClick={onPick}>
      {near && <FilmPicture item={item} />}
    </button>
  );
}

function FilmPicture({ item }: { item: ViewerItem }) {
  const { src } = useChatImage(item.image, item.chatId);
  return src ? <img src={src} alt="" draggable={false} /> : null;
}

interface Drag {
  start: Pt;
  last: Pt;
  t: number;
  vx: number;
  vy: number;
  /** What the gesture turned out to be; null until it leaves the tap's slop. */
  kind: "pan" | "swipe" | "pull" | "none" | null;
}

/**
 * Full-screen viewer: the picture has the whole screen, the controls float over it and a tap hides them.
 * `host` is where it mounts: the app's root, so toasts, the app lock and the privacy screen can cover it, or the body for a picture in a sheet mounted there.
 * Swipe between the conversation's pictures, pinch or double tap to zoom on the spot, pull down (or Back) to close.
 */
export function ImageViewer({ items, start, host, origin, onClose, onUse, onDraw }: { items: ViewerItem[]; start: number; host: Element; origin?: DOMRect; onClose: () => void; onUse?: (file: File) => void; onDraw?: (file: File) => void }) {
  const [index, setIndex] = useState(start);
  const [bare, setBare] = useState(false);
  const [pulling, setPulling] = useState(false);
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const item = items[index];
  const { src } = useChatImage(item.image, item.chatId);

  // Transforms live in refs and are written to the elements directly: a gesture would re-render on every move.
  const tf = useRef<Transform>(AT_REST);
  const root = useRef<HTMLDivElement>(null);
  const scrim = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const zoomLabel = useRef<HTMLDivElement>(null);
  const pics = useRef(new Map<number, HTMLDivElement>());
  const pointers = useRef(new Map<number, Pt>());
  const pinch = useRef<{ d: number; s: number; mid: Pt } | null>(null);
  const drag = useRef<Drag | null>(null);
  const lastTap = useRef(0);
  const tapTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const zoomTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const glide = useRef(0);
  const animateTrack = useRef(false);
  const entered = useRef(!origin);

  const close = () => {
    if (closeTimer.current) return;
    setClosing(true);
    closeTimer.current = setTimeout(onClose, reducedMotion() ? 0 : CLOSE_MS);
  };
  useBackHandler(true, close);
  useEscape(true, close);

  const stageSize = (): Size => ({ w: stage.current?.clientWidth ?? 0, h: stage.current?.clientHeight ?? 0 });
  /** The picture's size at rest; null while there is none to handle. */
  const fitSize = (): Size | null => {
    const img = pics.current.get(index)?.querySelector("img");
    return img && img.offsetWidth > 0 ? { w: img.offsetWidth, h: img.offsetHeight } : null;
  };
  const point = (e: { clientX: number; clientY: number }): Pt => {
    const r = stage.current!.getBoundingClientRect();
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 };
  };
  const write = (el: HTMLElement | null | undefined, transform: string, animate: boolean) => {
    if (!el) return;
    el.classList.toggle("is-animated", animate);
    el.style.transform = transform;
  };
  const paint = (animate = false) => {
    const { s, x, y } = tf.current;
    write(pics.current.get(index), s === 1 && x === 0 && y === 0 && !animate ? "" : `translate3d(${x}px, ${y}px, 0) scale(${s})`, animate);
  };
  const paintTrack = (dx: number, animate = false) => write(track.current, `translate3d(calc(${-index} * (100% + 16px) + ${dx}px), 0, 0)`, animate);
  const showZoom = () => {
    const el = zoomLabel.current;
    if (!el) return;
    el.textContent = `${tf.current.s.toFixed(1).replace(/\.0$/, "")}×`;
    el.classList.add("is-on");
    clearTimeout(zoomTimer.current);
    zoomTimer.current = setTimeout(() => el.classList.remove("is-on"), 700);
  };
  const zoom = (scale: number, p: Pt, animate = false) => {
    const fit = fitSize();
    if (!fit) return;
    tf.current = zoomAt(tf.current, scale, p, fit, stageSize());
    paint(animate);
    showZoom();
  };

  const go = useCallback(
    (to: number, animate: boolean) => {
      animateTrack.current = animate;
      setIndex(Math.max(0, Math.min(items.length - 1, to)));
    },
    [items.length],
  );
  useLayoutEffect(() => {
    cancelAnimationFrame(glide.current);
    tf.current = AT_REST;
    pics.current.forEach((el) => write(el, "", false));
    paintTrack(0, animateTrack.current);
    animateTrack.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);
  useEffect(() => {
    const before = document.activeElement;
    root.current?.focus({ preventScroll: true });
    return () => {
      cancelAnimationFrame(glide.current);
      clearTimeout(tapTimer.current);
      clearTimeout(zoomTimer.current);
      clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
      // Only if nothing else took the focus meanwhile (the composer, for "Use in message").
      if (document.activeElement === document.body && before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") go(index - 1, true);
      if (e.key === "ArrowRight") go(index + 1, true);
    };
    // Turning the phone changes the picture's size: start again from the whole picture.
    const onResize = () => {
      tf.current = AT_REST;
      paint();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [go, index]);

  /** The first picture grows out of the thumbnail that was tapped. */
  const enter = () => {
    if (entered.current || !origin) return;
    entered.current = true;
    const fit = fitSize();
    if (!fit || reducedMotion() || tf.current !== AT_REST) return;
    const from = point({ clientX: origin.left + origin.width / 2, clientY: origin.top + origin.height / 2 });
    const el = pics.current.get(index);
    write(el, `translate3d(${from.x}px, ${from.y}px, 0) scale(${origin.width / fit.w})`, false);
    void el?.offsetWidth;
    paint(true);
  };

  const down = (e: ReactPointerEvent) => {
    if (closing || (e.target as Element).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    cancelAnimationFrame(glide.current);
    pointers.current.set(e.pointerId, point(e));
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      // A swipe or a pull that becomes a pinch is taken back first.
      if (drag.current?.kind === "swipe") paintTrack(0);
      if (drag.current?.kind === "pull") settlePull();
      drag.current = null;
      pinch.current = { d: Math.max(1, dist(a, b)), s: tf.current.s, mid: middle(a, b) };
    } else if (pointers.current.size === 1) {
      const p = point(e);
      drag.current = { start: p, last: p, t: e.timeStamp, vx: 0, vy: 0, kind: null };
    }
  };

  const settlePull = () => {
    setPulling(false);
    if (scrim.current) scrim.current.style.opacity = "";
    paint(true);
  };

  const move = (e: ReactPointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    const p = point(e);
    pointers.current.set(e.pointerId, p);
    if (pinch.current) {
      if (pointers.current.size < 2) return;
      const [a, b] = [...pointers.current.values()];
      const mid = middle(a, b);
      // The picture follows the fingers as they move together, and grows between them.
      tf.current = { ...tf.current, x: tf.current.x + mid.x - pinch.current.mid.x, y: tf.current.y + mid.y - pinch.current.mid.y };
      pinch.current.mid = mid;
      zoom((pinch.current.s * dist(a, b)) / pinch.current.d, mid);
      return;
    }
    const d = drag.current;
    if (!d) return;
    const dx = p.x - d.start.x;
    const dy = p.y - d.start.y;
    if (!d.kind) {
      if (dist(d.start, p) <= TAP_SLOP) return;
      d.kind = tf.current.s > 1 ? "pan" : Math.abs(dx) > Math.abs(dy) ? "swipe" : dy > 0 ? "pull" : "none";
      if (d.kind === "pull") setPulling(true);
    }
    const dt = Math.max(1, e.timeStamp - d.t);
    d.vx = (p.x - d.last.x) / dt;
    d.vy = (p.y - d.last.y) / dt;
    d.t = e.timeStamp;
    if (d.kind === "pan") {
      const fit = fitSize();
      if (fit) tf.current = clampTo({ s: tf.current.s, x: tf.current.x + p.x - d.last.x, y: tf.current.y + p.y - d.last.y }, fit, stageSize());
      paint();
    } else if (d.kind === "swipe") {
      const atEnd = (index === 0 && dx > 0) || (index === items.length - 1 && dx < 0);
      paintTrack(atEnd ? dx * 0.3 : dx);
    } else if (d.kind === "pull") {
      const q = Math.max(0, dy);
      write(pics.current.get(index), `translate3d(${dx}px, ${q}px, 0) scale(${Math.max(0.55, 1 - q / 900)})`, false);
      if (scrim.current) scrim.current.style.opacity = String(Math.max(0.15, 1 - q / 320));
    }
    d.last = p;
  };

  /** A released pan slides on a little and slows down. */
  const slideOn = (vx: number, vy: number) => {
    let last = performance.now();
    const step = (now: number) => {
      const fit = fitSize();
      if (!fit) return;
      const dt = Math.max(0, Math.min(32, now - last));
      last = now;
      tf.current = clampTo({ s: tf.current.s, x: tf.current.x + vx * dt, y: tf.current.y + vy * dt }, fit, stageSize());
      paint();
      const slow = Math.pow(0.994, dt);
      vx *= slow;
      vy *= slow;
      if (Math.hypot(vx, vy) > 0.03) glide.current = requestAnimationFrame(step);
    };
    glide.current = requestAnimationFrame(step);
  };

  const tapped = (p: Pt, at: number) => {
    if (at - lastTap.current < DOUBLE_TAP_MS) {
      clearTimeout(tapTimer.current);
      lastTap.current = 0;
      const fit = fitSize();
      if (fit) zoom(tf.current.s > 1 ? 1 : doubleTapScale(fit, stageSize()), p, true);
      return;
    }
    lastTap.current = at;
    // A second tap may still come and mean zoom.
    tapTimer.current = setTimeout(() => setBare((b) => !b), DOUBLE_TAP_MS);
  };

  const up = (e: ReactPointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    const cancelled = e.type === "pointercancel";
    if (pinch.current) {
      if (pointers.current.size >= 2) return;
      pinch.current = null;
      if (tf.current.s < 1.05) {
        tf.current = AT_REST;
        paint(true);
      }
      // One finger left on the glass keeps panning.
      const [p] = [...pointers.current.values()];
      if (p) drag.current = { start: p, last: p, t: e.timeStamp, vx: 0, vy: 0, kind: tf.current.s > 1 ? "pan" : "none" };
      return;
    }
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const p = point(e);
    if (!d.kind) {
      if (!cancelled) tapped(p, e.timeStamp);
      return;
    }
    const still = cancelled || e.timeStamp - d.t > STILL_MS;
    const vx = still ? 0 : d.vx;
    const vy = still ? 0 : d.vy;
    if (d.kind === "pan") {
      if (!still) slideOn(vx, vy);
    } else if (d.kind === "swipe") {
      const to = cancelled ? index : swipeTarget(index, items.length, p.x - d.start.x, vx);
      if (to === index) paintTrack(0, true);
      else go(to, true);
    } else if (d.kind === "pull") {
      if (!cancelled && dismisses(p.y - d.start.y, vy)) close();
      else settlePull();
    }
  };

  /** Runs an action on the shown picture's file, one at a time. */
  const act = async (run: (file: File) => Promise<void>, failed: string) => {
    if (!src || busy) return;
    tapFeedback();
    setBusy(true);
    try {
      const file = imageFile(src, nameOf(item.image));
      if (!file) throw new Error("no bytes");
      await run(file);
    } catch {
      showToast(failed);
    } finally {
      setBusy(false);
    }
  };
  const share = () => act(shareImage, t("chatImgShareFailed"));
  const save = () => act(async (file) => showToast(t((await saveImage(file)) === "downloads" ? "chatImgSavedFiles" : "chatImgSaved")), t("chatImgSaveFailed"));
  const use = () =>
    act(async (file) => {
      onUse?.(file);
      onClose();
    }, t("chatImgMissing"));

  const annotate = () =>
    act(async (file) => {
      onDraw?.(file);
      onClose();
    }, t("chatImgMissing"));

  /** Icons only: holding one says what it does. */
  const button = (label: string, run: () => void, icon: React.ReactNode) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={!src || busy}
      onClick={run}
      onContextMenu={(e) => {
        e.preventDefault();
        showToast(label);
      }}
    >
      <Svg size={22}>{icon}</Svg>
    </button>
  );

  const count = (i: number) => t("chatImgCount", { n: i + 1, total: items.length });
  return createPortal(
    <div ref={root} className={"img-viewer" + (bare ? " is-bare" : "") + (pulling ? " is-pulling" : "") + (closing ? " is-closing" : "")} role="dialog" aria-modal="true" aria-label={nameOf(item.image)} tabIndex={-1}>
      <div className="img-viewer-scrim" ref={scrim} />
      <div className="img-viewer-stage" ref={stage} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <div className="img-viewer-track" ref={track}>
          {items.map((it, i) =>
            Math.abs(i - index) > 1 ? null : (
              <Slide
                key={i}
                item={it}
                position={i}
                picRef={(el) => void (el ? pics.current.set(i, el) : pics.current.delete(i))}
                onReady={i === start ? enter : undefined}
              />
            ),
          )}
        </div>
      </div>
      <div className="img-viewer-top img-viewer-ui">
        <button type="button" className="img-viewer-close" aria-label={t("chatImgClose")} onClick={close}>
          <CloseIcon />
        </button>
        {items.length > 1 && (
          <span className="img-viewer-count" aria-live="polite">
            {count(index)}
          </span>
        )}
      </div>
      <div className="img-viewer-zoom" ref={zoomLabel} aria-hidden="true" />
      <div className="img-viewer-bottom img-viewer-ui">
        {items.length >= FILM_MIN && (
          <div className="img-viewer-film">
            {items.map((it, i) => (
              <FilmThumb
                key={i}
                item={it}
                current={i === index}
                label={count(i)}
                onPick={() => {
                  if (i === index) return;
                  tapFeedback();
                  go(i, Math.abs(i - index) === 1);
                }}
              />
            ))}
          </div>
        )}
        <div className="img-viewer-dock">
          {button(t("chatImgShare"), share, <path d="M12 15V4M8 7.5 12 3.5l4 4M6 12v6a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-6" />)}
          {button(t("chatImgSave"), save, <path d="M12 4v11M8 11.5l4 4 4-4M5 20h14" />)}
          {onDraw && button(t("annDraw"), annotate, <path d="M4 20l4-1L19 8l-3-3L5 16l-1 4zM14 7l3 3" />)}
          {onUse && button(t("chatImgUse"), use, <path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 16h-7l-4.5 4V16H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 5zM12 8v5M9.5 10.5h5" />)}
        </div>
      </div>
    </div>,
    host,
  );
}
