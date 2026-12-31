import { useChatCalls } from "../calls/useChatCalls";
import { Suspense, memo, useCallback, useDeferredValue, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useI18n } from "../i18n";
import { CLI_INFO, cliName, type AgentCli } from "../agents/cliInfo";
import { agentCliIcon } from "../plugins/icons";
import { FileLinkWslContext } from "../lib/fileLinks";
import { basename } from "../lib/path";
import type { ChatStatus } from "../chat/chatTypes";
import { delegatesOf, type DelegateInfo } from "../chat/chatModel";
import { publishTabDelegation } from "../chat/delegateStore";
import { interruptDelegates, recordDelegates } from "../agents/delegateHistory";
import { useChat } from "../chat/useChat";
import { ChatSkeleton } from "../chat/ChatItems";
import { LocalChatImageProvider } from "../chat/chatImages";
import { LocalMcpIconProvider } from "../chat/mcpIconLoader";
import { subagentHeader, useOpenSubagent } from "../chat/useOpenSubagent";
import "../chat/chat.css";
import "./builtins";
import { AgentHeader } from "./AgentHeader";
import { AddFolderStrip } from "./AddFolderStrip";
import { AgentContextPill } from "../agents/AgentContextPill";
import { CopyIcon, HandoffIcon, SessionMenuHead, StopIcon, ViewSwitch, viewIcon } from "./SessionMenu";
import { HandoffPanel } from "../chat/HandoffPanel";
import { canHandOver } from "../chat/handoffFlow";
import { entryForRef, useProfiles } from "../profiles/profiles";
import type { HandoffMode } from "../../shared/handoff";
import type { ProfileEntry } from "../profiles/profiles";
import { agentView, resolveAcpView, useAgentViews, viewLabel } from "./registry";
import { isProviderAuthError } from "../../shared/providerAuth";
import { OfflineIcon } from "../net/OfflineIcon";
import { DiagnosisBanner, DiagnosisReportContext } from "../crash/DiagnosisChatParts";
import { reportDiagnosisChat, type ChatDiagnosis } from "../crash/diagnosis";
import type { AgentViewProps } from "./types";

interface AgentSessionViewProps {
  agent: AgentCli;
  cwd: string;
  profileId?: string;
  /** Resumes this session instead of starting a new one. */
  resumeSessionId?: string;
  /** The resumed session must load: fail rather than start a fresh one (a terminal handing its agent over). */
  strictResume?: boolean;
  /** The shell id the agent runs where (see `ChatTab.shell`); absent = the configured shell. */
  shell?: string;
  /** When the tab's conversation last had real activity (ms epoch), for a resumed chat: the replayed events only carry the load time. */
  lastActiveAt?: number;
  /** Shows a delegated child's chat that already runs (read-only, owned by its orchestrator) instead of starting one; closing the tab only detaches. */
  attachChatId?: string;
  /** See `useChat`'s `rejoinChatId`. */
  rejoinChatId?: string;
  /** The WSL distro the attached chat runs in. */
  attachWslDistro?: string | null;
  /** The tab this session is the shown conversation of: it publishes its delegation state for the agents panel under it. */
  tabId?: string;
  /** The app tab the session lives in, shown or not: pages its agent opens wait for that tab. */
  openTabId?: string;
  /** A delegate card or request asked for its chat: opens its tab, next to this one. */
  onOpenDelegate?: (delegate: DelegateInfo, wslDistro: string | null) => void;
  /** The registered view the session is shown with (absent: the default). */
  viewId?: string;
  /** The chat investigates a crash (see src/crash): it gets the diagnosis tool, a banner, and its first message goes out by itself. */
  diagnosis?: ChatDiagnosis;
  /** A message to send once the agent is up (no banner, no tool, nothing auto-allowed); `onFirstPromptSent` tells the tab it went. */
  firstPrompt?: string;
  onFirstPromptSent?: () => void;
  /** Another tab is in front: the view stays mounted (the agent keeps running). */
  hidden: boolean;
  /** The tab's name, shown in the header. */
  title: string;
  onSessionId: (id: string) => void;
  onStatus: (status: ChatStatus, error?: string | null) => void;
  /** The ACP version the agent speaks for this chat (2 under the experimental flag); null when unknown. */
  onAcpVersion: (acpVersion: number | null) => void;
  onViewChange: (viewId: string) => void;
  /** Whether the session has a conversation to resume: true once the first prompt was sent, false when a resume fell back to a fresh session. */
  onTalked: (talked: boolean) => void;
  /** The conversation was cleared (a new session in the same view): what the tab remembers of the old one goes. */
  onCleared: () => void;
  /** The view hands over how to end its agent (null when it goes): the terminal taking the session over waits for it. */
  onCloser: (closer: { close: () => Promise<void>; restart: () => void; clear: () => void; compact: () => void } | null) => void;
  /** Opens the session in a terminal tab: resumes `sessionId`, or starts a fresh one when it is null (nothing was said yet, so there is nothing on disk to resume). */
  onSwitchToTerminal: (sessionId: string | null, wslDistro?: string | null) => void;
  /** Opens a file of the project in an editor tab. */
  onOpenFile: (path: string) => void;
  /** Runs the agent's sign-in command in a terminal. */
  onOpenLogin: (command: string) => void;
  /** Account rotation (see `AgentViewProps`). */
  rotations?: AgentViewProps["rotations"];
  onSwitchAccount?: AgentViewProps["onSwitchAccount"];
  onHandoffAgent?: AgentViewProps["onHandoffAgent"];
  onSwitchSettled?: AgentViewProps["onSwitchSettled"];
  onOpenPrevious?: AgentViewProps["onOpenPrevious"];
}

