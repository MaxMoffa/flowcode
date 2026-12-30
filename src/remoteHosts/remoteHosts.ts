// The other PCs this desktop is paired with (it is their "phone"): their live
// status, their tabs and chats, and the message bus the open views stream
// through. The connections live in the Rust backend (remote_host_* commands);
// this is the window's mirror of them, shared by the header selector, the
// remote tab strip and the views. One store per window.
import type { Route } from "../../shared/route";
import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ChatInfo, ClientMsg, MirroredSettings, ProfileAccounts, ProfileCli, ProfileEntryWire, ProfileInfo, RemoteUser, ServerMsg, Tab } from "../../shared/remote-types";
import { remoteEntries, type RemoteEntry } from "../../shared/remoteEntries";
import { stepItems, tabMoveOp, windowEntries, type MoveOp } from "./remoteReorder";
import { isAgentBusy, isAgentExited } from "../chat/chatModel";
import { cliName } from "../agents/cliInfo";
import { t } from "../i18n";
import { isWeb, WEB_HOST_ID } from "../web/isWeb";
import type { RemoteLaunch } from "./remoteNewTabSource";

type HostStatus = "offline" | "connecting" | "online";

export interface HostInfo {
  id: string;
  hostName: string;
  deviceName: string;
  status: HostStatus;
  error?: string;
  /** The path the link is on, only while online. */
  route?: Route;
  caps: string[];
  appVersion?: string;
  /** Who this app is signed in as on a host with accounts (`ready.user`); absent on a host without. */
  user?: RemoteUser;
  /** Counts the links to this PC that became usable: a new number means every stream opened over the old one is gone. */
  link: number;
}

/** The id the call bubbles (src/calls) know a tab of another PC by: `entryKey` is `pty:<id>` or `chat:<id>`. */
export const remoteCallTabId = (hostId: string, entryKey: string) => `remote:${hostId}:${entryKey}`;

/** The PC and entry key a call tab id names, or null for a tab of this PC. */
export function parseRemoteCallTab(tabId: string): { hostId: string; key: string } | null {
  const m = /^remote:([^:]+):((?:pty|chat):.+)$/.exec(tabId);
  return m ? { hostId: m[1], key: m[2] } : null;
}

/** `"local"` = this PC; otherwise a host id. */
type ActiveHost = string;
export const LOCAL_HOST = "local";

interface HostState {
  tabs: Tab[];
  chats: ChatInfo[];
  settings: MirroredSettings | null;
  /** The host's account profiles and the default profile's accounts (what it last sent; needs the "profiles" cap). */
  profiles: ProfileInfo[];
  defaultAccounts: ProfileAccounts | null;
  /** The default profile's accounts in order (cap "profileAccounts"); null when the PC doesn't say. */
  defaultEntries: ProfileEntryWire[] | null;
  /** Which agents the default profile is signed in to (null: the host sent none). */
  defaultLoggedIn: Partial<Record<ProfileCli, boolean>> | null;
  /** `pty:<ptyId>` or `chat:<chatId>` of the tab in front. */
  activeKey: string | null;
  /** The `chats` list is from the current link (a new link waits for its first one, or a short while): a chat missing from a stale list must not be reopened. */
  chatsFresh: boolean;
  /** A placeholder tab shown while a "new tab" request is in flight; `activeKey` is `GHOST_PREFIX + n` while it is in front. */
  pendingTab: PendingTab | null;
  /** The "Nuova scheda" tab of a host with accounts (the project launcher); `activeKey` is its key while it is in front. */
  launcherTab: LauncherTab | null;
}

export interface LauncherTab {
  key: string;
  /** The tab in front before it opened, restored when it closes. */
  prevKey: string | null;
}

/** Key prefix of the launcher tab. */
export const LAUNCHER_PREFIX = "launcher:";

/** Whether a host gets the folder-first new tab (the project launcher): the web build's one host, or a host that reports accounts. */
export function hostHasFolderFirst(hostId: string): boolean {
  return !!snap.hosts[hostId]?.caps.includes("users") || (isWeb && hostId === WEB_HOST_ID);
}

export interface PendingTab {
  key: string;
  kind: "chat" | "pty";
  agent?: string;
  cwd?: string;
  /** The tab that was in front before the ghost, restored when the wait ends without a new tab. */
  prevKey: string | null;
  /** The ghost takes the place of a chat whose tab gets a new conversation, instead of a place of its own. */
  standIn?: StandIn;
  /** When the request left, for the time shown while waiting. */
  startedAt: number;
  /** What was asked, to try again; only on requests made by `startOnHost`, whose ghost never vanishes by itself. */
  launch?: RemoteLaunch;
  /** The host is fetching the agent's chat component. */
  step?: "download";
  /** No tab came: what went wrong. `timeout` = the host never answered, and the tab may still appear. */
  failure?: { auth: boolean; message: string; timeout: boolean };
  /** The launcher tab the ghost replaced, given back if the wait is dismissed. */
  fromLauncher?: LauncherTab;
}

/** What `startOnHost` tells `expectNewTab`: `requestId` only for a host that answers it (cap "tabOpen"). */
export interface TabRequest {
  launch: RemoteLaunch;
  requestId?: string;
}

interface StandIn {
  /** The entry it hides, and where that was in the strip (it may leave the list before the new one comes). */
  replaces: string;
  at: number;
  /** What the strip shows there meanwhile. */
  entry: RemoteEntry;
}

