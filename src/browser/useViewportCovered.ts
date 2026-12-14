// Detects a DOM overlay (menu, dialog, popover...) sitting over the browser
// viewport. The native page view is not part of the DOM and always paints above
// it, so the viewport div is what the DOM has under the page: when
// `elementFromPoint` finds something else on top of it, an overlay is there and
// the native view has to give way (see BrowserPanel's freeze frame).
import { useEffect, useState, type RefObject } from "react";
import { decideHoles, holesKey } from "./holesDecision";
import type { HoleRect } from "./nativeView";
import { MIN_OPACITY, isAnimating, opacityCounts } from "./overlayOpacity";

const INSET = 6;
const RECHECK_MS = 250;
/** DOM mutations look again at most this often: a streaming chat or a busy terminal mutates every frame. */
const MUTATION_THROTTLE_MS = 100;
/** Busy subtrees that never hold an overlay over the browser: their mutations are not worth a look. */
const QUIET_SUBTREES = ".xterm, .chat-content";

export interface ViewportState {
  /** Connected, not in a collapsed panel and not zero-sized: a native view may be shown. */
  visible: boolean;
  /** Something other than the viewport (or its own children) is on top of it. */
  covered: boolean;
  /**
   * Windows: the boxes of the small overlays over the viewport, to cut out of the native view
   * (empty = none). Null = the freeze frame must be used (not Windows, or a big overlay / scrim).
   */
  holes: HoleRect[] | null;
}

/** An overlay smaller than this on either side is a handle, a glow or a stroke, not a menu. */
const MIN_OVERLAY_PX = 12;
/**
 * Whether the element found over the viewport is a real overlay (a menu, a
 * dialog...) rather than something that only happens to be hit there:
 * splitter grab zones and edge glows reaching over the panel, elements fading
 * out at opacity 0, invisible hit areas. Those used to freeze and re-show the
 * page for nothing, which read as a jump.
 */
function overlayRoot(top: Element, fadingIn = false): Element | null {
  let root: Element | null = null;
  for (let n: Element | null = top; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (cs.visibility === "hidden") return null;
    if (Number(cs.opacity) < MIN_OPACITY && !opacityCounts(Number(cs.opacity), fadingIn && isAnimating(n), fadingIn)) return null;
    // The outermost positioned box is the overlay itself (an icon inside a menu item may be positioned too).
    if (cs.position === "fixed" || cs.position === "absolute") root = n;
  }
  const el = root ?? top;
  const r = el.getBoundingClientRect();
  return r.width >= MIN_OVERLAY_PX && r.height >= MIN_OVERLAY_PX ? el : null;
}

/** Windows cuts holes for small overlays (see BrowserPanel); the rest freezes the page. */
const isWindows = () => document.documentElement.dataset.platform === "windows";
const FINE_INSET = 2;

/** The overlay roots over the viewport, found on a finer grid than `sample` uses. */
export function scanRoots(el: HTMLElement, r: DOMRect, fadingIn = false): Element[] {
  const step = Math.max(28, Math.round(Math.min(r.width, r.height) / 14));
  const axis = (from: number, size: number) => {
    const list: number[] = [];
    for (let v = FINE_INSET; v < size - FINE_INSET; v += step) list.push(from + v);
    list.push(from + size - FINE_INSET);
    return list;
  };
  const roots = new Set<Element>();
  for (const y of axis(r.top, r.height)) {
    for (const x of axis(r.left, r.width)) {
      const top = document.elementFromPoint(x, y);
      if (!top || el.contains(top) || top.closest("[data-cover-ignore]")) continue;
      const root = overlayRoot(top, fadingIn);
      if (root) roots.add(root);
    }
  }
  return [...roots];
}

/** An overlay getting its first hole must not still be fading in over an empty hole. */
function finishEntrance(root: Element) {
  for (const a of root.getAnimations({ subtree: true })) {
    try {
      if (a.effect?.getComputedTiming().iterations === Infinity) continue;
      a.finish();
    } catch {
      /* not finishable */
    }
  }
}

