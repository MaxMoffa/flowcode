// Android Back button for in-app layers (pages, drawers, sheets, menus).
//
// Layers register through `useBackHandler`; the one activated last is the topmost and gets the
// press. There is no WebView history involved (no pushState mirroring, so nothing can desync):
// Tauri's `back-button` event is listened to only while at least one layer is active. With no
// layer (the root page) no listener exists, so the AppPlugin falls back to the system behaviour
// and Back leaves the app like in any other Android app.
import { useEffect, useRef } from "react";
import { onBackButtonPress } from "@tauri-apps/api/app";

interface Entry {
  call: () => void;
}

const stack: Entry[] = [];

/** One Back press: the topmost layer handles it. Returns false when no layer is active. */
export function pressBack(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  top.call();
  return true;
}

// --- Tauri listener, alive only while a layer is active -------------------------------------

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** Layers come and go in bursts (StrictMode, a menu closing as the next one opens): drop the listener only once it stays idle. */
const IDLE_MS = 100;
let listener: Promise<{ unregister: () => Promise<void> } | null> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function sync() {
  if (!inTauri) return;
  clearTimeout(idleTimer);
  if (stack.length > 0) {
    listener ??= onBackButtonPress(() => void pressBack()).catch(() => null);
    return;
  }
  idleTimer = setTimeout(() => {
    if (stack.length > 0 || !listener) return;
    const l = listener;
    listener = null;
    void l.then((x) => x?.unregister()).catch(() => undefined);
  }, IDLE_MS);
}

// Outside Tauri (browser mock, tests) Back can be simulated.
if (typeof window !== "undefined") (window as unknown as { __flowcodeBack?: () => boolean }).__flowcodeBack = pressBack;

/** While `active`, the Back button calls `onBack` (the last activated handler wins). */
export function useBackHandler(active: boolean, onBack: () => void): void {
  const cb = useRef(onBack);
  cb.current = onBack;
  useEffect(() => {
    if (!active) return;
    const entry: Entry = { call: () => cb.current() };
    stack.push(entry);
    sync();
    return () => {
      // Closed by Back or by anything else: the layer just leaves the stack.
      const i = stack.indexOf(entry);
      if (i !== -1) stack.splice(i, 1);
      sync();
    };
  }, [active]);
}

/** Closes an open sheet or menu on Escape (hardware keyboards); `onClose` may change every render. */
export function useEscape(open: boolean, onClose: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") ref.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
}
