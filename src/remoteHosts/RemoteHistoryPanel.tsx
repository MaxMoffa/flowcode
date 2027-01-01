import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { AGENT_CLIS, type AgentCli } from "../agents/cliInfo";
import { buildHistoryRows, type HistoryEntries, type HistoryRow, type OpenSession } from "../agents/historyRows";
import { HistoryView, type HiddenRowsStore } from "../agents/HistoryView";
import type { HistoryItem } from "../agents/historyDelete";
import { chatKey, ptyKey } from "../../shared/remoteEntries";
import { getRemoteHiddenRows, hideRemoteRows, remoteHiddenKey, remoteHistoryDelete, unhideRemoteRows, useRemoteHiddenRows } from "./remoteHistoryDelete";
import { hostRequest } from "./hostRequest";
import { chatLike, abortExpectedTab, expectNewTab, remoteEntries, terminalLike, selectRemoteKey, sendToHost, useHost, useHostState } from "./remoteHosts";
import { requestRemoteChatClear } from "./remoteChatHandles";
import { useRemoteProfiles } from "./remoteNewTabSource";
import { baseProfileId } from "../profiles/profiles";

const POLL_MS = 15_000;
const EMPTY: HistoryEntries = { claude: [], codex: [], vibe: [], opencode: [], cline: [] };
const isAgentCli = (cli: string | undefined): cli is AgentCli => !!cli && (AGENT_CLIS as readonly string[]).includes(cli);
const statusOf = (s: string | undefined): "busy" | "waiting" | "idle" | undefined => (s === "busy" || s === "waiting" ? s : s === "exited" ? undefined : "idle");
const REMOTE_HIDDEN: HiddenRowsStore = { use: useRemoteHiddenRows, get: getRemoteHiddenRows, hide: hideRemoteRows, unhide: unhideRemoteRows };

/** What the History tab is shown for: the agent tab in front on the other PC. */
export interface RemoteAgentTab {
  cwd: string;
  cli: AgentCli;
  profile?: string;
  sessionId?: string;
  /** How a saved session picked here opens: the same kind of tab as the one in front. */
  view: "chat" | "terminal";
}