/** The strip's entries, a pending conversation shown in place of the chat it takes the tab of. */
export function shownEntries(entries: RemoteEntry[], pending: PendingTab | null): RemoteEntry[] {
  const s = pending?.standIn;
  if (!s) return entries;
  const rest = entries.filter((e) => e.key !== s.replaces);
  return [...rest.slice(0, s.at), s.entry, ...rest.slice(s.at)];
}

/** Key prefix of the ghost tab. */
export const GHOST_PREFIX = "pending:";

interface Snapshot {
  hosts: Record<string, HostInfo>;
  list: HostInfo[];
  state: Record<string, HostState>;
  activeHost: ActiveHost;
}

/** The tab on screen as the panels and the Browser know it: this PC's, or the one of the PC in front. */
export const screenTabId = (host: ActiveHost, localTabId: string, remoteKey: string | null) => (host === LOCAL_HOST ? localTabId : remoteCallTabId(host, remoteKey ?? "none"));

/** Whether the tab now on screen goes on from `previous` rather than being another one: a conversation starting in a chat's
 * own tab, and the real tab that takes a ghost's place. */
export function continuesTab(state: Pick<HostState, "activeKey" | "pendingTab">, previous: string): boolean {
  const { activeKey, pendingTab } = state;
  if (pendingTab && activeKey === pendingTab.key) return !!pendingTab.standIn && previous.endsWith(`:${pendingTab.standIn.replaces}`);
  return !pendingTab && !!activeKey && previous.startsWith("remote:") && previous.includes(`:${GHOST_PREFIX}`);
}

const EMPTY_STATE: HostState = { tabs: [], chats: [], settings: null, profiles: [], defaultAccounts: null, defaultEntries: null, defaultLoggedIn: null, activeKey: null, chatsFresh: true, pendingTab: null, launcherTab: null };

/** How long after "new terminal"/"new chat" the first tab to appear is taken as the new one. */
const NEW_TAB_WAIT_MS = 10_000;
/** The same for a conversation started in a chat's own tab: that tab is away from the list until the new agent is up. */
const IN_PLACE_WAIT_MS = 45_000;
/** A host with "tabOpen" always answers: this only covers one that never does (a first download can take minutes). */
const ANSWERED_WAIT_MS = 10 * 60_000;
/** An older host: its chat may still take a while to appear. */
const OLD_HOST_CHAT_WAIT_MS = 45_000;

export { remoteEntries, type RemoteEntry };

/** How long a chat that left the list stays in front: a `/clear` that renews the session briefly drops it (and it comes back). */
const VANISH_GRACE_MS = 3000;

/** Keeps the tab in front while it exists. When it goes, its neighbour in `previous` takes its place (the next one, else
 * the one before) - like closing a local tab - rather than jumping to the first; with no history, the first one left.
 * `grace`: the tab in front just left and may come back, so it stays in front for now. */
export function pickActiveKey(current: string | null, keys: string[], previous: string[] = [], grace = false): string | null {
  if (current && keys.includes(current)) return current;
  if (current && grace) return current;
  const at = current ? previous.indexOf(current) : -1;
  if (at >= 0) {
    const live = new Set(keys);
    const next = previous.slice(at + 1).find((k) => live.has(k)) ?? previous.slice(0, at).reverse().find((k) => live.has(k));
    if (next) return next;
  }
  return keys[0] ?? null;
}

/** Chats left in the background that stay mounted (and streaming). The other PC follows at most 16 chats per link
 * (`MAX_CHAT_SUBS`), shared by every window: past it a chat would never load. Older ones remount (and replay) when shown again. */
const KEPT_CHATS = 6;

/** Visited keys, most recent last; at most `KEPT_CHATS` chats besides the one in front. Terminals stop streaming out of sight, so they all stay. */
export function rememberVisit(prev: readonly string[], key: string): string[] {
  const next = [...prev.filter((k) => k !== key), key];
  let chats = next.filter((k) => k.startsWith("chat:")).length - (key.startsWith("chat:") ? 1 : 0);
  return next.filter((k) => {
    if (k === key || !k.startsWith("chat:") || chats <= KEPT_CHATS) return true;
    chats--;
    return false;
  });
}

/** `visited` plus the chats whose agent is at work or waiting for the user: a chat out of sight raises its requests, calls
 * and pages only while mounted. One that waits always gets in (an older chat makes room); one at work only where there is
 * room, as the first to go. They stay once mounted. The same array when nothing changes. */
export function rememberWorking(visited: readonly string[], chats: ChatInfo[], activeKey: string | null): readonly string[] {
  const live = new Set(chats.map((c) => `chat:${c.chatId}`));
  const kept = visited.filter((k) => !k.startsWith("chat:") || live.has(k));
  const missing = (status: ChatInfo["status"]) => chats.filter((c) => c.status === status).map((c) => `chat:${c.chatId}`).filter((k) => k !== activeKey && !kept.includes(k));
  const waiting = missing("waiting");
  const background = () => kept.filter((k) => k.startsWith("chat:") && k !== activeKey);
  const asks = new Set(chats.filter((c) => c.status === "waiting").map((c) => `chat:${c.chatId}`));
  for (const key of waiting) {
    if (background().length >= KEPT_CHATS) {
      const out = background().find((k) => !asks.has(k));
      if (!out) break; // all of them wait for an answer already
      kept.splice(kept.indexOf(out), 1);
    }
    // The last one is the tab in front.
    kept.splice(Math.max(0, kept.length - 1), 0, key);
  }
  const busy = missing("busy").slice(0, Math.max(0, KEPT_CHATS - background().length));
  return waiting.length + busy.length === 0 ? visited : [...busy, ...kept];
}

