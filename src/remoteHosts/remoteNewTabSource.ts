import { useMemo, useSyncExternalStore } from "react";
import { AGENT_CLIS, type AgentCli } from "../agents/cliInfo";
import { basename, trimTrailingSeparators } from "../lib/path";
import { createListStore } from "../lib/createListStore";
import type { NewTabSource, NewTabSourceLists } from "../newtab/newTabSource";
import type { RecentTerminal } from "../newtab/recentTerminals";
import { baseProfileId, type Accounts, type LoginState, type ProfileEntry, type ProfileInfo as LocalProfileInfo } from "../profiles/profiles";
import type { ProfileEntryWire, ProfileInfo } from "../../shared/remote-types";
import { hostRequest } from "./hostRequest";
import { abortExpectedTab, chatLike, expectNewTab, sendToHost, terminalLike, useHost, useHostState } from "./remoteHosts";
import { remoteFsBackend, searchRemoteDirs } from "./remoteFs";
import { remoteFavorites } from "../favorites/favoritesStore";

/** Folders launched from the new tab page of one PC, most recent first. */
const MAX_RECENTS = 8;
const stores = new Map<string, ReturnType<typeof createListStore<RecentTerminal>>>();
function recentsStore(hostId: string) {
  let store = stores.get(hostId);
  if (!store) {
    store = createListStore<RecentTerminal>(
      `flowcode.remoteRecents.${hostId}`,
      (r): r is RecentTerminal => typeof (r as RecentTerminal)?.cwd === "string" && typeof (r as RecentTerminal)?.at === "number",
      MAX_RECENTS,
    );
    stores.set(hostId, store);
  }
  return store;
}

const sameFolder = (a: string, b: string) => trimTrailingSeparators(a).replace(/\\/g, "/").toLowerCase() === trimTrailingSeparators(b).replace(/\\/g, "/").toLowerCase();

/** The folders of the PC's open tabs (now), then the ones launched from here, one entry per folder. */
export function mergeRemoteRecents(stored: readonly RecentTerminal[], openFolders: readonly string[], now: number): RecentTerminal[] {
  const merged: RecentTerminal[] = [];
  const add = (cwd: string, at: number) => {
    if (!cwd || merged.some((r) => sameFolder(r.cwd, cwd))) return;
    merged.push({ cwd, name: basename(cwd) || cwd, command: "", at });
  };
  for (const cwd of openFolders) add(cwd, now);
  for (const r of [...stored].sort((a, b) => b.at - a.at)) add(r.cwd, r.at);
  return merged;
}

/** Remembers a folder started from the new tab page of this PC. */
export function recordRemoteRecent(hostId: string, cwd: string) {
  const store = recentsStore(hostId);
  store.set([{ cwd, name: basename(cwd) || cwd, command: "", at: Date.now() }, ...store.get().filter((r) => !sameFolder(r.cwd, cwd))]);
}

/** Forgets a folder of this PC's recents (it was moved to another computer). */
export function forgetRemoteRecent(hostId: string, cwd: string) {
  const store = recentsStore(hostId);
  store.set(store.get().filter((r) => !sameFolder(r.cwd, cwd)));
}

/** The agents a PC offers: the ones it advertises (the older three are always there). */
export function agentsForCaps(caps: readonly string[]): AgentCli[] {
  return AGENT_CLIS.filter((cli) => (cli === "gemini" || cli === "opencode" || cli === "cline" ? caps.includes(cli) : true));
}

/** Drops the agents the account is known to be signed out of; no login info (or none for an agent) keeps it. With the account list (`entries`) an agent stays while any of its accounts is signed in. */
export function agentsForLogin(agents: AgentCli[], loggedIn: Partial<Record<string, boolean>> | null | undefined, entries?: readonly ProfileEntry[]): AgentCli[] {
  return loggedIn ? agents.filter((cli) => loggedIn[cli] !== false || !!entries?.some((e) => e.cli === cli && e.logged_in)) : agents;
}

