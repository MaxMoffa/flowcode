// One native page view for a mounted Browser, laid over its slot. The view paints above all
// HTML, so whenever HTML has to show over it, it gives way to a picture of itself.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useLock } from "./applock";
import { nativeView, onNativeEvent, type Bounds, type NativeAction, type NativeEvent } from "./nativeBrowser";
import { createVeil, loadAction, type Loaded } from "./nativeViewLogic";

/** Grid step of the overlay check: smaller than a toast or a menu row. */
const STEP_PX = 36;
const INSET_PX = 3;
/** Ancestors this transparent (fading out, invisible hit areas) don't count as covering. */
const MIN_OPACITY = 0.05;
const MUTATION_THROTTLE_MS = 100;
const RECHECK_MS = 250;
/** An overlay may still be sliding or fading in when its change is first seen. */
const LATE_MS = 320;
/** Fallback if `transitionend` never comes (reduced motion, no change of position). */
const SETTLE_MS = 340;
/** The picture is waited for only this long: a hidden page paints nothing. */
const PAINT_MS = 300;

function shows(el: Element): boolean {
  for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
    const style = getComputedStyle(n);
    if (style.visibility === "hidden" || Number(style.opacity) < MIN_OPACITY) return false;
  }
  return true;
}

/** Whether something of the page is on top of the slot (or the slot has no size). */
function isCovered(slot: HTMLElement): boolean {
  const r = slot.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return true;
  const axis = (from: number, size: number) => {
    const list: number[] = [];
    for (let v = INSET_PX; v < size - INSET_PX; v += STEP_PX) list.push(from + v);
    list.push(from + size - INSET_PX);
    return list;
  };
  const xs = axis(r.left, r.width);
  return axis(r.top, r.height).some((y) =>
    xs.some((x) => {
      const top = document.elementFromPoint(x, y);
      return !!top && !slot.contains(top) && shows(top);
    }),
  );
}

function boundsOf(slot: HTMLElement): Bounds {
  const r = slot.getBoundingClientRect();
  return { x: r.left / window.innerWidth, y: r.top / window.innerHeight, w: r.width / window.innerWidth, h: r.height / window.innerHeight };
}