/** The first key that wasn't there before (the tab a "new" button just made). */
export function firstNewKey(before: ReadonlySet<string>, keys: string[]): string | null {
  return keys.find((k) => !before.has(k)) ?? null;
}

/** The first entry that wasn't there before and, when the request said what it expects, looks like it: another tab opened by someone else meanwhile must not take the front. */
export function firstNewEntry(before: ReadonlySet<string>, entries: RemoteEntry[], match?: (entry: RemoteEntry) => boolean): string | null {
  return entries.find((e) => !before.has(e.key) && (!match || match(e)))?.key ?? null;
}

let snap: Snapshot = { hosts: {}, list: [], state: {}, activeHost: LOCAL_HOST };
const subs = new Set<() => void>();
const bus = new Map<string, Set<(msgs: ServerMsg[]) => void>>();
/** The chat in front that just left a host's list: kept in front until `VANISH_GRACE_MS` passes. */
const vanished = new Map<string, { key: string; at: number; previous: string[]; timer: ReturnType<typeof setTimeout> }>();
/** Tabs this window asked to close (host id and key, when): they leave without the grace. */
const closing = new Map<string, number>();
const closingKey = (hostId: string, key: string) => `${hostId}\u0000${key}`;
/** Keys before a "new" request, per host, until the new tab shows up (or the wait ends). */
const pendingNew = new Map<string, { before: Set<string>; until: number; match?: EntryMatch; owner?: string; ghost?: string; token?: number; timer?: ReturnType<typeof setTimeout>; request?: TabRequest }>();
let ghostSeq = 0;
let launcherSeq = 0;

/** A predicate on entries that may also say what the request will open, so a ghost tab can stand in for it. */
export type EntryMatch = ((e: RemoteEntry) => boolean) & { ghost?: { kind: "chat" | "pty"; agent?: string; cwd?: string } };

function commit(next: Snapshot) {
  snap = next;
  subs.forEach((fn) => fn());
}

function setHosts(fetched: HostInfo[]) {
  // The list says which PCs are paired; what a known one is doing comes from its `state` events, which may be newer
  // than this reply (`remote_hosts` reads hosts.json first, slowly): an old status must not overwrite a fresh one.
  const list = fetched.map((h) => snap.hosts[h.id] ?? h);
  const hosts = Object.fromEntries(list.map((h) => [h.id, h]));
  // The web build's one host is never "forgotten": a list that lacks it (before its first status) must not drop the page back to this "PC".
  const activeHost = snap.activeHost !== LOCAL_HOST && !hosts[snap.activeHost] && !isWeb ? LOCAL_HOST : snap.activeHost;
  const state = Object.fromEntries(Object.entries(snap.state).filter(([id]) => hosts[id]));
  // Nothing more will come for an unpaired PC: drop its pending "new tab" wait. Its listeners go only on an explicit forget (`forgetHost`): a list that is momentarily short must not make the open views deaf.
  for (const id of [...pendingNew.keys()]) {
    if (hosts[id]) continue;
    dropGhost(id);
    clearPending(id);
  }
  for (const id of [...vanished.keys()]) if (!hosts[id]) clearVanished(id);
  commit({ ...snap, hosts, list, state, activeHost });
}

/** Adds a PC the backend just returned (a pairing) without waiting for the list refresh, so switching to it finds it. */
export function adoptHost(h: HostInfo) {
  if (snap.hosts[h.id]) return;
  commit({ ...snap, hosts: { ...snap.hosts, [h.id]: h }, list: [...snap.list, h] });
}

function clearVanished(hostId: string) {
  const v = vanished.get(hostId);
  if (!v) return;
  clearTimeout(v.timer);
  vanished.delete(hostId);
}

/** The grace of a chat that left the list ended: if it is still gone and still in front, a neighbour takes its place. */
function settleVanished(hostId: string) {
  const v = vanished.get(hostId);
  if (!v) return;
  vanished.delete(hostId);
  patchState(hostId, (s) => {
    if (s.activeKey !== v.key) return s;
    const keys = remoteEntries(s.tabs, s.chats).map((e) => e.key);
    return keys.includes(v.key) ? s : { ...s, activeKey: pickActiveKey(v.key, keys, v.previous) };
  });
}

/** The tab in front after a tabs/chats change: a chat that leaves the list keeps its place for a moment. */
function chooseActive(hostId: string, current: string | null, keys: string[], previous: string[]): string | null {
  if (current === null || keys.includes(current)) {
    clearVanished(hostId);
    return pickActiveKey(current, keys, previous);
  }
  const closedHere = Date.now() - (closing.get(closingKey(hostId, current)) ?? 0) < 5000;
  if (closedHere) closing.delete(closingKey(hostId, current));
  if (closedHere || !current.startsWith("chat:")) {
    clearVanished(hostId);
    return pickActiveKey(current, keys, previous);
  }
  let v = vanished.get(hostId);
  if (!v || v.key !== current) {
    clearVanished(hostId);
    v = { key: current, at: Date.now(), previous, timer: setTimeout(() => settleVanished(hostId), VANISH_GRACE_MS) };
    vanished.set(hostId, v);
  }
  if (Date.now() - v.at < VANISH_GRACE_MS) return pickActiveKey(current, keys, previous, true);
  clearVanished(hostId);
  return pickActiveKey(current, keys, v.previous);
}