/** A PC's profile as the profile picker knows it. */
const toLocalProfile = (p: ProfileInfo): LocalProfileInfo => ({ id: p.id, name: p.name, color: p.color, dir: "", logged_in: p.loggedIn as unknown as LoginState, accounts: p.accounts as Accounts | undefined, entries: toLocalEntries(p.entries) });

/** A PC's account list as the new tab page renders it (snake_case `logged_in`). */
function toLocalEntries(entries: ProfileEntryWire[] | undefined | null): ProfileEntry[] | undefined {
  return entries?.map((e) => ({ cli: e.cli, account: e.account, ref: e.ref, rotate: e.rotate, logged_in: e.loggedIn, ident: e.ident }));
}

/** Another PC's profiles, sign-ins and offered agents for the profile picked (`profileId`; its default when none). */
export function useRemoteProfiles(hostId: string, profileId: string | undefined) {
  const host = useHost(hostId);
  const state = useHostState(hostId);
  const caps = host?.caps ?? [];
  const hasProfiles = caps.includes("profiles");
  const hasAccounts = caps.includes("profileAccounts");
  const profiles = useMemo(() => (hasProfiles ? state.profiles.map(toLocalProfile) : []), [hasProfiles, state.profiles]);
  const defaultEntries = useMemo(() => toLocalEntries(state.defaultEntries), [state.defaultEntries]);
  // The picked profile's sign-ins; the default profile's when none (or an unknown one) is picked.
  const picked = hasProfiles && profileId ? state.profiles.find((p) => p.id === profileId) : undefined;
  const loggedIn = picked ? picked.loggedIn : state.defaultLoggedIn;
  // One chip per account, as on this PC: only from a PC that sends its account lists.
  const base = baseProfileId(profileId);
  const agentAccounts = hasAccounts ? (base ? profiles.find((p) => p.id === base)?.entries : defaultEntries) : undefined;
  const agents = useMemo(() => agentsForLogin(agentsForCaps(caps), loggedIn, agentAccounts), [caps, loggedIn, agentAccounts]);
  const defaultAccounts = state.defaultAccounts as Accounts | null;
  const pstate = useMemo(() => ({ profiles, default_entries: hasAccounts ? defaultEntries : undefined, default_accounts: defaultAccounts }), [profiles, hasAccounts, defaultEntries, defaultAccounts]);
  return { hasProfiles, hasAccounts, state: pstate, agents, agentAccounts };
}

export interface RemoteLaunch {
  cwd?: string;
  /** Start this agent (a chat when the PC has them, else a terminal running its CLI). */
  agent?: AgentCli;
  /** `undefined`: the PC picks; `null`: its default profile. */
  profile?: string | null;
  /** A shell id of that PC (see `listShells`); needs its `newTabShell` cap. */
  shell?: string;
  /** A command for the new terminal: run, or with `typeOnly` left typed on the prompt. Needs `newTabShell`; not with `agent`. */
  command?: string;
  typeOnly?: boolean;
}

let requestSeq = 0;

/** Asks `hostId` for the tab `launch` describes: a terminal in the PC's default shell (or `shell`, running `command`), a chat, or an agent's terminal. */
export function startOnHost(hostId: string, caps: readonly string[], launch: RemoteLaunch) {
  const { cwd, agent, profile, shell, command, typeOnly } = launch;
  // Only a host with "tabOpen" answers it (see `tabopen`).
  const requestId = caps.includes("tabOpen") ? `tabopen-${Date.now()}-${++requestSeq}` : undefined;
  const request = { launch, requestId };
  const withId = requestId ? { requestId } : {};
  const withProfile = profile !== undefined && caps.includes("newTabProfile") ? { profile: profile ?? "" } : {};
  const withCwd = cwd ? { cwd } : {};
  const withShell = caps.includes("newTabShell")
    ? { ...(shell ? { shell } : {}), ...(command && !agent ? { command, ...(typeOnly ? { typeOnly: true } : {}) } : {}) }
    : {};
  // A request that never left: the ghost tab has nothing to wait for.
  const failed = (token: number) => (ok: boolean) => {
    if (!ok) abortExpectedTab(hostId, token);
  };
  if (agent && caps.includes("chat")) {
    const token = expectNewTab(hostId, chatLike(agent, cwd), undefined, undefined, request);
    void sendToHost(hostId, { t: "newchat", cli: agent, ...withId, ...withCwd, ...withProfile }).then(failed(token));
  } else if (agent) {
    const token = expectNewTab(hostId, terminalLike(cwd, agent), undefined, undefined, request);
    void sendToHost(hostId, { t: "newtab", cli: agent, ...withId, ...withCwd, ...withProfile, ...withShell }).then(failed(token));
  } else {
    const token = expectNewTab(hostId, terminalLike(cwd), undefined, undefined, request);
    void sendToHost(hostId, { t: "newtab", ...withId, ...withCwd, ...withProfile, ...withShell }).then(failed(token));
  }
  if (cwd) recordRemoteRecent(hostId, cwd);
}

