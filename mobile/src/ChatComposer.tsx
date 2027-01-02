import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ChatAttachmentRef } from "../../shared/remote-types";
import { useChatConnectors } from "./useChatConnectors";
import { ComposerPlus } from "./ComposerPlus";
import type { ChatCommand, ChatModels, ChatModes, ChatThought } from "../../src/chat/chatTypes";
import { buildMenu, commandText, displayName, type MenuEntry } from "../../src/chat/commandMenu";
import { goalEnded, type ChatDefaults, type ChatGoal as Goal, type ChatItem, type GoalAction } from "../../src/chat/chatModel";
import { CommandChip } from "../../src/chat/CommandChip";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { ChatGoal } from "./ChatGoal";
import { ChatCommands } from "./ChatCommands";
import { buzz, tapFeedback } from "./haptics";
import { t } from "./i18n";
import { ModeIcon, StarIcon } from "./ChatModeIcons";
import { ChatModelPicker } from "./ChatModelPicker";
import { isRiskyKind, modeKind } from "./chatModeKind";
import { BackIcon, CloseIcon, SendIcon, StopIcon, Svg } from "./icons";
import { onChatGone } from "./chatGone";
import { AttachStrip, outgoingRefs, useAttachments } from "./useAttachments";
import { useRemoteSelector } from "./remote";
import { appendDictation, useDictation } from "./useDictation";
import { takeAutoDictation } from "./chats";

/** Tallest the box grows before it scrolls. */
const MAX_HEIGHT = 140;

/** Unsent text per chat, so leaving a chat and coming back keeps it. */
const drafts = new Map<string, string>();

/** The picked command per chat, kept like the text. */
const pickedDrafts = new Map<string, MenuEntry>();
onChatGone((id) => {
  drafts.delete(id);
  pickedDrafts.delete(id);
});

/** Keeps the keyboard where it is while a button is tapped. */
const keepFocus = {
  onPointerDown: (e: React.PointerEvent) => e.preventDefault(),
  onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
};

/** The send arrow doubled: it replaces the single one near the end of the hold. */
const FastIcon = () => (
  <Svg strokeWidth={2.2}>
    <path d="M6 12l6-6 6 6M6 19l6-6 6 6" />
  </Svg>
);

const HOLD_MS = 500;
/** How far the finger may drift before the hold is given up. */
const HOLD_SLOP = 12;

/**
 * Press and hold detection for the send button (pointer events): a timer of HOLD_MS starts on pointerdown when
 * `enabled`; it is cancelled by an early lift, the pointer leaving the button, a cancel (the browser took the
 * gesture to scroll) or a drift of more than HOLD_SLOP px, and then the press is a normal tap. When it completes
 * `onDone` runs once and the click that follows the lift is swallowed.
 */
function useHoldToForce(enabled: boolean, onDone: () => void) {
  const [holding, setHolding] = useState(false);
  const [flick, setFlick] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const done = useRef(false);
  const flickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef({ x: 0, y: 0 });
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    if (flickTimer.current) clearTimeout(flickTimer.current);
  }, []);
  // The click that follows a completed hold comes right after the lift; when none does, done must not outlive it.
  const lift = () => {
    cancel();
    setTimeout(() => { done.current = false; }, 0);
  };
  useEffect(() => {
    if (!enabled) cancel();
  }, [enabled]);
  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      e.preventDefault(); // keeps the keyboard where it is, like keepFocus
      done.current = false;
      if (!enabled || (e.pointerType === "mouse" && e.button !== 0)) return;
      origin.current = { x: e.clientX, y: e.clientY };
      setHolding(true);
      timer.current = setTimeout(() => {
        timer.current = null;
        done.current = true;
        setHolding(false);
        setFlick(true);
        flickTimer.current = setTimeout(() => setFlick(false), 280);
        doneRef.current();
      }, HOLD_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (timer.current && Math.hypot(e.clientX - origin.current.x, e.clientY - origin.current.y) > HOLD_SLOP) cancel();
    },
    onPointerUp: lift,
    onPointerLeave: lift,
    onPointerCancel: lift,
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  };
  return {
    holding,
    flick,
    handlers,
    /** The click after the lift: swallowed when the hold already sent, otherwise the plain tap. */
    onClick: (tap: () => void) => {
      if (done.current) done.current = false;
      else tap();
    },
  };
}

