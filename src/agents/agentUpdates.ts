import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createStore } from "../lib/externalStore";
import { readBool, writeBool } from "../lib/storage";
import { getConfiguredShell } from "../terminal/TerminalSettingsContext";

/** What the backend (`agent_versions`) reports for one coding-agent CLI. */
export interface AgentVersion {
  id: "claude" | "codex" | "gemini" | "opencode" | "cline" | "vibe";
  installed: string | null;
  latest: string | null;
  source: "npm" | "native" | "script" | "uv" | "pip" | "brew" | "winget" | "scoop" | "unknown" | "missing" | "shared";
  /** Flowcode can run the update itself. */
  canUpdate: boolean;
  /** What Update runs, or the command to copy when `!canUpdate`. */
  command: string | null;
  notesUrl: string | null;
  news: string[];
  wsl: boolean;
  wslDistro: string | null;
  /** Docker host: the binary is the host's shared install (`source` is "shared"). */
  shared?: boolean;
  /** Docker host: an administrator can install, update and remove it there. */
  canInstall?: boolean;
}

export interface AgentVersionsReport {
  checkedAtMs: number;
  agents: AgentVersion[];
  offline: boolean;
}

export type RunPhase = "idle" | "running" | "done" | "error";

export interface AgentRun {
  phase: RunPhase;
  lines: string[];
  error: string | null;
  /** The version before a finished update. */
  from: string | null;
}

/** Pinned chat adapters. Keep in sync with `package_spec` in src-tauri/src/acp_adapters.rs. */
export const ACP_ADAPTERS = "claude-agent-acp 0.101.0 · codex-acp 2.7.0";

/** The agents in the open tabs: what auto-update waits on and what a finished update tells the user. */
export interface AgentActivity {
  /** CLIs with a tab whose agent is working or waiting on the user. */
  busy: readonly string[];
  /** Open chats (not delegated ones) per CLI. */
  chats: Readonly<Record<string, number>>;
}

interface UpdatesState {
  report: AgentVersionsReport | null;
  checking: boolean;
  runs: Readonly<Record<string, AgentRun>>;
}

const AUTO_KEY = "flowcode.agentUpdates.auto";
const BADGE_KEY = "flowcode.agentUpdates.badge";
const FIRST_CHECK_DELAY_MS = 20_000;
const RECHECK_EVERY_MS = 60 * 60_000;

const store = createStore<UpdatesState>({ report: null, checking: false, runs: {} });
const settingsStore = createStore({ autoUpdate: readBool(AUTO_KEY, false), updateBadge: readBool(BADGE_KEY, true) });
const activityStore = createStore<AgentActivity>({ busy: [], chats: {} });

export const useAgentUpdateSettings = settingsStore.use;
export const useAgentActivity = activityStore.use;
export const useAgentUpdatesState = store.use;

export function setAutoUpdate(on: boolean) {
  writeBool(AUTO_KEY, on);
  settingsStore.update((s) => ({ ...s, autoUpdate: on }));
  if (on) void autoUpdateIdle();
}

export function setUpdateBadge(on: boolean) {
  writeBool(BADGE_KEY, on);
  settingsStore.update((s) => ({ ...s, updateBadge: on }));
}

/** Fed by the app shell whenever tabs or agent states change. */
export function setAgentActivity(next: AgentActivity) {
  const prev = activityStore.get();
  const same =
    prev.busy.length === next.busy.length &&
    prev.busy.every((c) => next.busy.includes(c)) &&
    Object.keys(prev.chats).length === Object.keys(next.chats).length &&
    Object.entries(next.chats).every(([k, n]) => prev.chats[k] === n);
  if (same) return;
  activityStore.set(next);
  // An agent that went quiet may be the one waiting for its update.
  if (settingsStore.get().autoUpdate) void autoUpdateIdle();
}

/** Key of one agent on one host: the same CLI can be installed on Windows and in a WSL distro. */
export const agentKey = (a: Pick<AgentVersion, "id" | "wsl" | "wslDistro">) => `${a.id}|${a.wsl}|${a.wslDistro ?? ""}`;

function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+(?:\.\d+)*)/.exec(v.trim());
  return m ? m[1].split(".").map(Number) : null;
}

