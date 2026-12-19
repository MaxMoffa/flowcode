// The React side of the space protocol (P3.4): what Flowcode's own state says to Flow (route, status, badge, visits)
// and what Flow's address and intents do to Flowcode. The protocol client itself is `spaceClient.ts` (vendored), loaded
// only inside Flow (see ./boot); everything here is a no-op while `flowClient()` is null, which is why <FlowBridge/> is
// rendered only when `useInFlow()` is true.
import { createElement, useEffect, useRef } from "react";
import { abortExpectedTab, chatLike, expectNewTab, hostStateOf, selectRemoteKey, sendToHost, useHostState, type RemoteEntry } from "../../remoteHosts/remoteHosts";
import { remoteEntries } from "../../../shared/remoteEntries";
import { serviceUrl } from "../baseUrl";
import { WEB_HOST_ID } from "../isWeb";
import { flowClient, requestNewTabDialog, useInFlow } from "./flowState";
import { useFlowAgent, type PanelControls } from "./useAgentSpace";

/** Intents of the manifest (`/new-chat`, ...): they open the dialog the hidden "+" of the strip would. */
const INTENT_ROUTES = new Set(["/new-chat", "/new-terminal", "/open-folder"]);

/** The route Flow's address shows for an entry; the same shapes `/flow/resolve` answers (P1). */
export function routeOfEntry(entry: RemoteEntry | undefined): string {
  if (!entry) return "/";
  if (entry.kind === "chat") return entry.chat.sessionId ? `/chat/${entry.chat.agent}/${entry.chat.sessionId}` : `/tab/${entry.chat.tabId}`;
  return `/tab/${entry.tab.tabId}`;
}

/** The id a visit is reported under (`ItemRef.id` of this space), `null` for what has none. */
export function visitRefOfEntry(entry: RemoteEntry | undefined): string | null {
  return entry?.kind === "chat" && entry.chat.sessionId ? `chat:${entry.chat.agent}:${entry.chat.sessionId}` : null;
}

/** What the agents are doing, for Flow's bar: "wait" when one needs the user, "sync" while any works. */
export function summarize(entries: RemoteEntry[]): { state: "ok" | "sync" | "wait"; label: string; waiting: number } {
  let busy = 0;
  let waiting = 0;
  for (const e of entries) {
    const status = e.kind === "chat" ? e.chat.status : e.tab.status;
    if (status === "waiting") waiting++;
    else if (status === "busy") busy++;
  }
  if (waiting > 0) return { state: "wait", label: waiting === 1 ? "1 agent waiting for you" : `${waiting} agents waiting for you`, waiting };
  if (busy > 0) return { state: "sync", label: busy === 1 ? "1 agent working" : `${busy} agents working`, waiting };
  return { state: "ok", label: "", waiting };
}

/** What a route of Flow's address asks of the app: pure, so the mapping is testable. */
export type RouteAction =
  | { kind: "none" }
  | { kind: "intent" }
  | { kind: "tab"; tabId: string }
  | { kind: "chat"; cli: string; session: string }
  | { kind: "folder"; hash: string };

export function parseRoute(path: string): RouteAction {
  if (INTENT_ROUTES.has(path)) return { kind: "intent" };
  const parts = path
    .split("/")
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
  if (parts[0] === "tab" && parts.length === 2) return { kind: "tab", tabId: parts[1] };
  if (parts[0] === "chat" && parts.length === 3) return { kind: "chat", cli: parts[1], session: parts[2] };
  if (parts[0] === "folder" && parts.length === 2) return { kind: "folder", hash: parts[1] };
  return { kind: "none" };
}

async function resolveItem(id: string): Promise<{ detail?: string; gone?: boolean } | null> {
  try {
    const res = await fetch(serviceUrl(`flow/resolve?ref=${encodeURIComponent(id)}`));
    return res.ok ? ((await res.json()) as { detail?: string; gone?: boolean }) : null;
  } catch {
    return null;
  }
}

const trimFolder = (path: string) => path.replace(/[\\/]+$/, "").toLowerCase();

/** Brings what a route names to the front. Resolves true when it was found (so a route that arrives before the host's
 * tabs do can be tried again). */
