// The decisions behind useNativeView, free of React and Tauri.

/** Runs tasks one after the other, in the order they were given. */
export function createQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task);
    tail = result.catch(() => undefined);
    return result;
  };
}

/** What the view was last asked to show. */
export type Loaded = { src: string; key: string; reload: number };
export type LoadAction = { type: "open"; clear: boolean } | { type: "reload" } | { type: "close" } | { type: "keep" } | { type: "none" };

/**
 * What to do when the address, tab or reload counter changes. `src`: null = no native page,
 * "" = not known yet. `dead`: the last load failed or the view is gone. `forced`: the address
 * was asked for again, so load it rather than reload wherever the page went.
 */
export function loadAction(last: Loaded | null, next: { src: string | null; key: string; reload: number }, { dead, forced }: { dead: boolean; forced: boolean }): LoadAction {
  if (next.src === null) return last ? { type: "close" } : { type: "none" };
  if (next.src === "") return { type: "none" };
  if (!last) return { type: "open", clear: true };
  const otherTab = next.key !== last.key;
  const bumped = next.reload !== last.reload;
  if (next.src !== last.src || forced || (bumped && (otherTab || dead))) return { type: "open", clear: otherTab };
  return bumped ? { type: "reload" } : { type: "keep" };
}

export interface VeilIo {
  freeze: () => Promise<string | null>;
  setVisible: (visible: boolean) => Promise<unknown>;
  setPicture: (picture: string | null) => void;
  /** Resolves once the picture is on screen. */
  painted: (picture: string) => Promise<void>;
}

/**
 * Hides the native view behind a picture of itself and brings it back. Every call starts a new
 * generation, and the steps of an older one stop: a quick cover / uncover ends in the last state.
 */
export function createVeil(io: VeilIo) {
  let generation = 0;
  let wanted = false;
  /** What the view was last told: only a visible view can be photographed. */
  let up = false;
  return {
    get wanted() {
      return wanted;
    },
    async show() {
      if (wanted) return;
      wanted = true;
      const mine = ++generation;
      up = true;
      await io.setVisible(true);
      if (mine === generation) io.setPicture(null);
    },
    /** `instant`: no picture (app lock, hidden app). */
    async hide(instant = false) {
      if (!wanted && !(instant && up)) return;
      wanted = false;
      const mine = ++generation;
      if (!instant && up) {
        const picture = await io.freeze();
        if (mine !== generation) return;
        if (picture) {
          io.setPicture(picture);
          await io.painted(picture);
          if (mine !== generation) return;
        }
      }
      up = false;
      await io.setVisible(false);
    },
    /** A new load, opened with `wanted` as its visibility: the old picture is of another page. */
    loaded() {
      generation++;
      up = wanted;
      io.setPicture(null);
    },
    /** The view is gone. */
    closed() {
      generation++;
      wanted = false;
      up = false;
      io.setPicture(null);
    },
  };
}