function sample(el: HTMLElement, seen: WeakSet<Element>): ViewportState {
  if (!el.isConnected || el.closest(".is-hidden")) return { visible: false, covered: false, holes: null };
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return { visible: false, covered: false, holes: null };
  if (isWindows()) {
    const roots = scanRoots(el, r);
    const boxes = roots.map((n) => {
      const b = n.getBoundingClientRect();
      return { x: b.left, y: b.top, w: b.width, h: b.height, r: parseFloat(getComputedStyle(n).borderTopLeftRadius) || 0 };
    });
    const holes = decideHoles({ x: r.left, y: r.top, w: r.width, h: r.height }, boxes);
    if (holes) {
      for (const n of roots) {
        if (seen.has(n)) continue;
        seen.add(n);
        finishEntrance(n);
      }
    }
    if (roots.length > 0) return { visible: true, covered: true, holes };
    const old = sampleCovered(el, r);
    return { visible: true, covered: old, holes: old ? null : [] };
  }
  // Elsewhere there are no holes, but the fine grid still finds menus the 3x3 sample steps over.
  return { visible: true, covered: scanRoots(el, r).length > 0 || sampleCovered(el, r), holes: null };
}

function sampleCovered(el: HTMLElement, r: DOMRect): boolean {
  const xs = r.width > INSET * 4 ? [r.left + INSET, r.left + r.width / 2, r.right - INSET] : [r.left + r.width / 2];
  const ys = r.height > INSET * 4 ? [r.top + INSET, r.top + r.height / 2, r.bottom - INSET] : [r.top + r.height / 2];
  for (const y of ys) {
    for (const x of xs) {
      const top = document.elementFromPoint(x, y);
      // Outside the window, or the viewport's own content (load bar, freeze frame, toast).
      if (!top || el.contains(top) || top.closest("[data-cover-ignore]") || !overlayRoot(top)) continue;
      return true;
    }
  }
  return false;
}

/**
 * Tracks `viewportRef`'s visibility and whether a DOM overlay covers it.
 * While `enabled` is false (a panel drag: the viewport ignores pointers then)
 * the last state is kept and nothing is sampled.
 */
export function useViewportCovered(viewportRef: RefObject<HTMLElement | null>, enabled: boolean): ViewportState {
  const [state, setState] = useState<ViewportState>({ visible: false, covered: false, holes: null });

  useEffect(() => {
    const el = viewportRef.current;
    if (!enabled || !el) return;
    let raf = 0;
    let timer = 0;
    let cancelled = false;
    let covered = false;
    const seen = new WeakSet<Element>();

    const run = () => {
      raf = 0;
      // A hidden / minimised window has nothing to look at: resumes on visibilitychange.
      if (cancelled || document.hidden) return;
      const next = sample(el, seen);
      const key = holesKey(next.holes);
      setState((prev) => (prev.visible === next.visible && prev.covered === next.covered && holesKey(prev.holes) === key ? prev : next));
      // Uncovering has no DOM event of its own for every overlay: poll while covered.
      if (next.covered && !covered) timer = window.setInterval(schedule, RECHECK_MS);
      else if (!next.covered && covered) window.clearInterval(timer);
      covered = next.covered;
    };
    function schedule() {
      if (!raf) raf = requestAnimationFrame(run);
    }
    // After a click or key the overlay opens on the next render: look again on the next frame.
    const afterInput = () => requestAnimationFrame(schedule);
    // Mutations: leading look, then at most one more per window. Input above stays immediate.
    let throttle = 0;
    let trailing = false;
    const onMutations = (records: MutationRecord[]) => {
      const relevant = records.some((r) => {
        const t = r.target instanceof Element ? r.target : r.target.parentElement;
        return !!t && !el.contains(t) && !t.closest(QUIET_SUBTREES);
      });
      if (!relevant) return;
      if (throttle) {
        trailing = true;
        return;
      }
      schedule();
      throttle = window.setTimeout(function tick() {
        throttle = 0;
        if (!trailing) return;
        trailing = false;
        schedule();
        throttle = window.setTimeout(tick, MUTATION_THROTTLE_MS);
      }, MUTATION_THROTTLE_MS);
    };

    schedule();
    const mo = new MutationObserver(onMutations);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden"] });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", schedule);
    document.addEventListener("pointerdown", afterInput, true);
    document.addEventListener("keydown", afterInput, true);
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.clearTimeout(throttle);
      mo.disconnect();
      ro.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
      document.removeEventListener("pointerdown", afterInput, true);
      document.removeEventListener("keydown", afterInput, true);
    };
  }, [viewportRef, enabled]);

  return state;
}
