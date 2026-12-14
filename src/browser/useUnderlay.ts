// "Page under the interface" (browser parity plan, phase 3 variant C), macOS and
// Linux: the native page view sits BELOW the app's transparent webview
// (src-tauri/src/browser_underlay.rs). For the page to show, the app must paint
// nothing over the view's rect, and the input there must go to the page:
//
// * every ancestor of the viewport that paints over it gets an inline clip-path
//   cutting the view's rect out of it, except where a DOM overlay (menu,
//   dropdown, dialog, toast...) lies over the page: those boxes stay painted;
// * the backend gets the view's rect minus those boxes as the "pass-through"
//   region: clicks and scrolling there reach the page, elsewhere the app.
//
// clip-path (a path with holes, nonzero winding) rather than an SVG mask image:
// a mask image decodes asynchronously, so each update could paint one frame of
// a half-loaded mask over the whole app; a path applies in the same frame.
import { useEffect, useState, type RefObject } from "react";
import { useBrowserSettings } from "./browserSettings";
import { nativeView, readRect, type HoleRect } from "./nativeView";
import { scanRoots } from "./useViewportCovered";
import { RECHECK_BURST_MS } from "./overlayOpacity";
import { listen } from "@tauri-apps/api/event";
import { clipPathFor, colorAlpha, type Box, type Radii } from "./underlayClip";

/** The platforms where the native page can go under the app webview. */
export const underlayPlatform = (): boolean => {
  const p = document.documentElement.dataset.platform;
  return p === "macos" || p === "linux";
};

// A rejected call (unsupported here) turns the mode off for the whole session.
let broken = false;
const brokenListeners = new Set<() => void>();
function markBroken(why: unknown) {
  if (broken) return;
  broken = true;
  console.warn("[browser] page under the interface unavailable, using the freeze frame:", why);
  void nativeView.setUnderlay(false).catch(() => {});
  for (const f of brokenListeners) f();
}

let sentMode: boolean | null = null;

/**
 * Whether this window's native pages go under the app (setting `underlay`, macOS / Linux, not
 * broken). Tells the backend on every change; call it before the native view's own hook so the
 * mode lands before the first show.
 */
export function useUnderlayMode(): boolean {
  const { underlay } = useBrowserSettings();
  const [, setTick] = useState(0);
  useEffect(() => {
    const f = () => setTick((n) => n + 1);
    brokenListeners.add(f);
    return () => {
      brokenListeners.delete(f);
    };
  }, []);
  const on = underlayPlatform() && underlay && !broken;
  useEffect(() => {
    if (!on) return;
    // The backend could not stack the page under the app (browser_underlay.rs child_built).
    const un = listen("browser-underlay-broken", () => markBroken("arrange failed"));
    return () => void un.then((off) => off()).catch(() => {});
  }, [on]);
  useEffect(() => {
    if (!underlayPlatform() || sentMode === on) return;
    sentMode = on;
    nativeView.setUnderlay(on).catch((e) => {
      if (on) markBroken(e);
    });
  }, [on]);
  return on;
}

const hasFilter = (v: string | undefined) => !!v && v !== "none";

function stylePaints(cs: CSSStyleDeclaration): boolean {
  const backdrop = cs.backdropFilter || (cs as unknown as Record<string, string>).webkitBackdropFilter;
  return colorAlpha(cs.backgroundColor) > 0 || (!!cs.backgroundImage && cs.backgroundImage !== "none") || hasFilter(backdrop) || /inset/.test(cs.boxShadow || "");
}

/** Whether `el` (or its ::before / ::after) paints a surface that would cover the page. */
function paints(el: Element): boolean {
  if (stylePaints(getComputedStyle(el))) return true;
  for (const pseudo of ["::before", "::after"]) {
    const ps = getComputedStyle(el, pseudo);
    if (!ps.content || ps.content === "none" || ps.content === "normal" || ps.display === "none") continue;
    if (stylePaints(ps)) return true;
  }
  return false;
}

const intersects = (a: Box, b: DOMRect) => b.left < a.x + a.w && b.right > a.x && b.top < a.y + a.h && b.bottom > a.y;
const boxOf = (r: DOMRect): Box => ({ x: r.left, y: r.top, w: r.width, h: r.height });
const radius = (el: Element) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;