function patchState(hostId: string, fn: (s: HostState) => HostState) {
  const prev = snap.state[hostId] ?? EMPTY_STATE;
  const next = fn(prev);
  if (next !== prev) commit({ ...snap, state: { ...snap.state, [hostId]: next } });
}

/** Chats asked to go on with another agent or account (`chathandoff`), by host and chat id: the agent coming, and until when it is waited for. */
const handedOver = new Map<string, { agent: string; until: number }>();
const HANDOFF_WAIT_MS = 5 * 60_000;

/** The PC was asked to hand `chatId` over to `agent`: when that chat leaves the list, its tab waits for the new one instead of closing. */
export function followHandoff(hostId: string, chatId: string, agent: string) {
  handedOver.set(closingKey(hostId, chatId), { agent, until: Date.now() + HANDOFF_WAIT_MS });
}

/** The handoff didn't happen after all. */
export const forgetHandoff = (hostId: string, chatId: string) => void handedOver.delete(closingKey(hostId, chatId));

/** The chat in front was handed over and is gone from `chats`: its tab shows the wait for the one that takes its place. */
function awaitHandedOver(hostId: string, chats: ChatInfo[]) {
  const s = snap.state[hostId];
  const old = s?.chats.find((c) => s.activeKey === `chat:${c.chatId}`);
  if (!old || chats.some((c) => c.chatId === old.chatId)) return;
  const h = handedOver.get(closingKey(hostId, old.chatId));
  if (!h) return;
  forgetHandoff(hostId, old.chatId);
  if (Date.now() > h.until || closing.has(closingKey(hostId, `chat:${old.chatId}`))) return;
  expectNewTab(hostId, chatLike(h.agent, old.cwd, old.chatId), undefined, old.chatId);
}

/** Folds the messages that describe a host (tabs, chats, settings) into the store. */
export function applyMessages(hostId: string, msgs: ServerMsg[], cached = false) {
  for (const m of msgs) {
    if (m.t === "tabopen") {
      applyTabOpen(hostId, m);
      continue;
    }
    if (m.t === "profiles") {
      patchState(hostId, (s) => ({ ...s, profiles: m.profiles, defaultAccounts: m.defaultLoggedIn?.accounts ?? null, defaultEntries: m.defaultLoggedIn?.entries ?? null, defaultLoggedIn: m.defaultLoggedIn ?? null }));
      continue;
    }
    if (m.t !== "tabs" && m.t !== "chats" && m.t !== "settings") continue;
    if (m.t === "chats" && !cached) awaitHandedOver(hostId, m.chats);
    patchState(hostId, (s) => {
      const next = m.t === "tabs" ? { ...s, tabs: m.tabs } : m.t === "chats" ? { ...s, chats: m.chats, ...(cached ? {} : { chatsFresh: true }) } : { ...s, settings: m.settings };
      if (m.t === "settings") return next;
      const entries = remoteEntries(next.tabs, next.chats);
      const keys = entries.map((e) => e.key);
      const previous = remoteEntries(s.tabs, s.chats).map((e) => e.key);
      const pending = pendingNew.get(hostId);
      const expired = !!pending && Date.now() > pending.until;
      if (expired) clearPending(hostId);
      const fresh = pending && !expired ? firstNewEntry(pending.before, entries, pending.match) : null;
      if (fresh) clearPending(hostId);
      if (fresh) clearVanished(hostId);
      if (fresh) return { ...next, pendingTab: null, launcherTab: next.launcherTab && next.activeKey === next.launcherTab.key ? null : next.launcherTab, activeKey: fresh };
      // The ghost stays in front until the real tab shows up (it is not among the keys, so chooseActive would drop it).
      if (!expired && next.pendingTab && next.activeKey === next.pendingTab.key) return next;
      // Likewise the launcher tab: it is not a real entry.
      if (next.launcherTab && next.activeKey === next.launcherTab.key) return expired && next.pendingTab ? { ...next, pendingTab: null } : next;
      if (expired && next.pendingTab) {
        const prevKey = next.pendingTab.prevKey;
        const back = next.activeKey === next.pendingTab.key ? (prevKey && keys.includes(prevKey) ? prevKey : pickActiveKey(null, keys)) : next.activeKey;
        return { ...next, pendingTab: null, activeKey: chooseActive(hostId, back, keys, previous) };
      }
      return { ...next, activeKey: chooseActive(hostId, next.activeKey, keys, previous) };
    });
  }
}

/** The ghost's fields change, while it is still the one with `key`. */
function patchGhost(hostId: string, key: string, patch: Partial<PendingTab>) {
  patchState(hostId, (s) => (s.pendingTab?.key === key ? { ...s, pendingTab: { ...s.pendingTab, ...patch } } : s));
}

/** The host's word on the request in flight; anything about another request is ignored. */
function applyTabOpen(hostId: string, m: Extract<ServerMsg, { t: "tabopen" }>) {
  const p = pendingNew.get(hostId);
  if (!p?.ghost || !p.request?.requestId || p.request.requestId !== m.requestId) return;
  if (m.state === "download") return patchGhost(hostId, p.ghost, { step: "download", failure: undefined });
  const raw = m.message ?? "";
  const message = raw.replace(/^auth_required:?\s*/, "");
  // Nothing more will come: a tab someone else opens later must not be taken for this one.
  clearPending(hostId);
  patchGhost(hostId, p.ghost, { step: undefined, failure: { auth: !!m.auth || message !== raw, message, timeout: false } });
}

/** How long a new link waits for its first `chats` message before its chats are opened anyway. */
const CHATS_WAIT_MS = 4000;

