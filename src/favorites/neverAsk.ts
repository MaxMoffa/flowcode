import { createListStore } from "../lib/createListStore";
import { trimTrailingSeparators } from "../lib/path";

/** Folders the add-folder strip must not offer again ("✕" on the strip). */
const store = createListStore<string>("flowcode.addFolderNever", (x): x is string => typeof x === "string");

export const neverAskFolders = store.get;
export const subscribeNeverAsk = store.subscribe;

export function isNeverAsk(path: string): boolean {
  const target = trimTrailingSeparators(path);
  return store.get().some((p) => trimTrailingSeparators(p) === target);
}

export function neverAsk(path: string) {
  if (path && !isNeverAsk(path)) store.set([...store.get(), path]);
}

/** Undo of `neverAsk`: the strip may offer `path` again (Settings list). */
export function askAgain(path: string) {
  const target = trimTrailingSeparators(path);
  store.set(store.get().filter((p) => trimTrailingSeparators(p) !== target));
}