async function open(action: RouteAction): Promise<boolean> {
  const { tabs, chats } = hostStateOf(WEB_HOST_ID);
  const entries = remoteEntries(tabs, chats);
  if (action.kind === "tab") {
    const entry = entries.find((e) => (e.kind === "chat" ? e.chat.tabId : e.tab.tabId) === action.tabId);
    if (entry) selectRemoteKey(WEB_HOST_ID, entry.key);
    return !!entry;
  }
  if (action.kind === "chat") {
    const opened = entries.find((e) => e.kind === "chat" && e.chat.agent === action.cli && e.chat.sessionId === action.session);
    if (opened) {
      selectRemoteKey(WEB_HOST_ID, opened.key);
      return true;
    }
    // Not open: the chat of the history, resumed in the folder it was held in (`detail` is "<cli> · <folder>").
    const found = await resolveItem(`chat:${action.cli}:${action.session}`);
    const cwd = found?.detail?.split(" · ")[1];
    if (!found || found.gone || !cwd) return false;
    const token = expectNewTab(WEB_HOST_ID, chatLike(action.cli, cwd));
    void sendToHost(WEB_HOST_ID, { t: "resume", cwd, sessionId: action.session, cli: action.cli, view: "chat" }).then((ok) => {
      if (!ok) abortExpectedTab(WEB_HOST_ID, token);
    });
    return true;
  }
  if (action.kind === "folder") {
    const found = await resolveItem(`folder:${action.hash}`);
    if (!found || found.gone || !found.detail) return false;
    const folder = trimFolder(found.detail);
    const entry = entries.find((e) => trimFolder(e.kind === "chat" ? e.chat.cwd : e.tab.cwd) === folder);
    if (entry) selectRemoteKey(WEB_HOST_ID, entry.key);
    else requestNewTabDialog();
    return true;
  }
  return false;
}

/** Keeps Flow's address, bar and recents in step with the app. Rendered once, inside Flow. */
export function useFlowBridge() {
  const client = flowClient();
  const { tabs, chats, activeKey, chatsFresh } = useHostState(WEB_HOST_ID);
  const entries = remoteEntries(tabs, chats);
  const active = entries.find((e) => e.key === activeKey);
  const activeRoute = routeOfEntry(active);
  const activeRouteRef = useRef(activeRoute);
  activeRouteRef.current = activeRoute;
  /** A route from Flow not yet found (the host's tabs were not there yet): tried again on every change of them. */
  const pending = useRef<RouteAction | null>(null);

  // Flow's address -> the app.
  useEffect(() => {
    if (!client) return;
    const apply = (path: string) => {
      const action = parseRoute(path);
      if (action.kind === "none") return;
      if (action.kind === "intent") {
        requestNewTabDialog();
        // An intent is an action, not a place: the address goes back to where the user is.
        client.go(activeRouteRef.current, true);
        return;
      }
      pending.current = action;
      void open(action).then((found) => {
        if (found && pending.current === action) pending.current = null;
      });
    };
    apply(client.route);
    return client.onRoute(apply);
  }, [client]);

  useEffect(() => {
    const action = pending.current;
    if (!client || !action || !chatsFresh) return;
    void open(action).then((found) => {
      if (found && pending.current === action) pending.current = null;
    });
  }, [client, tabs, chats, chatsFresh]);

  // The app -> Flow's address (replace: switching tabs is not history), and the recents.
  const lastVisit = useRef<string | null>(null);
  useEffect(() => {
    if (!client || !active || pending.current) return;
    if (client.route !== activeRoute) client.go(activeRoute, true);
    const ref = visitRefOfEntry(active);
    if (ref && ref !== lastVisit.current) {
      lastVisit.current = ref;
      client.visit(ref, active.kind === "chat" ? active.chat.label : undefined);
    }
  }, [client, active, activeRoute]);

  // The bar's chip and the number by the space: who needs the user.
  const summary = summarize(entries);
  useEffect(() => {
    if (!client) return;
    client.status(summary.state, summary.label);
    client.badge(summary.waiting);
  }, [client, summary.state, summary.label, summary.waiting]);
}

function Bridge({ panels }: { panels?: PanelControls }): null {
  useFlowBridge();
  useFlowAgent(panels);
  return null;
}

/** Mounts `useFlowBridge` only inside Flow (a hook cannot be conditional). */
export function FlowBridge({ panels }: { panels?: PanelControls }) {
  return useInFlow() ? createElement(Bridge, { panels }) : null;
}
