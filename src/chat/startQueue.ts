/** Orders agent starts: chats in front start at once; chats of hidden tabs (a restored session mounts them all) start one at a time, only while no chat in front is still starting, so the one the user looks at never competes with the rest. */

/** A start that is stuck can't hold the others back for ever. */
const MAX_HOLD_MS = 45_000;

export interface StartSlot {
  /** Resolves when this chat may start its agent. */
  ready: Promise<void>;
  /** The chat's tab came to the front (or went back): a waiting chat in front starts at once. */
  setVisible: (visible: boolean) => void;
  /** The start is over (done, failed or abandoned): the next waiting chat may go. Safe to call twice. */
  release: () => void;
}

interface Entry {
  visible: boolean;
  state: "waiting" | "running" | "done";
  go: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const entries = new Set<Entry>();

function dispatch() {
  const waiting = [...entries].filter((e) => e.state === "waiting");
  const run = (e: Entry) => {
    e.state = "running";
    e.timer = setTimeout(() => finish(e), MAX_HOLD_MS);
    e.go();
  };
  for (const e of waiting) if (e.visible) run(e);
  const running = [...entries].filter((e) => e.state === "running");
  // Hidden chats: one at a time, once nothing in front is starting.
  if (running.length === 0) {
    const next = waiting.find((e) => e.state === "waiting");
    if (next) run(next);
  }
}

function finish(e: Entry) {
  if (e.state === "done") return;
  // Released while waiting: whoever awaits `ready` must not hang (it checks it was cancelled).
  if (e.state === "waiting") e.go();
  if (e.timer) clearTimeout(e.timer);
  e.timer = null;
  e.state = "done";
  entries.delete(e);
  dispatch();
}

/** Asks to start an agent; `visible` says whether the chat's tab is in front. */
export function acquireStart(visible: boolean): StartSlot {
  let go!: () => void;
  const ready = new Promise<void>((resolve) => {
    go = resolve;
  });
  const entry: Entry = { visible, state: "waiting", go, timer: null };
  entries.add(entry);
  dispatch();
  return {
    ready,
    setVisible(v) {
      if (entry.visible === v) return;
      entry.visible = v;
      if (v) dispatch();
    },
    release: () => finish(entry),
  };
}

/** Test hook: forgets every slot. */
export function resetStartQueue() {
  for (const e of entries) if (e.timer) clearTimeout(e.timer);
  entries.clear();
}
