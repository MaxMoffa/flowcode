import { basename, comparablePath } from "../lib/path";
import { createListStore } from "../lib/createListStore";

const STORAGE_KEY = "flowcode.recentTerminals";
const MAX_RECENTS = 8;

/** A folder a terminal recently worked in, with the last command typed
 * there - shown on the new tab page so that terminal can be reopened (same
 * folder, same shell) and that command run again. */
export interface RecentTerminal {
  cwd: string;
  name: string;
  /** `pty_spawn` shell id of the terminal the command was typed in, when it
   * wasn't the configured default. */
  shell?: string;
  /** The last command typed there; empty for a chat or agent entry. */
  command: string;
  /** What brought the folder here: a typed command (also the case for
   * entries saved before this existed), a chat started there, or an agent
   * started in a terminal tab. */
  kind?: RecentKind;
  /** The agent (`AgentCli` id) of a `chat` or `agent` entry. */
  agent?: string;
  /** Epoch milliseconds of the last command. */
  at: number;
}

export type RecentKind = "command" | "chat" | "agent";

const store = createListStore<RecentTerminal>(
  STORAGE_KEY,
  (r): r is RecentTerminal =>
    typeof (r as RecentTerminal)?.cwd === "string" &&
    typeof (r as RecentTerminal)?.name === "string" &&
    typeof (r as RecentTerminal)?.command === "string" &&
    typeof (r as RecentTerminal)?.at === "number" &&
    ["string", "undefined"].includes(typeof (r as RecentTerminal).shell) &&
    ["string", "undefined"].includes(typeof (r as RecentTerminal).kind) &&
    ["string", "undefined"].includes(typeof (r as RecentTerminal).agent),
  MAX_RECENTS,
);

/** Chat tabs carry the pseudo-shell "host" (no WSL); it isn't a real
 * `pty_spawn` shell, so it means the configured default. */
export const realShell = (shell: string | undefined) => (shell && shell !== "host" ? shell : undefined);

const sameEntry = (a: { cwd: string; shell?: string }, b: { cwd: string; shell?: string }) =>
  comparablePath(a.cwd) === comparablePath(b.cwd) && (realShell(a.shell) ?? "") === (realShell(b.shell) ?? "");

/** Records `command` as the latest one typed in `cwd` - one entry per
 * folder and shell, most recent first. */
export function recordRecentTerminal(cwd: string, shell: string | undefined, command: string) {
  const trimmed = command.trim();
  if (!cwd || !trimmed) return;
  const entry: RecentTerminal = { cwd, name: basename(cwd) || cwd, command: trimmed, at: Date.now(), ...(shell ? { shell } : {}) };
  store.set([entry, ...store.get().filter((r) => !sameEntry(r, entry))]);
}

/** Records an agent (a chat, or one running in a terminal tab) started in
 * `cwd`: the row shows what it was and opens the folder, with no command. */
export function recordRecentAgent(cwd: string, shell: string | undefined, kind: "chat" | "agent", agent: string) {
  if (!cwd) return;
  const real = realShell(shell);
  const entry: RecentTerminal = { cwd, name: basename(cwd) || cwd, command: "", kind, agent, at: Date.now(), ...(real ? { shell: real } : {}) };
  store.set([entry, ...store.get().filter((r) => !sameEntry(r, entry))]);
}

export function listRecentTerminals(): RecentTerminal[] {
  return store.get();
}

export const subscribeRecentTerminals = store.subscribe;

/** Forgets every entry (any shell) of the folder `cwd`: it was moved away or deleted. */
export function forgetRecentFolder(cwd: string) {
  const target = comparablePath(cwd);
  store.set(store.get().filter((r) => comparablePath(r.cwd) !== target));
}
