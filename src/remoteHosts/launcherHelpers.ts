// Pure helpers of the folder-first new tab (ProjectLauncher.tsx): where a host's projects live, how a folder is
// shown, what to type to clone into it. Kept apart so they are testable without a host.
import { buildHistoryRows, type HistoryEntries } from "../agents/historyRows";
import type { GitStatus } from "../git/gitStatus";

/** The folder a Docker host keeps a user's projects in. */
export const PROJECTS_DIR = "progetti";

const trimEnd = (p: string) => p.replace(/[\\/]+$/, "");

/** `<home>/progetti` (the host's separator is always "/": the Docker host is Linux). */
export function projectsRoot(home: string): string {
  return `${trimEnd(home)}/${PROJECTS_DIR}`;
}

/** The path as the person says it: `~/progetti/x` for anything under their home. */
export function homeRelative(path: string, home: string): string {
  const h = trimEnd(home);
  if (h && path === h) return "~";
  return h && path.startsWith(h + "/") ? "~" + path.slice(h.length) : path;
}

/** What the search box holds when it is a path (absolute, or starting at the home), else null. */
export function typedPath(query: string, home: string): string | null {
  const q = query.trim();
  if (q.startsWith("/")) return trimEnd(q) || "/";
  if (q === "~") return trimEnd(home);
  if (q.startsWith("~/")) return `${trimEnd(home)}/${q.slice(2).replace(/^\/+/, "")}`.replace(/\/+$/, "");
  return null;
}

/** A folder name the host will accept: no separators, not `.`/`..`, not blank. */
export function validFolderName(name: string): boolean {
  const n = name.trim();
  return n.length > 0 && n.length <= 120 && !/[\\/\0]/.test(n) && n !== "." && n !== "..";
}

/** The command that clones `url` (single-quoted, so nothing in it reaches the shell). */
export function cloneCommand(url: string): string {
  return `git clone -- '${url.trim().replace(/'/g, `'\\''`)}'`;
}

/** The newest saved or open chat of a folder: its title and when it last wrote. */
export function lastChatOf(entries: HistoryEntries, folder: string): { title: string | null; at: number } | null {
  const row = buildHistoryRows({ entries, roots: [folder] })[0];
  return row ? { title: row.title, at: row.at } : null;
}

/** How many files differ from HEAD (staged, unstaged, untracked or conflicted). */
export function changeCount(status: Pick<GitStatus, "staged" | "unstaged" | "untracked" | "conflicted">): number {
  const paths = new Set<string>();
  for (const list of [status.staged, status.unstaged, status.untracked, status.conflicted]) for (const c of list) paths.add(c.path);
  return paths.size;
}

/** Folders matching the search text, in name order already; an empty search keeps them all. */
export function filterProjects<T extends { name: string }>(projects: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? projects.filter((p) => p.name.toLowerCase().includes(q)) : [...projects];
}