/** Another child of `parent` (not on the path to the viewport, not an overlay) drawn under the view. */
function siblingUnder(parent: Element, path: Element, view: Box, overlays: Set<Element>): boolean {
  for (const c of parent.children) {
    if (c === path || overlays.has(c) || !intersects(view, c.getBoundingClientRect())) continue;
    const cs = getComputedStyle(c);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
    return true;
  }
  return false;
}

const CLIP_PROPS = ["clip-path", "-webkit-clip-path"] as const;
interface Saved {
  values: [string, string][];
  path: string;
}

function save(el: HTMLElement): Saved {
  return { values: CLIP_PROPS.map((p) => [el.style.getPropertyValue(p), el.style.getPropertyPriority(p)]), path: "" };
}
function restore(el: HTMLElement, s: Saved) {
  CLIP_PROPS.forEach((p, i) => {
    const [v, prio] = s.values[i];
    if (v) el.style.setProperty(p, v, prio);
    else el.style.removeProperty(p);
  });
}

/** Overlay roots that are really over the page: not the viewport's own ancestors (clipped, so hit-testing falls through to them). */
function overlaysOver(el: HTMLElement, view: Box): Element[] {
  // fadingIn: a menu starting its entrance is at opacity 0 on the first frame, still an overlay.
  return scanRoots(el, new DOMRect(view.x, view.y, view.w, view.h), true).filter((r) => !r.contains(el) && r !== document.body && r !== document.documentElement);
}

/** Viewport corner radii that apply to the view's rect (only corners the rect shares with the viewport). */
function viewRadii(el: HTMLElement, view: Box): Radii {
  const b = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const near = (a: number, c: number) => Math.abs(a - c) < 1;
  const top = near(view.y, b.top);
  const bottom = near(view.y + view.h, b.bottom);
  const left = near(view.x, b.left);
  const right = near(view.x + view.w, b.right);
  const r = (v: string, ok: boolean) => (ok ? parseFloat(v) || 0 : 0);
  return [r(cs.borderTopLeftRadius, top && left), r(cs.borderTopRightRadius, top && right), r(cs.borderBottomRightRadius, bottom && right), r(cs.borderBottomLeftRadius, bottom && left)];
}

const RECHECK_MS = 250;
const MUTATION_THROTTLE_MS = 100;
const QUIET_SUBTREES = ".xterm, .chat-content";

/**
 * While `active` (the native view is live in underlay mode), keeps the app see-through over the
 * view's rect (the viewport minus `insetBottom` and `ring`, as useNativeBrowserView places it) and
 * the backend's pass-through region in step with the DOM overlays over it.
 */