const looksWindows = (path: string | null) => !!path && (/^[A-Za-z]:/.test(path) || path.includes("\\"));

/** The new tab page's data from another PC. `homeHint` (its front tab's folder) is where "~" and the folder search start; without one, the PC's first root. */
export function createRemoteNewTabSource(hostId: string, hostName: string, homeHint: string | null, hostCaps: readonly string[] = []): NewTabSource {
  const fs = remoteFsBackend(hostId, hostCaps);
  return {
    hostName,
    canRunCommand: hostCaps.includes("newTabShell"),
    hasFavorites: true,
    removeFavorite: (p) => remoteFavorites(hostId).remove(p),
    useLists(profileId?: string): NewTabSourceLists {
      const state = useHostState(hostId);
      const store = recentsStore(hostId);
      const stored = useSyncExternalStore(store.subscribe, store.get, store.get);
      const favStore = remoteFavorites(hostId);
      const favorites = useSyncExternalStore(favStore.subscribe, favStore.list, favStore.list);
      const folders = useMemo(() => [...state.tabs.map((x) => x.cwd), ...state.chats.map((c) => c.cwd)], [state.tabs, state.chats]);
      // Open tabs count as "now": the minute is enough to keep the list steady between renders.
      const minute = Math.floor(Date.now() / 60_000);
      const recents = useMemo(() => mergeRemoteRecents(stored, folders, minute * 60_000), [stored, folders, minute]);
      const { state: pstate, agents, agentAccounts } = useRemoteProfiles(hostId, profileId);
      return { favorites, recents, profiles: pstate.profiles, defaultAccounts: pstate.default_accounts, agents, agentAccounts };
    },
    listShells: () =>
      hostCaps.includes("newTabShell")
        ? hostRequest(hostId, "shells", (requestId) => ({ t: "shells", requestId }), 20_000).then((m) => m.result ?? [], () => [])
        : Promise.resolve([]),
    homeDir: async () => {
      if (homeHint) return homeHint;
      const m = await hostRequest(hostId, "fs", (requestId) => ({ t: "fs", requestId, request: { op: "roots" } }), 15_000);
      if (m.response?.kind !== "roots" || !m.response.roots[0]) throw new Error("no roots");
      return m.response.roots[0].path;
    },
    readDir: fs.readDir,
    isDirectory: (path) => fs.readDir(path, true).then(() => true, () => false),
    isWindows: (path) => looksWindows(path ?? homeHint),
    ...(hostCaps.includes("fsSearch") && {
      searchDirs: (root: string, query: string, depth: number) => searchRemoteDirs(hostId, root, query, depth),
    }),
    ...(hostCaps.includes("hostInfo") && {
      // Not remembered for the banner of a local terminal: it is another machine's.
      systemInfo: () =>
        hostRequest(hostId, "hostinfo", (requestId) => ({ t: "hostinfo", requestId }), 15_000).then((m) => {
          if (!m.result) throw new Error("no info");
          return m.result;
        }),
    }),
  };
}
