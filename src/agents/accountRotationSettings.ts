import { createStore } from "../lib/externalStore";
import { readBool, writeBool } from "../lib/storage";

const ENABLED_KEY = "flowcode.accountRotation.enabled";

// Settings flips it, the chat views read it, and they sit far apart in the tree.
const store = createStore<{ enabled: boolean }>({ enabled: readBool(ENABLED_KEY, false) });

export const getAccountRotationSettings = store.get;
export const useAccountRotationSettings = store.use;

export function setAccountRotationEnabled(enabled: boolean) {
  if (store.get().enabled === enabled) return;
  writeBool(ENABLED_KEY, enabled);
  store.update((s) => ({ ...s, enabled }));
}
