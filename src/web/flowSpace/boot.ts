// Flowcode as a space of Flow (docs/design/flowos-space-plan.md, P3): everything that only exists inside Flow's
// frame. Imported dynamically by `../boot` and only when the page looks like a frame (parent window, or the proxy's
// ticketed path), so the desktop build and a plain browser tab never load it. It resolves to false, having changed
// nothing, when Flow does not answer: the page then starts as a standalone one.
import { setPublicBase, serviceUrl } from "../baseUrl";
import { enableSpacePersist, installSpaceStorage } from "../../lib/storage";
import { createSpaceClient, type ThemeMessage } from "./spaceClient";
import { enterFlow, setFlowScheme } from "./flowState";
import { tryStoreGet, type Tagged } from "./storeGet";

/** How long Flow has to answer our `ready` with its `hello` before this is taken for a standalone page. */
const HELLO_MS = 2500;
/** How long the host's manifest (for `publicUrl`) may take: the page starts without it. */
const MANIFEST_MS = 1500;
/** The one key of `space.store` holding every `flowcode.*` UI value (see lib/storage.ts). */
export const STORE_KEY = "flowcode.ui";
const SAVE_DELAY_MS = 400;
/** When the one retry of a store read that got no answer is made. */
const STORE_RETRY_MS = 5000;

/** Fills the storage from Flow's store, never writing back unless Flow positively answered: an answer with no value
 * is an empty store (writing is right); no answer keeps the session in memory only and tries once more later, merging
 * what Flow holds under the keys the user has not touched meanwhile. */
export async function hydrateStorage(get: () => Promise<Tagged>, persist: (all: Record<string, string>) => void, retryMs = STORE_RETRY_MS): Promise<void> {
  const first = await get();
  installSpaceStorage(first.ok ? cleanStored(first.value) : {}, first.ok ? persist : null);
  if (first.ok) return;
  setTimeout(() => {
    void get().then((late) => {
      if (late.ok) enableSpacePersist(cleanStored(late.value), persist);
    });
  }, retryMs);
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/** Whatever of what Flow kept looks like our map (strings to strings); the rest is dropped. */
export function cleanStored(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Flow's tokens are on :root (the client wrote them): follow its light/dark and switch the alias layer on. */
function syncTheme(scheme?: ThemeMessage["scheme"]) {
  const root = document.documentElement;
  const s = scheme ?? (root.dataset.theme === "light" || root.dataset.theme === "dark" ? root.dataset.theme : undefined);
  if (s) setFlowScheme(s);
  if (root.style.getPropertyValue("--ink") && root.style.getPropertyValue("--sheet")) root.dataset.flowTheme = "";
}

async function publicUrl(): Promise<string | null> {
  try {
    const res = await Promise.race([fetch(serviceUrl("flow/manifest")), sleep(MANIFEST_MS).then(() => null)]);
    if (!res || !res.ok) return null;
    const manifest = (await res.json()) as { publicUrl?: unknown };
    return typeof manifest.publicUrl === "string" ? manifest.publicUrl : null;
  } catch {
    return null;
  }
}

export async function bootFlow(): Promise<boolean> {
  const client = createSpaceClient({ helloTimeout: HELLO_MS });
  let helloed = false;
  // `ready` is sent now, not after the first render: Flow answers it with `hello`, which carries the theme (no flash)
  // and opens `space.store`, both needed before anything renders. Flow shows its ghosts meanwhile.
  const hello = client.ready();
  void hello.then(() => (helloed = true));
  await Promise.race([hello, sleep(HELLO_MS + 200)]);
  if (!helloed || !client.inFlow) return false;

  enterFlow(client);
  syncTheme();
  client.onTheme((t) => syncTheme(t.scheme));
  await import("../../themes/flowAlias.css");

  const publicP = publicUrl();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest: Record<string, string> | null = null;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (latest) void client.store.set(STORE_KEY, latest);
    latest = null;
  };
  await hydrateStorage(
    () => tryStoreGet(STORE_KEY),
    (all) => {
      latest = all;
      timer ??= setTimeout(flush, SAVE_DELAY_MS);
    },
  );
  setPublicBase(await publicP);
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush());

  // A link to another site cannot open from the sandboxed frame: Flow opens it.
  window.addEventListener(
    "click",
    (ev) => {
      if (ev.defaultPrevented || ev.button !== 0) return;
      const a = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
      if (!(a instanceof HTMLAnchorElement) || !/^https?:$/.test(a.protocol) || a.origin === location.origin) return;
      ev.preventDefault();
      client.external(a.href);
    },
    true,
  );
  return true;
}
