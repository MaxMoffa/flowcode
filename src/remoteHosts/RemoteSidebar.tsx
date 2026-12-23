import { useEffect, useMemo, useState } from "react";
import { AGENT_CLIS, type AgentCli } from "../agents/cliInfo";
import type { SidebarTab } from "../sidebar/Sidebar";
import { setAgentPanelPinned, useAgentPanelPinned } from "../agents/agentPanelState";
import { SegmentedSwitch } from "../lib/SegmentedSwitch";
import { useI18n } from "../i18n";
import { dropGhost, expectNewTab, remoteEntries, sendToHost, terminalLike, useHost, useHostState } from "./remoteHosts";
import { FileTree } from "../sidebar/FileTree";
import { isWeb } from "../web/isWeb";
import { FsBackendContext } from "../sidebar/fsBackend";
import { remoteFsBackend } from "./remoteFs";
import { FavoritesContext } from "../favorites/favoritesContext";
import { remoteFavorites } from "../favorites/favoritesStore";
import { GitDock } from "../sidebar/GitDock";
import { GitBackendContext, type GitStatus } from "../git/gitStatus";
import { remoteGitBackend } from "./remoteGit";
import { buildGitDecor } from "../git/gitDecor";
import { openRemoteFile } from "./remoteFiles";
import { openRemoteDiff } from "./RemoteDiffViewer";
import { RemoteAgentPanel, type RemoteAgentTarget } from "./RemoteAgentPanel";
import { RemoteHistoryPanel, type RemoteAgentTab } from "./RemoteHistoryPanel";
import { useFolderFirst } from "./ProjectLauncher";
import { useLauncherFolder } from "./launcherFolder";
import { projectsRoot } from "./launcherHelpers";
import { useHostHome } from "./useHostHome";
import { agentsForCaps } from "./remoteNewTabSource";
import { useAuthUser } from "../web/auth/authStore";
import "../sidebar/sidebar.css";

const isAgentCli = (v: string | undefined): v is AgentCli => !!v && (AGENT_CLIS as readonly string[]).includes(v);

/** The side panel while another PC is in front: its History (the sessions of the front tab's project) and its folders,
 * both read from that PC, in place of this PC's. */
