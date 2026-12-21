// What the rest of the app may know about running inside Flow's frame, without loading the protocol client.
// The desktop build and a standalone browser tab never set any of it: `inFlow` stays false, `flowScheme` null, and
// every consumer behaves as before. Only `./boot` (imported dynamically by the web boot) writes here.
import { createStore } from "../../lib/externalStore";
import type { SpaceClient } from "./spaceClient";

const inFlowStore = createStore(false);
/** The light/dark Flow asked for (it wins over the app's own mode inside Flow); null outside Flow. */
const schemeStore = createStore<"light" | "dark" | null>(null);
/** Bumped by a Flow intent that wants the new-tab dialog; the tab strip opens it when this changes. */
const newTabStore = createStore(0);

let client: SpaceClient | null = null;

export const isInFlow = inFlowStore.get;
export const useInFlow = inFlowStore.use;
export const useFlowScheme = schemeStore.use;
export const useNewTabRequest = newTabStore.use;
export const requestNewTabDialog = () => newTabStore.update((n) => n + 1);
let newTabSeen = 0;
/** Whether request `n` is new: true once, so a strip that mounts later still opens it and a remount does not reopen it. */
export function takeNewTabRequest(n: number): boolean {
  if (n <= newTabSeen) return false;
  newTabSeen = n;
  return true;
}

/** The page protocol client, once Flow answered; null standalone. */
export const flowClient = (): SpaceClient | null => client;

export function enterFlow(c: SpaceClient) {
  client = c;
  document.documentElement.dataset.inFlow = "";
  inFlowStore.set(true);
}

export function setFlowScheme(scheme: "light" | "dark" | null) {
  schemeStore.set(scheme);
}

/** Flow's own keys (contract 6.6): Ctrl/Cmd J, Ctrl/Cmd K (no Shift), Alt N. Same test as the client's. */
export function isFlowShortcut(e: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "code">): boolean {
  const ctrl = e.ctrlKey || e.metaKey;
  return (ctrl && !e.altKey && (e.code === "KeyJ" || (e.code === "KeyK" && !e.shiftKey))) || (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyN");
}

/** A key that belongs to Flow here: Flowcode must not bind it, nor let a terminal send it to the program. */
export function flowOwnsKey(e: KeyboardEvent): boolean {
  return inFlowStore.get() && isFlowShortcut(e);
}
