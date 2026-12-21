// Browser replacement for @tauri-apps/api/window (and, through `fakeWindow`, webviewWindow): one
// window labelled "main" whose every method is a resolved no-op - the browser tab is the window.
import { listen, type Event, type UnlistenFn } from "./event";

const noop: UnlistenFn = () => {};

const explicit: Record<string, unknown> = {
  label: "main",
  isMaximized: async () => false,
  isMinimized: async () => false,
  // The page's own full screen (Fullscreen API): the browser tab is the window.
  isFullscreen: async () => !!document.fullscreenElement,
  setFullscreen: async (on: boolean) => {
    if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen();
    else if (!on && document.fullscreenElement) await document.exitFullscreen();
  },
  isFocused: async () => document.hasFocus(),
  isVisible: async () => true,
  isDecorated: async () => false,
  isResizable: async () => true,
  scaleFactor: async () => window.devicePixelRatio || 1,
  innerSize: async () => ({ width: window.innerWidth, height: window.innerHeight, type: "Physical" }),
  outerSize: async () => ({ width: window.outerWidth, height: window.outerHeight, type: "Physical" }),
  innerPosition: async () => ({ x: 0, y: 0, type: "Physical" }),
  outerPosition: async () => ({ x: window.screenX, y: window.screenY, type: "Physical" }),
  currentMonitor: async () => null,
  onResized: async () => noop,
  onMoved: async () => noop,
  onCloseRequested: async () => noop,
  onScaleChanged: async () => noop,
  onThemeChanged: async () => noop,
  onDragDropEvent: async () => noop,
  listen: (event: string, handler: (e: Event<unknown>) => void) => listen(event, handler),
  onFocusChanged: async (handler: (e: { payload: boolean }) => void) => {
    const on = () => handler({ payload: true });
    const off = () => handler({ payload: false });
    window.addEventListener("focus", on);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("focus", on);
      window.removeEventListener("blur", off);
    };
  },
};

/** Any other method (minimize, setFocus, close, setTitle...) resolves to nothing. */
export function fakeWindow<T = never>(): T {
  return new Proxy(explicit, {
    get: (target, prop) => (prop === "then" ? undefined : prop in target ? target[prop as string] : typeof prop === "string" ? async () => undefined : undefined),
  }) as unknown as T;
}

const main = fakeWindow<{ label: string }>();

export const getCurrentWindow = () => main;
export const getAllWindows = async () => [main];
export const currentMonitor = async () => null;
export const primaryMonitor = async () => null;
export const availableMonitors = async () => [];
export const cursorPosition = async () => ({ x: 0, y: 0 });

export class Window {
  constructor(public label: string = "main") {
    return fakeWindow<Window>();
  }
  static getCurrent = () => main;
  static getAll = async () => [main];
  static getByLabel = async (_label: string) => null;
}

export class LogicalSize {
  type = "Logical";
  constructor(public width: number, public height: number) {}
}
export class PhysicalSize {
  type = "Physical";
  constructor(public width: number, public height: number) {}
}
export class LogicalPosition {
  type = "Logical";
  constructor(public x: number, public y: number) {}
}
export class PhysicalPosition {
  type = "Physical";
  constructor(public x: number, public y: number) {}
}
export const Effect = new Proxy({}, { get: (_t, p) => String(p) }) as Record<string, string>;
export const EffectState = new Proxy({}, { get: (_t, p) => String(p) }) as Record<string, string>;
export const UserAttentionType = { Critical: 1, Informational: 2 } as const;
export const ProgressBarStatus = { None: "none", Normal: "normal", Indeterminate: "indeterminate", Paused: "paused", Error: "error" } as const;
