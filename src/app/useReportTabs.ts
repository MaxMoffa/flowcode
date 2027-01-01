// Tells the backend which terminals this window holds (pty, label, cwd), so
// the Agents panel and the remote-access server can find them - and which chat
// tabs, for the remote-access server alone.
import { useEffect, type MutableRefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { TerminalHandle } from "../terminal/Terminal";
import type { AppTab, ChatTab, TermTab } from "../tabs/types";
import { listedTabs } from "../tabs/tabState";
import { CLI_INFO } from "../agents/cliInfo";
import { accountText, entryForRef, getProfilesState } from "../profiles/profiles";
import type { TabGroup } from "../tabs/tabGroups";
import type { ChatRotation } from "../../shared/remote-types";

/** A chat's account switches as the phone draws them: names resolved here, since the phone can't read the profile list's refs. */
function wireRotations(tab: ChatTab): ChatRotation[] | null {
  if (!tab.rotations?.length) return null;
  const state = getProfilesState();
  return tab.rotations.slice(-20).map((m) => {
    const other = m.fromCli !== m.toCli;
    const name = (cli: typeof m.fromCli, ref: string | null | undefined) => {
      const account = accountText(entryForRef(state, ref, cli)?.ident, "API key", false);
      return other ? [CLI_INFO[cli].name, account].filter(Boolean).join(" · ") : (account ?? CLI_INFO[cli].name);
    };
    return { at: m.at, reason: m.reason, from: name(m.fromCli, m.fromRef), to: name(m.toCli, m.toRef), afterUser: m.afterUser, resetAt: m.resetAt ?? undefined, failed: m.failed, fromCli: m.fromCli, toCli: m.toCli, prevSession: m.prevSession ? { cli: m.prevSession.cli, sessionId: m.prevSession.sessionId } : undefined };
  });
}

/** Re-sent when `reportedTabsKey` or `ptyVersion` changes, and retried every
 * few seconds while some tab's shell hasn't spawned yet. */
export function useReportTabs(
  reportedTabsKey: string,
  ptyVersion: number,
  latestRef: MutableRefObject<{ tabs: AppTab[]; tabGroups: TabGroup[] }>,
  termRefs: MutableRefObject<Map<string, TerminalHandle>>,
) {
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const report = () => {
      const listed = listedTabs(latestRef.current.tabs);
      // The strip position, terminals and chats together: a remote client shows them in the same order.
      const index = new Map(listed.map((t, i) => [t.id, i]));
      const groups = latestRef.current.tabGroups;
      const deco = (t: AppTab) => {
        const g = t.group ? groups.find((x) => x.id === t.group) : undefined;
        return { color: t.color ?? null, group: g ? { id: g.id, name: g.name, color: g.color, collapsed: g.collapsed } : null };
      };
      const tabsNow = listed.filter((t): t is TermTab => t.kind === "terminal");
      const reported = tabsNow.map((t) => ({ pty_id: termRefs.current.get(t.id)?.getPtyId() ?? null, tab_id: t.id, label: t.label, cwd: t.cwd, index: index.get(t.id) ?? null, notify: t.notifyMuted ? false : null, accept: t.peerAccept ?? null, ...deco(t) }));
      // A chat is reported once its agent has a session: that is how the backend matches it to the running chat.
      const chats = latestRef.current.tabs
        .filter((t): t is ChatTab => t.kind === "chat" && t.sessionId !== undefined)
        .map((t) => ({ tab_id: t.id, label: t.label, session_id: t.sessionId, index: index.get(t.id) ?? null, accept: t.peerAccept ?? null, notify: t.notifyMuted ? false : null, rotations: wireRotations(t), parked: (t.parked ?? []).flatMap((p) => (p.sessionId ? [{ session_id: p.sessionId, label: p.label }] : [])), project_cwd: t.historyCwd ?? null, ...deco(t) }));
      invoke("window_report_tabs", { tabs: reported, chats }).catch(() => {});
      // Retried only while some tab's shell hasn't spawned yet (a tab still
      // on the New Tab page has none to wait for).
      if (timer !== undefined && reported.every((r, i) => r.pty_id !== null || tabsNow[i].newTab)) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    report();
    timer = setInterval(report, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportedTabsKey, ptyVersion]);
}
