import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

/** The agents whose MCP config Flowcode reads and writes (see src-tauri/src/mcp_config.rs). */
export type ConnAgent = "claude" | "codex" | "opencode" | "cline";
export const CONN_AGENTS: readonly ConnAgent[] = ["claude", "codex", "opencode", "cline"];
/** user = the agent's global file, project = a file inside the repo, local = Claude's per-project entry in ~/.claude.json. */
export type ConnScope = "user" | "project" | "local";

export interface ConnEntry {
  id: string;
  name: string;
  agent: ConnAgent;
  scope: ConnScope;
  /** Profile id; null = the default profile (and project files, which have none). */
  profile: string | null;
  wslDistro: string | null;
  project: string | null;
  file: string;
  kind: "remote" | "local";
  /** Url (no query or credentials) or command line. Never env values or headers. */
  target: string;
  secrets: boolean;
  /** Switched on in the file itself (Codex `enabled`, OpenCode `enabled`, Cline `disabled`). */
  enabled: boolean;
  /** Claude only: projects where it is switched off. */
  disabledIn: string[];
  needsLogin: boolean;
  /** The target shown above had credentials or a query stripped from its args: it cannot be rebuilt as-is. */
  argsMasked?: boolean;
  /** Why it can't start on this PC: it runs through WSL, which isn't installed, or its program isn't here. */
  problem?: { kind: "wsl" | "missing"; program: string };
}

export interface ConnProject {
  path: string;
  name: string;
  claudeKnown: boolean;
  codexTrust: string | null;
}

export interface ConnOverview {
  projects: ConnProject[];
  entries: ConnEntry[];
}

/** One server in one agent's file, as the backend addresses it. */
export interface ConnRef {
  agent: ConnAgent;
  scope: ConnScope;
  profile: string | null;
  wslDistro: string | null;
  project: string | null;
  name: string;
}

export interface ServerDef {
  kind: "remote" | "local";
  url?: string;
  command?: string;
  args?: string[];
  env?: [string, string][];
}

/** Which scopes each agent has: Cline only a global file, Codex no per-user project file. */
export const SCOPES_OK: Record<ConnScope, ConnAgent[]> = {
  user: ["claude", "codex", "opencode", "cline"],
  project: ["claude", "codex", "opencode"],
  local: ["claude"],
};

export const refOf = (e: ConnEntry): ConnRef => ({
  agent: e.agent,
  scope: e.scope,
  profile: e.profile,
  wslDistro: e.wslDistro,
  project: e.project,
  name: e.name,
});

export const samePath = (a: string, b: string) => a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Whether the entry is on for `project` (null = no project in mind): the file says so and, for Claude, no per-project switch is off. */
export function isOn(e: ConnEntry, project: string | null): boolean {
  if (!e.enabled) return false;
  return !(project && e.disabledIn.some((p) => samePath(p, project)));
}

/** Whether the entry applies to a chat of `agent` in `project` under `profile` (null = default). */
export function appliesTo(e: ConnEntry, agent: ConnAgent, project: string | null, profile: string | null): boolean {
  if (e.agent !== agent) return false;
  if (e.scope === "user") return e.profile === profile;
  if (!project || !e.project || !samePath(e.project, project)) return false;
  return e.scope === "project" || e.profile === profile;
}

/** How many connectors a chat of `agent` has on: the built-in Flowcode one plus the switched-on entries that apply to it. */
export function activeConnectorCount(entries: ConnEntry[], agent: string, project: string | null, profile: string | null): number {
  if (!(CONN_AGENTS as readonly string[]).includes(agent)) return 1;
  return 1 + entries.filter((e) => appliesTo(e, agent as ConnAgent, project, profile) && isOn(e, project)).length;
}

/** The entries a chat loads that can't start here. A switched-off one is not started, so it is no problem. */
export function brokenConnectors(entries: ConnEntry[], agent: string, project: string | null, profile: string | null): ConnEntry[] {
  return entries.filter((e) => e.problem && appliesTo(e, agent as ConnAgent, project, profile) && isOn(e, project));
}

