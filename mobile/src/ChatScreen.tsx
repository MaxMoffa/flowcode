import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import "./terminal.css";
import "./chat.css";
import type { ChatAttachmentRef, ChatInfo } from "../../shared/remote-types";
import { ChatBody, SubagentBody } from "./ChatBody";
import { ChatHistorySheet } from "./ChatHistorySheet";
import { HandoffSheet } from "./HandoffSheet";
import { prevSessionId } from "./handoffSegments";
import { useHandoffHistory } from "./useHandoffHistory";
import { ChatImagesProvider } from "./ChatImage";
import { McpIconSource } from "../../shared/mcpIcons";
import { mcpIconLoader } from "./mcpIcons";
import { useBackHandler, useEscape } from "./back";
import { FrogThinking } from "../../shared/FrogThinking";
import { SubagentTray } from "../../shared/SubagentTray";
import { toolTitleText } from "../../src/chat/mcpToolLabel";
import type { AnnotationMark } from "../../src/chat/annotate/marks";
import { TerminalJump, TerminalsContext } from "./ChatTerminals";
import { ChatActivity } from "./ChatActivity";
import { shownWaits, waitOutput } from "../../src/chat/waitView";
import { ChatSkeleton } from "./ChatOpening";
import { backgroundTerminals, type BackgroundTerminal } from "../../src/chat/backgroundTerminals";
import { ChatEmptyFrog } from "../../src/chat/ChatEmptyFrog";
import { ChatComposer, type ChatComposerHandle } from "./ChatComposer";
import { CHAT_VIEW, ChatMenu, TERMINAL_VIEW, type ViewChoice } from "./ChatMenu";
import { AskPanel } from "./ChatAsk";
import { ChatPondEnd } from "./ChatPondEnd";
import { PermissionBar } from "./ChatPermission";
import { BrowserConsentBar } from "./ChatBrowserConsent";
import { ChatPluginView } from "./ChatPluginView";
import { Browser } from "./Browser";
import { ChatFileLinks } from "./ChatMarkdown";
import { fileLinkPage } from "./agentPreview";
import { localLinkPage, pageLabel, type Page } from "./browserUrl";
import { useChatBrowser } from "./useChatBrowser";
import { chatModels, chatModes, chatThought, chatStatus, emptySession, pendingAsks, pendingPermissions } from "./chatSession";
import { useTwoFingerSwipe } from "./chatSwipe";
import { useCacheWarning } from "../../src/chat/useCacheWarning";
import { loadChatCacheInfo } from "./chatCacheInfo";
import { dismissHoldTip, useHoldTipSeen } from "./holdTip";
import { answerChatAsk, answerChatPermission, cancelChat, clearChat, closeChatTab, forceChatPrompt, loadOlderChat, consumeClear, lastChatViews, recentClearTab, renameChat, sendChatPrompt, setChatDefault, setChatMode, setChatGoal, setChatModel, setChatThought, unqueueChatPrompt, resumeChat, onNewChatEvents, useChatInfo, useChatSession, useFollowChat } from "./chats";
import { normalizeDefaults } from "../../src/chat/chatModel";
import { agentName, shortCwd } from "./common";
import { defaultViewFor } from "./defaultView";
import { lastInWindow } from "./homeSessions";
import { buzzForChatEvent, tapFeedback } from "./haptics";
import { speechLocale, t } from "./i18n";
import { AgentLogo, AgentsIcon, BackIcon, ArrowDownIcon, ChevronDownIcon, CloseIcon, CopyIcon, GlobeIcon, HistoryIcon, PencilIcon, SendIcon, StopIcon, Svg, SwapIcon } from "./icons";
import { attachStore } from "./useAttachments";
import { ImageAnnotator } from "./ImageAnnotator";
import { setChatTabShown, showToast, useRemoteSelector, useSupports } from "./remote";
import { SessionMenu, SessionTop, ToolsMenu, type MenuRow } from "./SessionTop";
import { TermAgents } from "./TermAgents";
import { openLink, TermLink } from "./TermLink";
import { useTerminalViewport } from "./termViewport";
import { useReadyViews, viewFits, viewLabel } from "./viewCache";
import { useWide } from "./wide";
import { useCompactChat } from "./useCompactChat";
import "./compact-chat.css";
import { ProviderAuthNotice } from "./ProviderAuth";
import { isProviderAuthError } from "../../shared/providerAuth";
import { limitOf } from "../../src/chat/chatLimit";
import { findSubagent, isGuardianReview, nestSubagents, subagentInfo, subagentState } from "../../src/chat/chatTimeline";

/** Distance from the end of the thread that still counts as "at the bottom". */
const BOTTOM_SLACK = 80;
const NO_TERMINALS: ReadonlyMap<string, BackgroundTerminal> = new Map();
const NO_SUBS: never[] = [];

/** Playful verbs the thinking line cycles through while no tool runs. */
const THINKING_VERBS = ["chatVerb1", "chatVerb2", "chatVerb3", "chatVerb4", "chatVerb5", "chatVerb6", "chatVerb7", "chatVerb8"] as const;

const folderName = (cwd: string) => cwd.split(/[\\/]+/).filter(Boolean).pop() ?? cwd;