/** A hardware keyboard sends on Enter (Shift+Enter breaks the line); a touch keyboard's Enter always breaks it. */
const hasKeyboard = () => typeof matchMedia === "function" && matchMedia("(hover: hover) and (pointer: fine)").matches;

const PlusIcon = () => (
  <Svg size={24}>
    <path d="M12 5v14M5 12h14" />
  </Svg>
);

/** A Wi-Fi symbol with a slash: the desktop has no internet. */
const OfflineGlyph = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M1.5 6a9 9 0 0 1 13 0" />
    <path d="M4 8.8a5.5 5.5 0 0 1 8 0" />
    <path d="M6.5 11.5a2 2 0 0 1 3 0" />
    <path d="M2 2l12 12" />
  </svg>
);

const MicIcon = () => (
  <Svg size={24}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
  </Svg>
);

/** m:ss since dictation began. */
function useElapsed(running: boolean): string {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    if (!running) return;
    setSecs(0);
    const id = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [running]);
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

/** Heights of the waveform bars; the animation swells and shrinks them. */
const WAVE = [7, 14, 20, 11, 18, 8];

/** What the thread can ask of the composer: take a message back into the draft. */
export interface ChatComposerHandle {
  insertDraft: (text: string, files?: ChatAttachmentRef[]) => void;
}

interface ChatComposerProps {
  compact?: boolean;
  expanded?: boolean;
  onClose?: () => void;
  onOpen?: () => void;
  onDraftChange?: (hasDraft: boolean) => void;
  chatId: string;
  /** The agent CLI, which recent models are kept per. */
  agent: string;
  busy: boolean;
  modes: ChatModes | null;
  onMode: (modeId: string) => void;
  /** Null when there is no model to choose (one model, or a desktop that can't switch). */
  models?: ChatModels | null;
  onModel?: (modelId: string) => void;
  /** The thinking levels the agent offers (more than one), shown in the model drawer. */
  thought?: ChatThought | null;
  onThought?: (value: string) => void;
  /** What new chats of the agent start with, as the desktop says; null from an older one. */
  defaults?: ChatDefaults | null;
  /** Changes it (null: the agent's own again); absent when the desktop can't. */
  onDefault?: (kind: "model" | "mode", value: string | null) => void;
  onSend: (text: string, files: ChatAttachmentRef[]) => void;
  /** Hold on send while the agent works: queue the message and force it now (the desktop's Ctrl+Enter). */
  onSendNow?: (text: string, files: ChatAttachmentRef[]) => void;
  onStop: () => void;
  subagentTray?: ReactNode;
  /** What the agent offers on "/". */
  commands: ChatCommand[];
  /** The agent hasn't said its commands yet. */
  commandsLoading: boolean;
  /** Whether the desktop can run "/clear". */
  canClear: boolean;
  /** The chat's goal (`/goal`), shown as a chip on the card; null without one. */
  goal?: Goal | null;
  goalActions?: GoalAction[];
  /** The conversation, so the chip knows when an ended goal is old news. */
  goalItems?: ChatItem[];
  onGoal?: (action: GoalAction) => Promise<void> | void;
}

/**
 * The message card: the text field first, then one row of actions - the mode
 * pill on the left (it opens the list of modes) and the model pill beside it, the "/" button
 * (it goes when the row has no room for it), the mic and the send button
 * (the stop button while a turn runs and the box is empty) on the right, both
 * round and 56px for the thumb. While dictating, a waveform and a timer sit
 * where the placeholder was.
 */
