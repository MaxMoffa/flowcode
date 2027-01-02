// What the local strip and another PC's share of a tab group's look and motion (docs/design/tab-groups-look-variants.html, variant A).
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { t } from "../i18n";
import { SWEEP_DASHES } from "../../shared/busySweep";

/** Kept in step with --group-ms / --group-ease in tabstrip.css. */
const MOTION: KeyframeAnimationOptions = { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };
/** The gap between the group's name and its first tab, gone with the tabs. */
const GAP = 2;

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

type GroupStatus = "waiting" | "busy" | "done";

/** The words of a chip: its group's name, how many tabs, and what a collapsed one hides. */
export function groupChipTitle(name: string, count: number, status: GroupStatus | null): string {
  const word = status === "waiting" ? t("agents.status.waiting") : status === "busy" ? t("agents.status.busy") : status === "done" ? t("tabs.group.status.done") : null;
  return [name || t("tabs.group.unnamed"), t("tabs.group.tabCount", { count }), word].filter(Boolean).join(" - ");
}

/** The busy tab's arc, run round the outline at a constant speed (see tabstrip.css). */
export function BusySweep() {
  return (
    <svg className="term-tab-sweep" aria-hidden="true">
      {SWEEP_DASHES.map((d, i) => (
        <rect key={i} width="100%" height="100%" rx="9.25" pathLength="100" style={{ strokeDasharray: d.dasharray, opacity: d.opacity }} />
      ))}
    </svg>
  );
}

/** What a group's chip shows: its name and, collapsed, a dot of its colour, the number of tabs and their state: at work, the
 * same arc as a tab, round the whole group. */
export function GroupChipBody({ name, count, status }: { name: string; count: number; status: GroupStatus | null }) {
  return (
    <>
      <span className="term-tab-group-dot" />
      {name && <span className="term-tab-group-name">{name}</span>}
      <span className="term-tab-group-count">{count}</span>
      {status === "busy" ? <BusySweep /> : status && <span className={"term-tab-group-status is-" + status} />}
    </>
  );
}

/** A group's tabs. They slide open and shut with the group, and the box grows and shrinks as tabs come and go; `still` (a drag
 * in progress) skips the motion, since the pointer is aiming at where the tabs are. */
export function GroupMembers({ collapsed, count, still, children }: { collapsed: boolean; count: number; still: boolean; children: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const running = useRef<Animation | null>(null);
  const before = useRef({ collapsed, count });
  // The tabs of a closing group stay until it is shut.
  const [mounted, setMounted] = useState(!collapsed);
  if (!collapsed && !mounted) setMounted(true);
  /** The row of a group that just shut, to be measured once its tabs are gone. */
  const shutIn = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const was = before.current;
    before.current = { collapsed, count };
    const toggled = was.collapsed !== collapsed;
    if (!toggled && (was.count === count || collapsed)) return;
    const el = boxRef.current;
    if (!el) return;
    const now = running.current ? el.getBoundingClientRect().width : null;
    running.current?.cancel();
    running.current = null;
    const settle = () => {
      running.current = null;
      const row = el.closest<HTMLElement>(".tab-strip-viewport");
      if (collapsed) {
        // Still clipped (is-moving) and not measured yet: until they are gone, the tabs would stick out of the shut box and count as overflow.
        shutIn.current = row;
        setMounted(false);
        return;
      }
      el.classList.remove("is-moving", "is-opening", "is-closing");
      if (!row) return;
      // The row is as wide as it will be only now: the arrows look again, and the tab in front comes into view.
      const active = el.querySelector<HTMLElement>(".term-tab.is-active");
      if (toggled && active && active.offsetLeft + active.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollTo({ left: active.offsetLeft + active.offsetWidth - row.clientWidth + 48, behavior: "smooth" });
      row.dispatchEvent(new Event("scroll"));
    };
    if (still || reducedMotion()) return settle();
    const full = el.getBoundingClientRect().width;
    const from = now ?? (toggled ? (collapsed ? full : 0) : (full * was.count) / Math.max(1, count));
    const to = collapsed ? 0 : full;
    el.classList.add("is-moving");
    el.classList.toggle("is-opening", toggled && !collapsed);
    el.classList.toggle("is-closing", collapsed);
    const margin = (w: number) => (toggled && w === 0 ? "0px" : `${GAP}px`);
    const move = el.animate(
      [
        { width: `${from}px`, marginLeft: margin(from) },
        { width: `${to}px`, marginLeft: margin(to) },
      ],
      // Shut, it holds until the tabs are gone from the page.
      { ...MOTION, fill: collapsed ? "forwards" : "none" },
    );
    running.current = move;
    move.onfinish = settle;
  }, [collapsed, count, still]);
  useLayoutEffect(() => {
    if (mounted) return;
    shutIn.current?.dispatchEvent(new Event("scroll"));
    shutIn.current = null;
  }, [mounted]);
  useLayoutEffect(() => () => running.current?.cancel(), []);

  if (collapsed && !mounted) return null;
  return (
    <div className="term-tab-group-members" ref={boxRef}>
      {children}
    </div>
  );
}

/** Within a group the fill of the tab in front slides from the previous one to the new one. `activeId` is a `data-tab-id`. */
export function useActiveTabSlide(rowRef: RefObject<HTMLElement | null>, activeId: string | null) {
  const last = useRef(activeId);
  useLayoutEffect(() => {
    const from = last.current;
    last.current = activeId;
    if (!from || !activeId || from === activeId || reducedMotion()) return;
    const find = (id: string) => rowRef.current?.querySelector<HTMLElement>(`.term-tab-group-members [data-tab-id="${CSS.escape(id)}"]`);
    const a = find(from);
    const b = find(activeId);
    if (!a || !b || a.parentElement !== b.parentElement) return;
    b.animate([{ transform: `translateX(${a.offsetLeft - b.offsetLeft}px)` }, { transform: "none" }], { ...MOTION, pseudoElement: "::before" });
  }, [activeId, rowRef]);
}