/** Hosts a session with a coding agent: owns the session and the header with
 * its discreet session menu, and shows the conversation through the
 * registered view picked for it (see src/agentViews). */
function AgentSessionViewInner({
  agent,
  cwd,
  profileId,
  resumeSessionId,
  strictResume,
  shell,
  lastActiveAt,
  attachChatId,
  rejoinChatId,
  attachWslDistro,
  tabId,
  openTabId,
  onOpenDelegate,
  viewId,
  diagnosis,
  firstPrompt,
  onFirstPromptSent,
  hidden,
  title,
  onSessionId,
  onStatus,
  onAcpVersion,
  onViewChange,
  onTalked,
  onCleared,
  onCloser,
  onSwitchToTerminal,
  onOpenFile,
  onOpenLogin,
  rotations,
  onSwitchAccount,
  onHandoffAgent,
  onSwitchSettled,
  onOpenPrevious,
}: AgentSessionViewProps) {
  const { t, language } = useI18n();
  const views = useAgentViews();
  const chat = useChat({ agent, cwd, profileId, resumeSessionId, strictResume, shell, attachChatId, rejoinChatId, attachWslDistro, openTabId, diagnosisId: diagnosis?.reportId, hidden, initialActivityAt: lastActiveAt, onSessionId, onStatus });
  const { model, phase, error, sessionId, acpVersion } = chat;
  // The header's popover shows the protocol version: reported to the tab, which publishes it with the agent in front.
  useEffect(() => {
    onAcpVersion(acpVersion);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acpVersion]);
  // A new chat starting shows the conversation (the frog's pond); a resumed one shows it as soon as there is
  // something to show (the saved preview, or messages), and ghost bubbles until then.
  const previewing = (chat as { previewing?: boolean }).previewing ?? false;
  const showView = phase === "ready" || (phase === "starting" && (!chat.resumed || previewing || model.items.length > 0));
  // Keep the composer mounted while restarting so its unsent draft and attachments survive authentication.
  const mountedViewRef = useRef(false);
  if (showView) mountedViewRef.current = true;
  const label = CLI_INFO[agent].label;
  const folder = basename(cwd);
  const subtitle = title === label ? folder : `${label} · ${folder}`;
  const status: ChatStatus = phase === "failed" ? "exited" : model.status;
  const working = status === "busy" || status === "waiting";
  // The first start downloads the adapter only when Flowcode has none installed yet.
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    if (phase !== "starting") return;
    let live = true;
    invoke<boolean>("chat_adapter_ready", { agent })
      .then((ready) => live && setDownloading(!ready))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [phase, agent]);
  // The agents panel and the History read the delegation state from here.
  // A resumed chat with nothing to show yet: ghost bubbles (not the spinner) while the history loads, unless the adapter is downloading.
  const ghosts = phase === "starting" && !!chat.resumed && !downloading && !previewing && model.items.length === 0;
  // The delegation bookkeeping is not urgent: it follows the stream at low priority instead of running on every event.
  const { delegateRequests, task } = model;
  const modelItems = useDeferredValue(model.items);
  // A diagnosis chat: the first message (the crash and what to find out) goes out once the agent is up, and the crash dialog follows its progress.
  const diagnosisId = diagnosis?.reportId;
  const diagnosisPrompt = diagnosis?.prompt;
  const promptSentRef = useRef(false);
  useEffect(() => {
    if (!diagnosisPrompt || promptSentRef.current || phase !== "ready") return;
    promptSentRef.current = true;
    chat.send(diagnosisPrompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagnosisPrompt, phase]);
  // A plain first message (see ChatTab.firstPrompt): once per view, and the tab forgets it so a remount never repeats it.
  const firstSentRef = useRef(false);
  useEffect(() => {
    if (!firstPrompt || firstSentRef.current || phase !== "ready") return;
    firstSentRef.current = true;
    chat.send(firstPrompt);
    onFirstPromptSent?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstPrompt, phase]);
  useEffect(() => {
    if (diagnosisId) reportDiagnosisChat(diagnosisId, status);
  }, [diagnosisId, status]);
  useEffect(() => (diagnosisId ? () => reportDiagnosisChat(diagnosisId, "closed") : undefined), [diagnosisId]);
  useChatCalls(agent, openTabId, model.items, { permission: chat.answerPermission, ask: chat.answerAsk }, chat.attached, { parked: !tabId, sessionId });
  useEffect(() => {
    if (!tabId) return;
    const delegates = delegatesOf(modelItems);
    publishTabDelegation(tabId, { delegates, requests: delegateRequests, task, wslDistro: chat.wslDistro, ended: status === "exited" });
    if (sessionId && !chat.attached) {
      recordDelegates(sessionId, delegates);
      if (status === "exited") interruptDelegates(sessionId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, modelItems, delegateRequests, task, sessionId, chat.wslDistro, status]);
  useEffect(() => (tabId ? () => publishTabDelegation(tabId, null) : undefined), [tabId]);
  useEffect(() => {
    if (!chat.chatId || !sessionId || chat.attached) return;
    return () => interruptDelegates(sessionId);
  }, [chat.chatId, sessionId, chat.attached]);
  const nav = useOpenSubagent(model.items, hidden);
  const subHeader = nav.sub ? subagentHeader(nav.sub, nav.back) : null;
  const current = resolveAcpView(viewId);
  const View = current.component;

  // A conversation exists once a prompt was sent, or when the chat resumed one
  // (`chat.resumed`: `resumeSessionId` at mount - it also fills in later with
  // the new session's own id). A resume whose load failed fell back to a new,
  // empty session: nothing to resume there.
  const talked = (chat.resumed && (phase !== "ready" || chat.loaded)) || model.items.some((item) => item.type === "user");
  useEffect(() => {
    onTalked(talked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [talked]);
  // Whoever cleared the conversation, the tab forgets what came before it (the chats a handoff left, the account dividers).
  const clearSeenRef = useRef(chat.clearCount);
  useEffect(() => {
    if (clearSeenRef.current === chat.clearCount) return;
    clearSeenRef.current = chat.clearCount;
    onCleared();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.clearCount]);
  // A phone sending "/clear" for this chat.
  const { chatId, clear: clearChat } = chat;
  const clearRef = useRef(clearChat);
  clearRef.current = clearChat;
  useEffect(() => {
    if (!chatId) return;
    const unlisten = getCurrentWebviewWindow().listen<{ chatId: string }>("remote://chat-clear", (e) => {
      if (e.payload.chatId === chatId) clearRef.current();
    });
    return () => {
      unlisten.then((off) => off());
    };
  }, [chatId]);
  // Handing the chat to another agent: the view (ChatBody) registers how to start it, the menu's panel and a phone's request call it.
  const handoffStartRef = useRef<((entry: ProfileEntry, mode: HandoffMode | "native") => boolean) | null>(null);
  const profilesState = useProfiles();
  const profilesRef = useRef(profilesState);
  profilesRef.current = profilesState;
  const [handoffPanel, setHandoffPanel] = useState(false);
  const [menuSignal, setMenuSignal] = useState(0);
  const handoffAllowed = !chat.attached && !model.task && !!onSwitchAccount && !!onHandoffAgent;
  const openHandoff = useCallback(() => {
    setHandoffPanel(true);
    setMenuSignal((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!chatId || !handoffAllowed) return;
    const unlisten = getCurrentWebviewWindow().listen<{ tabId?: string; chatId?: string; cli: AgentCli; profile: string | null; mode: HandoffMode | "native" }>("remote://chat-handoff", (e) => {
      const p = e.payload;
      if (!(p.chatId === chatId || (tabId && p.tabId === tabId))) return;
      const entry = entryForRef(profilesRef.current, p.profile, p.cli);
      if (entry) handoffStartRef.current?.(entry, p.mode);
    });
    return () => {
      unlisten.then((off) => off());
    };
  }, [chatId, tabId, handoffAllowed]);
  const handoffPanelOf = (onBack: () => void, onDone: () => void) => (
    <HandoffPanel
      agent={agent}
      profileId={chat.profileId}
      canStart={canHandOver(model.status, model.items)}
      onBack={onBack}
      onStart={(entry, mode) => {
        if (handoffStartRef.current?.(entry, mode)) onDone();
      }}
    />
  );
  const { close: closeChat, restart: restartChat, send: sendChat } = chat;
  // A phone reopening this chat (the agent restarts on the same session, re-reading its connectors).
  const reopenRef = useRef(restartChat);
  reopenRef.current = restartChat;
  // Mid-turn the restart waits for the turn to end, then happens once.
  const workingRef = useRef(working);
  workingRef.current = working;
  const reopenPendingRef = useRef(false);
  useEffect(() => {
    if (!chatId) return;
    const unlisten = getCurrentWebviewWindow().listen<{ chatId: string }>("remote://chat-reopen", (e) => {
      if (e.payload.chatId !== chatId) return;
      if (workingRef.current) reopenPendingRef.current = true;
      else reopenRef.current?.();
    });
    return () => {
      reopenPendingRef.current = false;
      unlisten.then((off) => off());
    };
  }, [chatId]);
  useEffect(() => {
    if (working || !reopenPendingRef.current) return;
    reopenPendingRef.current = false;
    reopenRef.current?.();
  }, [working]);
  // The agent panel's "compact": "/compact" goes out as a normal prompt, like the composer's.
  const compactChat = useCallback(() => sendChat("/compact"), [sendChat]);
  useEffect(() => {
    onCloser({ close: closeChat, restart: restartChat, clear: clearChat, compact: compactChat });
    return () => onCloser(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closeChat, restartChat, clearChat, compactChat]);
  /** Switching needs the session id only when there is a conversation to resume, and never mid-turn: the terminal would resume a session the agent is still writing. */
  // Not while starting either: the agent is still being spawned (and, resumed, loading the session), and the terminal would race it for the session.
  // Not for an attached delegate: its session is its orchestrator's, there is nothing here to hand to a terminal.
  const canSwitch = !chat.attached && phase !== "starting" && !working && (!talked || !!sessionId);
  const switchToTerminal = () => onSwitchToTerminal(talked ? (sessionId ?? null) : null, chat.wslDistro);

  function onViewKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.ctrlKey && e.shiftKey && e.code === "KeyH" && handoffAllowed) {
      e.preventDefault();
      openHandoff();
      return;
    }
    if (e.ctrlKey && e.key === "`" && canSwitch) {
      e.preventDefault();
      switchToTerminal();
    }
  }

  /** A view asking for another one; the terminal is a tab of its own. */
  function switchView(id: string) {
    const target = agentView(id);
    if (!target) return;
    if (target.transport === "pty") {
      if (canSwitch) switchToTerminal();
    } else {
      onViewChange(id);
    }
  }

  const authRequired = (chat.authRequired || (phase === "failed" && !!error && isProviderAuthError(error))) && !chat.offline;
  const offlineFailed = phase === "failed" && !authRequired && (chat.networkFailed || chat.offline);

  return (
    <FileLinkWslContext.Provider value={chat.wslDistro ?? null}>
      <LocalChatImageProvider chatId={chat.chatId}>
        <LocalMcpIconProvider chatId={chat.chatId}>
        <div className="chat-view" style={hidden ? { display: "none" } : undefined} onKeyDown={onViewKeyDown}>
          <AgentHeader icon={agentCliIcon(agent)} title={title} subtitle={subtitle} status={status} extra={<AgentContextPill tabId={tabId} />} openSignal={menuSignal} onMenuOpen={(open) => { if (!open) setHandoffPanel(false); }} subagent={subHeader} tag={model.task ? { text: t("chat.delegate.from", { agent: cliName(model.task.parentAgent) }), title: t("chat.delegate.fromHint") } : null}>
            {(close) => {
              const menuAction = (action: () => void) => {
                close();
                action();
              };
              if (handoffPanel) {
                return handoffPanelOf(() => setHandoffPanel(false), close);
              }
              return (
                <>
                  <SessionMenuHead title={title} lines={[`${label} · ${folder}`]} path={cwd} />
                  <ViewSwitch
                    label={t("agentViews.viewAs")}
                    options={views
                      .filter((view) => view.devices.includes("desktop"))
                      .map((view) => ({
                        id: view.id,
                        label: viewLabel(view, t, language),
                        icon: viewIcon(view),
                        checked: view.transport !== "pty" && view.id === current.id,
                        disabled: view.transport === "pty" && !canSwitch,
                        onPick: () => {
                          if (view.transport === "pty") menuAction(switchToTerminal);
                          else if (view.id === current.id) close();
                          else menuAction(() => onViewChange(view.id));
                        },
                      }))}
                    hint={working ? <span>{t("chat.menu.stopFirst")}</span> : <><span>{t("agentViews.switchHint")}</span><kbd>Ctrl+`</kbd></>}
                  />
                  <div className="chat-menu-sep" role="separator" />
                  <button type="button" role="menuitem" className="chat-menu-item" disabled={!handoffAllowed} onClick={() => setHandoffPanel(true)}>
                    <HandoffIcon />
                    <span>{t("chat.handoff.menu")}</span>
                    <kbd className="chat-menu-kbd">Ctrl+Shift+H</kbd>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    disabled={!sessionId}
                    onClick={() => menuAction(() => sessionId && void navigator.clipboard.writeText(sessionId).catch(() => {}))}
                  >
                    <CopyIcon />
                    <span>{t("chat.menu.copyId")}</span>
                  </button>
                  <div className="chat-menu-sep" role="separator" />
                  <button type="button" role="menuitem" className="chat-menu-item is-danger" disabled={!working} onClick={() => menuAction(chat.cancel)}>
                    <StopIcon />
                    <span>{t("chat.menu.stop")}</span>
                  </button>
                </>
              );
            }}
          </AgentHeader>
          {!model.task && !hidden && <AddFolderStrip tabId={tabId} cwd={cwd} shell={shell} />}

          {diagnosis && <DiagnosisBanner when={diagnosis.when} reportId={diagnosis.reportId} />}
          {authRequired && showView && (
            <div className="chat-auth-banner" role="alert">
              <span className="chat-auth-symbol" aria-hidden="true">!</span>
              <div><strong>{t("chat.auth.title", { agent: label })}</strong><p>{t("chat.auth.body", { agent: label })}</p></div>
              <button type="button" className="chat-btn is-primary" onClick={() => onOpenLogin(CLI_INFO[agent].loginCommand)}>{t("chat.auth.open")}</button>
            </div>
          )}
          {mountedViewRef.current && (
            <div style={{ display: showView ? "contents" : "none" }}>
            {View && (
              <DiagnosisReportContext.Provider value={diagnosisId}>
              <Suspense fallback={null}>
                <View session={chat} agent={agent} hidden={hidden || !showView} cwd={cwd} title={title} onSwitchView={switchView} onOpenFile={onOpenFile} openSubagent={nav.sub} onOpenSubagent={nav.open} onOpenDelegate={onOpenDelegate ? (delegate) => onOpenDelegate(delegate, chat.wslDistro) : undefined} rotations={rotations} onSwitchAccount={onSwitchAccount} onHandoffAgent={onHandoffAgent} onSwitchSettled={onSwitchSettled} onOpenPrevious={onOpenPrevious} handoffStartRef={handoffStartRef} renderHandoff={handoffAllowed ? ({ onBack, onDone }) => handoffPanelOf(onBack, onDone) : undefined} />
              </Suspense>
              </DiagnosisReportContext.Provider>
            )}
            </div>
          )}
          {!showView && (
            <div className="chat-column-wrap">
            {ghosts && <div className="chat-loadbar" role="progressbar" aria-busy="true" aria-label={t("chat.starting", { agent: label })} />}
            <div className="chat-column">
              <div className="chat-content">
              {phase === "starting" && (downloading || !chat.resumed) && (
                <div className="chat-state">
                  <span className="chat-spinner" aria-hidden="true" />
                  <div>{t("chat.starting", { agent: label })}</div>
                  {downloading && <div className="chat-state-hint">{t("chat.starting.hint")}</div>}
                </div>
              )}
              {ghosts && <ChatSkeleton />}
              {phase === "failed" && (
                <div className={`chat-state${authRequired ? " chat-auth-callout" : offlineFailed ? " chat-offline-callout" : ""}`}>
                  {offlineFailed ? (
                    <>
                      <div className="chat-state-title">{t("chat.offline.title")}</div>
                      <span className="chat-offline-symbol" aria-hidden="true"><OfflineIcon size={16} /></span>
                      <div>{t("chat.offline.body", { agent: label })}</div>
                      <div className="chat-state-actions">
                        <button type="button" className="chat-btn is-primary" onClick={chat.restart}>
                          {t("chat.offline.retry")}
                        </button>
                      </div>
                      <div className="chat-offline-waiting"><span className="chat-offline-dot" aria-hidden="true" />{t("chat.offline.waiting")}</div>
                    </>
                  ) : authRequired ? (
                    <>
                      <div className="chat-state-title">{t("chat.auth.title", { agent: label })}</div>
                      <span className="chat-auth-symbol" aria-hidden="true">!</span>
                      <div>{t("chat.auth.body", { agent: label })}</div>
                      <div className="chat-state-actions">
                        <button type="button" className="chat-btn is-primary" onClick={() => onOpenLogin(CLI_INFO[agent].loginCommand)}>
                          {t("chat.auth.open")}
                        </button>
                        <button type="button" className="chat-btn" onClick={chat.restart}>
                          {t("chat.retry")}
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="chat-state-title">{t("chat.failed")}</div>
                      <div className="chat-error" role="alert">
                        {error}
                      </div>
                      <div className="chat-state-actions">
                        <button type="button" className="chat-btn is-primary" onClick={chat.restart}>
                          {t("chat.retry")}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
              </div>
              {ghosts && (
                <div className="chat-footer">
                  <div className="chat-composer-wrap">
                    <div className="chat-composer">
                      <div className="chat-input-row">
                        <textarea className="chat-input" rows={1} disabled aria-label={t("chat.composer.label")} placeholder={t("chat.composer.placeholder")} />
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
            </div>
          )}
        </div>
        </LocalMcpIconProvider>
      </LocalChatImageProvider>
    </FileLinkWslContext.Provider>
  );
}

// Memoized: the app passes it stable props, so a hidden chat does not re-render on every App render.
export const AgentSessionView = memo(AgentSessionViewInner);
