// The phone's haptic feedback (modelled on Flow OS's haptics.ts): the haptics plugin through Tauri, the
// WebView's navigator.vibrate when the plugin refuses. Coarse pointers only; one switch in Settings turns it all off.
import { invoke } from "@tauri-apps/api/core";
import type { ChatEvent } from "../../src/chat/chatTypes";
import { createStore, safeStorage } from "./store";

const KEY = "haptics.enabled";
const store = createStore({ on: safeStorage.get(KEY) !== "0" });

export const useHapticsEnabled = () => store.useSelector((s) => s.on);
export const hapticsEnabled = () => store.get().on;

export function setHapticsEnabled(on: boolean) {
  safeStorage.set(KEY, on ? "1" : "0");
  store.set({ on });
}

function coarse(): boolean {
  try {
    return typeof matchMedia !== "function" || matchMedia("(pointer: coarse)").matches;
  } catch {
    return true;
  }
}

function fallback(ms: number | number[]) {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* no vibrator */
  }
}

function fire(command: string, args: Record<string, unknown> | undefined, ms: number | number[]) {
  if (!hapticsEnabled() || !coarse()) return;
  try {
    invoke(command, args).catch(() => fallback(ms));
  } catch {
    fallback(ms);
  }
}

let lastTap = 0;

/** Light tick for taps. Fire and forget: never throws, never blocks the click. */
export function tapFeedback(): void {
  // A control that taps itself and also matches the global listener feels one tap, not two.
  const now = Date.now();
  if (now - lastTap < 60) return;
  lastTap = now;
  fire("plugin:haptics|selection_feedback", undefined, 10);
}

/** Slightly firmer bump (modifier lock). */
export function lockFeedback(): void {
  fire("plugin:haptics|impact_feedback", { style: "medium" }, 12);
}

/** A light tap for a navigation control. */
export const tap = tapFeedback;

/** What the chat makes felt: a tap to send, a soft double when an answer arrives, a warning when an agent waits for you. */
export type Buzz = "tap" | "send" | "arrive" | "ask" | "ok" | "deny" | "force" | "error" | "tick";
const IMPACT: Partial<Record<Buzz, string>> = { tap: "light", send: "medium", deny: "heavy", force: "rigid" };
const NOTICE: Partial<Record<Buzz, string>> = { arrive: "success", ok: "success", ask: "warning", error: "error" };
const PATTERN: Record<Buzz, number | number[]> = { tap: 8, send: 14, arrive: [10, 60, 10], ask: [18, 80, 18, 80, 18], ok: [12, 50, 24], deny: 30, force: [30, 40, 30], error: [40, 60, 40], tick: 5 };

export function buzz(kind: Buzz): void {
  const impact = IMPACT[kind];
  const notice = NOTICE[kind];
  if (impact) fire("plugin:haptics|impact_feedback", { style: impact }, PATTERN[kind]);
  else if (notice) fire("plugin:haptics|notification_feedback", { type: notice }, PATTERN[kind]);
  else fire("plugin:haptics|selection_feedback", undefined, PATTERN[kind]);
}

/**
 * What a live chat event makes felt, or null. Only events that arrive now for the chat on screen count:
 * a replay or a history page, an app in the background, or an interrupted turn are silent.
 */
export function chatEventBuzz(event: ChatEvent, opts: { replay: boolean; visible: boolean }): Buzz | null {
  if (opts.replay || !opts.visible) return null;
  switch (event.kind) {
    case "turnEnd":
      return event.stopReason === "cancelled" ? null : "arrive";
    case "error":
      return "error";
    case "permission":
    case "ask":
      return "ask";
    default:
      return null;
  }
}

/** The target of the buzz is the chat open on screen: its events, as they arrive. */
export function buzzForChatEvent(event: ChatEvent, replay: boolean): void {
  const b = chatEventBuzz(event, { replay, visible: typeof document === "undefined" || document.visibilityState === "visible" });
  if (b) buzz(b);
}

/** What gives a tap: the nav capsule, back buttons, home cards, drawer rows, the chat pills and the session's top buttons. */
const TARGETS = [
  "[data-haptic]",
  ".nav button", ".tm-back", ".sec-back", ".sec-row", ".set-row", ".hm-row-main", ".hm-new-terminal", ".chat-act-pill", ".st-btn",
].join(", ");

/** One listener for the whole app: a click on a navigation target taps once. */
export function listen(): void {
  document.addEventListener(
    "click",
    (e) => {
      const el = e.target instanceof Element ? e.target.closest(TARGETS) : null;
      if (el && !(el as HTMLButtonElement).disabled) tap();
    },
    { capture: true, passive: true },
  );
}
