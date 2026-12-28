import type { TerminalHandle } from "../terminal/Terminal";
import type { TerminalTransfer } from "../terminal/terminalTypes";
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
  terminals: ReadonlyMap<string, Pick<TerminalHandle, "wasUsed" | "serialize" | "getPtyId" | "serializedSeq">>;
  restoredContent: ReadonlyMap<string, string>;
  /** The running sessions tabs were given to take over, by tab id. */
  attaching?: ReadonlyMap<string, TerminalTransfer>;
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
      const used = term?.wasUsed();
      // A window rebuilt after a crash saves before its terminals have mounted and attached: another crash right
      // then must still find their sessions.
      const attaching = state.attaching?.get(tab.id);
      const pending = term ? undefined : attaching;
      const content = !restoreContent ? undefined : used ? term!.serialize(maxContentAgeMs) : pending?.snapshot ?? restoredContent.get(tab.id);
      return { kind: "terminal", cwd: tab.cwd, label: tab.label, customLabel: tab.customLabel, notifyMuted: tab.notifyMuted, peerAccept: tab.peerAccept,
        shell: state.shellOf(tab), profileId: tab.profileId,
        content,
        ptyId: term?.getPtyId() ?? attaching?.ptyId,
        // Read after `serialize`, so it is the seq of that very text; content of a previous run has none.
        seq: content === undefined ? undefined : used ? term!.serializedSeq() : pending?.afterSeq ?? pending?.seq };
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