/** A notice of a PC (a permission asked, a turn done): shown as a desktop notification, labelled with the PC, unless it is the tab in front of a focused window. */
function showHostNotify(hostId: string, m: { title: string; body: string; tabId?: string }) {
  const s = snap.state[hostId] ?? EMPTY_STATE;
  if (snap.activeHost === hostId && document.hasFocus()) {
    if (!m.tabId) return;
    const entry = remoteEntries(s.tabs, s.chats).find((e) => (e.kind === "pty" ? e.tab.tabId : e.chat.tabId) === m.tabId);
    if (entry && entry.key === s.activeKey) return;
  }
  // Every window gets the message: one notification per event, however many windows are open.
  const key = `host-notify:${hostId}:${m.tabId ?? ""}:${m.title}:${m.body}:${Math.floor(Date.now() / 10_000)}`;
  const title = `${snap.hosts[hostId]?.hostName ?? ""} · ${m.title}`;
  void invoke("notify_once", { key, label: getCurrentWindow().label, title, body: m.body, phones: false }).catch(() => {});
}

let started = false;
/** Starts listening to the backend; safe to call from anywhere, any number of times. */
export function ensureRemoteHosts() {
  if (started) return;
  started = true;
  const refresh = () => invoke<HostInfo[]>("remote_hosts").then(setHosts).catch(() => {});
  void listen<HostInfo>("remote-host://state", (e) => {
    const h = e.payload;
    // A PC this window doesn't list (just forgotten, or not read yet): the list says whether it exists, a late event must not bring it back.
    if (!snap.hosts[h.id]) {
      refresh();
      return;
    }
    const linkChanged = (snap.hosts[h.id].link ?? 0) !== (h.link ?? 0);
    // A request sent over a link that is gone will never be answered.
    if (h.status !== "online" || (linkChanged && pendingNew.get(h.id)?.request)) dropLostGhost(h.id);
    const hosts = { ...snap.hosts, [h.id]: h };
    // A new link: the chats list in hand is the old link's until the host sends its own (or a short wait passes).
    const state = linkChanged ? { ...snap.state, [h.id]: { ...(snap.state[h.id] ?? EMPTY_STATE), chatsFresh: false } } : snap.state;
    commit({ ...snap, hosts, list: snap.list.map((x) => (x.id === h.id ? h : x)), state });
    if (linkChanged) setTimeout(() => patchState(h.id, (s) => (s.chatsFresh ? s : { ...s, chatsFresh: true })), CHATS_WAIT_MS);
  });
  void listen<{ hostId: string; msgs: ServerMsg[] }>("remote-host://msgs", (e) => {
    const { hostId, msgs } = e.payload;
    applyMessages(hostId, msgs);
    bus.get(hostId)?.forEach((fn) => fn(msgs));
    for (const m of msgs) if (m.t === "notify") showHostNotify(hostId, m);
    // The backend sends every window each host's messages: only the window with that PC in front says what went wrong.
    if (hostId !== snap.activeHost) return;
    for (const m of msgs) {
      const notice = errorNotice(m);
      if (notice) notices.forEach((fn) => fn(notice));
    }
  });
  void listen("remote-host://list", refresh);
  void refresh();
}

function subscribe(fn: () => void) {
  subs.add(fn);
  return () => void subs.delete(fn);
}
const getSnapshot = () => snap;

function useStore<T>(select: (s: Snapshot) => T): T {
  useEffect(ensureRemoteHosts, []);
  return useSyncExternalStore(subscribe, () => select(getSnapshot()));
}

export const useHosts = () => useStore((s) => s.list);
/** A PC's name (its id when unknown), outside React. */
export const hostNameOf = (id: string): string => snap.hosts[id]?.hostName ?? id;
export const useHost = (id: string) => useStore((s) => s.hosts[id]);
export const useActiveHost = () => useStore((s) => s.activeHost);
/** The link counter of a PC (see `HostInfo.link`): effects that open streams depend on it, so a replaced link opens them again. */
export const useHostLink = (id: string): number => useStore((s) => s.hosts[id]?.link ?? 0);
/** A PC's state outside React (also for tests). */
export const hostStateOf = (id: string): HostState => snap.state[id] ?? EMPTY_STATE;
export const useHostState = (id: string) => useStore((s) => s.state[id] ?? EMPTY_STATE);

/** Messages of a host, in batches as the backend delivers them (output, snapshots, chat events...). */
export function onHostMessages(hostId: string, fn: (msgs: ServerMsg[]) => void): () => void {
  let set = bus.get(hostId);
  if (!set) bus.set(hostId, (set = new Set()));
  set.add(fn);
  return () => void set.delete(fn);
}

const notices = new Set<(message: string) => void>();

/** Tells the user something about a PC in this window's notice (a toast), whichever PC is in front. */
export function showRemoteNotice(message: string) {
  notices.forEach((fn) => fn(message));
}

/** Calls `fn` with a PC's id each time a link to it becomes usable. Returns the unsubscribe. */
export function onHostLink(fn: (hostId: string) => void): () => void {
  const seen = new Map(Object.values(snap.hosts).map((h) => [h.id, h.link]));
  return subscribe(() => {
    for (const h of Object.values(snap.hosts)) {
      if (h.status !== "online" || seen.get(h.id) === h.link) continue;
      seen.set(h.id, h.link);
      fn(h.id);
    }
  });
}

