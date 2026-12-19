import { useCallback, useEffect, useRef, useState } from "react";

/** Where the small per-device UI state (`flowcode.*` keys) lives. Standalone it is `localStorage`, exactly as
 * ever. Inside Flow's frame there is no storage of the page's own (it is sandboxed), so Flow keeps it per device
 * for us (`space.store`): `installSpaceStorage` swaps the backing for an in-memory copy, filled before the first
 * render and written through to Flow. Every other module reads and writes through this file only. */
interface StorageAdapter {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  keys(): string[];
}

const localAdapter: StorageAdapter = {
  get: (key) => localStorage.getItem(key),
  set: (key, value) => localStorage.setItem(key, value),
  remove: (key) => localStorage.removeItem(key),
  keys: () => Object.keys(localStorage),
};

let adapter: StorageAdapter = localAdapter;

/** What the in-memory copy knows while Flow's store backs the storage. */
interface SpaceState {
  map: Map<string, string>;
  /** Keys written or removed since install: a late hydration must not overwrite them. */
  dirty: Set<string>;
  /** `null` until Flow's store has positively answered: nothing is written through before that. */
  persist: ((all: Record<string, string>) => void) | null;
}
let space: SpaceState | null = null;

function saveSpace(state: SpaceState) {
  state.persist?.(Object.fromEntries(state.map));
}

/** Inside Flow: serve reads from `initial` (what Flow kept) and hand every change, as the whole map, to `persist`
 * (debounced by the caller). `persist` null: Flow's store did not answer, so the map works for the session only and
 * nothing is written (it would overwrite what Flow holds) until `enableSpacePersist`. Returns a function that undoes
 * it (tests). */
export function installSpaceStorage(initial: Record<string, string>, persist: ((all: Record<string, string>) => void) | null): () => void {
  const state: SpaceState = { map: new Map(Object.entries(initial)), dirty: new Set(), persist };
  space = state;
  adapter = {
    get: (key) => state.map.get(key) ?? null,
    set: (key, value) => {
      if (state.map.get(key) === value) return;
      state.map.set(key, value);
      state.dirty.add(key);
      saveSpace(state);
    },
    remove: (key) => {
      if (!state.map.delete(key)) return;
      state.dirty.add(key);
      saveSpace(state);
    },
    keys: () => [...state.map.keys()],
  };
  return () => {
    if (space === state) space = null;
    adapter = localAdapter;
  };
}

/** Flow's store answered after all (`late` is what it holds): its values go in under every key the user has not
 * changed since boot, then writing through starts. */
export function enableSpacePersist(late: Record<string, string>, persist: (all: Record<string, string>) => void) {
  const state = space;
  if (!state) return;
  for (const [key, value] of Object.entries(late)) if (!state.dirty.has(key)) state.map.set(key, value);
  state.persist = persist;
  saveSpace(state);
}

/** The keys in storage, `[]` when it is unavailable. */
export function storageKeys(): string[] {
  try {
    return adapter.keys();
  } catch {
    return [];
  }
}

/** Storage access that never throws - storage can be unavailable
 * (blocked, private mode, plain browser dev) and every caller just wants the
 * fallback in that case, not an exception. */
export function readString(key: string): string | null {
  try {
    return adapter.get(key);
  } catch {
    return null;
  }
}

export function writeString(key: string, value: string) {
  try {
    adapter.set(key, value);
  } catch {
    /* storage unavailable */
  }
}

/** `value` as JSON, for the persistent-state hooks' `write` argument. */
export function writeJson(key: string, value: unknown) {
  writeString(key, JSON.stringify(value));
}

export function removeKey(key: string) {
  try {
    adapter.remove(key);
  } catch {
    /* storage unavailable */
  }
}

/** A "1"/"0" flag, `fallback` when unset or unreadable. */
export function readBool(key: string, fallback: boolean): boolean {
  const stored = readString(key);
  if (stored === "1") return true;
  if (stored === "0") return false;
  return fallback;
}

export function writeBool(key: string, value: boolean) {
  writeString(key, value ? "1" : "0");
}

/** A finite number within [min, max], `fallback` otherwise. Checks for a
 * missing key first: `Number(null)` is 0, which would otherwise read as a
 * real stored value. */
export function readNumber(key: string, fallback: number, min = -Infinity, max = Infinity): number {
  const raw = readString(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

/** One of `allowed`, `fallback` otherwise. */
export function readEnum<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const stored = readString(key);
  return allowed.includes(stored as T) ? (stored as T) : fallback;
}

export function readJson<T>(key: string, validate: (value: unknown) => value is T, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(readString(key) ?? "null");
    return validate(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** `useState` that persists every update to localStorage under `key`.
 * `read`/`write` define the (de)serialization - see `readBool`/`writeBool`
 * and friends. The setter keeps the identity guarantees of React's own.
 * With `syncWindows`, a change made by another window (the `storage` event)
 * is picked up too, so every window agrees. */
export function usePersistentState<T>(
  key: string,
  read: (key: string) => T,
  write: (key: string, value: T) => void,
  syncWindows = false,
): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(key));
  useEffect(() => {
    if (!syncWindows) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== key) return;
      const next = read(key);
      // Objects are re-parsed on every read: keep the old reference when equal.
      setValue((prev) =>
        Object.is(prev, next) || (typeof next === "object" && JSON.stringify(prev) === JSON.stringify(next)) ? prev : next,
      );
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [key, read, syncWindows]);
  // The latest value, so the write happens outside React's updater (which may run twice, and must stay pure).
  const latest = useRef(value);
  latest.current = value;
  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      const prev = latest.current;
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(prev) : next;
      if (resolved === prev) return;
      latest.current = resolved;
      write(key, resolved);
      setValue(resolved);
    },
    [key, write],
  );
  return [value, set];
}
