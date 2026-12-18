import type { TerminalHandle } from "../terminal/Terminal";
import type { AppTab, TermTab } from "../tabs/types";
import type { TabGroup } from "../tabs/tabGroups";
import { isDialogTab } from "../tabs/tabState";
import type { SavedTab, SavedWindow } from "./session";

export interface WindowSnapshotState {
  tabs: AppTab[];
  activeTabId: string;
  tabGroups: readonly TabGroup[];
  restoreContent: boolean;
  dirtyEditors?: boolean;
  restoredTabIds: ReadonlySet<string>;
  terminals: ReadonlyMap<string, Pick<TerminalHandle, "wasUsed" | "serialize">>;
  restoredContent: ReadonlyMap<string, string>;
  shellOf: (tab: TermTab) => string | undefined;
}

export function windowSnapshot(state: WindowSnapshotState, bounds?: SavedWindow["bounds"], maxContentAgeMs?: number): SavedWindow {
  const { terminals, restoredContent, restoreContent } = state;
  // A delegated child's tab is a view of a chat that dies with the app: nothing to restore.
  const kept = state.tabs.filter((tab) => tab.kind !== "diff" && !(tab.kind === "chat" && tab.delegate) && !isDialogTab(tab) && (tab.kind !== "terminal" || state.restoredTabIds.has(tab.id) || terminals.get(tab.id)?.wasUsed()));
  const usedIds = new Set(kept.map((tab) => tab.group));
  const usedGroups = state.tabGroups.filter((g) => usedIds.has(g.id));
  return {
    bounds,
    activeIndex: Math.max(0, kept.findIndex((tab) => tab.id === state.activeTabId)),
    groups: usedGroups.length > 0 ? usedGroups : undefined,
    tabs: kept.map((tab): SavedTab => ({ ...saveTab(tab), color: tab.color, group: tab.group })),
  };

  function saveTab(tab: AppTab): SavedTab {
    if (tab.kind === "terminal") {
      const term = terminals.get(tab.id);
      return { kind: "terminal", cwd: tab.cwd, label: tab.label, customLabel: tab.customLabel, notifyMuted: tab.notifyMuted, peerAccept: tab.peerAccept,
        shell: state.shellOf(tab), profileId: tab.profileId,
        content: !restoreContent ? undefined : term?.wasUsed() ? term.serialize(maxContentAgeMs) : restoredContent.get(tab.id) };
    }
    if (tab.kind === "chat") {
      const sessionId = restoreContent && tab.talked !== false ? tab.sessionId : undefined;
      return { kind: "chat", agent: tab.agent, cwd: tab.cwd, label: tab.label, profileId: tab.profileId, sessionId, viewId: tab.viewId, shell: tab.shell, lastActiveAt: sessionId ? tab.lastActiveAt : undefined, peerAccept: tab.peerAccept, notifyMuted: tab.notifyMuted, rotations: tab.rotations?.length ? tab.rotations : undefined };
    }
    if (tab.kind === "editor") return { kind: "editor", path: tab.path, label: tab.label };
    if (tab.kind === "changelog") return { kind: "changelog" };
    if (tab.kind === "whatsNew") return { kind: "whatsNew", version: tab.version };
    return { kind: "settings" };
  }
}
