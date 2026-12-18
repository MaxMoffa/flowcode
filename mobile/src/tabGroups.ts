// Tab colours and groups as the desktop reports them (see shared/remote-types.ts `TabGroupInfo`): which of
// the entries of a strip share a group, and the state a collapsed group shows for its hidden members.
import type { RemoteEntry } from "../../shared/remoteEntries";
import type { TabGroupInfo } from "../../shared/remote-types";

export const TAB_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "grey"] as const;

/** The colour name when it is one the phone knows (the CSS classes `tc-<name>`), else undefined: an unknown colour is ignored. */
export function colorOf(value: string | undefined): string | undefined {
  return value && (TAB_COLORS as readonly string[]).includes(value) ? value : undefined;
}

const windowOf = (e: RemoteEntry) => (e.kind === "pty" ? e.tab.window : e.chat.window);
export const groupOf = (e: RemoteEntry): TabGroupInfo | undefined => (e.kind === "pty" ? e.tab.group : e.chat.group);
export const colorOfEntry = (e: RemoteEntry) => colorOf(e.kind === "pty" ? e.tab.color : e.chat.color);

/** Whether `entries[i]` belongs to the same group run as `entries[i - 1]` (same group id, same desktop window). */
export function continuesGroup(entries: RemoteEntry[], i: number): boolean {
  const g = groupOf(entries[i]);
  const prev = entries[i - 1];
  return !!g && !!prev && groupOf(prev)?.id === g.id && windowOf(prev) === windowOf(entries[i]);
}

/** The entries of the group run that starts at `entries[i]` (its members are side by side in the strip). */
export function groupRun(entries: RemoteEntry[], i: number): RemoteEntry[] {
  let end = i + 1;
  while (end < entries.length && continuesGroup(entries, end)) end++;
  return entries.slice(i, end);
}

/** What a collapsed group shows for its members: waiting beats busy beats nothing. */
export function groupStatus(statuses: (string | undefined)[]): "waiting" | "busy" | undefined {
  if (statuses.includes("waiting")) return "waiting";
  if (statuses.includes("busy")) return "busy";
  return undefined;
}
