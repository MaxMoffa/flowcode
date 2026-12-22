// Reordering the tabs of another PC: what a drag does to the strip shown here, and the one message that asks the PC for it.
// The strip's rules (groups stay in one piece...) are the local ones, src/tabs/tabGroups.ts.
import { isTabColor, moveGroupTo, moveTabNextTo, visibleTabs, type GroupAnchor, type TabGroup } from "../tabs/tabGroups";
import type { TabGroupInfo } from "../../shared/remote-types";
import type { RemoteEntry } from "../../shared/remoteEntries";

/** An entry as the strip's rules see it: its key and its group's id. */
export interface StripItem {
  id: string;
  group?: string;
}

const decoOf = (e: RemoteEntry): { group?: TabGroupInfo; order?: number; window: string } => (e.kind === "pty" ? e.tab : e.chat);

/** The entries sharing `key`'s desktop window: a tab only moves inside its own. */
export function windowEntries(entries: readonly RemoteEntry[], key: string): RemoteEntry[] {
  const window = entries.find((e) => e.key === key);
  return window ? entries.filter((e) => decoOf(e).window === decoOf(window).window) : [];
}

export const stripItems = (entries: readonly RemoteEntry[]): StripItem[] =>
  entries.map((e) => {
    const group = decoOf(e).group;
    return { id: e.key, group: group && isTabColor(group.color) ? group.id : undefined };
  });

/** The groups among `entries`, once each, as the strip's rules want them. */
export function stripGroups(entries: readonly RemoteEntry[]): TabGroup[] {
  const groups = new Map<string, TabGroup>();
  for (const e of entries) {
    const g = decoOf(e).group;
    if (g && isTabColor(g.color) && !groups.has(g.id)) groups.set(g.id, { id: g.id, name: g.name, color: g.color, collapsed: g.collapsed });
  }
  return [...groups.values()];
}

/** `entries` in the order (and groups) of `items`. Entries the draft doesn't know stay at the end of their window; those that went are skipped. */
export function applyDraft(entries: RemoteEntry[], items: readonly StripItem[] | null): RemoteEntry[] {
  if (!items) return entries;
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const infos = new Map<string, TabGroupInfo>();
  for (const e of entries) {
    const g = decoOf(e).group;
    if (g) infos.set(g.id, g);
  }
  const known = new Set(items.map((i) => i.id));
  const moved = items.flatMap((i): RemoteEntry[] => {
    const e = byKey.get(i.id);
    if (!e) return [];
    const group = i.group ? infos.get(i.group) : undefined;
    if (decoOf(e).group?.id === group?.id) return [e];
    return [e.kind === "pty" ? { ...e, tab: { ...e.tab, group } } : { ...e, chat: { ...e.chat, group } }];
  });
  // The draft holds one window's tabs: they go back where that window's were.
  const first = entries.findIndex((e) => known.has(e.key));
  if (first === -1) return entries;
  const window = decoOf(entries[first]).window;
  const at = entries.findIndex((e) => decoOf(e).window === window);
  const rest = entries.filter((e) => !known.has(e.key));
  return [...rest.slice(0, at), ...moved, ...rest.slice(at)];
}

export interface MoveOp {
  kind: "move";
  index: number;
  group?: string;
  wholeGroup?: boolean;
}

/** The tab's position in its PC's own strip. That strip also counts tabs never sent here (files, settings), so the reported one is used; `fallback` for a PC that reports none. */
const positionOf = (entries: readonly RemoteEntry[], key: string): number => {
  const at = entries.findIndex((e) => e.key === key);
  return decoOf(entries[at]).order ?? at;
};