/** `tab`/`onTabChange`: the app's sidebar tab, so the header pill can bring up the pinned Agent tab here too. */
export function RemoteSidebar({ hostId, tab, onTabChange }: { hostId: string; tab: SidebarTab; onTabChange: (tab: SidebarTab) => void }) {
  const { t } = useI18n();
  const host = useHost(hostId);
  const { tabs, chats, activeKey, pendingTab } = useHostState(hostId);
  // While a ghost tab is in front the sidebar stays as it was: it follows the tab that was in front before.
  const frontKey = pendingTab && activeKey === pendingTab.key ? pendingTab.prevKey : activeKey;
  const front = remoteEntries(tabs, chats).find((e) => e.key === frontKey);
  // With no tab in front on a folder-first host (the launcher is shown), the panel follows the project picked there.
  const folderFirst = useFolderFirst(hostId);
  const picked = useLauncherFolder(hostId);
  const home = useHostHome(hostId, folderFirst);
  const cwd = front ? (front.kind === "pty" ? front.tab.cwd : front.chat.cwd) : folderFirst ? (picked ?? (home ? projectsRoot(home) : "")) : "";
  const user = useAuthUser() ?? host?.user;
  const agent: RemoteAgentTab | null = !front
    ? null
    : front.kind === "chat"
      ? isAgentCli(front.chat.agent)
        ? { cwd, cli: front.chat.agent, profile: front.chat.profile, sessionId: front.chat.sessionId, view: "chat" }
        : null
      : isAgentCli(front.tab.cli)
        ? { cwd, cli: front.tab.cli, profile: front.tab.profile, sessionId: front.tab.sessionId, view: "terminal" }
        : null;
  const caps = host?.caps ?? [];
  // History needs no agent in front there: an old chat of the folder can be resumed, as a chat in a new tab.
  const offered = agentsForCaps(caps);
  const fallback = offered.find((a) => a === user?.defaultAgent) ?? offered[0];
  const historyAgent: RemoteAgentTab | null = agent ?? (folderFirst && cwd && fallback && front?.kind !== "chat" ? { cwd, cli: fallback, view: "chat" } : null);
  const hasHistory = !!historyAgent && caps.includes("history");
  const hasExplorer = caps.includes("fileExplorer");
  const hasGit = caps.includes("git");
  const insightTarget: RemoteAgentTarget | null =
    agent && front && caps.includes("agentInsight")
      ? front.kind === "chat"
        ? { chatId: front.chat.chatId, cli: agent.cli, profile: agent.profile, busy: front.chat.status === "busy" || front.chat.status === "waiting", label: front.chat.label }
        : { ptyId: front.tab.ptyId, cli: agent.cli, profile: agent.profile, busy: front.tab.status === "busy", label: front.tab.label }
      : null;
  const [status, setStatus] = useState<{ root: string; status: GitStatus } | null>(null);
  const summary = useMemo(() => {
    if (!status) return null;
    const s = status.status;
    return { branch: s.branch, ahead: s.ahead, behind: s.behind, count: s.staged.length + s.unstaged.length + s.untracked.length + s.conflicted.length };
  }, [status]);
  const changeCount = summary?.count ?? 0;
  const gitDecor = useMemo(() => (hasGit && status ? buildGitDecor(status.root, status.status) : null), [hasGit, status]);
  // Like this PC's: the agent panel lives in the header pill, and in the sidebar only once pinned there.
  const pinned = useAgentPanelPinned();
  // With no agent in front the folders come first: History is only offered there, and has its own memory.
  const plain = !agent && !!historyAgent;
  const [plainTab, setPlainTab] = useState<SidebarTab>("explorer");
  const wanted = plain ? plainTab : tab;
  const setTab = plain ? setPlainTab : onTabChange;
  const options = [
    ...(hasHistory ? [{ id: "history" as const, label: t("sidebar.tab.history") }] : []),
    ...(hasExplorer ? [{ id: "explorer" as const, label: t("git.tab.explorer"), count: changeCount > 99 ? "99+" : changeCount }] : []),
    ...(insightTarget && pinned ? [{ id: "agent" as const, label: t("sidebar.tab.agent") }] : []),
  ];
  const shown: "history" | "explorer" | "agent" = options.some((o) => o.id === wanted) ? (wanted as "history" | "explorer" | "agent") : (options[0]?.id ?? "explorer");
  // The other PC's repository, through its `git` messages; the drawer below the folders shows it.
  const git = useMemo(() => remoteGitBackend(hostId), [hostId]);
  const fs = useMemo(() => remoteFsBackend(hostId, host?.caps), [hostId, host?.caps]);
  const favorites = useMemo(() => remoteFavorites(hostId), [hostId]);
  // The folder the explorer shows: the front tab's, until browsed elsewhere; it follows the tab when that moves.
  const [path, setPath] = useState(cwd);
  useEffect(() => setPath(cwd), [cwd, hostId]);

  return (
    <aside className="sidebar">
      {options.length > 1 && (
        <div className="sidebar-switch">
          <SegmentedSwitch options={options} value={shown} onChange={setTab} ariaLabel={t("git.tabs.aria")} idPrefix="remote-sidebar" />
        </div>
      )}
      {options.length === 0 && <div className="file-tree-loading">{t("remoteHosts.sidebar.unsupported")}</div>}
      {hasHistory && historyAgent && (
        <div className="sidebar-panel" role="tabpanel" hidden={shown !== "history"}>
          <RemoteHistoryPanel hostId={hostId} agent={historyAgent} visible={shown === "history"} />
        </div>
      )}
      {hasExplorer && cwd && (
        <div className="sidebar-panel" role="tabpanel" hidden={shown !== "explorer"}>
          <GitBackendContext.Provider value={git}>
            <div className="sidebar-explorer-tree">
              {host?.status === "online" ? (
                <FsBackendContext.Provider value={fs}>
                  <FavoritesContext.Provider value={favorites}>
                  <FileTree
                    favorites
                    projectMoveSource={isWeb ? undefined : hostId}
                    gitDecor={gitDecor}
                    cwd={path}
                    onNavigate={setPath}
                    onGoHome={() => setPath(cwd)}
                    onOpenFile={(file) => openRemoteFile({ hostId, path: file })}
                    onOpenTerminal={(dir) => {
                      expectNewTab(hostId, terminalLike(dir));
                      void sendToHost(hostId, { t: "newtab", cwd: dir }).then((ok) => {
                        if (!ok) dropGhost(hostId);
                      });
                    }}
                    visible={shown === "explorer"}
                  />
                  </FavoritesContext.Provider>
                </FsBackendContext.Provider>
              ) : (
                <div className="file-tree-loading">{t("remoteHosts.offlineEmpty", { name: host?.hostName ?? "" })}</div>
              )}
            </div>
            {hasGit && (
              <GitDock
                cwd={cwd}
                visible={shown === "explorer"}
                onOpenFile={(path) => openRemoteFile({ hostId, path })}
                onOpenDiff={(root, change, staged) => openRemoteDiff({ hostId, root, path: change.path, staged })}
                onStatusChange={setStatus}
                summary={summary}
              />
            )}
          </GitBackendContext.Provider>
        </div>
      )}
      {insightTarget && pinned && shown === "agent" && (
        <div className="sidebar-panel" role="tabpanel">
          <RemoteAgentPanel key={insightTarget.chatId ?? insightTarget.ptyId} hostId={hostId} target={insightTarget} onUnpin={() => setAgentPanelPinned(false)} />
        </div>
      )}
    </aside>
  );
}
