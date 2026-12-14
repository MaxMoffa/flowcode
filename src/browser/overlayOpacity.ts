// Pure predicates for overlay detection (useViewportCovered / useUnderlay).

/** Ancestors this transparent (fading out, invisible hit areas) don't count as covering. */
export const MIN_OPACITY = 0.05;

/**
 * Whether an element at `opacity` still counts as an overlay. `fadingIn` (underlay mode) keeps
 * elements that are animating: a menu fading in from opacity 0 would otherwise be missed on the
 * only frame that looks for it, and stay cut out of the app.
 */
export function opacityCounts(opacity: number, animating: boolean, fadingIn: boolean): boolean {
  if (!(opacity < MIN_OPACITY)) return true;
  return fadingIn && animating;
}

/** Whether `el` has a running or pending CSS animation / transition. */
export function isAnimating(el: Element): boolean {
  const list = typeof el.getAnimations === "function" ? el.getAnimations() : [];
  return list.some((a) => (a.playState as string) === "running" || (a.playState as string) === "pending");
}

/** After a click / key / right-click an overlay opens (and fades in) over the next few hundred ms. */
export const RECHECK_BURST_MS = [0, 120, 300] as const;