/** The message that turns `entries` (one window's, as reported) into `after`, tab `key` being the one moved; null when nothing changed. */
export function tabMoveOp(entries: readonly RemoteEntry[], after: readonly StripItem[], key: string): MoveOp | null {
  const before = stripItems(entries);
  const from = before.findIndex((i) => i.id === key);
  const to = after.findIndex((i) => i.id === key);
  if (from === -1 || to === -1) return null;
  const group = after[to].group ?? "";
  if (from === to && group === (before[from].group ?? "")) return null;
  // The PC puts the tab past the one at `index` when that is further right, before it otherwise.
  const target = to > from ? after[to - 1].id : to < from ? after[to + 1].id : key;
  return { kind: "move", index: positionOf(entries, target), group };
}

/** Like `tabMoveOp` for a whole group. */
export function groupMoveOp(entries: readonly RemoteEntry[], after: readonly StripItem[], groupId: string): MoveOp | null {
  const before = stripItems(entries);
  const from = before.findIndex((i) => i.group === groupId);
  const to = after.findIndex((i) => i.group === groupId);
  if (from === -1 || to === -1 || from === to) return null;
  const size = after.filter((i) => i.group === groupId).length;
  const target = to > from ? after[to - 1] : after[to + size];
  return target ? { kind: "move", index: positionOf(entries, target.id), wholeGroup: true } : null;
}

/** One step left or right along the strip (the "move tab" shortcuts), past a collapsed group as a whole. */
export function stepItems(entries: readonly RemoteEntry[], key: string, delta: -1 | 1): StripItem[] | null {
  const items = stripItems(entries);
  const groups = stripGroups(entries);
  const shown = visibleTabs(items, groups);
  const at = shown.findIndex((i) => i.id === key);
  const neighbour = at === -1 ? undefined : shown[at + delta];
  return neighbour ? moveTabNextTo(items, groups, key, neighbour.id, delta < 0, neighbour.group) : null;
}

/** Where the pointer is over the strip: a tab, a group's chip, or past the last of them. */
export type StripHit = { kind: "tab"; id: string; rightHalf: boolean } | { kind: "chip"; group: string; rightHalf: boolean } | { kind: "end" };

/** The strip while tab `id` is dragged over `hit`; `into` = letting go drops it in that collapsed group. */
export function dragTab(items: StripItem[], groups: readonly TabGroup[], id: string, hit: StripHit): { items: StripItem[]; into: string | null } {
  const stay = { items, into: null };
  const dragged = items.find((i) => i.id === id);
  if (!dragged) return stay;
  if (hit.kind === "end") {
    const last = items[items.length - 1];
    if (last.id === id && !last.group) return stay;
    return { items: [...items.filter((i) => i.id !== id), { id }], into: null };
  }
  if (hit.kind === "tab") {
    const target = items.find((i) => i.id === hit.id);
    if (!target || target.id === id) return stay;
    return { items: moveTabNextTo(items, groups, id, target.id, items.indexOf(target) < items.indexOf(dragged), target.group), into: null };
  }
  const group = groups.find((g) => g.id === hit.group);
  if (!group) return stay;
  if (group.collapsed) return { items, into: dragged.group === group.id ? null : group.id };
  // Over its own group's chip the tab steps out to the left; over another's it enters as first member.
  const first = items.find((i) => i.group === group.id && i.id !== id);
  if (!first) return stay;
  return { items: moveTabNextTo(items, groups, id, first.id, true, dragged.group === group.id ? undefined : group.id), into: null };
}

/** The strip while group `groupId` is dragged by its chip over `hit`. */
export function dragGroup(items: StripItem[], groupId: string, hit: StripHit): StripItem[] {
  if (hit.kind === "end") return moveGroupTo(items, groupId, "end");
  const over = hit.kind === "chip" ? hit.group : items.find((i) => i.id === hit.id)?.group;
  if (over === groupId) return items;
  const members = over ? items.filter((i) => i.group === over) : items.filter((i) => hit.kind === "tab" && i.id === hit.id);
  if (members.length === 0) return items;
  const anchor: GroupAnchor = hit.rightHalf ? { after: members[members.length - 1].id } : { before: members[0].id };
  return moveGroupTo(items, groupId, anchor);
}