/** A context size as "118k" (rounded), or the plain number under a thousand. */
const formatCacheTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** `embedded`: the wide layout's main card, whose tab strip already says which chat this is, so there is no back button. `onTerminal` hands the session to a desktop terminal tab (App opens it once it appears). `onSwitch` opens another terminal from the agents drawer. */
export function ChatScreen({ chatId, onBack, onTerminal, onSwitch, embedded, onBrowser, onOpenPage, pendingPage, onOpenPending, onDismissPending, onOpenChat }: { chatId: string; onBack: () => void; onTerminal: (chat: ChatInfo) => void; onSwitch?: (ptyId: string) => void; embedded?: boolean; onBrowser?: () => void; onOpenPage?: (page: Page) => void; pendingPage?: Page | null; onOpenPending?: () => void; onDismissPending?: () => void; onOpenChat?: (chatId: string) => void }) {
  const browser = useChatBrowser(embedded ? null : chatId);
  const canBrowse = useSupports("preview");
  const screenRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ChatComposerHandle>(null);
  const holdTipSeen = useHoldTipSeen();
  const compact = useCompactChat();
  const [composerOpen, setComposerOpen] = useState(false);
  const [hasComposerDraft, setHasComposerDraft] = useState(false);
  /** The thread follows new messages only while the user is at its end. */
  const stick = useRef(true);
  /** Set while the smooth scroll to the end runs, so its in-between scroll events don't flash the jump button. */
  const gliding = useRef(false);
  const [atBottom, setAtBottom] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelRename = useRef(false);
  const canAttach = useSupports("chatAttach");
  const canRename = useSupports("chatRename");
  const canClear = useSupports("chatClear");
  const canHandoff = useSupports("chatHandoff");
  const [handoffOpen, setHandoffOpen] = useState(false);
  const canHistory = useSupports("chatInTab") && !embedded;
  const [historyOpen, setHistoryOpen] = useState(false);
  const canCloseTab = useSupports("chatCloseTab");
  const canResume = useSupports("chatResume");
  const [resumeDraft, setResumeDraft] = useState<string | null>(null);
  const info = useChatInfo(chatId);
  const tabId = info?.tabId;
  // While this screen is up the chat is on the user's screen, so its notifications skip the toast.
  useEffect(() => {
    if (tabId === undefined) return;
    setChatTabShown(tabId, true);
    return () => setChatTabShown(tabId, false);
  }, [tabId]);
  // Counts, not the lists: a message that changes neither re-renders nothing here.
  const othersWaiting = useRemoteSelector((s) => (s.tabs ?? []).filter((x) => x.cli && x.status === "waiting").length + (s.chats ?? []).filter((c) => c.status === "waiting" && c.chatId !== chatId).length);
  const chatsKnown = useRemoteSelector((s) => s.chats !== null);
  const isLastInWindow = useRemoteSelector((s) => !!info && lastInWindow(info.window, s.tabs ?? [], s.chats ?? []));
  const language = useRemoteSelector((s) => s.settings?.resolvedLanguage);
  const stored = useChatSession(chatId);
  // A chat that opens within the clear window of its own tab is the fresh conversation a /clear made.
  const [cleared, setCleared] = useState(() => !!tabId && recentClearTab() === tabId);
  // Taken once: the window is used up, and the flag drops when the scene is over.
  useEffect(() => {
    if (!cleared) return;
    consumeClear();
    const id = window.setTimeout(() => setCleared(false), 3500);
    return () => window.clearTimeout(id);
  }, [cleared]);
  const session = useMemo(() => stored ?? emptySession(), [stored]);
  const { model } = session;
  // Older history the desktop still holds (it sends the newest page first); stable, so the body isn't redrawn for it.
  const olderHas = session.older.has;
  const older = useMemo(() => ({ has: olderHas, load: () => loadOlderChat(chatId) }), [olderHas, chatId]);
  const iconsOn = useRemoteSelector((s) => !!s.host?.caps.includes("mcpIcon") && s.settings?.chatMcpIcons !== false);
  const iconLoader = useMemo(() => (iconsOn ? mcpIconLoader(chatId) : null), [iconsOn, chatId]);
  // Provider errors only: never inspect tool output or text written by the model.
  const providerError = useMemo(() => {
    for (let i = model.items.length - 1; i >= 0; i--) {
      const item = model.items[i];
      if (item.type === "error" && isProviderAuthError(item.message)) return { message: item.message, id: item.id };
      if (item.type === "agent" || item.type === "user") break;
    }
    return null;
  }, [model.items]);
  // An open subagent: its own chat replaces the conversation until Back (header, Android button, Escape).
  const [openSub, setOpenSub] = useState<string | null>(null);
  const sub = useMemo(() => (openSub ? findSubagent(model.items, openSub) : null), [model.items, openSub]);
  const subId = sub ? sub.id : null;
  const savedScroll = useRef<{ top: number; follow: boolean } | null>(null);
  const prevSub = useRef<string | null>(null);
  const closeSub = useCallback(() => setOpenSub(null), []);
  useEffect(() => {
    if (openSub && !sub) setOpenSub(null);
  }, [openSub, sub]);
  useBackHandler(!!sub, closeSub);
  useEscape(!!sub, closeSub);
  const openSubagent = useCallback((id: string) => {
    // Only the main chat's position is saved: from inside a subagent, the scroll is the subagent's.
    if (!openSub) {
      const el = scrollRef.current;
      savedScroll.current = el ? { top: el.scrollTop, follow: stick.current } : null;
    }
    setOpenSub(id);
  }, [openSub]);
  // The running subagents folded above the composer.
  const [subsOpen, setSubsOpen] = useState(false);
  const foldSubs = useCallback(() => setSubsOpen(false), []);
  const toggleSubs = useCallback(() => setSubsOpen((open) => !open), []);
  const openSubFromTray = useCallback((id: string) => {
    setSubsOpen(false);
    openSubagent(id);
  }, [openSubagent]);
  const wide = useWide();
  // The phone: everything under the thread is one glass shelf the messages scroll under (tablet, embedded and split-screen layouts keep the stacked bottom).
  const shelf = !wide && !compact;
  const shelfRef = useRef<HTMLDivElement>(null);
  useFollowChat(chatId);
  // The chat on screen is felt: an answer arriving, an error, an agent waiting for you (replays and background chats stay silent).
  useEffect(() => onNewChatEvents(chatId, buzzForChatEvent), [chatId]);

  const kbOpen = useTerminalViewport(
    screenRef,
    useCallback(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    }, []),
  );

  const views = useReadyViews().filter((v) => viewFits(v, wide));
  const [view, setView] = useState(() => lastChatViews.get(chatId) ?? defaultViewFor(wide));
  const pkg = views.find((v) => v.id === view);
  const shown = pkg ? pkg.id : CHAT_VIEW;
  const choices: ViewChoice[] = views.map((v) => ({ id: v.id, label: viewLabel(v, language) }));
  const order = [CHAT_VIEW, ...views.map((v) => v.id), TERMINAL_VIEW];

  const status = info ? chatStatus(info, model) : "idle";
  const exited = status === "exited";
  // Nothing still runs for a session that ended, whatever the conversation last said.
  const freshTerminals = useMemo(() => new Map(backgroundTerminals(model.items, info?.agent ?? "", model.background).map((term) => [term.id, exited ? { ...term, running: false } : term])), [model.items, info?.agent, model.background, exited]);
  // Same identity while nothing about the terminals changed: the Map feeds a context, and a new one per chunk would re-render every visible turn.
  const terminalsRef = useRef<ReadonlyMap<string, BackgroundTerminal>>(freshTerminals);
  terminalsRef.current = stableTerminals(terminalsRef.current, freshTerminals);
  const terminals = terminalsRef.current;
  const waits = useMemo(() => shownWaits(model.waits, model.items, terminals.values()), [model.waits, model.items, terminals]);
  const runningSubs = useMemo(() => sub || exited ? [] : nestSubagents(model.items).flatMap((item) =>
    item.type === "subagent" && subagentState(item).running ? [item] : []), [model.items, sub, exited]);
  const starting = status === "starting";
  // The first page of the conversation has not arrived yet, or the agent of an empty chat is still starting: ghost bubbles and the glowing edge
  // (a new chat keeps the look of the phone's ChatOpening placeholder until the agent can take its first prompt).
  const firstLoad = model.items.length === 0 && !cleared && (!session.loaded || starting);
  const working = status === "busy" || status === "waiting";
  // The chats before each handoff, read-only above this one (only once nothing older is left to page in).
  const priorIds = useMemo(() => (info?.rotations ?? []).map(prevSessionId).filter((x): x is string => !!x), [info?.rotations]);
  const prior = useHandoffHistory(priorIds, canHandoff && !session.older.has);
  // An agent that is gone can't take an answer: no request is offered once the chat has exited.
  const pending = exited ? [] : pendingPermissions(model);
  const answerPermission = useCallback(
    (requestId: string, optionId: string | null) =>
      answerChatPermission(chatId, requestId, optionId).then((ok) => {
        if (!ok) showToast(t("chatPermSendFailed"));
        return ok;
      }),
    [chatId],
  );
  // The open question takes the composer's place (the composer stays mounted, hidden, so its draft survives).
  const openAsk = exited ? undefined : pendingAsks(model)[0];
  // The plan's usage limit, reached in this turn: the pond stands in for the composer until the reset (or "write anyway").
  const limit = useMemo(() => (sub ? null : limitOf(model.items)), [sub, model.items]);
  const [dismissedLimitId, setDismissedLimitId] = useState<string | null>(null);
  const [limitNow, setLimitNow] = useState(() => Date.now());
  useEffect(() => {
    if (!limit) return;
    setLimitNow(Date.now());
    const id = window.setInterval(() => setLimitNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [limit]);
  const showLimit = !!limit && status === "idle" && !working && pending.length === 0 && !openAsk && limit.id !== dismissedLimitId && (limit.at === null || limit.at > limitNow);
  // A Claude chat idle past the prompt cache's lifetime: the next message re-reads everything uncached.
  const activity = session.activity;
  const loadInfo = useCallback(() => loadChatCacheInfo(chatId), [chatId]);
  const cacheWarning = useCacheWarning({
    agent: info?.agent ?? "",
    idle: !sub && session.loaded && status === "idle" && pending.length === 0 && !openAsk && session.queued.length === 0,
    items: model.items,
    lastActivityAt: activity.at,
    usageTokens: activity.tokens,
    sessionId: info?.sessionId,
    profileId: null,
    wslDistro: null,
    local: false,
    chatId,
    loadInfo,
  });
  // Like the desktop: no card over a draft the user is writing, and the question / usage limit go first.
  const showCacheCard = cacheWarning.show && !hasComposerDraft && !openAsk && !showLimit;
  const answerAsk = useCallback(
    (requestId: string, action: "accept" | "decline", content?: Record<string, unknown>) =>
      answerChatAsk(chatId, requestId, action, content).then((ok) => {
        if (!ok) showToast(t("chatAskSendFailed"));
        return ok;
      }),
    [chatId],
  );
  const confirmLinks = useRemoteSelector((s) => s.settings?.confirmLinkOpen);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const closeLink = useCallback(() => setLinkUrl(null), []);
  const showPage = onOpenPage ?? browser.show;
  const filesOk = useSupports("chatPreview");
  const canOpenFile = useCallback((path: string) => !!(canBrowse && filesOk && info && fileLinkPage(path, chatId, info.cwd)), [canBrowse, filesOk, info?.cwd, chatId]);
  /** A link was tapped: a desktop page or chat file opens in the drawer; any other link at once when the user opted out of the prompt, else in the sheet. */
  const onLink = useCallback(
    (url: string) => {
      const page = !canBrowse ? null : /^https?:/i.test(url) ? localLinkPage(url) : filesOk && info ? fileLinkPage(url, chatId, info.cwd) : null;
      if (page) {
        showPage(page);
        return;
      }
      if (!/^https?:/i.test(url)) return;
      if (confirmLinks === false) void openLink(url);
      else setLinkUrl(url);
    },
    [confirmLinks, canBrowse, filesOk, info?.cwd, chatId, showPage],
  );
  const noticePage = embedded ? pendingPage : browser.pending ? browser.page : null;

  const modes = chatModes(info, model);
  const canSetModel = useSupports("chatModel");
  const models = canSetModel ? chatModels(info, model) : null;
  const thought = chatThought(info, model);
  const canSetDefault = useSupports("chatDefaults");

  /** Shows another view; the terminal isn't one the phone draws: the desktop turns the session into a terminal tab and App opens it. */
  const pick = useCallback(
    (id: string) => {
      if (id === TERMINAL_VIEW) {
        if (!info) return;
        showToast(t("chatTerminalWaiting"));
        onTerminal(info);
        return;
      }
      if (id !== CHAT_VIEW && !views.some((v) => v.id === id)) return;
      lastChatViews.set(chatId, id);
      setView(id);
    },
    [chatId, info, onTerminal, views],
  );

  // Two fingers sideways step through the views: chat, the plugins, then the terminal.
  useTwoFingerSwipe(
    screenRef,
    (direction) => {
      const next = order[order.indexOf(shown) + direction];
      if (next) pick(next);
    },
    !menuOpen && !toolsOpen && !sub,
  );

  // The thread follows the conversation while the user is at its end (including when the keyboard resizes it).
  const toEnd = () => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const was = prevSub.current;
    prevSub.current = subId;
    if (!el || was === subId) return;
    if (subId && !was) {
      stick.current = true;
      el.scrollTop = el.scrollHeight;
      setAtBottom(true);
    } else if (!subId && was && savedScroll.current) {
      stick.current = savedScroll.current.follow;
      el.scrollTop = savedScroll.current.follow ? el.scrollHeight : savedScroll.current.top;
      setAtBottom(savedScroll.current.follow);
    }
  }, [subId]);
  useLayoutEffect(toEnd, [model.items, model.plan, session.queued.length, shown, pending.length, subId]);
  useEffect(() => {
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(toEnd);
    ro.observe(el);
    // Border box: the inner's bottom padding carries --shelf-h, so a taller shelf must keep the end in view too.
    ro.observe(inner, { box: "border-box" });
    return () => ro.disconnect();
    // The thread mounts only once `info` is there; without it in the deps the observer never attached for a late one.
  }, [shown, !!info]);
  // The shelf's height, for the thread's bottom padding and the jump arrow; the thread's own observer then keeps the end in view.
  useEffect(() => {
    const el = shelfRef.current;
    const screen = screenRef.current;
    if (!shelf || !el || !screen) return;
    const ro = new ResizeObserver(() => screen.style.setProperty("--shelf-h", `${el.offsetHeight}px`));
    // Border box: the shelf's bottom padding changes with the keyboard (.kb) and the safe area without its content box moving, and a content-box observer would miss it, leaving the thread's end under the composer.
    ro.observe(el, { box: "border-box" });
    return () => {
      ro.disconnect();
      screen.style.removeProperty("--shelf-h");
    };
  }, [shelf, shown, !!info]);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
    if (gliding.current) {
      if (near) gliding.current = false;
      else return;
    }
    stick.current = near;
    setAtBottom(near);
  };

  const copyId = () => {
    if (info?.sessionId) void navigator.clipboard.writeText(info.sessionId).then(() => showToast(t("chatIdCopied")), () => {});
  };

  /** Ends the title edit: Escape sets `cancelRename` before blurring, so it is dropped here. */
  function commitRename() {
    if (cancelRename.current) {
      cancelRename.current = false;
      setEditing(false);
      return;
    }
    const label = draft.trim();
    setEditing(false);
    if (label && label !== info?.label) renameChat(chatId, label);
  }

  /** "/clear" is the desktop's own command, never text for the agent: a desktop that can't do it gets the text as before. */
  const sendPrompt = (text: string, files: ChatAttachmentRef[] = []) => {
    if (canClear && text.trim() === "/clear" && files.length === 0) clearChat(chatId);
    else sendChatPrompt(chatId, text, files);
    setComposerOpen(false);
  };

  /** "Use in message" in the image viewer: the picture joins the draft (which says itself when it can't) and the composer opens. */
  const [drawingOn, setDrawingOn] = useState<File | null>(null);
  const useImage = (file: File, marks: AnnotationMark[] = [], drawn: File | null = null) => {
    if (!attachStore.addDrawn(chatId, file, marks, drawn)) return;
    showToast(t("chatImgAdded"));
    composerRef.current?.insertDraft("");
  };

  const showHoldTip = !holdTipSeen && !sub && session.queued.length > 0;
  /** Hold on send: queue the message and force it, as the desktop's Ctrl+Enter does. */
  const sendNow = (text: string, files: ChatAttachmentRef[] = []) => {
    const index = session.queued.length;
    const command = canClear && text.trim() === "/clear" && files.length === 0;
    sendPrompt(text, files);
    if (!command) forceChatPrompt(chatId, index);
    dismissHoldTip();
  };

  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  const closeAgents = useCallback(() => setAgentsOpen(false), []);

  const stateText = status === "waiting" ? t("termStateWaiting") : status === "busy" ? t("termStateBusy") : status === "starting" ? t("chatStateStarting") : status === "exited" ? t("chatStateExited") : t("termStateIdle");

  /** What the agent is doing right now, for the status line: the title of the step still running. */
  const subState = sub ? subagentState(sub) : null;
  const runningTool = useMemo(() => {
    const list = sub ? sub.children : model.items;
    for (let i = list.length - 1; i >= 0; i--) {
      const item = list[i];
      if (item.type === "tool" && item.call.status !== "completed" && item.call.status !== "failed") return isGuardianReview(item.call) ? t("chatGuardianChecking") : toolTitleText(item.call, item.call.toolCallId);
    }
    return null;
  }, [model.items, sub]);

  const back = (!embedded || !!sub) && (
    <button type="button" className="tm-back" aria-label={sub ? t("chatSubBack") : t("back")} onClick={sub ? closeSub : onBack}>
      <BackIcon />
    </button>
  );

  if (!info) {
    return (
      <div className={"screen term-screen chat-screen" + (embedded ? " is-embedded" : "")} ref={screenRef}>
        <header className="term-head">{back}</header>
        <div className="chat-note">{chatsKnown ? t("chatGone") : t("loading")}</div>
      </div>
    );
  }

  const crumb = sub && (
    <div className="chat-crumb">
      <AgentLogo cli={info.agent} size={18} />
      <span className="chat-crumb-label">{[subagentInfo(sub.call).type, subagentInfo(sub.call).description].filter(Boolean).join(" · ")}</span>
      {subState?.running ? (
        <span className="chat-spinner" aria-hidden="true" />
      ) : (
        <span className={"chat-sub-mark" + (subState?.failed ? " is-failed" : "")} title={subState?.failed ? t("chatSubFailed") : t("chatSubDone")}>
          {subState?.failed ? "✕" : "✓"}
        </span>
      )}
    </div>
  );
  const renameInput = (
    <input
      className="term-title-input"
      value={draft}
      autoFocus
      maxLength={128}
      enterKeyHint="done"
      aria-label={t("rename")}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          cancelRename.current = true;
          e.currentTarget.blur();
        }
      }}
      onBlur={commitRename}
    />
  );
  // The thread scrolls under the buttons; a plugin view has no room for that, so they take their own band.
  const floating = !compact && (shown === CHAT_VIEW || !pkg);
  const writeAction = compact && !sub && !exited && !openAsk && !showLimit && (shown === CHAT_VIEW || !pkg) ? (
    <button type="button" className="chat-write" aria-haspopup="dialog" aria-expanded={composerOpen} onClick={() => setComposerOpen(true)}>
      <PencilIcon /><span>{t(hasComposerDraft ? "chatResumeDraft" : "chatWrite")}</span>
    </button>
  ) : undefined;
  // The tab's other conversations still at work, and whether one of them needs the user.
  const behind = (info.background ?? []).filter((b) => b.status === "busy" || b.status === "waiting");
  const historyAction = canHistory && !sub ? (
    <button type="button" className="st-btn" aria-haspopup="dialog" aria-label={behind.length ? t("chatsOpenBusy", { n: behind.length }) : t("chatsOpen")} onClick={() => setHistoryOpen(true)}>
      <HistoryIcon />
      {behind.length > 0 && <b className={"term-pill-badge" + (behind.some((b) => b.status === "waiting") ? "" : " is-busy")}>{behind.length}</b>}
    </button>
  ) : undefined;
  const rename = () => {
    setDraft(info.label);
    setEditing(true);
  };
  const sessionRows: MenuRow[] = [];
  const canSwitchAgent = canHandoff && !sub;
  // The split-screen layout's top has the write button there instead.
  if (historyAction && writeAction) sessionRows.push({ label: t("chatsOpen"), icon: <HistoryIcon />, run: () => setHistoryOpen(true) });
  if (canRename) sessionRows.push({ label: t("rename"), icon: <PencilIcon />, run: rename });
  if (info.sessionId) sessionRows.push({ label: t("chatCopyId"), icon: <CopyIcon />, run: copyId });
  if (canSwitchAgent) sessionRows.push({ label: t("chatHandoffRow"), icon: <SwapIcon />, run: () => setHandoffOpen(true) });
  const toolRows: MenuRow[] = [];
  if (canBrowse) toolRows.push({ label: t("browser.menu"), icon: <GlobeIcon />, run: onBrowser ?? browser.open });
  if (onSwitch) toolRows.push({ label: t("agents"), icon: <AgentsIcon />, run: () => setAgentsOpen(true), note: othersWaiting ? t("sessionWaiting", { n: othersWaiting }) : undefined });
  toolRows.push({ label: t("chatStopAgent"), icon: <StopIcon />, run: working ? () => cancelChat(chatId) : undefined, danger: true });

  return (
    <div className={"screen term-screen chat-screen" + (embedded ? " is-embedded" : "") + (kbOpen ? " kb" : "") + (compact ? " is-compact-chat" : "") + (shelf ? " has-shelf" : "") + (!embedded && floating ? " has-floating-top" : "")} ref={screenRef}>
      {firstLoad && (
        <div className={"chat-screen-load" + (embedded ? " is-embedded" : "")} role="progressbar" aria-busy="true" aria-label={t("loading")} />
      )}
      {embedded ? (
        <header className="term-head chat-head">
          {back}
          {sub ? (
            crumb
          ) : editing ? (
            <div className="chat-title">
              <span className="chat-title-logo">
                <AgentLogo cli={info.agent} size={18} />
              </span>
              {renameInput}
            </div>
          ) : (
            <button type="button" className="chat-title" aria-haspopup="dialog" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
              <span className="chat-title-logo">
                <AgentLogo cli={info.agent} size={18} />
              </span>
              <span className="chat-title-text">
                <span className="chat-title-line">
                  <b>{info.label}</b>
                  <ChevronDownIcon />
                </span>
                <span className="chat-title-sub">
                  {agentName(info.agent)} · {folderName(info.cwd)}
                </span>
              </span>
            </button>
          )}
          <i className={"term-dot chat-dot is-" + status} role="img" aria-label={stateText} title={stateText} />
          {writeAction}
        </header>
      ) : (
        <SessionTop
          name={folderName(info.cwd)}
          state={status}
          stateText={stateText}
          backLabel={sub ? t("chatSubBack") : t("back")}
          onBack={sub ? closeSub : onBack}
          onSession={() => setMenuOpen(true)}
          center={sub ? crumb : editing ? renameInput : undefined}
          onTools={() => setToolsOpen(true)}
          toolsLabel={othersWaiting && onSwitch ? t("sessionToolsWaiting", { n: othersWaiting }) : t("sessionTools")}
          waiting={onSwitch ? othersWaiting : 0}
          floating={floating}
          action={writeAction ?? historyAction}
        >
          <SessionMenu
            open={menuOpen}
            onClose={() => setMenuOpen(false)}
            title={info.label}
            subtitle={`${agentName(info.agent)} · ${stateText}`}
            path={shortCwd(info.cwd)}
            views={choices}
            view={shown}
            onView={pick}
            rows={sessionRows}
            closeRow={canCloseTab && !isLastInWindow ? { label: t("chatCloseTab"), icon: <CloseIcon />, run: () => { if (window.confirm(t("closeChatConfirm", { label: info.label }))) closeChatTab(chatId); }, danger: true } : undefined}
            hint={t("chatSwipeHint")}
          />
          {canSwitchAgent && <HandoffSheet open={handoffOpen} onClose={() => setHandoffOpen(false)} info={info} working={working} />}
          {historyAction && <ChatHistorySheet open={historyOpen} onClose={closeHistory} info={info} folder={folderName(info.projectCwd ?? info.cwd)} fresh={session.loaded && model.items.length === 0 && session.queued.length === 0} working={working} onOpenChat={(id) => onOpenChat?.(id)} onOpenPty={onSwitch} />}
          <ToolsMenu open={toolsOpen} onClose={() => setToolsOpen(false)} rows={toolRows} />
        </SessionTop>
      )}

      {shown === CHAT_VIEW || !pkg ? (
        <>
          <div className="chat-thread-wrap">
            {!sub && session.older.loading && (
              <div className="chat-older-pill" role="status">
                <span>{t("chatOlderLoading")}</span>
                <span className="chat-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </div>
            )}
            <div className="chat-thread" ref={scrollRef} onScroll={onScroll}>
              <div className="chat-thread-inner" ref={innerRef}>
                <ChatImagesProvider chatId={chatId} onUse={canAttach && !sub && !exited ? (file) => useImage(file) : undefined} onDraw={canAttach && !sub && !exited ? setDrawingOn : undefined}>
                  {drawingOn && <ImageAnnotator file={drawingOn} name={drawingOn.name} onCancel={() => setDrawingOn(null)} onDone={(marks, drawn) => { setDrawingOn(null); useImage(drawingOn, marks, drawn); }} />}
                  <McpIconSource.Provider value={iconLoader}>
                  <ChatFileLinks.Provider value={canOpenFile}>
                    <TerminalsContext.Provider value={terminals}>
                      {sub ? (
                        <SubagentBody sub={sub} agent={agentName(info.agent)} onLink={onLink} onOpenSubagent={openSubagent} />
                      ) : (
                        <>
                          {firstLoad && <ChatSkeleton />}
                          <ChatBody items={model.items} rotations={info?.rotations} prior={prior} plan={model.plan} onLink={onLink} onOpenSubagent={openSubagent} onOpenChat={onOpenChat} older={older} loadingOlder={session.older.loading} scrollRef={scrollRef} />
                        </>
                      )}
                    </TerminalsContext.Provider>
                  </ChatFileLinks.Provider>
                  </McpIconSource.Provider>
                </ChatImagesProvider>
                {(sub ? !!subState?.running : status === "busy") && !exited && (
                  <div className="chat-status">
                    <FrogThinking activity={runningTool} verbs={THINKING_VERBS.map((k) => t(k))} startedAt={sub ? sub.call.startedAt : model.turn?.startedAt} outChars={sub ? undefined : model.turn?.outChars} tokensLabel={(n) => t("chatTokens", { n })} tokensTitle={t("chatTokensTitle")} />
                  </div>
                )}
                {!sub && session.queued.length > 0 && (
                  <>
                    <div className="chat-pending-sep">{t("chatQueueWaiting")}</div>
                    {session.queued.map(({ text, files }, i) => (
                      <div key={i} className="chat-pending">
                        <div className="chat-user is-pending">{text}{files.length > 0 && <span className="chat-pending-files">{text ? " " : ""}📎 {files.length}</span>}</div>
                        <div className="chat-pending-meta">
                          <span className="chat-pending-pos">
                            <Svg size={13} strokeWidth={2}>
                              <circle cx="12" cy="12" r="9" />
                              <path d="M12 7v5l3 2" />
                            </Svg>
                            {i === 0 ? t("chatQueueNext") : t("chatQueueNth", { n: i + 1 })}
                          </span>
                          <button type="button" aria-label={t("chatForce")} onClick={() => { dismissHoldTip(); forceChatPrompt(chatId, i); }}>
                            <SendIcon />
                          </button>
                          <button
                            type="button"
                            aria-label={t("chatQueueEdit")}
                            onClick={() => {
                              // No composer (session ended): leave it queued rather than lose the text.
                              if (!composerRef.current) return;
                              unqueueChatPrompt(chatId, i);
                              composerRef.current.insertDraft(text, files);
                            }}
                          >
                            <PencilIcon />
                          </button>
                          <button type="button" aria-label={t("chatUnqueue")} onClick={() => unqueueChatPrompt(chatId, i)}>
                            <CloseIcon />
                          </button>
                        </div>
                      </div>
                    ))}
                    {showHoldTip && (
                      <div className="chat-hold-tip" role="note">
                        <span>{t("chatHoldTip")}</span>
                        <button type="button" aria-label={t("chatHoldTipClose")} onClick={dismissHoldTip}>
                          <CloseIcon />
                        </button>
                      </div>
                    )}
                  </>
                )}
                {!sub && !exited && model.resume && (
                  <>
                    <div className="chat-pending-sep">{t("chatResumeSep")}</div>
                    <div className="chat-pending">
                      <div className="chat-user is-pending is-resume">
                        {resumeDraft !== null ? (
                          <textarea
                            className="chat-resume-edit"
                            value={resumeDraft}
                            rows={3}
                            autoFocus
                            onChange={(e) => setResumeDraft(e.target.value)}
                          />
                        ) : (
                          model.resume.text
                        )}
                      </div>
                      <div className="chat-pending-meta">
                        <span className="chat-pending-pos">
                          <Svg size={13} strokeWidth={2}>
                            <circle cx="12" cy="12" r="9" />
                            <path d="M12 7v5l3 2" />
                          </Svg>
                          {t("chatResumeAt", { time: new Date(model.resume.at).toLocaleTimeString(speechLocale(), { hour: "2-digit", minute: "2-digit" }) })}
                        </span>
                        {canResume &&
                          (resumeDraft !== null ? (
                            <>
                              <button
                                type="button"
                                className="chat-resume-save"
                                onClick={() => {
                                  const text = resumeDraft.trim();
                                  setResumeDraft(null);
                                  if (text) resumeChat(chatId, text);
                                }}
                              >
                                {t("chatResumeSave")}
                              </button>
                              <button type="button" aria-label={t("chatResumeEditCancel")} onClick={() => setResumeDraft(null)}>
                                <CloseIcon />
                              </button>
                            </>
                          ) : (
                            <>
                              <button type="button" aria-label={t("chatResumeEdit")} onClick={() => setResumeDraft(model.resume?.text ?? "")}>
                                <PencilIcon />
                              </button>
                              <button type="button" aria-label={t("chatResumeCancel")} onClick={() => resumeChat(chatId, null)}>
                                <CloseIcon />
                              </button>
                            </>
                          ))}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>
            {!sub && !exited && !working && model.items.length === 0 && session.queued.length === 0 && !model.plan?.length && ((session.loaded && !starting) || cleared) && <ChatEmptyFrog starting={starting} cleared={cleared} />}
            {!sub && !shelf && <TerminalJump terminals={terminals} scrollRef={scrollRef} lifted={!atBottom} onOpenSubagent={openSubagent} />}
            {!atBottom && (
              <button
                type="button"
                className={"chat-jump" + ((sub ? !!subState?.running : status === "busy") && !exited ? " is-busy" : "")}
                aria-label={t("chatJumpToEnd")}
                title={t("chatJumpToEnd")}
                onClick={() => {
                  tapFeedback();
                  const el = scrollRef.current;
                  stick.current = true;
                  gliding.current = true;
                  setAtBottom(true);
                  el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
                  window.setTimeout(() => {
                    gliding.current = false;
                  }, 900);
                }}
              >
                <ArrowDownIcon />
              </button>
            )}
          </div>
          <div className={shelf ? "chat-shelf" : "chat-stack"} ref={shelfRef}>
          {shelf && <div className={"chat-shelf-line" + (working ? " is-busy" : "")} aria-hidden="true" />}
          {/* Without the shelf, terminals and subagents have their own places: only the waits go in the row. */}
          {!sub && !exited && <ChatActivity terminals={shelf ? terminals : NO_TERMINALS} subs={shelf ? runningSubs : NO_SUBS} waits={waits} outputOf={(wait) => waitOutput(wait, model.items, terminals.values())} onLink={onLink} scrollRef={scrollRef} onOpenSub={openSubFromTray} />}
          {!sub && providerError && <ProviderAuthNotice cli={info.agent} profile={info.profile} error={providerError.message} errorId={providerError.id} />}
          <PermissionBar pending={pending} onAnswer={answerPermission} />
          <BrowserConsentBar consents={model.browserConsents} />
          {sub ? (
            <div className="chat-sub-foot">
              <span>{t("chatSubReadOnly", { agent: agentName(info.agent) })}</span>
              <button type="button" onClick={closeSub}>
                {t("chatSubBack")}
              </button>
            </div>
          ) : exited ? (
            <ChatPondEnd kind="ended" resetAt={null} />
          ) : (
            <>
              {/* The expired-cache card takes the composer's place (the composer stays mounted, hidden, so its draft survives). */}
              {showCacheCard && (
                <div className="chat-cache-card" role="status">
                  <button type="button" className="chat-cache-x" aria-label={t("chatCacheDismiss")} title={t("chatCacheDismiss")} onClick={cacheWarning.dismiss}>
                    <CloseIcon />
                  </button>
                  <span className="chat-cache-ico" aria-hidden="true">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                      <path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5" />
                    </svg>
                  </span>
                  <div className="chat-cache-title">{t("chatCacheTitle")}</div>
                  <div className="chat-cache-text">
                    {t(cacheWarning.tokens === null ? "chatCacheBodyNoTokens" : "chatCacheBody", {
                      min: Math.max(1, Math.round(cacheWarning.idleMs / 60_000)),
                      tokens: cacheWarning.tokens === null ? "" : formatCacheTokens(cacheWarning.tokens),
                    })
                      .split("**")
                      .map((part, i) => (i % 2 === 1 ? <b key={i}>{part}</b> : part))}
                  </div>
                  <div className="chat-cache-actions">
                    {canClear && (
                      <button type="button" className="chat-cache-btn is-main" onClick={() => clearChat(chatId)}>
                        {t("chatCacheClear")}
                      </button>
                    )}
                    <button type="button" className="chat-cache-btn" onClick={cacheWarning.dismiss}>
                      {t("chatCacheKeep")}
                    </button>
                  </div>
                </div>
              )}
              {openAsk && <AskPanel ask={openAsk} agent={agentName(info.agent)} onAnswer={answerAsk} />}
              {showLimit && (
                <ChatPondEnd kind="limit" resetAt={limit.at} note={model.resume ? t("chatResumePondNote") : undefined}>
                  <button type="button" onClick={() => setDismissedLimitId(limit.id)}>
                    {t("pondLimitWrite")}
                  </button>
                </ChatPondEnd>
              )}
              {noticePage && (
                <div className="br-notice" role="status">
                  <span>{t("browser.ready", { page: pageLabel(noticePage) })}</span>
                  <button type="button" onClick={onOpenPending ?? browser.open}>
                    {t("browser.open")}
                  </button>
                  <button type="button" className="br-notice-x" aria-label={t("closeViewer")} onClick={onDismissPending ?? browser.dismissPending}>
                    <CloseIcon />
                  </button>
                </div>
              )}
              <div className="chat-ask-keep" hidden={!!openAsk || showLimit || showCacheCard}>
                <ChatComposer
                  ref={composerRef}
                  compact={compact}
                  expanded={composerOpen && !sub && !exited && !openAsk && !showLimit && !showCacheCard}
                  onClose={() => setComposerOpen(false)}
                  onOpen={() => setComposerOpen(true)}
                  onDraftChange={setHasComposerDraft}
                  chatId={chatId} agent={info?.agent ?? ""} busy={working} commands={model.commands} commandsLoading={starting} canClear={canClear} modes={modes} onMode={(modeId) => setChatMode(chatId, modeId)} models={models} onModel={(modelId) => setChatModel(chatId, modelId)} thought={thought} onThought={(value) => setChatThought(chatId, value)} defaults={normalizeDefaults(info?.defaults)} onDefault={canSetDefault ? (kind, value) => setChatDefault(chatId, kind, value) : undefined} goal={model.goal} goalActions={model.goalActions} goalItems={model.items} onGoal={(a) => setChatGoal(chatId, a)} onSend={sendPrompt} onSendNow={sendNow} onStop={() => cancelChat(chatId)} subagentTray={shelf ? undefined : <SubagentTray items={runningSubs} onOpen={openSubFromTray} openLabel={t("chatSubOpen")} expanded={subsOpen} onToggle={toggleSubs} onUngrouped={foldSubs} countLabel={(n) => t("chatSubCount", { n })} />} />
              </div>
            </>
          )}
          </div>
        </>
      ) : (
        <>
          <PermissionBar pending={pending} onAnswer={answerPermission} />
          <BrowserConsentBar consents={model.browserConsents} />
          <ChatPluginView key={pkg.id} pkg={pkg} info={info} session={session} onSwitchView={pick} />
          {exited && (
            <div className="chat-ended" role="status">
              {t("chatExited")}
            </div>
          )}
        </>
      )}

      {embedded && (
        <ChatMenu
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          agent={info.agent}
          agentName={agentName(info.agent)}
          title={info.label}
          cwd={info.cwd}
          views={choices}
          view={shown}
          onView={pick}
          onBrowser={canBrowse ? onBrowser ?? browser.open : undefined}
          onCopyId={info.sessionId ? copyId : undefined}
          onRename={canRename ? rename : undefined}
          onStop={working ? () => cancelChat(chatId) : undefined}
          // No onBack: App leaves once the chat is gone from the list, and the chat stays if the desktop asks for confirmation.
          onCloseTab={canCloseTab && !isLastInWindow ? () => window.confirm(t("closeChatConfirm", { label: info.label })) && closeChatTab(chatId) : undefined}
        />
      )}
      {!embedded && onSwitch && <TermAgents activePty="" chatId={chatId} open={agentsOpen} onClose={closeAgents} onOpenChat={onOpenChat} />}
      {browser.opened && canBrowse && !embedded && <Browser ptyId={null} chatId={browser.chatId} initialPage={browser.page} linksChatId={browser.linksChatId} onClose={browser.close} />}
      <TermLink url={linkUrl} onClose={closeLink} />
    </div>
  );
}

/** `next`, reusing `prev` (and its entries) when every entry is shallowly equal. */
function stableTerminals(prev: ReadonlyMap<string, BackgroundTerminal>, next: Map<string, BackgroundTerminal>): ReadonlyMap<string, BackgroundTerminal> {
  if (prev === next) return prev;
  if (prev.size !== next.size) return next;
  for (const [id, term] of next) {
    const was = prev.get(id);
    if (!was) return next;
    for (const key of Object.keys(term) as (keyof BackgroundTerminal)[]) if (was[key] !== term[key]) return next;
  }
  return prev;
}