/** The sessions of the project the other PC's tab in front works in: saved ones read by that PC plus those open in its tabs. */
export function RemoteHistoryPanel({ hostId, agent, visible }: { hostId: string; agent: RemoteAgentTab; visible: boolean }) {
  const { t } = useI18n();
  const host = useHost(hostId);
  const { chats, tabs, activeKey } = useHostState(hostId);
  const { cwd } = agent;
  const canResume = !!host?.caps.includes("resume");
  const canDelete = !!host?.caps.includes("historyDelete");
  const online = host?.status === "online";
  const [data, setData] = useState<{ cwd: string; roots: string[]; entries: HistoryEntries } | null>(null);
  const [failed, setFailed] = useState(false);
  const [, tick] = useState(0);
  const seq = useRef(0);
  // The profile "New session" runs under: the front tab's until picked otherwise.
  const [profileId, setProfileId] = useState<string | undefined>(agent.profile);
  useEffect(() => setProfileId(agent.profile), [agent.profile, hostId]);
  const remote = useRemoteProfiles(hostId, baseProfileId(profileId));

  const load = useCallback(() => {
    const id = ++seq.current;
    hostRequest(hostId, "history", (requestId) => ({ t: "history", requestId, cwd }))
      .then((m) => {
        const r = m.result;
        if (!r || id !== seq.current) return;
        setFailed(false);
        setData({
          cwd,
          roots: r.roots.length > 0 ? r.roots : [cwd],
          entries: {
            claude: r.claude as HistoryEntries["claude"],
            codex: r.codex as HistoryEntries["codex"],
            vibe: r.vibe as HistoryEntries["vibe"],
            opencode: r.opencode as HistoryEntries["opencode"],
            cline: (r.cline ?? []) as HistoryEntries["cline"],
          },
        });
      })
      // The last list stays on screen; the error only shows when there is none.
      .catch(() => id === seq.current && setFailed(true));
  }, [hostId, cwd]);

  useEffect(() => {
    if (!visible || !online) return;
    load();
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      load();
      tick((n) => n + 1);
    }, POLL_MS);
    return () => {
      clearInterval(timer);
      seq.current++;
    };
  }, [visible, online, load]);

  // Another folder or PC: nothing of the previous list stays.
  const mine = data && data.cwd === cwd ? data : null;

  const rows = useMemo(() => {
    const open: OpenSession[] = [];
    for (const c of chats) {
      if (!isAgentCli(c.agent)) continue;
      open.push({ cli: c.agent, sessionId: c.sessionId ?? "", title: c.label, cwd: c.cwd, wslDistro: null, profile: c.profile ?? null, tabId: chatKey(c.chatId), status: statusOf(c.status), at: null });
    }
    for (const x of tabs) {
      if (!isAgentCli(x.cli)) continue;
      open.push({ cli: x.cli, sessionId: x.sessionId ?? "", title: x.label, cwd: x.cwd, wslDistro: null, profile: x.profile ?? null, tabId: ptyKey(x.ptyId), status: statusOf(x.status), at: null });
    }
    return buildHistoryRows({ entries: mine?.entries ?? EMPTY, roots: mine?.roots ?? [cwd], open });
  }, [mine, cwd, chats, tabs]);

  const keyOf = useCallback((cli: string, sessionId: string) => remoteHiddenKey(hostId, `${cli}:${sessionId}`), [hostId]);

  const openRow = (row: HistoryRow) => {
    // Open there: its tab comes to the front.
    if (row.tabId) return selectRemoteKey(hostId, row.tabId);
    if (!canResume || !row.sessionId) return;
    // Picked from a chat: it shows in that chat's tab, like on this PC (an older PC picks the tab itself).
    const front = agent.view === "chat" ? remoteEntries(tabs, chats).find((e) => e.key === activeKey) : undefined;
    const inChat = front?.kind === "chat" ? front.chat.chatId : undefined;
    const token = expectNewTab(hostId, agent.view === "chat" ? chatLike(row.cli, row.cwd, inChat) : terminalLike(row.cwd, row.cli), undefined, inChat);
    void sendToHost(hostId, { t: "resume", cwd: row.cwd, sessionId: row.sessionId, cli: row.cli, ...(row.wslDistro ? { wslDistro: row.wslDistro } : {}), ...(row.profile ? { profile: row.profile } : {}), view: agent.view, ...(inChat ? { inChat } : {}) }).then((ok) => {
      if (!ok) abortExpectedTab(hostId, token);
    });
  };

  /** Deletes on the PC (chats open in one of its tabs are never deleted); resolves with the session ids that failed. */
  const deleteItems = async (items: HistoryItem[]) => new Set((await remoteHistoryDelete(hostId, items)).failed.map((f) => f.sessionId));

  const newSession = (cli: AgentCli, profile: string | undefined) => {
    const front = remoteEntries(tabs, chats).find((e) => e.key === activeKey);
    const failed = (token: number) => (ok: boolean) => {
      if (!ok) abortExpectedTab(hostId, token);
    };
    // Like on this PC: an idle chat of the same agent starts its new conversation in place (a /clear).
    if (agent.view === "chat" && front?.kind === "chat" && cli === agent.cli && profile === agent.profile && front.chat.agent === cli && front.chat.status !== "busy" && front.chat.status !== "waiting" && host?.caps.includes("chatClear")) {
      const chatId = front.chat.chatId;
      if (requestRemoteChatClear(hostId, chatId)) return;
      const token = expectNewTab(hostId, chatLike(cli, cwd, chatId), chatId);
      void sendToHost(hostId, { t: "chatclear", chatId }).then(failed(token));
      return;
    }
    // A terminal in front: the agent starts in a new terminal tab.
    if (agent.view === "terminal") {
      const token = expectNewTab(hostId, terminalLike(cwd, cli));
      void sendToHost(hostId, { t: "newtab", cli, cwd, ...(profile != null && host?.caps.includes("newTabProfile") ? { profile } : {}) }).then(failed(token));
      return;
    }
    // From a chat the new conversation takes its tab, the one it shows stays in the History (an older PC opens a new tab).
    const inChat = front?.kind === "chat" ? front.chat.chatId : undefined;
    const token = expectNewTab(hostId, chatLike(cli, cwd, inChat), undefined, inChat);
    void sendToHost(hostId, { t: "newchat", cli, cwd, ...(profile != null ? { profile } : {}), ...(inChat ? { inChat } : {}) }).then(failed(token));
  };

  return (
    <HistoryView
      rows={rows}
      pending={!mine && online && !failed}
      error={failed && !mine ? t("remoteHosts.history.error") : undefined}
      projectCwd={cwd}
      currentSessionId={agent.sessionId}
      hidden={REMOTE_HIDDEN}
      keyOf={keyOf}
      openRow={openRow}
      canOpen={(row) => !!row.tabId || canResume}
      deleteItems={canDelete ? deleteItems : undefined}
      deleteDisabled={!online}
      newSession={{
        currentCli: agent.cli,
        clis: remote.agents,
        profileId,
        currentProfileId: agent.profile,
        profilePicker: remote.hasProfiles && !!host?.caps.includes("newTabProfile"),
        accounts: remote.hasAccounts,
        profilesData: remote.state,
        onProfileChange: setProfileId,
        onNew: (cli, profile) => newSession(cli, profile),
        disabled: !online,
      }}
    />
  );
}
