// The one-time tip under a queued message ("hold send to push it through"): gone for good once it is dismissed or a message was forced.
import { createStore, safeStorage } from "./store";

const KEY = "chat.holdTipSeen";
const store = createStore({ seen: safeStorage.get(KEY) === "1" });

export const useHoldTipSeen = () => store.useSelector((s) => s.seen);

export function dismissHoldTip() {
  if (store.get().seen) return;
  safeStorage.set(KEY, "1");
  store.set({ seen: true });
}