/** Calls `fn` once the PC stops being online or its link is replaced: what was sent over the old link will never be answered. Returns the unsubscribe. */
export function onHostLeavesOnline(hostId: string, fn: () => void): () => void {
  const link = snap.hosts[hostId]?.link ?? 0;
  return subscribe(() => {
    const h = snap.hosts[hostId];
    if (!h || h.status !== "online" || (h.link ?? 0) !== link) fn();
  });
}

/** What a host's message has to tell the user, if anything: a non-fatal error (a fatal one ends the link and shows on the host's status). `agent_busy` is handled by the chat that sent the prompt (it goes back in the queue). */
export function errorNotice(m: ServerMsg): string | null {
  if (m.t !== "error" || m.fatal || isAgentBusy(m.message)) return null;
  // The chat's own events show the agent ended; the refused message just never got there.
  if (isAgentExited(m.message)) return t("remoteHosts.agentExited");
  return m.message;
}

/** Errors of the PC in front of this window, as they come, to show as a transient notice. */
export function onRemoteNotice(fn: (message: string) => void): () => void {
  notices.add(fn);
  return () => void notices.delete(fn);
}

/**
 * Prompts this window sent to each host that are still waiting for their
 * `user` event, keyed by an id of the sending chat view. An `agent_busy`
 * refusal names no chat, so it can only be told apart when exactly one is in
 * flight. The backend hands host messages to every window, and a window can't
 * see the others' prompts: two windows each with one prompt in flight to the
 * same PC would both claim it. Rare (two windows sending to one PC in the same
 * instant), and the worst case is a message sent again after the turn.
 */
const inFlight = new Map<string, Set<string>>();

export function setPromptInFlight(hostId: string, sender: string, flying: boolean) {
  let set = inFlight.get(hostId);
  if (flying) {
    if (!set) inFlight.set(hostId, (set = new Set()));
    set.add(sender);
  } else if (set) {
    set.delete(sender);
    if (set.size === 0) inFlight.delete(hostId);
  }
}

/** An `agent_busy` refusal from `hostId` is this sender's: the only prompt this window has in flight to that PC. */
export function claimBusyRefusal(hostId: string, sender: string): boolean {
  const set = inFlight.get(hostId);
  return !!set && set.size === 1 && set.has(sender);
}

/** What the shortcuts can do to the remote terminal in front (copy, paste, clear). */
export interface RemoteTerminalHandle {
  copySelection: () => void;
  paste: () => void;
  clear: () => void;
}

let frontTerminal: RemoteTerminalHandle | null = null;

/** The remote terminal on screen registers itself while it is; `null` (with the same handle) when it goes. */
export function setFrontRemoteTerminal(handle: RemoteTerminalHandle, front: boolean) {
  if (front) frontTerminal = handle;
  else if (frontTerminal === handle) frontTerminal = null;
}

export const frontRemoteTerminal = (): RemoteTerminalHandle | null => frontTerminal;

/** Resolves false when the message did not leave ("not connected", "busy"). */
export function sendToHost(id: string, msg: ClientMsg): Promise<boolean> {
  return invoke("remote_host_send", { id, msg }).then(
    () => true,
    (e) => {
      // "not connected" / "busy" are the link's state, retried by the callers; anything else is a bug in what we sent.
      const reason = String(e);
      if (reason !== "not connected" && reason !== "busy") console.warn(`remote host ${id}: "${msg.t}" refused: ${reason}`);
      return false;
    },
  );
}

export const connectHost = (id: string) => invoke("remote_host_connect", { id }).catch(() => {});
export const disconnectHost = (id: string) => invoke("remote_host_disconnect", { id }).catch(() => {});
export const forgetHost = (id: string) =>
  invoke("remote_host_forget", { id })
    .then(() => {
      // Explicit forget: nothing more will come for it, so its listeners go (a generic list refresh never does this).
      bus.delete(id);
      clearVanished(id);
    })
    .catch(() => {});

/** Starts the reconnect loop of every paired PC, so their status in a menu is live. */
export function connectAllHosts() {
  snap.list.forEach((h) => void connectHost(h.id));
}

export function setActiveHost(id: ActiveHost) {
  if (id === snap.activeHost) return;
  commit({ ...snap, activeHost: id });
  if (id === LOCAL_HOST) return;
  void connectHost(id);
  // The latest tabs/chats the backend already holds, so the strip is not empty until the next change.
  invoke<ServerMsg[]>("remote_host_cached", { id })
    .then((msgs) => applyMessages(id, msgs, true))
    .catch(() => {});
}

export function selectRemoteKey(hostId: string, key: string) {
  patchState(hostId, (s) => (s.activeKey === key ? s : { ...s, activeKey: key }));
}

let expectSeq = 0;

function standInFor(s: HostState, chatId: string, ghostKey: string, agent: string | undefined): StandIn | undefined {
  const entries = remoteEntries(s.tabs, s.chats);
  const at = entries.findIndex((e) => e.kind === "chat" && e.chat.chatId === chatId);
  const old = entries[at];
  if (old?.kind !== "chat") return undefined;
  const name = agent ?? old.chat.agent;
  return { replaces: old.key, at, entry: { key: ghostKey, kind: "chat", chat: { ...old.chat, agent: name, label: cliName(name), status: "starting", sessionId: undefined } } };
}

/** Call right before asking a host for a new tab or chat: the first one to appear next is brought to the front.
 * `match` says what the request should produce (its kind, agent, folder), so a tab someone else opens meanwhile is left alone;
 * `owner` names who asked, to withdraw the wait with `cancelExpectedTab` once their request is known to have made no new tab.
 * `inChat`: the request starts a conversation in that chat's tab, so the ghost stands in its place.
 * `request`: the ghost then stays, failed, when the wait ends, so nothing vanishes without a word. */
