// Tab colours and tab groups (design: docs/design/tab-groups-a-detail.html).
//
// A tab carries its own `color` and the id of its `group`; a group's name,
// colour and collapsed state live in a per-window list of `TabGroup`s. The
// members of a group always sit next to each other in the strip: every
// function here keeps that true, and `normalizeGroups` restores it after any
// other change to the tab list (a tab inserted in the middle of a group by
// code that knows nothing about groups gets pushed out of the way).

export const TAB_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "grey"] as const;
export type TabColor = (typeof TAB_COLORS)[number];

export function isTabColor(value: unknown): value is TabColor {
  return typeof value === "string" && (TAB_COLORS as readonly string[]).includes(value);
}

export interface TabGroup {
  id: string;
  /** May be empty: the chip then shows only its colour. */
  name: string;
  color: TabColor;
  collapsed: boolean;
}

/** What these helpers need of a tab. */
export interface Groupable {
  id: string;
  group?: string;
}

export function newGroupId(): string {
  return `grp-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** The first palette colour no group uses yet; past nine groups it cycles. */
export function nextGroupColor(groups: readonly TabGroup[]): TabColor {
  const used = new Set(groups.map((g) => g.color));
  return TAB_COLORS.find((c) => !used.has(c)) ?? TAB_COLORS[groups.length % TAB_COLORS.length];
}

function groupMembers<T extends Groupable>(tabs: readonly T[], groupId: string): T[] {
  return tabs.filter((t) => t.group === groupId);
}

/** Whether `tab` is hidden inside a collapsed group. */
function isTabHidden(tab: Groupable, groups: readonly TabGroup[]): boolean {
  return !!tab.group && !!groups.find((g) => g.id === tab.group)?.collapsed;
}

/** The tabs the strip shows: all but those of collapsed groups. */
export function visibleTabs<T extends Groupable>(tabs: readonly T[], groups: readonly TabGroup[]): T[] {
  return groups.some((g) => g.collapsed) ? tabs.filter((t) => !isTabHidden(t, groups)) : [...tabs];
}

function withGroup<T extends Groupable>(tab: T, group: string | undefined): T {
  if (tab.group === group) return tab;
  const next = { ...tab };
  if (group) next.group = group;
  else delete next.group;
  return next;
}

/** `tabs` with each group's members side by side, where its first member is,
 * and references to groups that no longer exist dropped. The very same array
 * back when nothing had to change. */
export function normalizeGroups<T extends Groupable>(tabs: T[], groups: readonly TabGroup[]): T[] {
  const known = new Set(groups.map((g) => g.id));
  const placed = new Set<string>();
  const out: T[] = [];
  for (const tab of tabs) {
    if (!tab.group) {
      out.push(tab);
    } else if (!known.has(tab.group)) {
      out.push(withGroup(tab, undefined));
    } else if (!placed.has(tab.group)) {
      placed.add(tab.group);
      out.push(...groupMembers(tabs, tab.group));
    }
  }
  return out.length === tabs.length && out.every((t, i) => t === tabs[i]) ? tabs : out;
}

/** `groups` without those that have no tab left; the same array when none went. */
export function pruneGroups(groups: TabGroup[], tabs: readonly Groupable[]): TabGroup[] {
  const used = new Set(tabs.map((t) => t.group).filter(Boolean));
  return groups.every((g) => used.has(g.id)) ? groups : groups.filter((g) => used.has(g.id));
}

/** Puts tabs `ids` into group `groupId`, side by side (in strip order) where the
 * first of them is. Those coming from another group leave it. */
export function groupTabs<T extends Groupable>(tabs: T[], ids: readonly string[], groupId: string): T[] {
  const picked = new Set(ids);
  const members = tabs.filter((t) => picked.has(t.id)).map((t) => withGroup(t, groupId));
  if (members.length === 0) return tabs;
  const at = tabs.findIndex((t) => picked.has(t.id));
  const rest = tabs.filter((t) => !picked.has(t.id));
  const insertAt = tabs.slice(0, at).filter((t) => !picked.has(t.id)).length;
  // Landing inside another group would split it: go after its end instead.
  let index = insertAt;
  const before = rest[index - 1];
  if (before?.group && before.group !== groupId && rest[index]?.group === before.group) {
    while (rest[index]?.group === before.group) index++;
  }
  return [...rest.slice(0, index), ...members, ...rest.slice(index)];
}

/** Moves tab `id` to the end of group `groupId`. */
export function moveTabToGroup<T extends Groupable>(tabs: T[], id: string, groupId: string): T[] {
  const tab = tabs.find((t) => t.id === id);
  if (!tab || tab.group === groupId) return tabs;
  const rest = tabs.filter((t) => t.id !== id);
  const last = rest.reduce((at, t, i) => (t.group === groupId ? i : at), -1);
  const index = last === -1 ? rest.length : last + 1;
  return [...rest.slice(0, index), withGroup(tab, groupId), ...rest.slice(index)];
}

/** Takes tab `id` out of its group: it goes right after the group's end. */
export function ungroupTab<T extends Groupable>(tabs: T[], id: string): T[] {
  const tab = tabs.find((t) => t.id === id);
  if (!tab?.group) return tabs;
  const groupId = tab.group;
  const rest = tabs.filter((t) => t.id !== id);
  const last = rest.reduce((at, t, i) => (t.group === groupId ? i : at), -1);
  const index = last === -1 ? tabs.indexOf(tab) : last + 1;
  return [...rest.slice(0, index), withGroup(tab, undefined), ...rest.slice(index)];
}

/** Every tab of group `groupId` loses its group, staying where it is. */
export function dissolveGroup<T extends Groupable>(tabs: T[], groupId: string): T[] {
  return tabs.some((t) => t.group === groupId) ? tabs.map((t) => (t.group === groupId ? withGroup(t, undefined) : t)) : tabs;
}

/** Moves tab `id` next to tab `targetId` (before or after it), joining `group`
 * (undefined: no group). The result is normalized, so a group can't end up
 * split whatever the caller asked. */
export function moveTabNextTo<T extends Groupable>(
  tabs: T[],
  groups: readonly TabGroup[],
  id: string,
  targetId: string,
  before: boolean,
  group: string | undefined,
): T[] {
  const tab = tabs.find((t) => t.id === id);
  if (!tab || id === targetId) return tabs;
  const rest = tabs.filter((t) => t.id !== id);
  const target = rest.findIndex((t) => t.id === targetId);
  if (target === -1) return tabs;
  const index = before ? target : target + 1;
  const moved = withGroup(tab, group);
  const next = [...rest.slice(0, index), moved, ...rest.slice(index)];
  // Without a group, dropped between two tabs of one group: it can't sit
  // there alone - it joins that group rather than split it.
  if (!group) {
    const left = next[index - 1];
    const right = next[index + 1];
    if (left?.group && left.group === right?.group) next[index] = withGroup(tab, left.group);
  }
  const normalized = normalizeGroups(next, groups);
  return normalized.length === tabs.length && normalized.every((t, i) => t === tabs[i]) ? tabs : normalized;
}

/** Moves tab `id` to where tab `targetId` is (past it when it is further right), joining `group` (undefined: none). On its own
 * place only its group changes. How a remote client's drag arrives. */
export function placeTab<T extends Groupable>(tabs: T[], groups: readonly TabGroup[], id: string, targetId: string, group: string | undefined): T[] {
  const from = tabs.findIndex((t) => t.id === id);
  const to = tabs.findIndex((t) => t.id === targetId);
  if (from === -1 || to === -1) return tabs;
  if (from !== to) return moveTabNextTo(tabs, groups, id, targetId, to < from, group);
  if (tabs[from].group === group) return tabs;
  return normalizeGroups(tabs.map((t) => (t.id === id ? withGroup(t, group) : t)), groups);
}

/** Moves group `groupId` to the side of tab `targetId` it isn't on yet. */
export function placeGroup<T extends Groupable>(tabs: T[], groupId: string, targetId: string): T[] {
  const from = tabs.findIndex((t) => t.group === groupId);
  const to = tabs.findIndex((t) => t.id === targetId);
  if (from === -1 || to === -1 || tabs[to].group === groupId) return tabs;
  return moveGroupTo(tabs, groupId, to < from ? { before: targetId } : { after: targetId });
}

/** Moves tab `id` to the very end of the strip, out of any group. */
export function moveTabToEnd<T extends Groupable>(tabs: T[], id: string): T[] {
  const tab = tabs.find((t) => t.id === id);
  if (!tab || (tabs[tabs.length - 1] === tab && !tab.group)) return tabs;
  return [...tabs.filter((t) => t.id !== id), withGroup(tab, undefined)];
}

/** Where a dragged group lands: before/after a tab (outside any other group:
 * a target inside one means before/after that whole group), or the end. */
export type GroupAnchor = { before: string } | { after: string } | "end";

export function moveGroupTo<T extends Groupable>(tabs: T[], groupId: string, anchor: GroupAnchor): T[] {
  const members = groupMembers(tabs, groupId);
  if (members.length === 0) return tabs;
  const rest = tabs.filter((t) => t.group !== groupId);
  let index = rest.length;
  if (anchor !== "end") {
    const targetId = "before" in anchor ? anchor.before : anchor.after;
    const target = rest.findIndex((t) => t.id === targetId);
    if (target === -1) return tabs;
    const targetGroup = rest[target].group;
    if ("before" in anchor) {
      index = target;
      if (targetGroup) while (index > 0 && rest[index - 1].group === targetGroup) index--;
    } else {
      index = target + 1;
      if (targetGroup) while (index < rest.length && rest[index].group === targetGroup) index++;
    }
  }
  const next = [...rest.slice(0, index), ...members, ...rest.slice(index)];
  return next.every((t, i) => t === tabs[i]) ? tabs : next;
}

/** The tab to bring forward when group `groupId` collapses over the active
 * tab: the first visible one to its right, else to its left. `null`: none. */
export function collapseFallback<T extends Groupable>(
  tabs: readonly T[],
  groups: readonly TabGroup[],
  activeId: string,
  groupId: string,
): T | null {
  const after = groups.map((g) => (g.id === groupId ? { ...g, collapsed: true } : g));
  const i = tabs.findIndex((t) => t.id === activeId);
  const visible = (t: T) => !isTabHidden(t, after);
  return tabs.slice(i + 1).find(visible) ?? tabs.slice(0, Math.max(0, i)).reverse().find(visible) ?? null;
}

/** A collapsed group's badge: someone waits on the user > someone works > someone finished unseen. */
type GroupAttention = "waiting" | "busy" | "done" | null;

export function groupAttention(states: readonly ("waiting" | "busy" | "done" | "idle" | null)[]): GroupAttention {
  if (states.includes("waiting")) return "waiting";
  if (states.includes("busy")) return "busy";
  if (states.includes("done")) return "done";
  return null;
}

/** A saved group list, keeping only well-formed entries. */
export function sanitizeGroups(value: unknown): TabGroup[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((g): TabGroup[] =>
    g && typeof g.id === "string" && g.id && isTabColor(g.color)
      ? [{ id: g.id, name: typeof g.name === "string" ? g.name.slice(0, 60) : "", color: g.color, collapsed: g.collapsed === true }]
      : [],
  );
}
