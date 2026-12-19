// vendored from flow-os packages/ui/src/space-client.ts @ f695b91 — keep in sync (no changes; no imports, no framework).
// Framework-agnostic client of the space page protocol (space contract section 6): the page side of the postMessage
// conversation with Flow, `{ flow: "space", type, ... }`. Pure TS, no framework, no Svelte, no CSS: usable from
// React, Vue or plain JS. `space.ts` (Svelte SDK) is this client on the real window; tests inject a fake one.
//   to Flow:   ready, status, confirm, route, back, badge, sheet, call, external, open, title, immersive,
//              ask, shelf, view, actions, acted, visit, store, key
//   from Flow: hello {contract, features, inApp, route, theme}, theme {scheme, palette, vars}, route {path},
//              confirmed, called, act, stop, stored
// Opened on its own (not in a frame) the page still works: the route is its own hash, the theme its own.

/** Major of the page protocol this client speaks. */
export const CONTRACT = 1;

export type Scheme = "light" | "dark";
export type SpaceState = "ok" | "sync" | "no" | "bad" | "wait";
/** What an action of the page does, for the permissions of Flow's agent (lab flow-os-agent-in-spaces section 5). */
export type ActionKind = "look" | "move" | "edit" | "out" | "delete";
export interface ActionParam {
  type: "string" | "number" | "boolean";
  description?: string;
  enum?: string[];
  required?: boolean;
}
/** Flow's agent at work in the page: its name for the cursor, and the signal that stops it (Ferma). */
export interface AgentLive {
  name: string;
  signal: AbortSignal;
}
export interface SpaceAction {
  /** What it does, for the agent, in English (one or two sentences). */
  about: string;
  kind: ActionKind;
  params?: Record<string, ActionParam>;
  /** Runs it in the page, in front of the user; what it answers goes back to the agent (text or JSON). */
  run: (args: Record<string, unknown>, live: AgentLive) => Promise<unknown> | unknown;
}
export interface ConfirmOptions {
  title: string;
  text?: string;
  check?: string;
  ok?: string;
  danger?: boolean;
}
export interface ThemeMessage {
  scheme?: Scheme;
  palette?: string;
  /** CSS custom properties (section 7.3 tokens), `--name` to value. */
  vars?: Record<string, string>;
}

/** Flow -> page. */
export type FromFlow =
  | ({ type: "hello"; contract?: number; features?: string[]; inApp?: boolean; route?: string; theme?: ThemeMessage } & Record<string, unknown>)
  | ({ type: "theme" } & ThemeMessage)
  | { type: "route"; path: string }
  | { type: "confirmed"; id: number; ok: boolean; checked: boolean }
  | { type: "called"; id: number; status: number; body: unknown }
  | { type: "act"; id: number; name: string; args?: Record<string, unknown>; agent?: { name?: string } }
  | { type: "stop" }
  | { type: "stored"; id: number; ok?: boolean; value?: unknown };

/** Page -> Flow (the `flow: "space"` envelope is added on send). */
export type ToFlow =
  | { type: "ready" }
  | { type: "status"; state: SpaceState; label: string }
  | ({ type: "confirm"; id: number } & ConfirmOptions)
  | { type: "route"; path: string; replace: boolean }
  | { type: "back" }
  | { type: "badge"; count: number }
  | { type: "sheet"; open: boolean }
  | { type: "call"; id: number; path: string; method: string; body?: unknown }
  | { type: "external"; url: string }
  | { type: "open"; to: string }
  | { type: "title"; text: string | null; sub?: string }
  | { type: "immersive"; on: boolean }
  | { type: "shelf"; mode: "ask" | "full" }
  | { type: "ask"; prompt: string; context: string }
  | { type: "view"; view: Record<string, unknown> | null }
  | { type: "actions"; list: { name: string; about: string; kind: ActionKind; params: Record<string, ActionParam> }[] }
  | { type: "acted"; id: number; ok: boolean; result: string }
  | { type: "visit"; ref: string; title?: string }
  | { type: "store"; id: number; op: "get" | "set" | "delete"; key: string; value?: unknown }
  /** One of Flow's own shortcuts pressed with the focus in the page (Ctrl J / Ctrl K / Alt N). */
  | { type: "key"; key: string; code: string; ctrl: boolean; meta: boolean; alt: boolean; shift: boolean };

