// The React side of P4: keeps Flow's agent told what the page shows (`view`) and gives it the actions. Rendered inside
// <FlowBridge/>, so only in Flow; everything calls the functions the buttons call (see `AgentDeps`).
import { useEffect, useRef, useState } from "react";
import { AGENT_CLIS, type AgentCli } from "../../agents/cliInfo";
import { remoteGitBackend } from "../../remoteHosts/remoteGit";
import { remoteChatApi, watchRemoteChats } from "../../remoteHosts/remoteChatHandles";
import { closeRemoteEntry, hostStateOf, remoteEntries, selectRemoteKey, sendToHost, useHost, useHostState } from "../../remoteHosts/remoteHosts";
import { WEB_HOST_ID } from "../isWeb";
import { flowClient } from "./flowState";
import { buildActions, buildView, createViewPusher, guardWrites, type AgentDeps, type PanelName } from "./spaceAgent";
import { followTerminals, terminalTail } from "./terminalFeed";

/** The panels of the app the page can show, handed over by App. */
export interface PanelControls {
  sidebarVisible: boolean;
  sidebarTab: string;
  setSidebarTab: (tab: "history" | "explorer" | "agent") => void;
  toggleSidebar: () => void;
  browserOpen: boolean;
  toggleBrowser: () => void;
}

export function useFlowAgent(panels: PanelControls | undefined) {
  const client = flowClient();
  const { tabs, chats, activeKey } = useHostState(WEB_HOST_ID);
  const host = useHost(WEB_HOST_ID);
  const caps = host?.caps ?? [];
  const capsRef = useRef(caps);
  capsRef.current = caps;
  const panelsRef = useRef(panels);
  panelsRef.current = panels;
  const [chatTick, setChatTick] = useState(0);
  useEffect(() => watchRemoteChats(() => setChatTick((n) => n + 1)), []);
  useEffect(() => followTerminals(WEB_HOST_ID), []);

  const deps = useRef<AgentDeps | null>(null);
  if (!deps.current) {
    deps.current = {
      entries: () => {
        const s = hostStateOf(WEB_HOST_ID);
        return remoteEntries(s.tabs, s.chats);
      },
      activeKey: () => hostStateOf(WEB_HOST_ID).activeKey,
      caps: () => capsRef.current,
      select: (key) => selectRemoteKey(WEB_HOST_ID, key),
      start: (launch) => {
        const agent = launch.agent;
        if (agent && !(AGENT_CLIS as readonly string[]).includes(agent)) throw new Error(`Unknown agent "${agent}".`);
        // Loaded when first needed: the new-tab source pulls in stores that want a window.
        const caps = capsRef.current;
        void import("../../remoteHosts/remoteNewTabSource").then((m) => m.startOnHost(WEB_HOST_ID, caps, { cwd: launch.cwd, command: launch.command, agent: agent as AgentCli | undefined }));
      },
      rename: (entry, label) => (entry.kind === "pty" ? sendToHost(WEB_HOST_ID, { t: "rename", ptyId: entry.tab.ptyId, label }) : sendToHost(WEB_HOST_ID, { t: "chatrename", chatId: entry.chat.chatId, label })),
      closeEntry: (entry) => closeRemoteEntry(WEB_HOST_ID, entry),
      input: (ptyId, data) => sendToHost(WEB_HOST_ID, { t: "input", ptyId, data }),
      chat: (chatId) => remoteChatApi(WEB_HOST_ID, chatId),
      tail: terminalTail,
      git: remoteGitBackend(WEB_HOST_ID),
      panels: {
        current: () => {
          const p = panelsRef.current;
          return { sidebar: p?.sidebarVisible ? p.sidebarTab : null, browser: !!p?.browserOpen };
        },
        show: (panel: PanelName) => {
          const p = panelsRef.current;
          if (!p) throw new Error("The panels are not ready.");
          if (panel === "browser") {
            if (!p.browserOpen) p.toggleBrowser();
            return;
          }
          p.setSidebarTab(panel);
          if (!p.sidebarVisible) p.toggleSidebar();
        },
      },
      settle: (ms) => new Promise((ok) => setTimeout(ok, ms)),
    };
  }

  // The view: always the screen as it is, pushed on every change (debounced) and right after a route.
  const pusher = useRef<ReturnType<typeof createViewPusher> | null>(null);
  useEffect(() => {
    if (!client) return;
    const p = createViewPusher(() => client.view(buildView(deps.current!)));
    pusher.current = p;
    p.schedule();
    const off = client.onRoute(() => p.now());
    return () => {
      off();
      p.cancel();
      pusher.current = null;
    };
  }, [client]);
  const sidebar = panels?.sidebarVisible ? panels.sidebarTab : null;
  const browser = !!panels?.browserOpen;
  useEffect(() => {
    pusher.current?.schedule();
  }, [client, tabs, chats, activeKey, sidebar, browser, chatTick]);

  // The actions, and the agent's mark: a tint on the front tab while it works, and no writing while the user types.
  const typedAt = useRef(0);
  useEffect(() => {
    if (!client) return;
    const offs = guardWrites(buildActions(deps.current!), () => typedAt.current).map((a) => client.action(a.name, a));
    const onKey = (ev: KeyboardEvent) => {
      if (ev.isTrusted && !ev.ctrlKey && !ev.metaKey && !ev.altKey) typedAt.current = Date.now();
    };
    window.addEventListener("keydown", onKey, true);
    const offAgent = client.onAgent((name) => {
      if (name) document.documentElement.dataset.flowAgent = name;
      else delete document.documentElement.dataset.flowAgent;
    });
    return () => {
      offs.forEach((off) => off());
      window.removeEventListener("keydown", onKey, true);
      offAgent();
      delete document.documentElement.dataset.flowAgent;
    };
  }, [client]);
}