export function expectNewTab(hostId: string, match?: EntryMatch, owner?: string, inChat?: string, request?: TabRequest): number {
  // A request still waiting is replaced; its ghost goes unless this one makes a ghost of its own (that one keeps the real tab to return to).
  const prev = pendingNew.get(hostId);
  clearPending(hostId);
  if (prev?.ghost && !(!owner && match?.ghost)) dropGhost(hostId, prev.ghost);
  const s = snap.state[hostId] ?? EMPTY_STATE;
  const wait = request
    ? request.requestId ? ANSWERED_WAIT_MS : match?.ghost?.kind === "chat" ? OLD_HOST_CHAT_WAIT_MS : NEW_TAB_WAIT_MS
    : inChat ? IN_PLACE_WAIT_MS : NEW_TAB_WAIT_MS;
  // A request that keeps its ghost also keeps its wait: a late tab still takes the ghost's place.
  const entry: NonNullable<ReturnType<typeof pendingNew.get>> = { before: new Set(remoteEntries(s.tabs, s.chats).map((e) => e.key)), until: request ? Infinity : Date.now() + wait, match, owner, token: ++expectSeq, request };
  pendingNew.set(hostId, entry);
  // Without an owner (a /clear usually keeps its tab) a ghost tab answers at once while the host thinks.
  if (!owner && match?.ghost) {
    const key = GHOST_PREFIX + ++ghostSeq;
    // A ghost already in front keeps the real tab to return to.
    // The launcher tab in front is replaced by the ghost: the ghost returns to what the launcher would have.
    const launcherFront = !!s.launcherTab && s.activeKey === s.launcherTab.key;
    const prevKey = launcherFront ? s.launcherTab!.prevKey : s.pendingTab ? s.pendingTab.prevKey : s.activeKey;
    entry.ghost = key;
    entry.timer = setTimeout(() => (request ? patchGhost(hostId, key, { step: undefined, failure: { auth: false, message: "", timeout: true } }) : dropGhost(hostId, key)), wait);
    const fromLauncher = launcherFront ? s.launcherTab! : undefined;
    patchState(hostId, (st) => ({ ...st, pendingTab: { key, ...match.ghost!, prevKey, startedAt: Date.now(), launch: request?.launch, fromLauncher, standIn: inChat ? standInFor(s, inChat, key, match.ghost!.agent) : undefined }, launcherTab: launcherFront ? null : st.launcherTab, activeKey: key }));
  }
  return entry.token!;
}

/** Opens the "Nuova scheda" tab (the project launcher) in front, or just brings the one already open to the front. */
export function openLauncherTab(hostId: string) {
  patchState(hostId, (s) => {
    if (s.launcherTab) return s.activeKey === s.launcherTab.key ? s : { ...s, activeKey: s.launcherTab.key };
    const key = LAUNCHER_PREFIX + ++launcherSeq;
    const prevKey = s.pendingTab && s.activeKey === s.pendingTab.key ? s.pendingTab.prevKey : s.activeKey;
    return { ...s, launcherTab: { key, prevKey }, activeKey: key };
  });
}

/** Closes the launcher tab; when it was in front, the tab before it comes back. */
export function closeLauncherTab(hostId: string) {
  patchState(hostId, (s) => {
    const l = s.launcherTab;
    if (!l) return s;
    if (s.activeKey !== l.key) return { ...s, launcherTab: null };
    const keys = remoteEntries(s.tabs, s.chats).map((e) => e.key);
    const back = l.prevKey && (keys.includes(l.prevKey) || l.prevKey === s.pendingTab?.key);
    return { ...s, launcherTab: null, activeKey: back ? l.prevKey : pickActiveKey(null, keys) };
  });
}

/** Forgets a host's wait for a new tab (and its ghost timer); the ghost itself is left to `dropGhost`. */
function clearPending(hostId: string) {
  const p = pendingNew.get(hostId);
  if (!p) return;
  if (p.timer) clearTimeout(p.timer);
  pendingNew.delete(hostId);
}

/** A request for a new tab never left: ends the wait too, so a tab someone else opens meanwhile isn't brought to the front. */
export function abortExpectedTab(hostId: string, token: number) {
  const p = pendingNew.get(hostId);
  // A newer request replaced this one: its wait and ghost are not ours to undo.
  if (!p || p.token !== token) return;
  clearPending(hostId);
  if (p.ghost) dropGhost(hostId, p.ghost);
}

/** Removes the ghost tab (the one with `key`, when given) and puts the tab that was in front back. */
export function dropGhost(hostId: string, key?: string) {
  patchState(hostId, (s) => {
    const g = s.pendingTab;
    if (!g || (key && g.key !== key)) return s;
    if (s.activeKey !== g.key) return { ...s, pendingTab: null };
    const keys = remoteEntries(s.tabs, s.chats).map((e) => e.key);
    return { ...s, pendingTab: null, activeKey: g.prevKey && keys.includes(g.prevKey) ? g.prevKey : pickActiveKey(null, keys) };
  });
}

/** The link dropped: the ghost goes, and with it a wait that would otherwise last for ever. */
export function dropLostGhost(hostId: string) {
  if (pendingNew.get(hostId)?.request) clearPending(hostId);
  dropGhost(hostId);
}

