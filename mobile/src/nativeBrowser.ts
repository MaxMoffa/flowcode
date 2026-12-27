// The phone's native browser view (Android only): the `nb_*` commands and the `nb://event`
// stream. See docs/design/mobile-native-browser-plan.md.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createQueue } from "./nativeViewLogic";

/** Fractions (0..1) of the main webview's size. */
export type Bounds = { x: number; y: number; w: number; h: number };
export type NativeAction = "back" | "forward" | "reload" | "stop";
export type NativeEvent = { owner: string } & (
  | { type: "page"; url: string; title: string; loading: boolean; canBack: boolean; canForward: boolean; popup: boolean }
  | { type: "error"; url: string; code: number; description: string }
  | { type: "download"; name: string; ok: boolean }
  | { type: "ime"; open: boolean }
  | { type: "port"; port: number; local: number }
  | { type: "gone" }
);

let available: Promise<boolean> | null = null;
/** Whether this phone has the native view; asked once. False outside Tauri or on error. */
export function nativeAvailable(): Promise<boolean> {
  available ??= "__TAURI_INTERNALS__" in window ? invoke<boolean>("nb_available").then((v) => v === true, () => false) : Promise.resolve(false);
  return available;
}

const handlers = new Set<(e: NativeEvent) => void>();
let listening: Promise<unknown> | null = null;
/** One listener for the session: registered before the first command, so no event of a load is missed. */
function ensureListening(): Promise<unknown> {
  listening ??= listen<NativeEvent>("nb://event", (e) => handlers.forEach((h) => h(e.payload))).catch(() => (listening = null));
  return listening;
}

export function onNativeEvent(handler: (e: NativeEvent) => void): () => void {
  handlers.add(handler);
  void ensureListening();
  return () => void handlers.delete(handler);
}

// One queue for every command, so they reach the native side in the order they were made.
const queue = createQueue();

/** A failed command resolves to null: the view is only ever a picture of the page. */
function command<T>(name: string, args: Record<string, unknown>): Promise<T | null> {
  return queue(async () => {
    await ensureListening();
    return invoke<T>(name, args);
  }).catch(() => null);
}

/** The commands of one owner's view. */
export function nativeView(owner: string) {
  return {
    open: (url: string, clear: boolean, bounds: Bounds, visible: boolean) => command("nb_open", { owner, url, clear, bounds, visible }),
    bounds: (bounds: Bounds) => command("nb_bounds", { owner, bounds }),
    visible: (visible: boolean) => command("nb_visible", { owner, visible }),
    freeze: () => command<string | null>("nb_freeze", { owner }),
    go: (action: NativeAction) => command("nb_go", { owner, action }),
    close: () => command("nb_close", { owner }),
  };
}
