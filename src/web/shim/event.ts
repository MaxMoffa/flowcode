// In-page replacement for @tauri-apps/api/event: a tiny bus. Handlers get the same `{event, id, payload}` shape.
export type UnlistenFn = () => void;
export interface Event<T> {
  event: string;
  id: number;
  payload: T;
}
type Handler = (e: Event<never>) => void;

const handlers = new Map<string, Set<Handler>>();
let nextId = 1;

export function listen<T>(event: string, handler: (e: Event<T>) => void): Promise<UnlistenFn> {
  let set = handlers.get(event);
  if (!set) handlers.set(event, (set = new Set()));
  const h = handler as unknown as Handler;
  set.add(h);
  return Promise.resolve(() => {
    handlers.get(event)?.delete(h);
  });
}

export async function once<T>(event: string, handler: (e: Event<T>) => void): Promise<UnlistenFn> {
  const un = await listen<T>(event, (e) => {
    un();
    handler(e);
  });
  return un;
}

/** Delivers synchronously: `emit` order is delivery order (the host link relies on it). */
export function emit(event: string, payload?: unknown): Promise<void> {
  const set = handlers.get(event);
  if (set) {
    const e = { event, id: nextId++, payload } as Event<never>;
    for (const h of [...set]) {
      try {
        h(e);
      } catch (err) {
        console.error(`handler of "${event}" threw`, err);
      }
    }
  }
  return Promise.resolve();
}

export function emitTo(_target: unknown, event: string, payload?: unknown): Promise<void> {
  return emit(event, payload);
}

export const TauriEvent = {} as Record<string, string>;