/** >0 when `a` is newer than `b`. Versions that don't parse as numbers count as different (1), equal strings as 0. */
export function compareVersions(a: string, b: string): number {
  if (a === b) return 0;
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 1;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** A newer version than the installed one is known. */
export function hasUpdate(a: Pick<AgentVersion, "installed" | "latest">): boolean {
  return !!a.installed && !!a.latest && compareVersions(a.latest, a.installed) > 0;
}

/** Agents with an update to offer (Flowcode can run it or not). */
export function updatesAvailable(report: AgentVersionsReport | null): AgentVersion[] {
  return report ? report.agents.filter(hasUpdate) : [];
}

/** Agents "Aggiorna tutti" would update now: ours to update, not yet run. */
export function updatable(report: AgentVersionsReport | null, runs: Readonly<Record<string, AgentRun>>): AgentVersion[] {
  return updatesAvailable(report).filter((a) => a.canUpdate && !runs[agentKey(a)]);
}

const emptyRun: AgentRun = { phase: "idle", lines: [], error: null, from: null };

function setRun(key: string, fn: (prev: AgentRun) => AgentRun) {
  store.update((s) => ({ ...s, runs: { ...s.runs, [key]: fn(s.runs[key] ?? emptyRun) } }));
}

export async function check(force: boolean): Promise<void> {
  if (store.get().checking) return;
  store.update((s) => ({ ...s, checking: true }));
  try {
    const report = await invoke<AgentVersionsReport>("agent_versions", { force, wslShell: getConfiguredShell() || null });
    // A finished update's row would otherwise hide a newer version found by this check.
    const runs = Object.fromEntries(Object.entries(store.get().runs).filter(([, r]) => r.phase !== "done"));
    store.update((s) => ({ ...s, report, runs }));
    void autoUpdateIdle();
  } catch (e) {
    console.warn("agent_versions", e);
  } finally {
    store.update((s) => ({ ...s, checking: false }));
  }
}

export async function update(agent: AgentVersion): Promise<void> {
  const key = agentKey(agent);
  if (store.get().runs[key]?.phase === "running") return;
  setRun(key, () => ({ phase: "running", lines: [], error: null, from: agent.installed }));
  try {
    const next = await invoke<AgentVersion>("agent_update", { id: agent.id, wsl: agent.wsl, wslDistro: agent.wslDistro });
    store.update((s) => ({
      ...s,
      report: s.report && { ...s.report, agents: s.report.agents.map((a) => (agentKey(a) === key ? next : a)) },
    }));
    setRun(key, (r) => ({ ...r, phase: "done" }));
  } catch (e) {
    setRun(key, (r) => ({ ...r, phase: "error", error: String(e) }));
  }
}

/** One after the other: two installers in parallel fight over the same package cache. */
export async function updateAll(): Promise<void> {
  const { report, runs } = store.get();
  for (const agent of updatable(report, runs)) await update(agent);
}

/** Auto-update: the agents with an update Flowcode can install, skipping any with a working tab and any WSL one. */
async function autoUpdateIdle(): Promise<void> {
  if (!settingsStore.get().autoUpdate) return;
  const { report, runs } = store.get();
  const due = updatable(report, runs).filter((a) => !a.wsl && !activityStore.get().busy.includes(a.id));
  for (const agent of due) {
    // Re-read: the user may have flipped the switch or a tab may have started working meanwhile.
    if (!settingsStore.get().autoUpdate || activityStore.get().busy.includes(agent.id)) continue;
    await update(agent);
  }
}

let started = false;

/** Listens for backend events and schedules the first (cached, 12 h) check. Safe to call again. */
export function startAgentUpdates() {
  if (started) return;
  started = true;
  listen<AgentVersionsReport>("agent-versions-changed", (e) => {
    store.update((s) => ({ ...s, report: e.payload }));
    void autoUpdateIdle();
  }).catch(() => {});
  listen<{ id: AgentVersion["id"]; wsl: boolean; wslDistro: string | null; line: string }>("agent-update-progress", (e) => {
    const key = agentKey(e.payload);
    setRun(key, (r) => ({ ...r, lines: [...r.lines, e.payload.line].slice(-200) }));
  }).catch(() => {});
  setTimeout(() => void check(false), FIRST_CHECK_DELAY_MS);
  // The backend answers from its 12 h cache until it's due: an hourly ask is cheap and keeps long sessions current.
  setInterval(() => void check(false), RECHECK_EVERY_MS);
}

/** Settings opened before the first scheduled check: ask now (cached answer when fresh). */
export function ensureReport() {
  startAgentUpdates();
  if (!store.get().report) void check(false);
}