/** The bits of the browser the client needs; injectable for tests. */
export interface SpaceEnv {
  window: Window;
  document: Document;
  location: Location;
}

export interface SpaceClientOptions {
  env?: Partial<SpaceEnv>;
  /** Ms without a hello after which a frame is not taken for Flow's any more. Default 5000. */
  helloTimeout?: number;
}

type Msg = { flow?: string; type?: string; [k: string]: unknown };

/** Flow's own shortcuts (section 6.6), by key place: Ctrl/Cmd J, Ctrl/Cmd K (no Shift), Alt N. */
export function isFlowShortcut(e: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "code">): boolean {
  const ctrl = e.ctrlKey || e.metaKey;
  return (ctrl && !e.altKey && (e.code === "KeyJ" || (e.code === "KeyK" && !e.shiftKey))) || (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyN");
}

export function createSpaceClient(opts: SpaceClientOptions = {}) {
  const win = (opts.env?.window ?? (typeof window !== "undefined" ? window : undefined)) as Window | undefined;
  const doc = (opts.env?.document ?? (typeof document !== "undefined" ? document : undefined)) as Document | undefined;
  const loc = (opts.env?.location ?? (typeof location !== "undefined" ? location : undefined)) as Location | undefined;

  /** In Flow's frame (else opened on its own, in a tab). */
  const inFrame = !!win && win.parent !== win;
  /** The ticket's root: "/space/<id>/~<ticket>"; "" on its own. The service's paths hang under it. */
  const ROOT = loc ? (/^(\/space\/[A-Za-z0-9_-]{1,64}\/~[A-Za-z0-9_-]{43})(?:\/|$)/.exec(loc.pathname)?.[1] ?? "") : "";
  const serviceUrl = (path: string) => `${ROOT}${path.startsWith("/") ? path : `/${path}`}`;

  const post = (msg: Record<string, unknown>) => {
    if (inFrame) win!.parent.postMessage({ flow: "space", ...msg }, "*");
  };

  const actions = new Map<string, SpaceAction>();
  let actionsTimer: ReturnType<typeof setTimeout> | undefined;
  /** The agents at work now: Ferma aborts them. */
  const working = new Set<AbortController>();
  const agentListeners = new Set<(name: string | null) => void>();
  const tellAgent = (name: string | null) => {
    for (const f of agentListeners) f(name);
  };
  function sendActions() {
    clearTimeout(actionsTimer);
    actionsTimer = setTimeout(() => post({ type: "actions", list: [...actions].map(([name, a]) => ({ name, about: a.about, kind: a.kind, params: a.params ?? {} })) }));
  }
  /** What the page said it shows, read again by the agent's "look". */
  let lastView: Record<string, unknown> | null = null;
  async function runAction(m: Msg) {
    const id = m.id;
    if (m.name === "look") return post({ type: "acted", id, ok: true, result: JSON.stringify(lastView ?? { shows: "nothing in particular" }) });
    const a = typeof m.name === "string" ? actions.get(m.name) : undefined;
    if (!a) return post({ type: "acted", id, ok: false, result: "This page cannot do that now." });
    const stop = new AbortController();
    working.add(stop);
    const agent = m.agent && typeof m.agent === "object" ? (m.agent as Record<string, unknown>) : {};
    const name = typeof agent.name === "string" ? agent.name.slice(0, 40) : "Flow";
    tellAgent(name);
    try {
      const result = await a.run(m.args && typeof m.args === "object" ? (m.args as Record<string, unknown>) : {}, { name, signal: stop.signal });
      post({ type: "acted", id, ok: !stop.signal.aborted, result: stop.signal.aborted ? "Stopped by the user." : typeof result === "string" ? result : JSON.stringify(result ?? "Done.") });
    } catch (e) {
      post({ type: "acted", id, ok: false, result: (e as Error).message || "It did not work." });
    } finally {
      working.delete(stop);
      if (!working.size) tellAgent(null);
    }
  }

  let inAppNow = false;
  let contractNow: number | null = null;
  let featuresNow: string[] = [];
  // Inside Flow (section 6.6): a frame is taken for Flow from the first frame, so the page never shows then hides its
  // own search and New; no hello within 5 s and it is not Flow after all (an old Flow, a foreign frame): they come back.
  let inFlowNow = inFrame;
  const flowListeners = new Set<(on: boolean) => void>();
  let flowTimer: ReturnType<typeof setTimeout> | undefined;
  function setInFlow(on: boolean) {
    if (on === inFlowNow) return;
    inFlowNow = on;
    for (const f of flowListeners) f(on);
  }
  let routeNow = inFrame ? "/" : loc?.hash.replace(/^#/, "") || "/";
  const routeListeners = new Set<(path: string) => void>();
  const themeListeners = new Set<(t: ThemeMessage) => void>();
  const pending = new Map<number, (v: unknown) => void>();
  let next = 1;
  let sheets = 0;
  let helloSeen!: () => void;
  const hello = new Promise<void>((ok) => (helloSeen = ok));

  function applyTheme(m: Msg) {
    if (!doc) return;
    const root = doc.documentElement;
    if (m.scheme === "light" || m.scheme === "dark") root.dataset.theme = m.scheme;
    if (typeof m.palette === "string" && m.palette) root.dataset.palette = m.palette;
    else delete root.dataset.palette;
    if (m.vars && typeof m.vars === "object") for (const [k, v] of Object.entries(m.vars as Record<string, unknown>)) if (k.startsWith("--") && typeof v === "string") root.style.setProperty(k, v);
    const t: ThemeMessage = {};
    if (m.scheme === "light" || m.scheme === "dark") t.scheme = m.scheme;
    if (typeof m.palette === "string") t.palette = m.palette;
    if (m.vars && typeof m.vars === "object") t.vars = m.vars as Record<string, string>;
    for (const f of themeListeners) f(t);
  }

  function setRoute(path: string) {
    const p = path.startsWith("/") ? path : `/${path}`;
    if (p === routeNow) return;
    routeNow = p;
    for (const f of routeListeners) f(p);
  }

  function ask<T>(msg: Record<string, unknown>, timeout = 0): Promise<T | undefined> {
    const id = next++;
    return new Promise<T | undefined>((ok) => {
      pending.set(id, ok as (v: unknown) => void);
      if (timeout)
        setTimeout(() => {
          if (pending.delete(id)) ok(undefined);
        }, timeout);
      post({ ...msg, id });
    });
  }

  if (win) {
    if (inFrame) {
      flowTimer = setTimeout(() => setInFlow(false), opts.helloTimeout ?? 5000);
      // Flow's own keys (space contract section 6.6) work with the focus in the page too: Ctrl J the agent's chat,
      // Ctrl K Flow's search, Alt N the space's New. Only inside Flow; capture phase so the page cannot swallow them.
      win.addEventListener(
        "keydown",
        (ev) => {
          const e = ev as KeyboardEvent;
          if (!inFlowNow || e.defaultPrevented || !isFlowShortcut(e)) return;
          e.preventDefault();
          post({ type: "key", key: e.key, code: e.code, ctrl: e.ctrlKey, meta: e.metaKey, alt: e.altKey, shift: e.shiftKey });
        },
        true,
      );
      win.addEventListener("message", (ev) => {
        const e = ev as MessageEvent;
        if (e.source !== win.parent) return;
        const m = e.data as Msg | null;
        if (!m || m.flow !== "space") return;
        if (m.type === "hello") {
          inAppNow = m.inApp === true;
          if (typeof m.contract === "number") contractNow = m.contract;
          if (Array.isArray(m.features)) featuresNow = m.features.filter((f): f is string => typeof f === "string");
          clearTimeout(flowTimer);
          setInFlow(true);
          if (m.theme && typeof m.theme === "object") applyTheme(m.theme as Msg);
          if (typeof m.route === "string") setRoute(m.route);
          helloSeen();
        }
        if (m.type === "theme") applyTheme(m);
        if (m.type === "act" && typeof m.id === "number") void runAction(m);
        if (m.type === "stop") for (const w of working) w.abort();
        if (m.type === "route" && typeof m.path === "string") setRoute(m.path);
        if ((m.type === "confirmed" || m.type === "called" || m.type === "stored") && typeof m.id === "number") {
          pending.get(m.id)?.(m);
          pending.delete(m.id);
        }
      });
      // In the Android app a link out of the page goes to the phone's browser through Flow (as Flow's own do).
      win.addEventListener(
        "click",
        (ev) => {
          if (!inAppNow || ev.defaultPrevented) return;
          const a = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
          if (!(a instanceof HTMLAnchorElement) || !/^https?:$/.test(a.protocol) || a.origin === loc?.origin) return;
          ev.preventDefault();
          post({ type: "external", url: a.href });
        },
        true,
      );
    } else {
      win.addEventListener("hashchange", () => setRoute(loc!.hash.replace(/^#/, "") || "/"));
      helloSeen();
    }
  }

  const client = {
    inFrame,
    serviceUrl,
    /** Tell Flow the page is up: it answers with hello (contract, features, route, theme). */
    ready(): Promise<void> {
      post({ type: "ready" });
      return hello;
    },
    /** In the Android app: no tabs, links go out through Flow. */
    get inApp() {
      return inAppNow;
    },
    /** Contract major Flow declared in its hello; null before it (or outside Flow). */
    get contract() {
      return contractNow;
    },
    /** Features Flow declared in its hello. */
    get features(): readonly string[] {
      return featuresNow;
    },
    /**
     * Shown inside Flow (section 6.6): true once Flow's hello arrived in the frame (taken as true in a frame until
     * then), false opened on its own. The page hides its own search bar, New button and name+logo when true.
     */
    get inFlow() {
      return inFlowNow;
    },
    /** inFlow changed (a frame that turned out not to be Flow's); the function returned stops listening. */
    onFlow(f: (on: boolean) => void): () => void {
      flowListeners.add(f);
      return () => flowListeners.delete(f);
    },
    /** Theme applied to the document (hello and theme messages); the function returned stops listening. */
    onTheme(f: (t: ThemeMessage) => void): () => void {
      themeListeners.add(f);
      return () => themeListeners.delete(f);
    },
    /** Where the page is: "/" or "/123"; Flow's address follows it, its back button too. */
    get route() {
      return routeNow;
    },
    onRoute(f: (path: string) => void): () => void {
      routeListeners.add(f);
      return () => routeListeners.delete(f);
    },
    /** Moves the page; a new entry in Flow's history unless `replace`. */
    go(path: string, replace = false) {
      const p = path.startsWith("/") ? path : `/${path}`;
      if (inFrame) post({ type: "route", path: p, replace });
      else if (replace) win!.history.replaceState(null, "", `#${p}`);
      else loc!.hash = p;
      setRoute(p);
    },
    /** Back in Flow's history (or to "/" when there is nothing before). */
    back() {
      if (inFrame) post({ type: "back" });
      else if (win!.history.length > 1) win!.history.back();
      else client.go("/", true);
    },
    /** The state in Flow's bar: a chip on a computer, a line under the name on the phone. */
    status(state: SpaceState, label: string) {
      post({ type: "status", state, label });
    },
    /** The number by the space in Flow's side menu (Mail's unread); 0 hides it. */
    badge(count: number) {
      post({ type: "badge", count: Math.max(0, Math.round(count)) });
    },
    /** Flow's own dialog, over everything. */
    async confirm(o: ConfirmOptions): Promise<{ ok: boolean; checked: boolean }> {
      if (!inFrame) return { ok: win!.confirm([o.title, o.text].filter(Boolean).join("\n\n")), checked: true };
      return (await ask<{ ok: boolean; checked: boolean }>({ type: "confirm", ...o }))!;
    },
    /**
     * A call to Flow's home for what the space may not reach itself (another service: Google's sign-in, the
     * agent's help). Flow lets through only the paths it allows this space.
     */
    async call<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ ok: boolean; status: number; body: T }> {
      if (!inFrame) return { ok: false, status: 501, body: { error: "Aprilo in Flow" } as T };
      const m = (await ask<{ status: number; body: T }>({ type: "call", path, method: init.method ?? "GET", ...(init.body !== undefined && { body: init.body }) }))!;
      return { ok: m.status >= 200 && m.status < 300, status: m.status, body: m.body };
    },
    /** A page outside: a tab of the browser, or the phone's browser in the app. */
    external(url: string) {
      if (inFrame) post({ type: "external", url });
      else win!.open(url, "_blank", "noopener");
    },
    /**
     * A sheet of the page opens (true) or closes (false): on the phone Flow steps its shelf aside while one is open, so
     * the sheet covers the whole screen as Flow's own do. Counted: sheets over sheets close one by one.
     */
    sheet(open: boolean) {
      const before = sheets > 0;
      sheets = Math.max(0, sheets + (open ? 1 : -1));
      if (before !== sheets > 0) post({ type: "sheet", open: sheets > 0 });
    },
    /** One of Flow's pages ("agents-tools"). */
    open(to: string) {
      post({ type: "open", to });
    },
    /** Flow's bar says this instead of the space's name (80 chars each), back going to the page's "/"; null: the name. */
    title(text: string | null, sub?: string) {
      post(text === null ? { type: "title", text: null } : { type: "title", text, ...(sub && { sub }) });
    },
    /** On the phone, Flow's Ask bar and tabs step aside (a chat open, its composer at the bottom). */
    immersive(on: boolean) {
      post({ type: "immersive", on });
    },
    /** On the phone: Flow's shelf under the page shows only its Ask bar ("ask", a mail being written) or all of it. */
    shelf(mode: "ask" | "full") {
      post({ type: "shelf", mode });
    },
    /**
     * What the page shows now, for Flow's agent (the mail open, the draft being written): short, plain data. Sent
     * again whenever it changes; null when there is nothing to say. `title` (a few words) is shown on Flow's chip
     * over the agent's composer.
     */
    view(v: Record<string, unknown> | null) {
      lastView = v === null ? null : (JSON.parse(JSON.stringify(v)) as Record<string, unknown>);
      post({ type: "view", view: lastView });
    },
    /** Something Flow's agent may do in the page while it is open; the function returned takes it back. */
    action(name: string, a: SpaceAction): () => void {
      actions.set(name, a);
      sendActions();
      return () => {
        if (actions.get(name) === a) actions.delete(name);
        sendActions();
      };
    },
    /** Flow's agent starts (its name) or stops (null) working in the page. */
    onAgent(f: (name: string | null) => void): () => void {
      agentListeners.add(f);
      return () => agentListeners.delete(f);
    },
    /** A new chat with Flow's agent: the prompt (500), the context quoted under it (8000), labelled with the space. */
    askFlow(prompt: string, context = "") {
      post({ type: "ask", prompt, context });
    },
    /** Tells Flow the user opened something (section 8.7, Recents / Jump back in): a ref the home can resolve. */
    visit(ref: string, title?: string) {
      post({ type: "visit", ref, ...(title && { title }) });
    },
    /** Device-local state kept by the home per device (section 6.1), not localStorage. Resolves undefined / false if Flow does not answer in 3 s. */
    store: {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        if (!inFrame) return undefined;
        const m = await ask<{ value?: T }>({ type: "store", op: "get", key }, 3000);
        return m?.value;
      },
      async set(key: string, value: unknown): Promise<boolean> {
        if (!inFrame) return false;
        return (await ask<{ ok?: boolean }>({ type: "store", op: "set", key, value }, 3000))?.ok === true;
      },
      async delete(key: string): Promise<boolean> {
        if (!inFrame) return false;
        return (await ask<{ ok?: boolean }>({ type: "store", op: "delete", key }, 3000))?.ok === true;
      },
    },
  };
  return client;
}

export type SpaceClient = ReturnType<typeof createSpaceClient>;
