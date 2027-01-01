import { useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatTab } from "../tabs/types";
import { wslDistroOfPath, wslShellId } from "../terminal/wslPath";
import { isPhoneAction } from "../plugins/remotePublish";
import { addProfileAccount, getProfilesState, profileForPath, profileRefExists } from "../profiles/profiles";
import { useRemoteWindowEvents, type RemoteNewTabLaunch, type RemoteTabOp } from "./useRemoteWindowEvents";
import { listedTabs } from "../tabs/tabState";
import { isTabColor, placeGroup, placeTab, type TabColor } from "../tabs/tabGroups";
import { AGENT_CLIS, type AgentCli } from "../agents/cliInfo";
import type { ShellCtx } from "./shellContext";

/** What a paired phone (or another PC) asks this window to do: kept current each render for the long-lived listeners. */
export function useRemoteHandlers(S: ShellCtx) {
  const {
    addTab, adoptTabRef, allPlugins, closeTab, duplicateTab, homeDir, latestRef, launchAgentInNewTab, loginProfile,
    openChatTab, startChatInTab, pendingCommandsRef, pendingRemoteRunRef, pendingTypedCommandsRef, quickActionIds, renameTab, reorderTab, resumeAgentSession,
    runPlugin, selectTabRef, switchChatToTerminal, switchTerminalToChat, termRefs, toggleTabNotifications, setTabGroups, setTabs,
    setTabColor, createGroup, moveTabIntoGroup, removeTabFromGroup, updateGroup, ungroupGroup,
  } = S;
  // The phone-triggered action runner and what it needs, kept current each
  // render for the long-lived "remote://run-action" listener.
  const remoteActionRef = useRef<(id: string, ptyId: string | null) => void>(() => {});
  /** The phone asked to sign a CLI in under a profile (see loginProfile). */
  const remoteProfileLoginRef = useRef<(profileId: string | null, cli: string, addAccount?: boolean) => void>(() => {});
  /** The phone asked for a new terminal tab (see useRemoteWindowEvents). */
  const remoteNewTabRef = useRef<(cwd: string | null, cli: string | null, profile: string | null | undefined, launch?: RemoteNewTabLaunch) => void>(() => {});
  const remoteRenameRef = useRef<(ptyId: string, label: string) => void>(() => {});
  const remoteCloseRef = useRef<(ptyId: string) => void>(() => {});
  /** The phone asked to hand a chat tab over to a terminal / for a new chat tab. */
  const remoteChatTerminalRef = useRef<(tabId: string) => void>(() => {});
  const remoteTerminalChatRef = useRef<(ptyId: string) => void>(() => {});
  const remoteTypedAgentRef = useRef<(ptyId: string, line: string) => void>(() => {});
  const remoteChatRenameRef = useRef<(tabId: string, label: string) => void>(() => {});
  const remoteChatCloseRef = useRef<(tabId: string) => void>(() => {});
  const remoteTabOpRef = useRef<(target: { ptyId?: string; tabId?: string }, op: RemoteTabOp) => void>(() => {});
  const remoteNewChatRef = useRef<(cwd: string | null, cli: string, profile: string | null | undefined, inTab?: string) => void>(() => {});
  const remoteResumeRef = useRef<(cwd: string, sessionId: string, cli: string, wslDistro: string | null | undefined, profile: string | null | undefined, view?: "chat" | "terminal", inTab?: string) => void>(() => {});

  useRemoteWindowEvents({
    adoptTabRef,
    selectTabRef,
    latestRef,
    termRefs,
    remoteActionRef,
    remoteProfileLoginRef,
    remoteNewTabRef,
    remoteRenameRef,
    remoteCloseRef,
    remoteChatTerminalRef,
    remoteTerminalChatRef,
    remoteTypedAgentRef,
    remoteChatRenameRef,
    remoteChatCloseRef,
    remoteTabOpRef,
    remoteNewChatRef,
    remoteResumeRef,
  });

  remoteProfileLoginRef.current = (profileId, cli, addAccount) => {
    if (!(AGENT_CLIS as readonly string[]).includes(cli)) return;
    if (!addAccount) {
      void loginProfile(profileId, cli as AgentCli);
      return;
    }
    // Only the account is added here: the phone sees the new entry in the profiles it mirrors and opens its own sign-in dialog for it.
    void addProfileAccount(profileId, cli as AgentCli).catch(() => {});
  };

  /** A profile id or account ref from the phone: "" = the default profile, an unknown one falls back to it, absent = automatic. */
  function remoteProfileId(profile: string | null | undefined): string | null | undefined {
    if (profile == null) return undefined;
    if (profile === "") return null;
    return profileRefExists(getProfilesState(), profile) ? profile : null;
  }

  remoteNewTabRef.current = (cwd, cli, profile, launch) => {
    const profileId = remoteProfileId(profile);
    const shell = launch?.shell && launch.shell !== "system" ? launch.shell : undefined;
    if (cli && (AGENT_CLIS as readonly string[]).includes(cli)) {
      const dir = cwd ?? homeDir;
      // Automatic for an agent: the folder's project default, like a shell tab gets.
      const pick = profileId !== undefined ? Promise.resolve(profileId) : profileForPath(dir);
      // The phone picks terminal or chat itself (its own default view).
      const distro = wslDistroOfPath(dir);
      void pick.then((id) => launchAgentInNewTab(cli as AgentCli, dir, shell ?? (distro ? wslShellId(distro) : undefined), id ?? undefined, true));
    } else {
      // As a local new-tab launch: the shell starts in `cwd` and runs the command (or leaves it typed).
      const id = addTab(cwd ?? undefined, shell, false, profileId);
      if (launch?.command) (launch.typeOnly ? pendingTypedCommandsRef : pendingCommandsRef).current.set(id, launch.command);
    }
  };

  remoteResumeRef.current = (cwd, sessionId, cli, wslDistro, profile, view, inTab) => {
    if (!(AGENT_CLIS as readonly string[]).includes(cli)) return;
    resumeAgentSession(cwd, sessionId, cli as AgentCli, wslDistro ?? undefined, remoteProfileId(profile) ?? undefined, undefined, view, inTab ?? null);
  };

  remoteNewChatRef.current = (cwd, cli, profile, inTab) => {
    if (!(AGENT_CLIS as readonly string[]).includes(cli)) return;
    const profileId = remoteProfileId(profile);
    const dir = cwd ?? homeDir;
    const pick = profileId !== undefined ? Promise.resolve(profileId) : profileForPath(dir);
    void pick.then((id) => {
      // A new conversation asked from a chat stays in that chat's tab, like the History's "new session" here.
      const host = inTab ? latestRef.current.tabs.find((t) => t.id === inTab) : undefined;
      if (host?.kind === "chat" && !host.delegate) void startChatInTab(host.id, { agent: cli as AgentCli, profileId: id ?? undefined });
      else void openChatTab(cli as AgentCli, dir, { profileId: id ?? undefined });
    });
  };

  remoteChatTerminalRef.current = (tabId) => {
    const tab = latestRef.current.tabs.find((t): t is ChatTab => t.id === tabId && t.kind === "chat");
    // Not mid-turn: the terminal would resume a session the agent is still writing (the desktop's own Ctrl+` refuses it too).
    if (!tab || tab.status === "busy" || tab.status === "waiting" || tab.status === "starting") return;
    // `talked === false`: nothing was said, so there is no session to resume.
    if (tab.talked === false || tab.sessionId) switchChatToTerminal(tab, tab.talked === false ? null : (tab.sessionId ?? null));
  };

  remoteTerminalChatRef.current = (ptyId) => {
    let tabId: string | undefined;
    for (const [id, h] of termRefs.current) {
      if (h.getPtyId() === ptyId) tabId = id;
    }
    if (tabId) switchTerminalToChat(tabId);
  };
  remoteTypedAgentRef.current = (ptyId, line) => {
    let tabId: string | undefined;
    for (const [id, h] of termRefs.current) {
      if (h.getPtyId() === ptyId) tabId = id;
    }
    // The client decided it wants a chat; the host decides if the prompt allows it. Otherwise the Enter it held back goes through.
    const opened = !!tabId && S.interceptCommandLine(tabId, line, true);
    void invoke("pty_write", { id: ptyId, data: opened ? "\x03" : "\r" }).catch(() => {});
  };
  remoteChatRenameRef.current = (tabId, label) => {
    if (latestRef.current.tabs.some((t) => t.id === tabId && t.kind === "chat")) renameTab(tabId, label);
  };
  remoteChatCloseRef.current = (tabId) => {
    // Closing the window's last tab would close the window: not from afar.
    if (latestRef.current.tabs.length > 1 && latestRef.current.tabs.some((t) => t.id === tabId && t.kind === "chat")) void closeTab(tabId);
  };
  remoteRenameRef.current = (ptyId, label) => {
    let tabId: string | undefined;
    for (const [id, h] of termRefs.current) {
      if (h.getPtyId() === ptyId) tabId = id;
    }
    if (tabId) renameTab(tabId, label);
  };
  remoteTabOpRef.current = (target, op) => {
    let tabId = target.tabId;
    if (target.ptyId) {
      for (const [id, h] of termRefs.current) {
        if (h.getPtyId() === target.ptyId) tabId = id;
      }
    }
    const tab = tabId ? latestRef.current.tabs.find((t) => t.id === tabId) : undefined;
    if (!tab || (tab.kind !== "terminal" && tab.kind !== "chat")) return;
    if (op.kind === "duplicate") {
      // Same rule as the tab menu: a delegated child's view has no agent of its own to start again.
      if (tab.kind === "terminal" || !tab.delegate) duplicateTab(tab.id);
    } else if (op.kind === "notify") {
      if ((tab.kind === "terminal" || tab.kind === "chat") && !!tab.notifyMuted === op.on) toggleTabNotifications(tab.id);
    } else if (op.kind === "move") {
      // `index` counts the strip's listed tabs; the moves work on all of them.
      const strip = listedTabs(latestRef.current.tabs);
      const dest = strip[Math.min(op.index, strip.length - 1)];
      if (dest && op.wholeGroup) {
        if (tab.group) setTabs((prev) => placeGroup(prev, tab.group!, dest.id));
        return;
      }
      if (dest && op.group !== undefined) {
        const { tabGroups } = latestRef.current;
        const group = op.group || undefined;
        if (!group || tabGroups.some((g) => g.id === group)) setTabs((prev) => placeTab(prev, tabGroups, tab.id, dest.id, group));
        return;
      }
      const to = dest ? latestRef.current.tabs.findIndex((t) => t.id === dest.id) : -1;
      if (to !== -1) reorderTab(tab.id, to);
    } else if (op.kind === "groupCollapse") {
      const gid = tab.group;
      if (!gid) return;
      // The desktop reopens a group holding its active tab (see useShellBase), so collapsing it would flicker back: leave it open.
      const activeGroup = latestRef.current.tabs.find((t) => t.id === latestRef.current.activeTabId)?.group;
      if (op.collapsed && activeGroup === gid) return;
      setTabGroups((prev) => prev.map((g) => (g.id === gid && g.collapsed !== op.collapsed ? { ...g, collapsed: op.collapsed } : g)));
    } else if (op.kind === "color") {
      if (op.color === null) setTabColor(tab.id, undefined);
      else if (isTabColor(op.color)) setTabColor(tab.id, op.color);
    } else if (op.kind === "groupNew") {
      createGroup([tab.id]);
    } else if (op.kind === "groupMove") {
      if (latestRef.current.tabGroups.some((g) => g.id === op.groupId)) moveTabIntoGroup(tab.id, op.groupId);
    } else if (op.kind === "ungroup") {
      if (tab.group) removeTabFromGroup(tab.id);
    } else if (op.kind === "groupUpdate") {
      if (!tab.group) return;
      const patch: { name?: string; color?: TabColor } = {};
      if (typeof op.name === "string") patch.name = op.name;
      if (isTabColor(op.color)) patch.color = op.color;
      if (patch.name !== undefined || patch.color) updateGroup(tab.group, patch);
    } else if (op.kind === "groupDissolve") {
      if (tab.group) ungroupGroup(tab.group);
    }
  };
  remoteCloseRef.current = (ptyId) => {
    let tabId: string | undefined;
    for (const [id, h] of termRefs.current) {
      if (h.getPtyId() === ptyId) tabId = id;
    }
    // Closing the window's last tab would close the window: not from a phone.
    if (tabId && latestRef.current.tabs.length > 1) void closeTab(tabId);
  };
  remoteActionRef.current = (id, ptyId) => {
    const plugin = quickActionIds.includes(id) ? allPlugins.find((p) => p.id === id) : undefined;
    if (!plugin || !isPhoneAction(plugin.action)) return;
    // Plugins act on the active tab: bring the phone's tab forward first and
    // run once the re-render has made it the active one.
    let tabId: string | undefined;
    if (ptyId) {
      for (const [id, h] of termRefs.current) {
        if (h.getPtyId() === ptyId) tabId = id;
      }
    }
    if (tabId && tabId !== latestRef.current.activeTabId) {
      pendingRemoteRunRef.current = { tabId, plugin };
      selectTabRef.current(tabId);
      // If the tab never comes forward, don't run it later on a surprise tab.
      setTimeout(() => {
        if (pendingRemoteRunRef.current?.plugin === plugin) pendingRemoteRunRef.current = null;
      }, 2000);
    } else {
      runPlugin(plugin);
    }
  };
}