/** The person gave up on the ghost: ends its wait and goes back to the tab, or the launcher, before it. */
export function dismissPendingTab(hostId: string) {
  const s = snap.state[hostId] ?? EMPTY_STATE;
  const g = s.pendingTab;
  if (!g) return;
  if (pendingNew.get(hostId)?.ghost === g.key) clearPending(hostId);
  const front = s.activeKey === g.key;
  dropGhost(hostId, g.key);
  if (front && g.fromLauncher) patchState(hostId, (st) => (st.launcherTab ? st : { ...st, launcherTab: g.fromLauncher!, activeKey: g.fromLauncher!.key }));
}

/** Withdraws `owner`'s wait for a new tab (its request ended without one, e.g. a `/clear` that kept the tab). */
export function cancelExpectedTab(hostId: string, owner: string) {
  const p = pendingNew.get(hostId);
  if (p?.owner !== owner) return;
  clearPending(hostId);
  if (p.ghost) dropGhost(hostId, p.ghost);
}

const folderKey = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** A chat entry of this agent (in this folder, when given), other than `except`: what a new chat, a resume or a /clear that replaces the chat brings. */
export function chatLike(agent: string, cwd?: string, except?: string): EntryMatch {
  const fn = (e: RemoteEntry) => e.kind === "chat" && e.chat.agent === agent && (!cwd || folderKey(e.chat.cwd) === folderKey(cwd)) && e.chat.chatId !== except;
  return Object.assign(fn, { ghost: { kind: "chat" as const, agent, cwd } });
}

/** A terminal entry (of this agent, in this folder, when given): what a new terminal, a resume as terminal or "open as terminal" brings. */
export function terminalLike(cwd?: string, cli?: string): EntryMatch {
  const fn = (e: RemoteEntry) => e.kind === "pty" && (!cwd || folderKey(e.tab.cwd) === folderKey(cwd)) && (!cli || e.tab.cli === cli);
  return Object.assign(fn, { ghost: { kind: "pty" as const, agent: cli, cwd } });
}

/** Closes a tab of a PC: a terminal or a chat, when that PC can. The remote refuses the last tab of a window. */
export function closeRemoteEntry(hostId: string, entry: RemoteEntry) {
  closing.set(closingKey(hostId, entry.key), Date.now());
  const caps = snap.hosts[hostId]?.caps ?? [];
  if (entry.kind === "pty") {
    if (caps.includes("closeTab")) void sendToHost(hostId, { t: "closetab", ptyId: entry.tab.ptyId });
  } else if (caps.includes("chatCloseTab")) {
    void sendToHost(hostId, { t: "chatclosetab", chatId: entry.chat.chatId });
  }
}

/** Asks the PC to move a tab (or, from any of its tabs, a group). */
export function sendTabMove(hostId: string, entry: RemoteEntry, op: MoveOp): Promise<boolean> {
  return sendToHost(hostId, { t: "tabop", target: entry.kind === "pty" ? { ptyId: entry.tab.ptyId } : { chatId: entry.chat.chatId }, op });
}

/** Keyboard shortcuts while a PC is in front: the same gestures as on local tabs, on its tabs. */
export const remoteShortcuts = {
  newTab(hostId: string) {
    if (snap.hosts[hostId]?.status !== "online") return;
    if (hostHasFolderFirst(hostId)) {
      openLauncherTab(hostId);
      return;
    }
    const token = expectNewTab(hostId, terminalLike());
    void sendToHost(hostId, { t: "newtab" }).then((ok) => {
      if (!ok) abortExpectedTab(hostId, token);
    });
  },
  closeTab(hostId: string) {
    const s = snap.state[hostId] ?? EMPTY_STATE;
    if (s.pendingTab && s.activeKey === s.pendingTab.key) {
      dismissPendingTab(hostId);
      return;
    }
    if (s.launcherTab && s.activeKey === s.launcherTab.key) {
      closeLauncherTab(hostId);
      return;
    }
    const entry = remoteEntries(s.tabs, s.chats).find((e) => e.key === s.activeKey);
    if (entry) closeRemoteEntry(hostId, entry);
  },
  /** `delta` steps along the strip, wrapping around. */
  step(hostId: string, delta: number) {
    const s = snap.state[hostId] ?? EMPTY_STATE;
    const keys = [...remoteEntries(s.tabs, s.chats).map((e) => e.key), ...(s.launcherTab ? [s.launcherTab.key] : [])];
    if (keys.length === 0) return;
    const at = Math.max(0, keys.indexOf(s.activeKey ?? ""));
    selectRemoteKey(hostId, keys[(at + delta + keys.length) % keys.length]);
  },
  /** Moves the tab in front one place along its window's strip. */
  move(hostId: string, delta: -1 | 1) {
    const s = snap.state[hostId] ?? EMPTY_STATE;
    if (!s.activeKey || !snap.hosts[hostId]?.caps.includes("tabOps")) return;
    const entries = windowEntries(remoteEntries(s.tabs, s.chats), s.activeKey);
    const entry = entries.find((e) => e.key === s.activeKey);
    const after = entry && stepItems(entries, entry.key, delta);
    const op = after && tabMoveOp(entries, after, entry.key);
    if (op) void sendTabMove(hostId, entry, op);
  },
  /** `index` -1 = the last tab. */
  select(hostId: string, index: number) {
    const s = snap.state[hostId] ?? EMPTY_STATE;
    const keys = [...remoteEntries(s.tabs, s.chats).map((e) => e.key), ...(s.launcherTab ? [s.launcherTab.key] : [])];
    const key = index < 0 ? keys[keys.length - 1] : keys[index];
    if (key) selectRemoteKey(hostId, key);
  },
};
