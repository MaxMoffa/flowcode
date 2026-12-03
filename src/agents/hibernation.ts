import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { MessageKey } from "../i18n";

/** Mirrors `HibernateCheck` in src-tauri/src/agents/hibernate.rs. */
export interface HibernateCheck {
  /** The agent can be hibernated now. */
  ok: boolean;
  /** Its agent is hibernated (or waking): the menu offers to wake it. */
  hibernated: boolean;
  /** Why not, as a code (see `hibernateReasonKey`). */
  reason: string | null;
  /** The process that stands in the way. */
  detail: string | null;
  cli: string | null;
  sessionId: string | null;
}

/** "asleep" and "waking" are shown on the tab; "awake" ends both. */
export type HibernationState = "asleep" | "waking" | "awake";

/** Mirrors `HibernationEvent` (event `agent-hibernation`). */
export interface HibernationEvent {
  ptyId: string;
  state: HibernationState;
  /** Why the agent ended up awake without having come back, or what was lost. */
  notice: string | null;
}

const REASON_KEYS = {
  notLocal: "tabs.hibernate.why.notLocal",
  noAgent: "tabs.hibernate.why.noAgent",
  codexUnverified: "tabs.hibernate.why.codexUnverified",
  unsupported: "tabs.hibernate.why.unsupported",
  unverified: "tabs.hibernate.why.unverified",
  busy: "tabs.hibernate.why.busy",
  waiting: "tabs.hibernate.why.waiting",
  noTranscript: "tabs.hibernate.why.noTranscript",
  children: "tabs.hibernate.why.children",
  wrapper: "tabs.hibernate.why.wrapper",
} as const satisfies Record<string, MessageKey>;

/** The i18n key wording why an agent can't be hibernated; unknown codes fall back to the generic one. */
export function hibernateReasonKey(reason: string | null): MessageKey {
  return reason && Object.prototype.hasOwnProperty.call(REASON_KEYS, reason) ? REASON_KEYS[reason as keyof typeof REASON_KEYS] : "tabs.hibernate.why.error";
}

const NOTICE_KEYS = {
  shellBusy: "tabs.hibernate.notice.shellBusy",
  noComeback: "tabs.hibernate.notice.noComeback",
  inputDropped: "tabs.hibernate.notice.inputDropped",
  dropped: "tabs.hibernate.notice.dropped",
} as const satisfies Record<string, MessageKey>;

/** The i18n key of a notice the backend attached to a wake-up, or null for none/unknown. */
export function hibernateNoticeKey(notice: string | null | undefined): MessageKey | null {
  return notice && Object.prototype.hasOwnProperty.call(NOTICE_KEYS, notice) ? NOTICE_KEYS[notice as keyof typeof NOTICE_KEYS] : null;
}

/** The set of paused ptys after `event`; the same Map when nothing changed (so React doesn't re-render). */
export function applyHibernationEvent(
  prev: ReadonlyMap<string, "asleep" | "waking">,
  event: Pick<HibernationEvent, "ptyId" | "state">,
): ReadonlyMap<string, "asleep" | "waking"> {
  if (event.state === "awake") {
    if (!prev.has(event.ptyId)) return prev;
    const next = new Map(prev);
    next.delete(event.ptyId);
    return next;
  }
  if (prev.get(event.ptyId) === event.state) return prev;
  return new Map(prev).set(event.ptyId, event.state);
}

/** The ptys whose agent is hibernated or waking, kept from the backend's events; `onNotice` hears what a wake-up lost. */
export function useHibernatedPtys(onNotice: (key: MessageKey) => void, isLive?: (ptyId: string) => boolean): ReadonlyMap<string, "asleep" | "waking"> {
  const [paused, setPaused] = useState<ReadonlyMap<string, "asleep" | "waking">>(new Map());
  useEffect(() => {
    const unlisten = listen<HibernationEvent>("agent-hibernation", ({ payload }) => {
      setPaused((prev) => {
        const next = applyHibernationEvent(prev, payload);
        // Drop ids of ptys that were closed meanwhile (they never send "awake").
        if (!isLive) return next;
        let pruned: Map<string, "asleep" | "waking"> | null = null;
        for (const id of next.keys()) {
          if (id === payload.ptyId || isLive(id)) continue;
          pruned ??= new Map(next);
          pruned.delete(id);
        }
        return pruned ?? next;
      });
      const key = hibernateNoticeKey(payload.notice);
      if (key) onNotice(key);
    });
    return () => void unlisten.then((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return paused;
}
