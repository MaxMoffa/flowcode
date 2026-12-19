// A read of Flow's `space.store` that says whether Flow answered. The vendored client's `store.get` resolves
// undefined both for a key that holds nothing and for a timeout, which must not be confused: writing through after
// a timeout would replace what Flow keeps with an empty map. This talks the same `store`/`stored` messages itself,
// with ids far above the client's own counter so the two never meet.

export type Tagged = { ok: true; value: unknown } | { ok: false };

let nextId = 1_000_000_000;

export function tryStoreGet(key: string, timeoutMs = 3000, win: Window = window): Promise<Tagged> {
  const id = nextId++;
  return new Promise<Tagged>((done) => {
    const finish = (r: Tagged) => {
      clearTimeout(timer);
      win.removeEventListener("message", onMessage);
      done(r);
    };
    const onMessage = (ev: Event) => {
      const e = ev as MessageEvent;
      if (e.source !== win.parent) return;
      const m = e.data as { flow?: string; type?: string; id?: number; ok?: boolean; value?: unknown } | null;
      if (!m || m.flow !== "space" || m.type !== "stored" || m.id !== id) return;
      finish(m.ok === false ? { ok: false } : { ok: true, value: m.value });
    };
    const timer = setTimeout(() => finish({ ok: false }), timeoutMs);
    win.addEventListener("message", onMessage);
    win.parent.postMessage({ flow: "space", type: "store", id, op: "get", key }, "*");
  });
}