async function painted(picture: string): Promise<void> {
  const image = new Image();
  image.src = picture;
  const shown = Promise.resolve(image.decode?.())
    .catch(() => undefined)
    // Two frames: the first commits the <img>, the second follows its paint.
    .then(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await Promise.race([shown, new Promise<void>((done) => setTimeout(done, PAINT_MS))]);
}

interface PageState {
  /** The address that was asked for: what is known belongs to it. */
  src: string;
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  popup: boolean;
  error: "load" | "gone" | null;
  errorUrl: string;
}

const EMPTY: PageState = { src: "", url: "", title: "", loading: false, canBack: false, canForward: false, popup: false, error: null, errorUrl: "" };

let owners = 0;

export interface NativeViewOptions {
  enabled: boolean;
  /** The address to show: null = no native page (no slot), "" = not known yet. */
  src: string | null;
  /** A change of tab forgets the history. */
  tabKey: string;
  reload: number;
  /** The drawer is sliding away. */
  closing: boolean;
  /** Changes whenever the drawer starts to move (its class name). */
  motion: string;
  /** That move is a jump, not a slide: the view goes along instead of hiding, which would close its keyboard. */
  jump: boolean;
  /** Every event of this view. */
  onEvent: (e: NativeEvent) => void;
}

export function useNativeView(slotRef: RefObject<HTMLElement | null>, rootRef: RefObject<HTMLElement | null>, { enabled, src, tabKey, reload, closing, motion, jump, onEvent }: NativeViewOptions) {
  const lock = useLock();
  const locked = lock.locked || !lock.checked;
  const [state, setState] = useState<PageState>(EMPTY);
  const [frozen, setFrozen] = useState<string | null>(null);
  const [owner] = useState(() => `br-${Date.now().toString(36)}-${++owners}`);
  const [view] = useState(() => nativeView(owner));
  const [veil] = useState(() => createVeil({ freeze: view.freeze, setVisible: view.visible, setPicture: setFrozen, painted }));
  const loaded = useRef<Loaded | null>(null);
  const dead = useRef(false);
  const forced = useRef(false);
  /** Loads the native side has not started yet: until it does, events are of the page before. Told by
   * the load, not by the address: the new page may well redirect to the old one (a login). */
  const opening = useRef(0);
  const sentBounds = useRef("");
  const dragging = useRef(false);
  const settling = useRef(false);
  const flags = useRef({ locked, closing });
  flags.current = { locked, closing };
  const notify = useRef(onEvent);
  notify.current = onEvent;
  const check = useRef<() => void>(() => undefined);
  const settle = useRef<() => void>(() => undefined);
  const hasSlot = enabled && src !== null;

  useEffect(() => {
    if (!enabled) return;
    return onNativeEvent((e) => {
      if (e.owner !== owner || !loaded.current) return;
      if (opening.current > 0 && (e.type === "page" || e.type === "error")) return;
      if (e.type === "page") {
        setState((s) => {
          const moved = e.loading && e.url !== s.errorUrl;
          return { ...s, url: e.url, title: e.title, loading: e.loading, canBack: e.canBack, canForward: e.canForward, popup: e.popup, error: moved ? null : s.error };
        });
      } else if (e.type === "error") {
        dead.current = true;
        setState((s) => ({ ...s, loading: false, error: "load", errorUrl: e.url }));
      } else if (e.type === "gone") {
        dead.current = true;
        veil.closed();
        setState((s) => ({ ...s, loading: false, canBack: false, canForward: false, popup: false, error: "gone", errorUrl: "" }));
      }
      notify.current(e);
    });
  }, [enabled, owner, veil]);

  useEffect(() => {
    if (!enabled) return;
    const action = loadAction(loaded.current, { src, key: tabKey, reload }, { dead: dead.current, forced: forced.current });
    if (action.type === "none") return;
    if (action.type === "close") {
      loaded.current = null;
      forced.current = false;
      veil.closed();
      void view.close();
      setState(EMPTY);
      return;
    }
    loaded.current = { src: src!, key: tabKey, reload };
    if (action.type === "reload") {
      setState((s) => ({ ...s, loading: true, error: null }));
      void view.go("reload");
    } else if (action.type === "open") {
      dead.current = false;
      forced.current = false;
      setState({ ...EMPTY, src: src!, loading: true });
      veil.loaded();
      const slot = slotRef.current;
      const bounds = slot ? boundsOf(slot) : { x: 0, y: 0, w: 0, h: 0 };
      sentBounds.current = JSON.stringify(bounds);
      opening.current++;
      void view.open(src!, action.clear, bounds, veil.wanted).then(() => opening.current--);
    }
  }, [enabled, src, tabKey, reload, view, veil, slotRef]);

  useEffect(
    () => () => {
      if (!loaded.current) return;
      loaded.current = null;
      veil.closed();
      void view.close();
    },
    [view, veil],
  );

  // Keeps the view on its slot, and out of the way of everything drawn over it.
  useEffect(() => {
    const slot = slotRef.current;
    const root = rootRef.current;
    if (!hasSlot || !slot) return;
    let frame = 0;
    let poll = 0;
    let throttle = 0;
    let trailing = false;
    let late = 0;
    let settleTimer = 0;

    /** Shows or hides the view; true while something covers it. */
    const look = (): boolean => {
      const lockedAway = flags.current.locked || document.hidden;
      if (lockedAway || dragging.current || settling.current || flags.current.closing) {
        void veil.hide(lockedAway);
        return false;
      }
      const bounds = boundsOf(slot);
      const key = JSON.stringify(bounds);
      if (key !== sentBounds.current) {
        sentBounds.current = key;
        void view.bounds(bounds);
      }
      const covered = isCovered(slot);
      void (covered ? veil.hide() : veil.show());
      return covered;
    };
    const run = () => {
      // Not every overlay announces that it left: keep looking while covered.
      if (look()) poll ||= window.setInterval(schedule, RECHECK_MS);
      else {
        window.clearInterval(poll);
        poll = 0;
      }
    };
    function schedule() {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        run();
      });
    }
    const soon = () => {
      schedule();
      window.clearTimeout(late);
      late = window.setTimeout(schedule, LATE_MS);
    };

    const onEnd = (e: TransitionEvent) => {
      if (e.target === root && e.propertyName === "transform") arrived();
    };
    function arrived() {
      window.clearTimeout(settleTimer);
      root?.removeEventListener("transitionend", onEnd);
      settling.current = false;
      run();
    }
    settle.current = () => {
      window.clearTimeout(settleTimer);
      settling.current = true;
      root?.addEventListener("transitionend", onEnd);
      settleTimer = window.setTimeout(arrived, SETTLE_MS);
      run();
    };
    check.current = run;

    const onMutations = (records: MutationRecord[]) => {
      if (records.every((r) => slot.contains(r.target))) return;
      if (throttle) {
        trailing = true;
        return;
      }
      soon();
      throttle = window.setTimeout(function tick() {
        throttle = 0;
        if (!trailing) return;
        trailing = false;
        soon();
        throttle = window.setTimeout(tick, MUTATION_THROTTLE_MS);
      }, MUTATION_THROTTLE_MS);
    };
    const mutations = new MutationObserver(onMutations);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden"] });
    const resize = new ResizeObserver(schedule);
    resize.observe(slot);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    // Right away: a hidden page gets no animation frames.
    document.addEventListener("visibilitychange", run);
    document.addEventListener("pointerdown", soon, true);
    document.addEventListener("pointerup", soon, true);
    settle.current();

    return () => {
      check.current = settle.current = () => undefined;
      settling.current = false;
      if (frame) cancelAnimationFrame(frame);
      window.clearInterval(poll);
      window.clearTimeout(throttle);
      window.clearTimeout(late);
      window.clearTimeout(settleTimer);
      root?.removeEventListener("transitionend", onEnd);
      mutations.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", run);
      document.removeEventListener("pointerdown", soon, true);
      document.removeEventListener("pointerup", soon, true);
    };
  }, [hasSlot, slotRef, rootRef, view, veil]);

  const jumping = useRef(jump);
  jumping.current = jump;
  useEffect(() => (jumping.current ? check.current() : settle.current()), [motion]);
  useEffect(() => check.current(), [locked, closing]);

  const drag = useCallback((active: boolean) => {
    dragging.current = active;
    if (active) check.current();
    else settle.current();
  }, []);

  const go = useCallback(
    (action: NativeAction) => {
      if (action !== "stop") setState((s) => ({ ...s, error: null }));
      void view.go(action);
    },
    [view],
  );

  /** The next address is asked for explicitly: load it even if it is the one on screen. */
  const load = useCallback(() => {
    forced.current = true;
  }, []);

  // What is known belongs to the address asked for; anything else is of a page on its way out.
  const current = src !== null && state.src === src ? state : EMPTY;
  return { ...current, frozen, go, load, drag };
}