/** Short text for what a server is: the host of its url or the first words of its command. */
export function whatOf(e: ConnEntry): string {
  if (e.kind === "remote") return e.target.replace(/^https?:\/\//, "").split("/")[0];
  return e.target.split(" ").slice(0, 3).join(" ");
}

/** The last two segments of a path, for compact file labels. */
export function shortFile(file: string): string {
  const parts = file.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}

// ---- shared cache ----------------------------------------------------------

type Snapshot = Omit<ConnectorsState, "refresh">;
const EMPTY: Snapshot = { overview: null, error: null, loading: false };

/** One cache slot per (folders, distro) key, so the chat menu and the settings page never overwrite each other. */
interface Slot {
  snap: Snapshot;
  /** Monotonic request id: only the newest request of the slot may write its result. */
  seq: number;
  args: [string[], string | null];
}
const slots = new Map<string, Slot>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const keyOf = (extraProjects: string[], wslDistro: string | null) => JSON.stringify([extraProjects, wslDistro]);

/** Re-reads every agent's MCP files. `extraProjects` are the folders Flowcode knows (tabs, recents, favorites). */
export async function refreshConnectors(extraProjects: string[] = [], wslDistro: string | null = null): Promise<void> {
  const key = keyOf(extraProjects, wslDistro);
  let slot = slots.get(key);
  if (!slot) {
    slot = { snap: EMPTY, seq: 0, args: [extraProjects, wslDistro] };
    slots.set(key, slot);
  }
  const id = ++slot.seq;
  slot.snap = { ...slot.snap, loading: true };
  emit();
  try {
    const overview = await invoke<ConnOverview>("connectors_overview", { extraProjects, wslDistro });
    if (id === slot.seq) slot.snap = { overview, error: null, loading: false };
  } catch (e) {
    if (id === slot.seq) slot.snap = { ...slot.snap, error: String(e), loading: false };
  }
  if (id === slot.seq) emit();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export interface ConnectorsState {
  overview: ConnOverview | null;
  error: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/** The connectors, shared by the settings page and the chat menu; read on first use (once `enabled`) and after every change made here. */
export function useConnectors(extraProjects: string[] = [], wslDistro: string | null = null, enabled = true): ConnectorsState {
  const key = keyOf(extraProjects, wslDistro);
  const snap = useSyncExternalStore(subscribe, () => slots.get(key)?.snap ?? EMPTY);
  useEffect(() => {
    const snap = slots.get(key)?.snap;
    if (enabled && !snap?.overview && !snap?.loading) void refreshConnectors(extraProjects, wslDistro);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  const refresh = useCallback(() => refreshConnectors(extraProjects, wslDistro), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...snap, refresh };
}

/** Reads the files again when a view that lists them opens: they, or the programs they name, may have changed since. */
export function useFreshConnectors(state: ConnectorsState): void {
  useEffect(() => {
    if (state.overview && !state.loading) void state.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Whether a chat loads a connector that can't start on this PC (the dot on the composer's "+"). */
export function useHasBrokenConnector(agent: string, cwd: string | null, profileId: string | null, enabled: boolean): boolean {
  const extra = useMemo(() => (cwd ? [cwd] : []), [cwd]);
  const known = (CONN_AGENTS as readonly string[]).includes(agent);
  const { overview } = useConnectors(extra, null, enabled && known);
  return useMemo(() => known && brokenConnectors(overview?.entries ?? [], agent, cwd, profileId).length > 0, [known, overview, agent, cwd, profileId]);
}

// ---- writes ----------------------------------------------------------------

async function changed(files: Promise<string[]>): Promise<string[]> {
  const out = await files;
  await Promise.all([...slots.values()].map((s) => refreshConnectors(...s.args)));
  return out;
}

/** Adds `def` as `name` to every target file. Nothing is written when one target already has it. */
export const addConnector = (targets: ConnRef[], def: ServerDef) => changed(invoke<string[]>("connectors_add", { targets, def }));
export const removeConnectors = (targets: ConnRef[]) => changed(invoke<string[]>("connectors_remove", { targets }));
/** Claude needs `project`: it can only switch a server off per project. */
export const setConnectorEnabled = (target: ConnRef, project: string | null, enabled: boolean) =>
  changed(invoke<string[]>("connectors_set_enabled", { target, project, enabled }));
export const connectorFiles = (targets: ConnRef[]) => invoke<string[]>("connectors_files", { targets });
export const openConnectorFile = (path: string) => invoke("open_with_default_app", { path }).catch(() => {});

// ---- deep link into the settings page --------------------------------------

export interface ConnectorsViewTarget {
  tab: "all" | "project" | "profile";
  /** Folder whose detail page opens (tab "project"). */
  project?: string;
}

let viewTarget: ConnectorsViewTarget | null = null;

/** Asks the Connettori settings page to show a tab (and a project): the page reads it once, when it opens or right away if it is open. */
export function requestConnectorsView(target: ConnectorsViewTarget | null): void {
  viewTarget = target;
  emit();
}

export function useConnectorsViewTarget(): ConnectorsViewTarget | null {
  return useSyncExternalStore(subscribe, () => viewTarget);
}
