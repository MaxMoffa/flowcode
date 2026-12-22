import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { RemoteEntry } from "../../shared/remoteEntries";
import { selectRemoteKey, sendTabMove, sendToHost } from "./remoteHosts";
import { applyDraft, dragGroup, dragTab, groupMoveOp, stripGroups, stripItems, tabMoveOp, windowEntries, type StripHit, type StripItem } from "./remoteReorder";

/** Pointer travel that turns a press into a drag. */
const DRAG_THRESHOLD = 6;
/** How long the dropped order is shown before the PC's own is believed again. */
const SETTLE_MS = 4000;
/** Near an edge of the row a drag scrolls it: how close, and how fast at most (px per frame). */
const EDGE = 40;
const EDGE_SPEED = 14;

interface Drag {
  kind: "tab" | "group";
  id: string;
  /** The dragged tab, or the group's first one: what the message names. */
  key: string;
  startX: number;
  x: number;
  dragging: boolean;
  items: StripItem[];
  into: string | null;
}

/** What is under `x` among the draggable tabs and chips of the row. */
function hitAt(row: HTMLElement, x: number): StripHit | null {
  const nodes = [...row.querySelectorAll<HTMLElement>("[data-entry-key], [data-chip-group]")];
  if (nodes.length === 0) return null;
  for (const node of nodes) {
    const r = node.getBoundingClientRect();
    // The 2px gap between tabs counts as the one on its left.
    if (x >= r.right + 2) continue;
    const rightHalf = x > r.left + r.width / 2;
    const { entryKey, chipGroup } = node.dataset;
    return entryKey ? { kind: "tab", id: entryKey, rightHalf } : { kind: "chip", group: chipGroup!, rightHalf };
  }
  return { kind: "end" };
}

/** Dragging the tabs and groups of another PC's strip. The new order shows at once; the PC gets it on release and its next
 * report takes over. `entries` comes back in the order to draw. */
export function useRemoteTabDrag(hostId: string, reported: RemoteEntry[], enabled: boolean) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<StripItem[] | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropGroup, setDropGroup] = useState<string | null>(null);
  const current = useRef<Drag | null>(null);
  const reportedRef = useRef(reported);
  reportedRef.current = reported;
  const stop = useRef<(() => void) | null>(null);
  const clickBlocked = useRef(false);
  useEffect(() => () => stop.current?.(), []);

  // The PC reported a new order (after a drop): its word wins. Not mid-drag, where the pointer decides.
  const signature = stripItems(reported).map((i) => `${i.id}:${i.group ?? ""}`).join("|");
  useEffect(() => {
    if (!current.current?.dragging) setDraft(null);
  }, [signature]);
  useEffect(() => {
    if (!draft || dragging) return;
    const id = setTimeout(() => setDraft(null), SETTLE_MS);
    return () => clearTimeout(id);
  }, [draft, dragging]);

  const track = (d: Drag) => {
    const row = viewportRef.current;
    const hit = row && hitAt(row, d.x);
    if (!hit) return;
    const window = windowEntries(reportedRef.current, d.key);
    // Over another desktop window's tabs nothing moves: a tab stays in its own.
    if (hit.kind === "tab" && !window.some((e) => e.key === hit.id)) return;
    if (hit.kind === "chip" && !d.items.some((i) => i.group === hit.group)) return;
    const next = d.kind === "tab" ? dragTab(d.items, stripGroups(window), d.id, hit) : { items: dragGroup(d.items, d.id, hit), into: null };
    if (next.into !== d.into) setDropGroup(next.into);
    if (next.items !== d.items) setDraft(next.items);
    d.items = next.items;
    d.into = next.into;
  };

  const drop = (d: Drag) => {
    const window = windowEntries(reportedRef.current, d.key);
    const entry = window.find((e) => e.key === d.key);
    if (!entry) return setDraft(null);
    if (d.into) {
      setDraft(null);
      void sendToHost(hostId, { t: "tabop", target: entry.kind === "pty" ? { ptyId: entry.tab.ptyId } : { chatId: entry.chat.chatId }, op: { kind: "groupMove", groupId: d.into } });
      return;
    }
    const op = d.kind === "tab" ? tabMoveOp(window, d.items, d.id) : groupMoveOp(window, d.items, d.id);
    if (!op) return setDraft(null);
    void sendTabMove(hostId, entry, op).then((ok) => {
      if (!ok) setDraft(null);
    });
  };

  const start = (e: ReactPointerEvent, what: { kind: Drag["kind"]; id: string }) => {
    if (!enabled || e.button !== 0 || e.ctrlKey || e.metaKey) return;
    stop.current?.();
    const key = what.kind === "tab" ? what.id : entries.find((x) => (x.kind === "pty" ? x.tab : x.chat).group?.id === what.id)?.key;
    if (!key) return;
    const d: Drag = { ...what, key, startX: e.clientX, x: e.clientX, dragging: false, items: stripItems(windowEntries(entries, key)), into: null };
    current.current = d;
    let frame = 0;
    const scroll = () => {
      frame = requestAnimationFrame(scroll);
      const row = viewportRef.current;
      if (!row) return;
      const r = row.getBoundingClientRect();
      const near = d.x < r.left + EDGE ? -Math.min(1, (r.left + EDGE - d.x) / EDGE) : d.x > r.right - EDGE ? Math.min(1, (d.x - r.right + EDGE) / EDGE) : 0;
      if (!near) return;
      const before = row.scrollLeft;
      row.scrollLeft += near * EDGE_SPEED;
      if (row.scrollLeft !== before) track(d);
    };
    // On the window, not captured by the tab: moving into or out of a group remounts its element.
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      d.x = ev.clientX;
      if (!d.dragging) {
        if (Math.abs(d.x - d.startX) < DRAG_THRESHOLD) return;
        d.dragging = true;
        setDragging(d.kind === "tab" ? d.id : "group:" + d.id);
        // Like a browser: the tab being dragged is the one on screen.
        if (d.kind === "tab") selectRemoteKey(hostId, d.id);
        frame = requestAnimationFrame(scroll);
      }
      track(d);
    };
    const end = (commit: boolean) => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      stop.current = null;
      current.current = null;
      if (!d.dragging) return;
      setDragging(null);
      setDropGroup(null);
      // The click that follows the release is not one on the tab.
      clickBlocked.current = true;
      setTimeout(() => (clickBlocked.current = false), 0);
      if (commit) drop(d);
      else setDraft(null);
    };
    const onUp = (ev: PointerEvent) => ev.pointerId === e.pointerId && end(true);
    const onCancel = (ev: PointerEvent) => ev.pointerId === e.pointerId && end(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !d.dragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    stop.current = () => end(false);
  };

  const entries = applyDraft(reported, draft);
  return { entries, viewportRef, dragging, dropGroup, start, justDragged: () => clickBlocked.current };
}