export function useUnderlay(viewportRef: RefObject<HTMLElement | null>, active: boolean, insetBottom = 0, ring = 0): void {
  useEffect(() => {
    const el = viewportRef.current;
    if (!active || !el) return;
    let raf = 0;
    let timer = 0;
    let cancelled = false;
    let sentKey = "";
    const clipped = new Map<HTMLElement, Saved>();

    const send = (rect: HoleRect | null, exclude: HoleRect[]) => {
      const key = JSON.stringify([rect, exclude]);
      if (key === sentKey) return;
      sentKey = key;
      nativeView.setPassthrough(rect, exclude).catch((e) => {
        if (!cancelled) markBroken(e);
      });
    };
    const unclipAll = () => {
      for (const [a, s] of clipped) restore(a, s);
      clipped.clear();
    };

    const run = () => {
      raf = 0;
      if (cancelled || document.hidden) return;
      const r = el.isConnected ? readRect(el, insetBottom, ring) : null;
      if (!r) {
        unclipAll();
        send(null, []);
        return;
      }
      const view: Box = { x: r.x, y: r.y, w: r.width, h: r.height };
      // Our own clips hide the overlays inside the clipped ancestors from hit-testing (.app-shell
      // is always one): lift them for the scan and put the new ones back in this same task, so
      // nothing paints in between.
      for (const [a, s] of clipped) {
        for (const p of CLIP_PROPS) a.style.removeProperty(p);
        s.path = "";
      }
      const overlays = overlaysOver(el, view);
      const overlayBoxes = overlays.map((o) => ({ el: o, ...boxOf(o.getBoundingClientRect()), r: radius(o) }));
      const keeps = [...el.querySelectorAll<HTMLElement>("[data-underlay-keep]")]
        .map((k) => ({ el: k as Element, ...boxOf(k.getBoundingClientRect()), r: radius(k) }))
        .filter((k) => k.w > 0 && k.h > 0 && intersects(view, new DOMRect(k.x, k.y, k.w, k.h)));
      const all = [...overlayBoxes, ...keeps];
      send(
        { ...view, r: 0 },
        all.map(({ x, y, w, h, r: rr }) => ({ x, y, w, h, r: rr })),
      );

      const radii = viewRadii(el, view);
      const overlaySet = new Set(overlays);
      const seen = new Set<HTMLElement>();
      let path: Element = el;
      for (let a = el.parentElement; a; path = a, a = a.parentElement) {
        if (!paints(a) && !siblingUnder(a, path, view, overlaySet)) continue;
        const own = boxOf(a.getBoundingClientRect());
        const kept = all.filter((k) => a.contains(k.el)).map(({ x, y, w, h, r: rr }) => ({ x, y, w, h, r: rr }));
        const clip = clipPathFor(own, view, radii, kept);
        seen.add(a);
        let saved = clipped.get(a);
        if (!saved) {
          saved = save(a);
          clipped.set(a, saved);
        }
        if (saved.path !== clip) {
          saved.path = clip;
          for (const p of CLIP_PROPS) a.style.setProperty(p, clip);
        }
      }
      for (const [a, s] of clipped) {
        if (seen.has(a)) continue;
        restore(a, s);
        clipped.delete(a);
      }
      // Overlays leave without an event of their own: look again while any is there.
      if (overlays.length > 0 && !timer) timer = window.setInterval(schedule, RECHECK_MS);
      else if (overlays.length === 0 && timer) {
        window.clearInterval(timer);
        timer = 0;
      }
    };
    function schedule() {
      if (!raf) raf = requestAnimationFrame(run);
    }
    const burst: number[] = [];
    const afterInput = () => {
      requestAnimationFrame(schedule);
      for (const ms of RECHECK_BURST_MS) if (ms > 0) burst.push(window.setTimeout(schedule, ms));
    };
    let throttle = 0;
    let trailing = false;
    const onMutations = (records: MutationRecord[]) => {
      const relevant = records.some((m) => {
        const t = m.target instanceof Element ? m.target : m.target.parentElement;
        // Our own clip-path writes are style mutations of the ancestors: not a reason to look again.
        if (m.type === "attributes" && m.attributeName === "style" && t && clipped.has(t as HTMLElement)) return false;
        return !!t && !t.closest(QUIET_SUBTREES);
      });
      if (!relevant) return;
      // Leading look, then at most one more per window: animations write styles every frame.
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
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("visibilitychange", schedule);
    document.addEventListener("pointerdown", afterInput, true);
    document.addEventListener("keydown", afterInput, true);
    document.addEventListener("contextmenu", afterInput, true);
    // Menus fade in and out: their entrance / exit is what shows when to look again.
    const ANIM_EVENTS = ["animationstart", "animationend", "transitionrun", "transitionend"] as const;
    for (const t of ANIM_EVENTS) document.addEventListener(t, schedule, { capture: true, passive: true });
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.clearTimeout(throttle);
      mo.disconnect();
      ro.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("visibilitychange", schedule);
      document.removeEventListener("pointerdown", afterInput, true);
      document.removeEventListener("keydown", afterInput, true);
      document.removeEventListener("contextmenu", afterInput, true);
      for (const t of ANIM_EVENTS) document.removeEventListener(t, schedule, true);
      for (const b of burst) window.clearTimeout(b);
      unclipAll();
      if (sentKey !== JSON.stringify([null, []])) void nativeView.setPassthrough(null, []).catch(() => {});
    };
  }, [viewportRef, active, insetBottom, ring]);
}