export const ChatComposer = forwardRef<ChatComposerHandle, ChatComposerProps>(function ChatComposer({
  compact = false,
  expanded = false,
  onClose,
  onOpen,
  onDraftChange,
  chatId,
  agent,
  busy,
  subagentTray,
  modes,
  onMode,
  models = null,
  thought = null,
  onModel,
  onThought,
  defaults = null,
  onDefault,
  onSend,
  onSendNow,
  onStop,
  commands,
  commandsLoading,
  canClear,
  goal = null,
  goalActions = [],
  goalItems = [],
  onGoal,
}, ref) {
  const fullscreen = compact && expanded;
  /** The goal chip sits collapsed at the card's top right: the text keeps clear of it. */
  const [goalChip, setGoalChip] = useState(false);
  const goalLive = !!goal && !goalEnded(goal);
  const goalTone = goal && goalLive ? (goal.status === "active" ? " is-goal-active" : " is-goal-paused") : "";
  const inputId = useId();
  // Register before the command/mode layers so Android Back closes the top layer first.
  useBackHandler(fullscreen, () => closeComposer());
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(() => drafts.get(chatId) ?? "");
  const attachSupported = useRemoteSelector((s) => !!s.host?.caps.includes("chatAttach"));
  const attach = useAttachments(chatId);
  // The desktop's internet state; undefined on older desktops, which show nothing.
  const hostOnline = useRemoteSelector((s) => s.settings?.hostOnline);
  /** True for 3s after the desktop comes back online. */
  const [hostBack, setHostBack] = useState(false);
  const prevHostOnline = useRef(hostOnline);
  useEffect(() => {
    const was = prevHostOnline.current;
    prevHostOnline.current = hostOnline;
    if (hostOnline === false) {
      setHostBack(false);
      return;
    }
    if (was === false && hostOnline === true) {
      setHostBack(true);
      const id = setTimeout(() => setHostBack(false), 3000);
      return () => clearTimeout(id);
    }
  }, [hostOnline]);
  const [plusOpen, setPlusOpen] = useState(false);
  /** The "In this chat" section needs the desktop's cap; its connectors are read from the desktop while the drawer is open. */
  const connectorsOn = useRemoteSelector((s) => !!s.host?.caps.includes("chatConnectors"));
  const conns = useChatConnectors(chatId, connectorsOn && plusOpen);
  const [modeOpen, setModeOpen] = useState(false);
  const [picked, setPicked] = useState<MenuEntry | null>(() => pickedDrafts.get(chatId) ?? null);
  /** The "/" button over a draft that already has text: the list opens and the text stays, as the instructions. */
  const [forced, setForced] = useState(false);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const builtins = useMemo<ChatCommand[]>(() => (canClear ? [{ name: "clear", description: t("chatCmdClear") }] : []), [canClear]);
  const query = picked ? null : forced ? "" : text.startsWith("/") && !/\s/.test(text) && dismissedFor !== text ? text.slice(1) : null;
  const menu = useMemo(() => (query === null ? null : buildMenu(commands, builtins, query)), [query, commands, builtins]);
  const closeMenu = () => {
    setForced(false);
    setDismissedFor(text);
  };
  const menuOpen = menu !== null;
  useEscape(menuOpen, closeMenu);
  useBackHandler(menuOpen, closeMenu);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) closeMenu();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menuOpen, text]);
  const closeMode = () => setModeOpen(false);
  const closeComposer = () => {
    closeMenu();
    setModeOpen(false);
    onClose?.();
  };
  useEscape(modeOpen, closeMode);
  useBackHandler(modeOpen, closeMode);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (fullscreen) {
      el.style.height = "";
      el.style.overflowY = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
    el.style.overflowY = el.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, [text, fullscreen]);

  useEffect(() => {
    onDraftChange?.(!!text.trim() || !!picked || attach.items.length > 0);
  }, [text, picked, attach.items.length, onDraftChange]);

  useEffect(() => {
    if (!fullscreen) return;
    const screen = root.current?.closest(".chat-screen");
    const previous = screen?.querySelector<HTMLElement>(".chat-write") ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const siblings = Array.from(screen?.children ?? []).filter((el): el is HTMLElement => el instanceof HTMLElement && !el.contains(root.current));
    const wasInert = siblings.map(el => el.inert);
    siblings.forEach(el => { el.inert = true; });
    box.current?.focus({ preventScroll: true });
    return () => {
      siblings.forEach((el, i) => { el.inert = wasInert[i]; });
      // Closing also dismisses the soft keyboard before returning to the reading layout.
      if (root.current?.contains(document.activeElement) && document.activeElement instanceof HTMLElement) document.activeElement.blur();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [fullscreen]);

  const change = (value: string) => {
    setText(value);
    if (value) drafts.set(chatId, value);
    else drafts.delete(chatId);
  };
  const latest = useRef(text);
  latest.current = text;
  useImperativeHandle(ref, () => ({
    insertDraft: (added, files) => {
      if (files && files.length > 0) attach.restore(files);
      if (added) change(latest.current.trim() ? `${added}
${latest.current}` : added);
      if (compact) onOpen?.();
      else box.current?.focus();
    },
  }));
  const dictation = useDictation((spoken) => change(appendDictation(latest.current, spoken)), !compact || expanded);
  // The voice widget opened this chat: start listening once, as soon as dictation is known to work.
  useEffect(() => {
    if (dictation.supported && takeAutoDictation(chatId)) dictation.start();
  }, [dictation.supported, dictation.start, chatId]);
  const listening = dictation.state === "listening";
  const transcribing = dictation.state === "transcribing";
  const elapsed = useElapsed(listening);
  const dictate = () => {
    tapFeedback();
    dictation.toggle();
  };
  const pick = (entry: MenuEntry | null) => {
    setPicked(entry);
    if (entry) pickedDrafts.set(chatId, entry);
    else pickedDrafts.delete(chatId);
  };
  const pickCommand = (entry: MenuEntry) => {
    tapFeedback();
    if (!forced || text.startsWith("/")) change("");
    setForced(false);
    pick(entry);
    box.current?.focus();
  };
  /** Opens the command list ("/" is often hidden on the keyboard's second layer); pressed while it is open, closes it. */
  const toggleMenu = () => {
    tapFeedback();
    pick(null);
    if (menuOpen) {
      if (text === "/") change("");
      if (forced) setForced(false);
      else if (text !== "/") setDismissedFor(text);
    } else if (!text) change("/");
    else if (text === "/") setDismissedFor(null);
    else setForced(true);
    box.current?.focus();
  };
  const send = (now = false) => {
    if ((!text.trim() && !picked && !attach.ready) || attach.blocked) return;
    buzz(now ? "force" : "send");
    dictation.cancel();
    // Flowcode's own commands take no instructions.
    (now && onSendNow ? onSendNow : onSend)(picked ? commandText(picked) + (text.trim() && picked.kind !== "flowcode" ? ` ${text}` : "") : text, outgoingRefs(attach.items));
    attach.clear();
    change("");
    pick(null);
    setForced(false);
  };
  // Press and hold on send while the agent works: queue the message and force it, like Ctrl+Enter on the desktop.
  const hasContent = (!!text.trim() || !!picked || attach.ready) && !attach.blocked;
  const canForce = busy && !!onSendNow && hasContent;
  const hold = useHoldToForce(canForce, () => send(true));
  const current = modes?.availableModes.find((m) => m.id === modes.currentModeId);

  return (
    <div
      className={"chat-composer" + (fullscreen ? " is-fullscreen" : "")}
      ref={root}
      hidden={compact && !expanded}
      role={fullscreen ? "dialog" : undefined}
      aria-modal={fullscreen ? true : undefined}
      aria-label={fullscreen ? t("chatComposeTitle") : undefined}
      onKeyDown={(e) => {
        if (!fullscreen || e.nativeEvent.isComposing || !root.current?.contains(e.target as Node)) return;
        if (e.key === "Escape" && !menuOpen && !modeOpen) {
          e.preventDefault();
          e.stopPropagation();
          closeComposer();
        }
        if (e.key === "Tab") {
          const items = Array.from(root.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, select, [tabindex="0"]')).filter(el => el.getClientRects().length > 0);
          const first = items[0], last = items[items.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
        }
      }}
    >
      {fullscreen && (
        <header className="chat-compose-head">
          <button type="button" className="tm-btn" aria-label={t("chatComposeBack")} onClick={closeComposer}><BackIcon /></button>
          <h2>{t("chatComposeTitle")}</h2>
          {(text.trim() || picked || attach.items.length > 0) && <small>{t("chatDraftKept")}</small>}
        </header>
      )}
      {menu && query !== null && <ChatCommands {...keepFocus} menu={menu} query={query} loading={commandsLoading} onPick={pickCommand} />}
      {dictation.error && (
        <div className="chat-notice" role="alert">
          <span className="chat-notice-text">{dictation.error}</span>
          <button type="button" aria-label={t("dictateDismiss")} onClick={dictation.dismissError}>
            <CloseIcon />
          </button>
        </div>
      )}
      {subagentTray}
      {hostOnline === false && (
        <div className="chat-offline-strip" role="status">
          <OfflineGlyph /> {t("chat.hostOffline")} <span className="pulse" />
        </div>
      )}
      {hostOnline !== false && hostBack && (
        <div className="chat-offline-strip is-back" role="status">
          ✓ {t("chat.hostBack")}
        </div>
      )}
      <div className={"chat-card" + (listening ? " is-listening" : "") + goalTone + (goalChip && !fullscreen ? " has-goal-chip" : "")}>
        {goal && !fullscreen && <ChatGoal chatId={chatId} goal={goal} actions={goalActions} items={goalItems} onAction={onGoal} onChipChange={setGoalChip} />}
        <AttachStrip chatId={chatId} items={attach.items} onRemove={attach.remove} onRetry={attach.retry} />
        <div className="chat-editor-field">
        {fullscreen && <label className="chat-compose-label" htmlFor={inputId}>{t("chatPlaceholder")}</label>}
        {listening && (
          <div className="chat-listening" aria-live="polite">
            <span className="chat-wave" role="img" aria-label={t("dictateListening")}>
              {WAVE.map((h, i) => (
                <i key={i} style={{ height: h, animationDelay: `${i * 0.08}s` }} />
              ))}
            </span>
            <span className="chat-listening-time">{elapsed}</span>
            {dictation.partial && <span className="chat-listening-text">{dictation.partial}</span>}
          </div>
        )}
        {picked && (
          <div className="chat-cmd-row">
            <CommandChip kind={picked.kind} name={displayName(picked)} title={picked.command.description} onRemove={() => { pick(null); box.current?.focus(); }} removeLabel={t("chatCmdRemove")} />
          </div>
        )}
        <textarea
          id={inputId}
          ref={box}
          className="chat-input"
          rows={1}
          value={text}
          placeholder={listening ? "" : picked ? (picked.hint ? `${picked.hint} · ${t("chatCmdOptional")}` : t("chatCmdAddInstructions")) : goalLive && !fullscreen ? t("chatGoalPlaceholder") : t("chatPlaceholder")}
          aria-label={t("chatPlaceholder")}
          autoCapitalize="sentences"
          onChange={(e) => {
            setForced(false);
            change(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && (fullscreen ? (e.ctrlKey || e.metaKey || (!!menu?.entries.length && hasKeyboard())) : hasKeyboard())) {
              e.preventDefault();
              const top = menu?.entries[0]?.entry;
              if (top) pickCommand(top);
              else send(false);
            }
          }}
        />
        {fullscreen && <small className="chat-compose-hint">{t("chatComposeHint")}</small>}
        </div>
        <div className="chat-actions">
          <div className="chat-actions-fit">
          <div className="chat-actions-start">
            {modes && current ? (
              <div className="chat-mode">
                <AdaptiveSheet open={modeOpen} onClose={closeMode} variant="drawer" side="right" portal label={t("chatModeCaption")}>
                  <div className="tm-grabber" />
                  <header className="tm-sheet-head">
                    <h2>{t("chatModeCaption")}</h2>
                    <button type="button" className="tm-btn" aria-label={t("closeViewer")} onClick={closeMode}>
                      <CloseIcon />
                    </button>
                  </header>
                  <div className="chat-pick-body" role="radiogroup" aria-label={t("chatModes")}>
                    {modes.availableModes.map((m) => {
                      const kind = modeKind(m);
                      const isDefault = defaults?.mode === m.id;
                      return (
                        <div key={m.id} className={"chat-mode-row" + (m.id === current.id ? " on" : "") + (isRiskyKind(kind) ? " risky" : "")}>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={m.id === current.id}
                            className="chat-mode-pick"
                            onClick={() => {
                              tapFeedback();
                              closeMode();
                              if (m.id !== current.id) onMode(m.id);
                            }}
                          >
                            <span className="chat-mode-ico">
                              <ModeIcon kind={kind} />
                            </span>
                            <span className="chat-mode-text">
                              <span className="chat-mode-name">
                                {m.name}
                                {isDefault && <span className="chat-default-tag">{t("chatModeDefault")}</span>}
                              </span>
                              {m.description && <span className="chat-mode-desc">{m.description}</span>}
                            </span>
                          </button>
                          {onDefault && <button
                            type="button"
                            className={"chat-mode-star" + (isDefault ? " on" : "")}
                            aria-pressed={isDefault}
                            aria-label={isDefault ? t("chatModeClearDefault", { name: m.name }) : t("chatModeSetDefault", { name: m.name })}
                            onClick={() => {
                              tapFeedback();
                              onDefault("mode", isDefault ? null : m.id);
                            }}
                          >
                            <StarIcon filled={isDefault} />
                          </button>}
                        </div>
                      );
                    })}
                  </div>
                </AdaptiveSheet>
                <button type="button" {...keepFocus} className={"chat-mode-pill chat-mode-icon" + (isRiskyKind(modeKind(current)) ? " risky" : "")} aria-haspopup="dialog" aria-expanded={modeOpen} aria-label={t("chatModeAria", { name: current.name })} title={current.name} onClick={() => setModeOpen(!modeOpen)}>
                  <ModeIcon kind={modeKind(current)} size={18} />
                </button>
              </div>
            ) : null}
            {onModel && onThought && <ChatModelPicker models={models} agent={agent} thought={thought} busy={busy} defaultId={defaults?.model ?? null} onDefault={onDefault && ((id) => onDefault("model", id))} onModel={onModel} onThought={onThought} />}
          </div>
          <button type="button" {...keepFocus} tabIndex={-1} className={"chat-slash" + (menu ? " on" : "")} aria-label={t("chatCmdTitle")} aria-expanded={menu !== null} onClick={toggleMenu}>/</button>
          </div>
          <div className="chat-actions-end">
            {attachSupported && (
              <>
                <ComposerPlus open={plusOpen} onClose={() => setPlusOpen(false)} onFiles={attach.add} connectors={connectorsOn ? conns.connectors : undefined} onConnectorToggle={conns.toggle} onReopen={conns.reopen} connectorsChanged={conns.changed} />
                <button type="button" {...keepFocus} className="chat-round chat-mic chat-attach" aria-label={t("plusTitle")} aria-haspopup="dialog" aria-expanded={plusOpen} onClick={() => setPlusOpen(true)}>
                  <PlusIcon />
                </button>
              </>
            )}
            {dictation.supported && (
              <button type="button" {...keepFocus} className={"chat-round chat-mic" + (listening ? " is-listening" : "") + (transcribing ? " is-transcribing" : "")} aria-label={transcribing ? t("dictateTranscribing") : t("dictate")} aria-pressed={listening} aria-busy={transcribing} onClick={dictate}>
                {transcribing ? <span className="pend-spinner" aria-hidden="true" /> : <MicIcon />}
              </button>
            )}
            {busy && !text.trim() && !picked && attach.items.length === 0 ? (
              <button type="button" {...keepFocus} className="chat-round is-stop" aria-label={t("chatStopTurn")} onClick={onStop}>
                <StopIcon />
              </button>
            ) : (
              <button
                type="button"
                {...keepFocus}
                {...hold.handlers}
                className={"chat-round is-send" + (hold.holding ? " is-holding" : "") + (hold.flick ? " is-flick" : "")}
                aria-label={t("chatSend")}
                title={canForce ? t("chatHoldHint") : undefined}
                aria-description={canForce ? t("chatHoldHint") : undefined}
                disabled={attach.blocked || (!text.trim() && !picked && !attach.ready)}
                onClick={() => hold.onClick(() => send(false))}
              >
                <span className="send-ico send-ico-a"><SendIcon /></span>
                <span className="send-ico send-ico-b"><FastIcon /></span>
                <svg className="send-ring" viewBox="0 0 56 56" aria-hidden="true">
                  <circle cx="28" cy="28" r="26" pathLength="100" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
