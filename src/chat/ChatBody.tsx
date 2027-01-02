import { Fragment, memo, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../i18n";
import { autoResumeMessage, useAutoResumeSettings } from "../agents/autoResumeSettings";
import { hasCap } from "../../shared/agentRegistry";
import ChatModeSelect from "./ChatModeSelect";
import ChatModelSelect from "./ChatModelSelect";
import { RotationDivider } from "./RotationDivider";
import { HandoffDivider, HandoffMissing, HandoffPending, SegmentLabel } from "./HandoffDivider";
import { useAccountRotation } from "./useAccountRotation";
import { useHandoff } from "./useHandoff";
import { priorMarkers } from "./handoffFlow";
import { usePriorSegments } from "./usePriorSegments";
import { useLimitChips } from "./HandoffPanel";
import { withoutBriefTurns } from "../../shared/handoff";
import { accountText, baseProfileId } from "../profiles/profiles";
import type { RotationMarker } from "../tabs/types";
import ChatAttachMenu from "./ChatAttachMenu";
import { ChatConnectorsRow } from "../connectors/ChatConnectorsRow";
import { useHasBrokenConnector } from "../connectors/connectorsApi";
import { RemoteChatConnectorsRow } from "../connectors/RemoteChatConnectorsRow";
import { useOutsideClose } from "../hooks/useOutsideClose";
import type { AgentViewProps } from "../agentViews/types";
import { AskComposer } from "./AskComposer";
import { SpellLayer } from "../spellcheck/SpellLayer";
import { OfflineIcon } from "../net/OfflineIcon";
import { GoalChip } from "./GoalChip";
import { useCacheWarning } from "./useCacheWarning";
import { ChatItemView, PaperclipIcon, PermissionCard, SubagentCards, SubagentMarker, SubagentTray, ToolGroup } from "./ChatItems";
import { toolTitleText } from "./mcpToolLabel";
import { BackgroundTerminalsCard } from "../../shared/BackgroundTerminalsCard";
import { backgroundTerminals } from "./backgroundTerminals";
import { buildTimeline, isGuardianReview, liveTool, subagentPrompt, subagentState, subagentTimeline, type TimelineSegment } from "./chatTimeline";
import { CLI_INFO, cliName } from "../agents/cliInfo";
import { delegatesOf, type ChatItem, type Wait } from "./chatModel";
import { useOpenLink } from "../terminal/useOpenLink";
import { DelegateCards, DelegateRequests } from "./DelegateCards";
import { BrowserControlCards } from "../browser/BrowserControlCard";
import type { ChatAttachment, ChatCommand } from "./chatTypes";
import { discardAttachment } from "./attachmentRelease";
import { ImageAnnotator } from "./annotate/ImageAnnotator";
import { annotatedNote, renderAnnotated, type AnnotationMark } from "./annotate/marks";
import { formatBytes } from "../imageView/imageActions";
import { prepareAttachment } from "../../shared/attachPrepare";
import { buildMenu, commandText, displayName, type CommandKind, type MenuEntry } from "./commandMenu";
import { CommandChip, KindIcon, UserText } from "./CommandChip";
import { ChatMarkdown } from "./ChatMarkdown";
import { FrogThinking } from "../../shared/FrogThinking";
import { ChatEmptyFrog } from "./ChatEmptyFrog";
import { ChatPondEnd } from "./ChatPondEnd";
import { limitOf } from "./chatLimit";
import { accountBlockedUntil } from "../notifications/limitResetWatcher";
import { appendDictation, spaceRelease, TRANSCRIBING_MARKER, useDictation } from "./useDictation";
import { getDictationAutoSend, useDictationShortcuts } from "./dictationModels";
import { DictationSetupDialog } from "./DictationSetupDialog";
import { Reveal, RevealList } from "../lib/Reveal";
import { SizeReveal } from "../lib/SizeReveal";
import { WaitsCard, WaitsSummary } from "../../shared/WaitsCard";
import { shownWaits, waitOutput, type WaitTranslate } from "./waitView";
import { reducedMotion } from "../lib/motion";
import "./chat.css";

/** Playful verbs the thinking line cycles through while no tool runs. */
const THINKING_VERBS = [
  "chat.thinking.verb1",
  "chat.thinking.verb2",
  "chat.thinking.verb3",
  "chat.thinking.verb4",
  "chat.thinking.verb5",
  "chat.thinking.verb6",
  "chat.thinking.verb7",
  "chat.thinking.verb8",
] as const;

/** How many timeline segments the column renders at first, and how many more each time the reader reaches its top. */
const WINDOW_STEP = 50;
const segId = (segment: TimelineSegment): string => (segment.type === "item" ? segment.item.id : segment.id);
/** Where an account-switch divider goes when no turn follows it, and at the very top (a handoff's new chat). */
const END_SLOT = "\0end";
const TOP_SLOT = "\0top";

/** Per slot (the id of the segment a divider sits before), the dividers of `rotations`: each follows the turn of its `afterUser` message. */
function dividerSlots(timeline: TimelineSegment[], rotations: RotationMarker[], olderHas: boolean): Map<string, RotationMarker[]> {
  const slots = new Map<string, RotationMarker[]>();
  const add = (slot: string, marker: RotationMarker) => slots.set(slot, [...(slots.get(slot) ?? []), marker]);
  const users: number[] = [];
  timeline.forEach((s, i) => s.type === "item" && s.item.type === "user" && users.push(i));
  const claimed = new Set<number>();
  // Newest first, so repeated texts (the auto-resume message) pair up from the end like they happened.
  for (const marker of [...rotations].reverse()) {
    if (marker.afterUser === undefined) {
      if (!olderHas) add(TOP_SLOT, marker);
      continue;
    }
    let found = -1;
    for (let k = users.length - 1; k >= 0; k--) {
      const s = timeline[users[k]];
      if (!claimed.has(k) && s.type === "item" && s.item.type === "user" && s.item.text.slice(0, 120) === marker.afterUser) {
        found = k;
        break;
      }
    }
    if (found < 0) {
      // Its turn isn't in what is loaded (or the text changed): the end is the least wrong place.
      if (!olderHas) add(END_SLOT, marker);
      continue;
    }
    claimed.add(found);
    const after = users[found + 1];
    add(after === undefined ? END_SLOT : segId(timeline[after]), marker);
  }
  for (const list of slots.values()) list.sort((a, b) => a.at - b.at);
  return slots;
}

/** What the data layer adds to the session for paged history (see useChat); read defensively. */
interface OlderApi {
  has: boolean;
  loading: boolean;
  load: () => Promise<void>;
}

/** Pixels from the bottom within which the column keeps following new content. */
const FOLLOW_SLACK_PX = 80;
/** At most this many attachments per message, each up to this size. */
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Heights of the bars of the listening waveform. */
const WAVE_BARS = [7, 14, 20, 11, 18, 8, 16, 10];
/** The /clear dissolve's length (chat.css .chat-dissolve). */
const DISSOLVE_MS = 450;
/** Circumference of the download ring around the mic (r = 15 in its 34-unit box). */
const RING_LENGTH = 2 * Math.PI * 15;

/** A bar's height in px: flat-ish while quiet, its full height at the loudest. */
function waveHeight(full: number, level: number): number {
  return Math.round(3 + (full - 3) * Math.min(1, level));
}

/** Upper-case extension for a file tile's badge ("FILE" when there is none). */
function fileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return ext && ext.length <= 5 ? ext.toUpperCase() : "FILE";
}

/**
 * Stores a file in the backend as an attachment: images shrunk first, the bytes
 * sent raw (a photo as base64 inside a JSON invoke crashed the WebView).
 */
async function readAttachment(file: File): Promise<ChatAttachment> {
  const { bytes, name, mime } = await prepareAttachment(file);
  const upload = await invoke<string>("chat_stage_attachment", bytes, { headers: { "x-name": encodeURIComponent(name || "attachment") } });
  const preview = mime.startsWith("image/") ? URL.createObjectURL(new Blob([bytes], { type: mime })) : undefined;
  return { name: name || "attachment", mime, upload, size: bytes.length, preview };
}

/** A context size as "118k" (rounded), or the plain number under a thousand. */
function formatCacheTokens(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function formatTimer(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** `text` with the characters at `hits` (indices into the whole display name, `offset` being where `text` starts in it) marked. */
function HitText({ text, hits, offset }: { text: string; hits: Set<number>; offset: number }) {
  const runs: Array<{ text: string; hit: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const hit = hits.has(offset + i);
    const last = runs[runs.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else runs.push({ text: text[i], hit });
  }
  return <>{runs.map((r, i) => (r.hit ? <mark key={i}>{r.text}</mark> : r.text))}</>;
}

/** A menu row's name: "/" and sigil, the namespace faint, the matched characters marked. */
function CommandName({ entry, hits }: { entry: MenuEntry; hits: number[] }) {
  const marked = new Set(hits);
  const nsLength = entry.namespace ? entry.namespace.length + 1 : 0;
  return (
    <span className="chat-command-name">
      {"/"}
      {entry.sigil}
      {entry.namespace && (
        <span className="chat-command-ns">
          <HitText text={`${entry.namespace}:`} hits={marked} offset={0} />
        </span>
      )}
      <HitText text={entry.base} hits={marked} offset={nsLength} />
    </span>
  );
}

/** A chat tab hidden this long lets go of its rendered transcript (the model and the session stay): it is drawn again when the tab is shown. */
const PARK_AFTER_MS = 2 * 60 * 1000;

/** A delegate card in a view that cannot open tabs does nothing. */
const NO_OPEN = () => {};
const NO_REQUESTS: never[] = [];

/** Composer edits never need to walk the transcript. Keep its direct DOM children for compaction styling. */
const TranscriptRows = memo(function TranscriptRows({ timeline, nested, liveGroup, onAnswer, onOpenSubagent, onOpenDelegate, dividers, onOpenPrevious }: {
  timeline: TimelineSegment[];
  /** Account-switch dividers by the id of the segment they sit before (END_SLOT: after the last one). */
  dividers?: Map<string, RotationMarker[]>;
  onOpenPrevious?: AgentViewProps["onOpenPrevious"];
  nested: boolean;
  liveGroup: TimelineSegment | null;
  onAnswer: AgentViewProps["session"]["answerPermission"];
  onOpenSubagent?: (id: string) => void;
  onOpenDelegate: NonNullable<AgentViewProps["onOpenDelegate"]>;
}) {
  const dividerRow = (slot: string) =>
    dividers?.get(slot)?.map((m) =>
      m.prevSession || m.fromCli !== m.toCli ? <HandoffDivider key={`rotation-${m.at}`} marker={m} onOpenPrevious={onOpenPrevious} /> : <RotationDivider key={`rotation-${m.at}`} marker={m} onOpenPrevious={onOpenPrevious} />,
    );
  return <>{dividerRow(TOP_SLOT)}{timeline.map((segment) => (
    <Fragment key={segId(segment)}>
      {dividerRow(segId(segment))}
      {segment.type === "subagents" ? (
        nested ? (
          <SubagentCards items={segment.items} onOpen={onOpenSubagent} />
        ) : (
          <SubagentMarker items={segment.items} onOpen={onOpenSubagent} />
        )
      ) : segment.type === "delegates" ? (
        <DelegateCards items={segment.items} onOpen={onOpenDelegate} />
      ) : segment.type === "group" ? (
        <ToolGroup steps={segment.steps} live={segment === liveGroup} />
      ) : (
        <ChatItemView item={segment.item} onAnswer={onAnswer} />
      )}
    </Fragment>
  ))}{dividerRow(END_SLOT)}</>;
});

const NO_ANSWER = () => {};
/** The prior segment's rows are shown this many at a time (the oldest on request). */
const PRIOR_STEP = 60;

/** One chat a handoff left behind, read-only, with its agent's label above and the handoff divider under it. */
function PriorSegment({ marker, items, onOpenPrevious }: { marker: RotationMarker; items: ChatItem[] | null | undefined; onOpenPrevious?: AgentViewProps["onOpenPrevious"] }) {
  const { t } = useI18n();
  const [shown, setShown] = useState(PRIOR_STEP);
  const timeline = useMemo(() => (items ? buildTimeline(items) : []), [items]);
  if (items === undefined) return null;
  const rows = timeline.length > shown ? timeline.slice(timeline.length - shown) : timeline;
  return (
    <>
      {items === null ? (
        <HandoffMissing marker={marker} onOpenPrevious={onOpenPrevious} />
      ) : (
        <>
          <SegmentLabel cli={marker.fromCli} />
          {rows.length < timeline.length && (
            <button type="button" className="chat-rotation-link" onClick={() => setShown((n) => n + PRIOR_STEP)}>
              {t("chat.handoff.earlier")}
            </button>
          )}
          <TranscriptRows timeline={rows} nested={false} liveGroup={null} onAnswer={NO_ANSWER} onOpenDelegate={NO_OPEN} />
        </>
      )}
      {items !== null && <HandoffDivider marker={marker} onOpenPrevious={onOpenPrevious} />}
    </>
  );
}

/** The built-in "chat" view: the conversation as a timeline (messages, tool
 * activity on a rail, permission requests) and a floating composer under it. */
export default function ChatBody({ session: chat, agent, hidden, cwd, openSubagent: sub = null, onOpenSubagent, onOpenDelegate, rotations, onSwitchAccount, onSwitchSettled, onHandoffAgent, onOpenPrevious, handoffStartRef, renderHandoff: handoffSlot, handoffPending, loadPrior }: AgentViewProps) {
  const { t, language } = useI18n();
  const { model, phase, queued } = chat;
  // The connection came back after a drop: a green "back online" strip for a moment.
  const offline = !!chat.offline;
  const [backOnline, setBackOnline] = useState(false);
  const wasOffline = useRef(false);
  useEffect(() => {
    if (offline) {
      wasOffline.current = true;
      setBackOnline(false);
      return;
    }
    if (!wasOffline.current) return;
    wasOffline.current = false;
    setBackOnline(true);
    const timer = window.setTimeout(() => setBackOnline(false), 3000);
    return () => window.clearTimeout(timer);
  }, [offline]);
  const status = model.status;
  const working = status === "busy" || status === "waiting";
  const notice = model.notice;
  // The goal's chip and tint belong to the chat's own view: not a subagent's, not a delegate's (read-only).
  const goalChip = !sub && !chat.attached && !!model.goal;
  const goalTone = !goalChip || !model.goal ? null : model.goal.status === "active" ? "active" : model.goal.status === "paused" || model.goal.status === "limited" || model.goal.status === "blocked" ? "paused" : null;
  const noticeText = notice
    ? t("chat.notice.retrying", {
        reason: notice.category === "rate_limited" ? t("chat.notice.rateLimited") : notice.category,
      }) + (notice.detail ? ` (${notice.detail})` : "")
    : "";

  // The frog plays its clear scene when the conversation was cleared since this view last saw it filled (or opened).
  const clearSeen = useRef(chat.clearCount);
  const cleared = chat.clearCount > clearSeen.current;
  const filled = model.items.length > 0 || working || queued.length > 0;
  const prevCount = useRef(chat.clearCount);
  useEffect(() => {
    // The render of a clear still holds the old conversation: that is not "seen filled".
    if (prevCount.current !== chat.clearCount) {
      prevCount.current = chat.clearCount;
      return;
    }
    if (filled) clearSeen.current = chat.clearCount;
  }, [filled, chat.clearCount]);

  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  // The composer's current files, readable from async code and cleanups without stale closures.
  const attachmentsRef = useRef<ChatAttachment[]>([]);
  attachmentsRef.current = attachments;
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      attachmentsRef.current.forEach(discardAttachment);
    };
  }, []);
  /** Adds `incoming` to the composer's files up to the cap; the ones past it are discarded. */
  function mergeAttachments(incoming: ChatAttachment[], front: boolean) {
    const current = attachmentsRef.current;
    const all = front ? [...incoming, ...current] : [...current, ...incoming];
    const kept = all.slice(0, MAX_ATTACHMENTS);
    all.slice(MAX_ATTACHMENTS).forEach(discardAttachment);
    attachmentsRef.current = kept;
    setAttachments(kept);
  }
  const [attachError, setAttachError] = useState<string | null>(null);
  // Index into `attachments` of the image being drawn on.
  const [annotating, setAnnotating] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const resumeEditRef = useRef<HTMLTextAreaElement>(null);
  // Set when a dictation ended with auto-send on; the effect below sends once the final phrase is in the draft.
  const autoSendRef = useRef(false);
  // Whether the current dictation put any words in the draft (a cough or a filtered hallucination doesn't).
  const dictatedRef = useRef(false);
  const dictation = useDictation(
    (text) => {
      if (text.trim()) dictatedRef.current = true;
      setDraft((d) => appendDictation(d, text));
    },
    !hidden && !sub && !chat.attached,
    () => {
      // Not when the session ended because this view was hidden or a subagent opened over it.
      if (dictatedRef.current && getDictationAutoSend() && !hidden && !sub) autoSendRef.current = true;
    },
    // The project's folder name: a hint for the recognizer (names of this project's tech).
    cwd.split(/[\\/]/).filter(Boolean).pop(),
  );
  const dictationStateRef = useRef(dictation.state);
  dictationStateRef.current = dictation.state;
  // Set once a Space press was taken for dictation, so its auto-repeats type nothing either.
  const spaceHeldRef = useRef(false);
  const spaceShortcuts = useDictationShortcuts();
  const shortcutsRef = useRef(spaceShortcuts);
  shortcutsRef.current = spaceShortcuts;
  // The Space press that started (or is running) a dictation, and its key-up listeners.
  const spaceRef = useRef<{ downAt: number; mode: "pending" | "tap" } | null>(null);
  const spaceCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => spaceCleanupRef.current?.(), []);
  // A session ended some other way (mic, Esc, send) leaves no stale tap mode.
  useEffect(() => {
    if (dictation.state !== "listening" && spaceRef.current?.mode === "tap") spaceRef.current = null;
    // A new session starts with nothing dictated yet.
    if (dictation.state === "listening") dictatedRef.current = false;
  }, [dictation.state]);
  const listening = dictation.state === "listening";
  useEffect(() => {
    if (dictation.state === "listening") autoSendRef.current = false;
    else if (autoSendRef.current && dictation.state === "idle") {
      autoSendRef.current = false;
      submit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dictation.state, draft]);
  const transcribing = dictation.state === "transcribing";
  const followRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // A tab hidden for a while drops its transcript's DOM (the heavy part: markdown, diffs, images) and keeps a spacer of
  // the same height; the model and the session live in the owner (useChat) and are untouched. Where the reader was is
  // recorded while the tab is visible (a hidden column measures 0) and put back when it is shown again.
  const [parked, setParked] = useState(false);
  const parkedRef = useRef(false);
  const viewState = useRef({ top: 0, height: 0 });
  useEffect(() => {
    if (!hidden) {
      setParked(false);
      return;
    }
    const timer = window.setTimeout(() => {
      parkedRef.current = true;
      setParked(true);
    }, PARK_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [hidden]);
  const rowsParked = parked && hidden;
  /** Set while the smooth scroll to the end runs, so its scroll events don't flash the jump button. */
  const glidingRef = useRef(false);

  // Seconds spent listening, for the timer in the composer.
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!listening) return;
    setSeconds(0);
    const timer = setInterval(() => setSeconds((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [listening]);

  // An open subagent: its own chat replaces the conversation (the composer too).
  const subState = sub ? subagentState(sub) : null;
  const subId = sub ? sub.id : null;
  const savedScroll = useRef<{ top: number; follow: boolean } | null>(null);
  const prevSubId = useRef<string | null>(null);
  // Stable, so the memoised subagent rows don't re-render with every streamed chunk.
  const openSub = useCallback(
    (id: string) => {
      const column = columnRef.current;
      savedScroll.current = column ? { top: column.scrollTop, follow: followRef.current } : null;
      onOpenSubagent?.(id);
    },
    [onOpenSubagent],
  );
  // Entering shows the subagent's end; going back restores where the conversation was.
  useLayoutEffect(() => {
    const column = columnRef.current;
    const was = prevSubId.current;
    prevSubId.current = subId;
    if (!column || was === subId) return;
    if (subId && !was) {
      followRef.current = true;
      column.scrollTop = column.scrollHeight;
      setAtBottom(true);
    } else if (!subId && was && savedScroll.current) {
      followRef.current = savedScroll.current.follow;
      column.scrollTop = savedScroll.current.follow ? column.scrollHeight : savedScroll.current.top;
      setAtBottom(savedScroll.current.follow);
    }
  }, [subId]);

  // A delegated child's chat: read-only, owned by its orchestrator.
  const attached = !!chat.attached;
  const timelineCache = useRef<{ main: TimelineSegment[]; sub: TimelineSegment[] }>({ main: [], sub: [] });
  const shownItems = useMemo(() => withoutBriefTurns(model.items), [model.items]);
  const mainTimeline = useMemo(() => (sub ? null : buildTimeline(shownItems, timelineCache.current.main)), [sub, shownItems, agent]);
  const subTimeline = useMemo(() => (sub ? subagentTimeline(sub, timelineCache.current.sub) : null), [sub]);
  useLayoutEffect(() => {
    if (mainTimeline) timelineCache.current.main = mainTimeline;
    if (subTimeline) timelineCache.current.sub = subTimeline;
  }, [mainTimeline, subTimeline]);
  const timeline = subTimeline ?? mainTimeline ?? [];

  // Only the last segments are rendered (every agent message runs markdown, link and path work): the window
  // grows by a step when the reader reaches its top, then older history is paged in. It starts at a segment
  // (not a count), so appended messages don't shift what the reader sees.
  const olderApi = (chat as { older?: OlderApi }).older;
  const previewing = (chat as { previewing?: boolean }).previewing ?? false;
  const olderHas = !!olderApi?.has;
  const olderLoading = !!olderApi?.loading;
  const windowAt = useRef<{ type: string; id: string } | null>(null);
  const windowClear = useRef(chat.clearCount);
  if (windowClear.current !== chat.clearCount) {
    windowClear.current = chat.clearCount;
    windowAt.current = null;
  }
  let startIdx = 0;
  if (!sub && timeline.length > WINDOW_STEP) {
    const at = windowAt.current;
    let idx = -1;
    if (at) {
      for (let i = timeline.length - 1; i >= 0; i--) {
        if (timeline[i].type === at.type && segId(timeline[i]) === at.id) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0) idx = timeline.length - WINDOW_STEP;
    // Following the live end of a long run: the far top is let go (no visible change, the reader is below).
    else if (followRef.current && timeline.length - idx > WINDOW_STEP * 3) idx = timeline.length - WINDOW_STEP * 2;
    startIdx = idx;
    windowAt.current = { type: timeline[idx].type, id: segId(timeline[idx]) };
  } else if (!sub) {
    windowAt.current = null;
  }
  const shownTimeline = useMemo(() => (startIdx > 0 ? timeline.slice(startIdx) : timeline), [timeline, startIdx]);
  const dividers = useMemo(() => {
    // A handoff's divider closes its prior segment (see `PriorSegment`).
    const own = rotations?.filter((m) => !m.prevSession);
    if (sub || !own?.length) return undefined;
    const slots = dividerSlots(timeline, own, olderHas);
    // The top is only the top while the window reaches it.
    if (startIdx > 0) slots.delete(TOP_SLOT);
    return slots;
  }, [sub, rotations, timeline, olderHas, startIdx]);
  const priors = useMemo(() => priorMarkers(rotations), [rotations]);
  const showPriors = !sub && !attached && priors.length > 0 && !olderHas && startIdx === 0;
  const priorItems = usePriorSegments(priors.map((m) => m.prevSession.sessionId), showPriors, loadPrior);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const windowState = useRef({ timeline, startIdx, olderHas, olderLoading, load: olderApi?.load });
  windowState.current = { timeline, startIdx, olderHas, olderLoading, load: olderApi?.load };
  const scrollAnchor = useRef<{ height: number; top: number } | null>(null);
  /** Grows the window by a step upwards, remembering where the reader is so the view stays put; false when nothing is hidden. */
  const revealMore = useCallback(() => {
    const { timeline: all, startIdx: from } = windowState.current;
    if (from <= 0) return false;
    const column = columnRef.current;
    if (column) scrollAnchor.current = { height: column.scrollHeight, top: column.scrollTop };
    const next = all[Math.max(0, from - WINDOW_STEP)];
    windowAt.current = { type: next.type, id: segId(next) };
    rerender();
    return true;
  }, []);
  // Content added above the reader pushes them down: put the scroll back by the added height.
  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    const column = columnRef.current;
    if (!anchor || !column) return;
    scrollAnchor.current = null;
    column.scrollTop = anchor.top + (column.scrollHeight - anchor.height);
  });
  const topRef = useRef<HTMLDivElement>(null);
  const loadedAtLength = useRef(-1);
  const hasMoreAbove = !sub && (startIdx > 0 || olderHas);
  useEffect(() => {
    const el = topRef.current;
    const column = columnRef.current;
    if (!el || !column || !hasMoreAbove || hidden || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (revealMore()) return;
        const state = windowState.current;
        // Once per length: a load that brought nothing must not be retried in a loop.
        if (!state.olderHas || state.olderLoading || !state.load || loadedAtLength.current === state.timeline.length) return;
        loadedAtLength.current = state.timeline.length;
        void state.load().catch(() => {});
      },
      { root: column, rootMargin: "400px 0px 0px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMoreAbove, hidden, startIdx, timeline.length, olderHas, olderLoading, revealMore]);

  // A resumed chat's history arriving: the latest messages sharpen in from the bottom.
  const hadItems = useRef(model.items.length > 0);
  const [intro, setIntro] = useState(() => !!chat.resumed && model.items.length > 0 && phase === "starting");
  const hasItems = model.items.length > 0;
  useEffect(() => {
    if (hasItems && !hadItems.current && chat.resumed && !sub) setIntro(true);
    hadItems.current = hasItems;
  }, [hasItems, chat.resumed, sub]);
  useEffect(() => {
    if (!intro) return;
    const timer = window.setTimeout(() => setIntro(false), 900);
    return () => window.clearTimeout(timer);
  }, [intro]);

  // Permission requests and the agent's open question (which takes the composer's place until answered), in one pass.
  const { pending, openAsk } = useMemo(() => {
    const open: Array<Extract<(typeof model.items)[number], { type: "permission" }>> = [];
    let ask: Extract<(typeof model.items)[number], { type: "ask" }> | undefined;
    for (const i of model.items) {
      if (i.type === "permission" && i.resolved === undefined) open.push(i);
      else if (!ask && i.type === "ask" && i.resolved === undefined) ask = i;
    }
    return { pending: open, openAsk: ask };
  }, [model.items]);
  // The plan's usage limit, reached in this turn: the frog's pond stands in for the composer until the reset (or "write anyway").
  const limit = useMemo(() => (sub || attached ? null : limitOf(model.items)), [sub, attached, model.items]);
  const [dismissedLimitId, setDismissedLimitId] = useState<string | null>(null);
  const limitResetAt = limit ? (limit.at ?? accountBlockedUntil(CLI_INFO[agent].pluginId, chat.profileId ?? undefined) ?? null) : null;
  const [limitNow, setLimitNow] = useState(() => Date.now());
  useEffect(() => {
    if (!limit) return;
    setLimitNow(Date.now());
    const id = window.setInterval(() => setLimitNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [limit]);
  const showLimit =
    !!limit && phase === "ready" && status === "idle" && !working && pending.length === 0 && !openAsk && limit.id !== dismissedLimitId && (limitResetAt === null || limitResetAt > limitNow);
  // Account rotation: at the limit the chat moves to the profile's next free account first; the auto-resume below only stands in when it doesn't.
  const rotation = useAccountRotation({ chat, agent, items: model.items, limit, limitResetAt, skip: !!sub || attached || !!model.task, waiting: pending.length > 0 || !!openAsk, onSwitchAccount, onSwitchSettled, onHandoffAgent });
  // Handing the chat to another account or agent (session menu panel, limit card, a phone's request).
  const handoff = useHandoff({ chat, agent, items: model.items, pickNative: rotation.pick, onHandoffAgent });
  const handoffSkip = !!sub || attached || !!model.task || !onSwitchAccount || !onHandoffAgent;
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;
  useEffect(() => {
    if (!handoffStartRef || handoffSkip) return;
    handoffStartRef.current = (entry, mode) => handoffRef.current.start(entry, mode);
    return () => {
      handoffStartRef.current = null;
    };
  }, [handoffStartRef, handoffSkip]);
  const limitChips = useLimitChips(agent, chat.profileId, showLimit && !handoffSkip);
  const handoffBusy = handoff.stage !== "idle" || !!handoffPending;
  // A subagent's chat isn't the one to hand over.
  const renderHandoff = sub ? undefined : handoffSlot;
  const [limitHandoff, setLimitHandoff] = useState(false);
  const limitHandoffRef = useRef<HTMLDivElement>(null);
  useOutsideClose(limitHandoff, [limitHandoffRef], () => setLimitHandoff(false), { escape: true, ignore: (el) => !!el.closest("[data-limit-handoff]") });
  useEffect(() => {
    if (!showLimit) setLimitHandoff(false);
  }, [showLimit]);
  // The limit's reset schedules the "continue" message: the backend sends it by itself once the limit is over (this view only arms it, once per limit).
  const autoResume = useAutoResumeSettings();
  const armedLimit = useRef<string | null>(null);
  const chatId = chat.chatId ?? null;
  const scheduleResume = chat.scheduleResume;
  const updateResume = chat.updateResume;
  useEffect(() => {
    if (sub || attached || !limit || limitResetAt === null || !chatId || !scheduleResume || rotation.holdAutoResume) return;
    if (limitResetAt <= Date.now() - 15 * 60_000 || !autoResume.enabled || !hasCap(agent, "usageLimit")) return;
    if (model.resumeLimitId === limit.id || model.resume !== null || armedLimit.current === limit.id) return;
    armedLimit.current = limit.id;
    scheduleResume(limitResetAt, autoResumeMessage(), limit.id);
  }, [sub, attached, limit, limitResetAt, chatId, scheduleResume, autoResume.enabled, agent, model.resumeLimitId, model.resume, rotation.holdAutoResume]);
  // The queued resume message, edited in place.
  const [resumeDraft, setResumeDraft] = useState<string | null>(null);
  const saveResume = () => {
    if (resumeDraft === null || !updateResume) return;
    const text = resumeDraft.trim();
    setResumeDraft(null);
    if (text) updateResume(text);
  };
  const cancelResume = () => {
    if (!updateResume) return;
    setResumeDraft(null);
    updateResume(null);
  };
  const lastSegment = timeline[timeline.length - 1];
  // In the main chat, the subagents still running, for the tray behind the composer.
  const runningSubs = useMemo(() => sub ? [] : timeline.flatMap((s) => (s.type === "subagents" ? s.items.filter((i) => subagentState(i).running) : [])), [sub, timeline]);
  const liveGroup = (sub ? !!subState?.running : model.turnActive) && lastSegment?.type === "group" ? lastSegment : null;
  const running = liveTool(sub ? sub.children : model.items);
  const showLive = (sub ? !!subState?.running : working) && !notice && pending.length === 0 && !openAsk;
  const liveText = running && isGuardianReview(running) ? t("chat.guardian.checking") : (running ? toolTitleText(running, running.toolCallId) : null);

  // A Claude chat idle past the prompt cache's lifetime: the next message re-reads everything uncached.
  const cacheWarning = useCacheWarning({
    agent,
    idle: !sub && !attached && phase === "ready" && status === "idle" && pending.length === 0 && !openAsk && queued.length === 0,
    items: model.items,
    lastActivityAt: chat.lastActivityAt,
    usageTokens: chat.usageTokens,
    sessionId: chat.sessionId,
    profileId: chat.profileId,
    wslDistro: chat.wslDistro,
    local: !chat.loadCacheInfo,
    chatId: chat.chatId ?? "",
    loadInfo: chat.loadCacheInfo,
  });
  const showCacheCard = cacheWarning.show && !draft;

  // "Connettori" in the "+" menu: this PC's own chats read this PC's files; a chat of another PC (when its host has the cap) lists the connectors on that PC; an attached delegate is read-only (none).
  const reopenChat = chat.restart;
  const remoteConnectors = chat.remoteConnectors;
  const connectorsRow = useMemo(
    () =>
      attached
        ? undefined
        : remoteConnectors
          ? (close: () => void) => <RemoteChatConnectorsRow hostId={remoteConnectors.hostId} chatId={remoteConnectors.chatId} reopen={remoteConnectors.reopen} close={close} />
          : chat.loadCacheInfo || !reopenChat
            ? undefined
            : (close: () => void) => <ChatConnectorsRow agent={agent} cwd={cwd} profileId={chat.profileId ?? null} wslDistro={chat.wslDistro ?? null} onReopen={reopenChat} close={close} />,
    [attached, remoteConnectors, chat.loadCacheInfo, reopenChat, agent, cwd, chat.profileId, chat.wslDistro],
  );

  // Only for chats that run on this PC itself: another PC's or a WSL distro's programs can't be checked from here.
  const brokenConnector = useHasBrokenConnector(agent, cwd, baseProfileId(chat.profileId) ?? null, !!connectorsRow && !remoteConnectors && !chat.wslDistro && phase === "ready");

  // The delegates' open requests take the composer's place, like the agent's own question (which goes first).
  const delegateRequests = attached || !chat.answerDelegatePermission || !chat.answerDelegateAsk ? NO_REQUESTS : model.delegateRequests;
  const delegateAsk = delegateRequests.length > 0 && !openAsk;
  // A card stands in for the composer (same slot, see .chat-slot).
  const composerSwapped = !!openAsk || delegateAsk || showCacheCard;
  // The delegate behind a request, for its "open the chat" button.
  const openDelegateOf = useCallback(
    (taskId: string) => {
      const delegate = delegatesOf(model.items).find((d) => d.taskId === taskId);
      if (delegate) onOpenDelegate?.(delegate);
    },
    [model.items, onOpenDelegate],
  );

  // Follow the conversation while the reader is at its end.
  useLayoutEffect(() => {
    const column = columnRef.current;
    if (column && followRef.current && !hidden) column.scrollTop = column.scrollHeight;
  }, [model.lastSeq, queued.length, phase, hidden, pending.length, subId]);
  // A tab shown again after its transcript was let go: back to where the reader was (or the end, when following).
  useLayoutEffect(() => {
    if (hidden || !parkedRef.current) return;
    parkedRef.current = false;
    const column = columnRef.current;
    if (column) column.scrollTop = followRef.current ? column.scrollHeight : viewState.current.top;
  }, [hidden]);
  // ...and when the content grows later, with no new event: an expanded
  // step, a link preview or a code block laid out after the render above.
  // The frog pond (session ended / limit) has no glass of its own: instead of a
  // sticky see-through card over the messages it sits after them and scrolls
  // with them, until the composer comes back.
  const pondFooter = !attached && !sub && phase === "ready" && (status === "exited" || showLimit);
  // The composer sits inside the scroller: its growth pins the view too, and
  // its height (measured here) floats the jump button above it.
  useLayoutEffect(() => {
    const column = columnRef.current;
    const content = contentRef.current;
    const footer = footerRef.current;
    if (!column || !content || hidden || typeof ResizeObserver === "undefined") return;
    // Written straight to the style: as state it re-rendered the whole chat on every frame a card animates.
    const wrap = column.parentElement;
    const measure = () => {
      if (content.offsetHeight > 0) viewState.current.height = content.offsetHeight;
      // An in-flow pond footer floats nothing: the jump button sits at the bottom edge.
      if (footer && wrap) wrap.style.setProperty("--chat-footer-h", `${pondFooter ? 0 : footer.offsetHeight}px`);
    };
    measure();
    const ro = new ResizeObserver(() => {
      measure();
      if (followRef.current) column.scrollTop = column.scrollHeight;
    });
    ro.observe(column);
    ro.observe(content);
    if (footer) ro.observe(footer);
    return () => ro.disconnect();
  }, [hidden, phase, pondFooter]);

  // Grow the composer with its text, up to the CSS max-height.
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }, [draft, phase, hidden, subId]);

  useEffect(() => {
    // Not while the Browser panel's page has the focus: the keys would stop scrolling it.
    if (!hidden && !subId && document.activeElement?.tagName !== "IFRAME") inputRef.current?.focus();
  }, [hidden, phase, subId]);

  // The "/" menu: client-side commands first (ours wins over an agent command of the same name), then the agent's.
  const builtins = useMemo<ChatCommand[]>(() => (chat.clear ? [{ name: "clear", description: t("chat.cmd.clear") }] : []), [chat.clear, t]);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  // The picked command waits as a chip in the composer for the instructions to follow it.
  const [pickedCommand, setPickedCommand] = useState<MenuEntry | null>(null);
  const [chipSelected, setChipSelected] = useState(false);
  const listId = useId();
  const menuQuery = !pickedCommand && draft.startsWith("/") && !/\s/.test(draft) && dismissedFor !== draft ? draft.slice(1) : null;
  const menu = useMemo(() => (menuQuery === null ? null : buildMenu(model.commands, builtins, menuQuery)), [menuQuery, model.commands, builtins]);
  const suggestions = menu?.entries ?? [];
  const menuOpen = suggestions.length > 0;
  const suggestionKey = suggestions.map((x) => x.entry.command.name).join("\n");
  const active = Math.min(activeIndex, Math.max(0, suggestions.length - 1));
  useEffect(() => {
    setActiveIndex(0);
  }, [suggestionKey]);

  // Arrow keys in the composer walk the subagent tray (up) and the background terminals under it (down).
  // Scanning every tool call is the costly part of an event: it runs at low priority, the terminals card may lag a frame.
  const terminalItems = useDeferredValue(model.items);
  const terminals = useMemo(() => (sub ? [] : backgroundTerminals(terminalItems, agent, model.background).filter((term) => term.running)), [sub, terminalItems, agent, model.background]);
  // What the chat waits on; a subagent's view shows none. The clock is inside the small views, not here.
  // A preview is what the chat last showed: its waits may be long over.
  const waits = useMemo(() => (sub || previewing ? [] : shownWaits(model.waits, terminalItems, terminals)), [sub, previewing, model.waits, terminalItems, terminals]);
  const runningWaits = waits.filter((w) => w.state === "running").length;
  const outputOfWait = (wait: Wait) => waitOutput(wait, model.items, terminals);
  const waitText: WaitTranslate = (key, params) => t(`chat.wait.${key}`, params);
  const openLink = useOpenLink();
  const [waitsOpen, setWaitsOpen] = useState(false);
  const closeWaits = () => setWaitsOpen(false);
  useEffect(() => {
    if (runningWaits === 0) setWaitsOpen(false);
  }, [runningWaits]);
  const [navZone, setNavZone] = useState<"input" | "sub" | "term">("input");
  const [navIndex, setNavIndex] = useState(0);
  const [subsOpen, setSubsOpen] = useState(false);
  const foldSubs = useCallback(() => setSubsOpen(false), []);
  const [termsOpen, setTermsOpen] = useState(false);
  const [termOutId, setTermOutId] = useState<string | null>(null);
  useEffect(() => {
    if (navZone === "sub" && runningSubs.length === 0) setNavZone("input");
    if (runningSubs.length === 0) setSubsOpen(false);
    if (terminals.length === 0) {
      if (navZone === "term") setNavZone("input");
      setTermsOpen(false);
      setTermOutId(null);
    }
  }, [navZone, runningSubs.length, terminals.length]);
  const termLabels = useMemo(
    () => ({
      count: (count: number) => t(count === 1 ? "chat.term.count.one" : "chat.term.count.other", { count }),
      hint: t("chat.term.hint"),
      hintOpen: t("chat.term.hintOpen"),
      noOutput: t("chat.term.noOutput"),
      stop: t("chat.term.stop"),
    }),
    [t],
  );
  const closeSubs = () => {
    setSubsOpen(false);
    setNavZone((zone) => (zone === "sub" ? "input" : zone));
  };
  const closeTerms = () => {
    setTermsOpen(false);
    setTermOutId(null);
    setNavZone((zone) => (zone === "term" ? "input" : zone));
  };
  // The status line under the box opens one card at a time, above the box; outside click and Escape close it.
  const showSubsCard = subsOpen && runningSubs.length > 0;
  const showTermsCard = termsOpen && !showSubsCard && terminals.length > 0;
  const showWaitsCard = waitsOpen && !showSubsCard && !showTermsCard && runningWaits > 0;
  // The card that was last open keeps its content while the card collapses, so the other one doesn't flash.
  const dockKindRef = useRef<"subs" | "terms" | "waits">("terms");
  if (showSubsCard) dockKindRef.current = "subs";
  else if (showTermsCard) dockKindRef.current = "terms";
  else if (showWaitsCard) dockKindRef.current = "waits";
  // An item that just ran out stays 1s as a green check before the strip lets go of it.
  const [done, setDone] = useState({ subs: false, terms: false, waits: false });
  const prevCounts = useRef({ subs: runningSubs.length, terms: terminals.length, waits: runningWaits });
  const doneTimers = useRef<{ subs?: number; terms?: number; waits?: number }>({});
  useEffect(() => {
    const now = { subs: runningSubs.length, terms: terminals.length, waits: runningWaits };
    for (const kind of ["subs", "terms", "waits"] as const) {
      if (prevCounts.current[kind] > 0 && now[kind] === 0) {
        setDone((d) => ({ ...d, [kind]: true }));
        window.clearTimeout(doneTimers.current[kind]);
        doneTimers.current[kind] = window.setTimeout(() => {
          doneTimers.current[kind] = undefined;
          setDone((d) => ({ ...d, [kind]: false }));
        }, 1000);
      } else if (now[kind] > 0 && doneTimers.current[kind] !== undefined) {
        window.clearTimeout(doneTimers.current[kind]);
        doneTimers.current[kind] = undefined;
        setDone((d) => ({ ...d, [kind]: false }));
      }
    }
    prevCounts.current = now;
  }, [runningSubs.length, terminals.length, runningWaits]);
  useEffect(() => {
    const timers = doneTimers.current;
    return () => {
      window.clearTimeout(timers.subs);
      window.clearTimeout(timers.terms);
      window.clearTimeout(timers.waits);
    };
  }, []);
  const cardShown = showSubsCard || showTermsCard || showWaitsCard;
  // The green check of a finished wait needs a wait to name (a /clear or a subagent view leaves none).
  const waitsItem = runningWaits > 0 || (done.waits && waits.length > 0);
  const stripShown = runningSubs.length > 0 || terminals.length > 0 || waitsItem || done.subs || done.terms;
  const dockCardRef = useRef<HTMLDivElement>(null);
  const dockStatusRef = useRef<HTMLDivElement>(null);
  useOutsideClose(cardShown, [dockCardRef, dockStatusRef], () => {
    closeSubs();
    closeTerms();
    closeWaits();
  }, { escape: true, skipHandled: true });
  const toggleSubsCard = () => {
    if (subsOpen) closeSubs();
    else {
      closeTerms();
      closeWaits();
      setSubsOpen(true);
      setNavZone("sub");
      setNavIndex(runningSubs.length - 1);
      inputRef.current?.focus();
    }
  };
  const toggleTermsCard = () => {
    if (showTermsCard) closeTerms();
    else {
      closeSubs();
      closeWaits();
      setTermsOpen(true);
    }
  };
  const toggleWaitsCard = () => {
    if (showWaitsCard) closeWaits();
    else {
      closeSubs();
      closeTerms();
      setWaitsOpen(true);
    }
  };
  useEffect(() => {
    if (menuOpen) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [menuOpen, active, listId]);

  /** Reads the files into attachments, refusing the ones past the caps with a notice. */
  async function addFiles(files: File[]) {
    if (files.length === 0 || !chat.canAttach) return;
    let room = MAX_ATTACHMENTS - attachmentsRef.current.length;
    const accepted: File[] = [];
    let error: string | null = null;
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) error = t("chat.attach.tooBig", { name: file.name });
      else if (room <= 0) error = t("chat.attach.tooMany");
      else {
        accepted.push(file);
        room--;
      }
    }
    setAttachError(error);
    const settled = await Promise.allSettled(accepted.map(readAttachment));
    const read = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (!aliveRef.current) {
      read.forEach(discardAttachment);
      return;
    }
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) setAttachError(String(failed.reason));
    if (read.length > 0) mergeAttachments(read, false);
  }

  /** Keeps the marks on an image and stages a flattened copy of it; no marks drops both. */
  async function applyMarks(target: ChatAttachment, src: string, marks: AnnotationMark[]) {
    const patch = (change: Partial<ChatAttachment>) => {
      const next = attachmentsRef.current.map((a) => (a.upload === target.upload ? { ...a, ...change } : a));
      attachmentsRef.current = next;
      setAttachments(next);
    };
    try {
      if (marks.length === 0) {
        if (target.annotated) discardAttachment(target.annotated);
        patch({ marks: undefined, annotated: undefined });
        return;
      }
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(target.name));
        img.src = src;
      });
      const blob = await renderAnnotated(img, marks);
      const dot = target.name.lastIndexOf(".");
      const base = dot > 0 ? target.name.slice(0, dot) : target.name;
      const staged = await readAttachment(new File([blob], `${base} (annotata).png`, { type: "image/png" }));
      const live = attachmentsRef.current.find((a) => a.upload === target.upload);
      if (!aliveRef.current || !live) {
        discardAttachment(staged);
        return;
      }
      if (live.annotated) discardAttachment(live.annotated);
      patch({ marks, annotated: staged });
    } catch (e) {
      setAttachError(String(e));
    }
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData.files);
    if (files.length === 0 || !chat.canAttach) return;
    e.preventDefault();
    void addFiles(files);
  }

  /** The "+" menu's "Paste image": the clipboard's images go the way a Ctrl+V in the box takes them. */
  async function pasteImage() {
    inputRef.current?.focus();
    try {
      const files: File[] = [];
      for (const entry of await navigator.clipboard.read()) {
        const type = entry.types.find((x) => x.startsWith("image/"));
        if (!type) continue;
        const sub = type.slice(6);
        const ext = ({ jpeg: "jpg", "svg+xml": "svg" } as Record<string, string>)[sub] ?? (sub || "png");
        files.push(new File([await entry.getType(type)], `pasted-${Date.now()}-${files.length}.${ext}`, { type }));
      }
      if (files.length > 0) void addFiles(files);
    } catch {
      // No clipboard access or no image there: Ctrl+V in the box still works.
    }
  }

  const dropHandlers = chat.canAttach
    ? {
        onDragOver: (e: DragEvent<HTMLElement>) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragOver(true);
        },
        onDragLeave: (e: DragEvent<HTMLElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
        },
        onDrop: (e: DragEvent<HTMLElement>) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragOver(false);
          void addFiles(Array.from(e.dataTransfer.files));
        },
      }
    : {};

  /** "/clear": a new conversation in this tab (the running turn, if any, ends with the old agent). */
  function runClear() {
    chat.clear?.();
  }
  // The old conversation melts away: this runs in the clear's commit, while the DOM still shows it,
  // so a copy of the column is laid over it and fades out on its own.
  const dissolveSeen = useRef(chat.clearCount);
  useLayoutEffect(() => {
    if (dissolveSeen.current === chat.clearCount) return;
    dissolveSeen.current = chat.clearCount;
    const column = columnRef.current;
    const content = contentRef.current;
    const wrap = column?.parentElement;
    if (!column || !content || !wrap || model.items.length === 0 || reducedMotion()) return;
    // Only the rows on screen are copied (a long chat cloned whole was a hitch of its own), laid over
    // the same spot; the composer stays the real one, so the copy is clipped above it.
    const box = column.getBoundingClientRect();
    const footerH = footerRef.current?.offsetHeight ?? 0;
    const rows = Array.from(content.children).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.height > 0 && r.bottom > box.top && r.top < box.bottom - footerH;
    });
    if (rows.length === 0) return;
    const firstTop = rows[0].getBoundingClientRect().top;
    const copy = column.cloneNode(false) as HTMLElement;
    const inner = content.cloneNode(false) as HTMLElement;
    for (const row of rows) inner.appendChild(row.cloneNode(true));
    copy.appendChild(inner);
    copy.removeAttribute("id");
    copy.querySelectorAll("[id]").forEach((el) => el.removeAttribute("id"));
    copy.classList.add("chat-dissolve");
    copy.setAttribute("aria-hidden", "true");
    copy.inert = true;
    copy.style.clipPath = `inset(0 0 ${footerH}px 0)`;
    wrap.appendChild(copy);
    const shift = firstTop - (inner.firstElementChild as HTMLElement).getBoundingClientRect().top;
    inner.style.transform = `translateY(${shift}px)`;
    const remove = () => copy.remove();
    copy.addEventListener("animationend", remove, { once: true });
    window.setTimeout(remove, DISSOLVE_MS + 80);
  }, [chat.clearCount, model.items.length]);
  // Whoever clears the conversation (the composer, the sidebar, the phone), the composer starts over.
  const clearReset = useRef(chat.clearCount);
  useEffect(() => {
    if (clearReset.current === chat.clearCount) return;
    clearReset.current = chat.clearCount;
    setDraft("");
    setPickedCommand(null);
    setChipSelected(false);
    attachmentsRef.current.forEach(discardAttachment);
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachError(null);
    dictation.discard();
    followRef.current = true;
    setAtBottom(true);
  }, [chat.clearCount, dictation]);

  function jumpToEnd() {
    const column = columnRef.current;
    followRef.current = true;
    glidingRef.current = true;
    setAtBottom(true);
    column?.scrollTo({ top: column.scrollHeight, behavior: "smooth" });
    window.setTimeout(() => {
      glidingRef.current = false;
    }, 900);
  }

  function submit() {
    autoSendRef.current = false;
    // While the agent starts the message waits in the queue (`chat.send`) and goes out once it is ready.
    if ((phase !== "ready" && phase !== "starting") || chat.authRequired) return;
    if (!draft.trim() && attachments.length === 0 && !pickedCommand) return;
    const isClear = pickedCommand ? pickedCommand.kind === "flowcode" && pickedCommand.command.name === "clear" : draft.trim() === "/clear";
    if (phase === "starting" && isClear) return;
    if (chat.clear && attachments.length === 0 && isClear) {
      runClear();
      return;
    }
    // The dictation session is disowned before the draft clears, so a phrase
    // it flushes late can't land in the next draft; what it was still hearing
    // goes out with this message.
    const text = appendDictation(draft, dictation.discard());
    // An annotated image goes out twice: the original, then the annotated copy with a note.
    const outgoing = attachments.flatMap(({ marks: _m, annotated, ...a }) => (annotated ? [a, { ...annotated, note: annotatedNote(a.name) }] : [a]));
    chat.send(pickedCommand ? commandText(pickedCommand) + (text.trim() ? ` ${text}` : "") : text, outgoing);
    setDraft("");
    setPickedCommand(null);
    setChipSelected(false);
    setAttachments([]);
    setAttachError(null);
    followRef.current = true;
    setAtBottom(true);
  }

  /** Takes a queued message back into the composer: its text ahead of the draft, its files among the attachments. */
  function editQueued(i: number) {
    const item = queued[i];
    if (!item) return;
    chat.unqueue(i);
    setDraft((d) => (d.trim() ? `${item.text}\n${d}` : item.text));
    mergeAttachments(item.attachments, true);
    inputRef.current?.focus();
  }

  /** Picks a suggestion: it becomes the chip ahead of the input, to send with or without instructions. */
  function pickCommand(entry: MenuEntry) {
    setPickedCommand(entry);
    setChipSelected(false);
    setDraft("");
    inputRef.current?.focus();
  }

  /** Takes the chip off. `restoreText` (a second Backspace) puts it back as editable "/name" text ahead of the draft. */
  function removeChip(restoreText: boolean) {
    const entry = pickedCommand;
    setPickedCommand(null);
    setChipSelected(false);
    if (restoreText && entry) {
      setDismissedFor(null);
      setDraft((d) => (d ? `${commandText(entry)} ${d}` : commandText(entry)));
    }
    inputRef.current?.focus();
  }

  /** Space in the empty composer dictates (tap to start/stop, hold to talk).
   * Returns whether the key was consumed. */
  function spaceDictation(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (e.code !== "Space" || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.nativeEvent.isComposing) return false;
    // The repeats of a press taken for dictation (held to talk, or held on the tap that stopped it): no spaces typed.
    if (e.repeat && spaceHeldRef.current) {
      e.preventDefault();
      return true;
    }
    if (!e.repeat) spaceHeldRef.current = false;
    if (!dictation.supported || (phase !== "ready" && phase !== "starting") || menuOpen) return false;
    const session = spaceRef.current;
    if (dictation.state === "listening" && session?.mode === "tap" && spaceShortcuts.tap) {
      e.preventDefault();
      spaceHeldRef.current = true;
      dictation.stop();
      spaceRef.current = null;
      return true;
    }
    if (dictation.state === "transcribing" && draft === "" && !pickedCommand) {
      e.preventDefault();
      return true;
    }
    if (draft !== "" || pickedCommand || (dictation.state !== "idle" && dictation.state !== "error") || !(spaceShortcuts.tap || spaceShortcuts.hold)) return false;
    e.preventDefault();
    if (e.repeat) return true;
    spaceHeldRef.current = true;
    spaceRef.current = { downAt: performance.now(), mode: "pending" };
    void dictation.start();
    spaceCleanupRef.current?.();
    const release = () => {
      spaceCleanupRef.current?.();
      const current = spaceRef.current;
      if (!current || current.mode !== "pending") return;
      const { tap, hold } = shortcutsRef.current;
      // It never got to listen (the model setup dialog opened, or it failed): no tap mode to leave behind.
      if (dictationStateRef.current !== "listening") {
        spaceRef.current = null;
        return;
      }
      if (spaceRelease(performance.now() - current.downAt, tap, hold) === "stop") {
        dictation.stop();
        spaceRef.current = null;
      } else {
        current.mode = "tap";
      }
    };
    const onKeyUp = (k: globalThis.KeyboardEvent) => {
      if (k.code === "Space") release();
    };
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", release);
    spaceCleanupRef.current = () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", release);
      spaceCleanupRef.current = null;
    };
    return true;
  }

  function onComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (menuOpen && !e.nativeEvent.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((active + step + suggestions.length) % suggestions.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) {
        e.preventDefault();
        pickCommand(suggestions[active].entry);
        return;
      }
      if (e.key === "Escape" && !listening) {
        e.preventDefault();
        setDismissedFor(draft);
        return;
      }
    }
    if (!e.nativeEvent.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && !listening && !transcribing) {
      if (e.key === "Escape" && navZone === "input" && cardShown) {
        // A card opened by click: Escape only closes it (it must not also stop the running turn).
        e.preventDefault();
        closeSubs();
        closeTerms();
        closeWaits();
        return;
      }
      if (navZone === "sub") {
        if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === "Escape") e.preventDefault();
        if (e.key === "ArrowUp") setNavIndex(Math.max(0, navIndex - 1));
        else if (e.key === "ArrowDown") {
          if (navIndex + 1 >= runningSubs.length) closeSubs();
          else setNavIndex(navIndex + 1);
        } else if (e.key === "Enter") {
          const target = runningSubs[navIndex];
          closeSubs();
          if (target && onOpenSubagent) openSub(target.id);
        } else if (e.key === "Escape") closeSubs();
        else closeSubs(); // any other key goes back to typing
        if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === "Escape") return;
      } else if (navZone === "term") {
        if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === "Escape") e.preventDefault();
        if (e.key === "ArrowDown") setNavIndex(Math.min(terminals.length - 1, navIndex + 1));
        else if (e.key === "ArrowUp") {
          if (navIndex === 0) closeTerms();
          else setNavIndex(navIndex - 1);
        } else if (e.key === "Enter") {
          const target = terminals[navIndex];
          if (target) setTermOutId(termOutId === target.id ? null : target.id);
        } else if (e.key === "Escape") {
          if (termOutId) setTermOutId(null);
          else closeTerms();
        } else setNavZone("input");
        if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter" || e.key === "Escape") return;
      } else if (e.key === "ArrowUp" && runningSubs.length > 0 && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
        e.preventDefault();
        closeWaits();
        setSubsOpen(true);
        setNavZone("sub");
        setNavIndex(runningSubs.length - 1);
        return;
      } else if (e.key === "ArrowDown" && terminals.length > 0 && e.currentTarget.selectionStart === draft.length && e.currentTarget.selectionEnd === draft.length) {
        e.preventDefault();
        closeWaits();
        setTermsOpen(true);
        setNavZone("term");
        setNavIndex(0);
        return;
      }
    }
    if (pickedCommand && !e.nativeEvent.isComposing) {
      // Backspace at the very start: the first press selects the chip, the second takes it back to text.
      if (e.key === "Backspace" && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
        e.preventDefault();
        if (chipSelected) removeChip(true);
        else setChipSelected(true);
        return;
      }
      if (chipSelected && !["Shift", "Control", "Alt", "Meta"].includes(e.key)) setChipSelected(false);
    }
    if (spaceDictation(e)) return;
    if (e.key === "Enter" && e.ctrlKey && working && (draft.trim() || attachments.length > 0 || pickedCommand) && !e.nativeEvent.isComposing) {
      // Send now: queue the draft and force it, interrupting the turn.
      e.preventDefault();
      const index = queued.length;
      submit();
      chat.force(index);
    } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape" && listening) {
      e.preventDefault();
      dictation.stop();
    } else if (e.key === "Escape" && working) {
      e.preventDefault();
      chat.cancel();
    }
  }

  function onFooterKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (chat.canAttach && phase === "ready" && e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "o") {
      e.preventDefault();
      fileInputRef.current?.click();
      return;
    }
    // Alt+T / Alt+S: the status line's terminals / subagents card (Ctrl+Shift+T is "new tab with profile").
    if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && (e.code === "KeyT" || e.code === "KeyS")) {
      const terms = e.code === "KeyT";
      if (terms ? terminals.length > 0 : runningSubs.length > 0) {
        e.preventDefault();
        if (terms) toggleTermsCard();
        else toggleSubsCard();
      }
      return;
    }
    // Alt+A ("attese"): the waits card (Alt+W closes the tab in the web build).
    if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.code === "KeyA") {
      if (runningWaits > 0) {
        e.preventDefault();
        toggleWaitsCard();
      }
      return;
    }
    if (dictation.supported && e.ctrlKey && e.shiftKey && e.code === "Space") {
      e.preventDefault();
      dictation.toggle();
    }
  }

  // While the agent works an empty composer offers to stop it; with text it queues the message.
  const canStop = working && draft.trim() === "" && attachments.length === 0 && !pickedCommand;

  return (
    <>
      <div className="chat-column-wrap">
      <div
        className="chat-column"
        ref={columnRef}
        {...dropHandlers}
        onScroll={(e) => {
          const el = e.currentTarget;
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_SLACK_PX;
          if (el.clientHeight > 0) viewState.current.top = el.scrollTop;
          if (glidingRef.current) {
            if (near) glidingRef.current = false;
            else return;
          }
          followRef.current = near;
          setAtBottom(near);
        }}
      >
        <div className={`chat-content${intro ? " is-intro" : ""}`} ref={contentRef}>
          {hasMoreAbove && <div className="chat-top-sentinel" ref={topRef} aria-hidden="true" />}
          {sub && (
            <div className="chat-user is-task">
              <span className="chat-task-label">{t("chat.subagent.task", { agent: CLI_INFO[agent].label })}</span>
              {subagentPrompt(sub.call) ? <ChatMarkdown text={subagentPrompt(sub.call)} /> : sub.call.title}
            </div>
          )}
          {attached && model.task && (
            <div className="chat-user is-task">
              <span className="chat-task-label">{t("chat.delegate.task", { agent: cliName(model.task.parentAgent) })}</span>
              <ChatMarkdown text={model.task.prompt} />
            </div>
          )}
          {!sub && model.plan && model.plan.length > 0 && (
            <details className="chat-plan" open>
              <summary>
                <span className="chat-plan-title">{t("chat.plan.title")}</span>
                <span className="chat-plan-progress">
                  {t("chat.plan.progress", { done: model.plan.filter((p) => p.status === "completed").length, total: model.plan.length })}
                </span>
              </summary>
              <ul>
                {model.plan.map((entry, i) => (
                  <li key={i} className={`is-${entry.status}`}>
                    <span className="chat-plan-mark" aria-hidden="true" />
                    {entry.content}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {rowsParked ? (
            <div className="chat-rows-parked" style={{ height: viewState.current.height, flexShrink: 0 }} aria-hidden="true" />
          ) : (
            <>
            {showPriors && priors.map((m) => <PriorSegment key={m.at} marker={m} items={priorItems.get(m.prevSession.sessionId)} onOpenPrevious={onOpenPrevious} />)}
            <TranscriptRows
              timeline={shownTimeline}
              nested={!!sub}
              liveGroup={liveGroup}
              onAnswer={chat.answerPermission}
              onOpenSubagent={onOpenSubagent ? openSub : undefined}
              onOpenDelegate={onOpenDelegate ?? NO_OPEN}
              dividers={dividers}
              onOpenPrevious={onOpenPrevious}
            />
            </>
          )}
          {handoffBusy && handoff.target && (
            <HandoffPending from={CLI_INFO[agent].name} to={CLI_INFO[handoff.target.cli].name} moving={handoff.stage === "moving"} onCancel={handoff.cancel} />
          )}
          {handoffPending && <HandoffPending from={CLI_INFO[agent].name} to={CLI_INFO[handoffPending.to].name} moving={handoffPending.moving} />}
          {showLive && (
            <div className="chat-working">
              <FrogThinking
                activity={liveText}
                verbs={THINKING_VERBS.map((k) => t(k))}
                startedAt={model.turn?.startedAt}
                outChars={model.turn?.outChars}
                tokensLabel={(n) => t("chat.thinking.tokens", { n })}
                tokensTitle={t("chat.thinking.tokensTitle")}
                stopHint={t("chat.thinking.stop")}
              />
            </div>
          )}
          {!sub && queued.length > 0 && (
            <>
              <div className="chat-pending-sep">{t("chat.queue.waiting")}</div>
              {queued.map(({ id, text, attachments: files }, i) => (
                <div key={id ?? i} className="chat-pending">
                  <div className="chat-user is-pending" title={t("chat.queue.edit")} onDoubleClick={() => editQueued(i)}>
                    <UserText text={text} />
                    {files.length > 0 && (
                      <div className="chat-user-files">
                        {files.map((file, j) => (
                          <span key={j} className="chat-file" title={file.name}>
                            <PaperclipIcon size={11} />
                            <span className="chat-chip-text">{file.name}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="chat-pending-meta">
                    <button type="button" className="chat-pending-btn" aria-label={t("chat.forceSend")} title={`${t("chat.forceSend")} (Ctrl+Enter)`} onClick={() => chat.force(i)}>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
                      </svg>
                    </button>
                    <button type="button" className="chat-pending-btn" aria-label={t("chat.queue.edit")} title={t("chat.queue.edit")} onClick={() => editQueued(i)}>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M11 2.5 13.5 5 5.5 13H3v-2.5z" />
                      </svg>
                    </button>
                    <button type="button" className="chat-pending-btn" aria-label={t("chat.unqueue")} title={t("chat.unqueue")} onClick={() => { files.forEach(discardAttachment); chat.unqueue(i); }}>
                      {"×"}
                    </button>
                    <span className="chat-pending-pos">
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="8" cy="8" r="6" />
                        <path d="M8 4.5V8l2.2 1.5" />
                      </svg>
                      {i === 0 ? t("chat.queue.next") : t("chat.queue.nth", { n: i + 1 })}
                    </span>
                  </div>
                </div>
              ))}
            </>
          )}
          {!sub && model.resume && status !== "exited" && (
            <>
              <div className="chat-pending-sep">{t("chat.resume.sep")}</div>
              <div className={`chat-pending${resumeDraft !== null ? " is-editing" : ""}`}>
                <div className="chat-user is-pending is-resume">
                  {resumeDraft !== null ? (
                    <>
                    <textarea
                      ref={resumeEditRef}
                      className="chat-resume-edit"
                      value={resumeDraft}
                      rows={3}
                      autoFocus
                      onChange={(e) => setResumeDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setResumeDraft(null);
                        }
                      }}
                    />
                    <SpellLayer fieldRef={resumeEditRef} text={resumeDraft} />
                    </>
                  ) : (
                    <UserText text={model.resume.text} />
                  )}
                </div>
                <div className="chat-pending-meta">
                  {!updateResume ? null : resumeDraft !== null ? (
                    <>
                      <button type="button" className="chat-pending-btn is-text" onClick={saveResume}>
                        {t("chat.resume.save")}
                      </button>
                      <button type="button" className="chat-pending-btn is-text" onClick={() => setResumeDraft(null)}>
                        {"×"}
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="chat-pending-btn" aria-label={t("chat.resume.edit")} title={t("chat.resume.edit")} onClick={() => setResumeDraft(model.resume?.text ?? "")}>
                        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M11 2.5 13.5 5 5.5 13H3v-2.5z" />
                        </svg>
                      </button>
                      <button type="button" className="chat-pending-btn" aria-label={t("chat.resume.cancel")} title={t("chat.resume.cancel")} onClick={cancelResume}>
                        {"×"}
                      </button>
                    </>
                  )}
                  <span className="chat-pending-pos">
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="6" />
                      <path d="M8 4.5V8l2.2 1.5" />
                    </svg>
                    {t("chat.resume.at", { time: new Date(model.resume.at).toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" }) })}
                  </span>
                </div>
              </div>
            </>
          )}
        </div>

      {/* Inside the scroller and sticky, so messages slide behind the composer. */}
      <div className={"chat-footer" + (pondFooter ? " is-pond" : "")} ref={footerRef} onKeyDown={onFooterKeyDown}>
        {attached ? (
          <div className="chat-composer-wrap">
            {/* Its own permissions and questions are answered here as in any chat; the orchestrator's composer shows the same ones. */}
            {pending.map((item) => (
              <PermissionCard key={item.id} item={item} onAnswer={chat.answerPermission} />
            ))}
            {openAsk && <AskComposer key={openAsk.id} item={openAsk} agent={cliName(agent)} onAnswer={chat.answerAsk} autoFocus={!hidden} />}
            <div className="chat-sub-footer">
              <span className="lock">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="5" y="11" width="14" height="9" rx="2" />
                  <path d="M8 11V8a4 4 0 0 1 8 0v3" />
                </svg>
                <span>{t(working ? "chat.delegate.locked" : "chat.delegate.lockedDone").split("**").map((part, i) => (i % 2 === 1 ? <b key={i}>{part}</b> : part))}</span>
              </span>
              {working && model.task && (
                <span className="acts">
                  <button type="button" className="chat-btn is-danger" onClick={chat.cancel}>
                    {t("chat.delegate.stop")}
                  </button>
                </span>
              )}
            </div>
          </div>
        ) : sub ? (
          <div className="chat-composer-wrap">
            {pending.map((item) => (
              <PermissionCard key={item.id} item={item} onAnswer={chat.answerPermission} />
            ))}
            <div className="chat-sub-footer">
              <span>{t("chat.subagent.readOnly", { agent: CLI_INFO[agent].label })}</span>
              <button type="button" className="chat-btn" onClick={() => onOpenSubagent?.(null)}>
                {t("chat.subagent.back")}
              </button>
            </div>
          </div>
        ) : phase === "ready" && status === "exited" ? (
          <ChatPondEnd kind="ended" resetAt={null} hidden={hidden}>
            {chat.restart && (
              <button type="button" className="chat-btn is-primary" onClick={chat.restart}>
                {t("chat.pond.ended.restart")}
              </button>
            )}
            {chat.newChat && (
              <button type="button" className={"chat-btn" + (chat.restart ? "" : " is-primary")} onClick={chat.newChat}>
                {t("chat.cache.clear")}
              </button>
            )}
          </ChatPondEnd>
        ) : showLimit ? (
          <>
          <ChatPondEnd kind="limit" resetAt={limitResetAt} hidden={hidden} note={model.resume ? t("chat.resume.pondNote") : undefined}>
            {limitChips.map((entry) => {
              const account = accountText(entry.ident, t("profiles.apiKey"), false);
              const name = entry.cli === agent ? (account ?? CLI_INFO[entry.cli].name) : [CLI_INFO[entry.cli].name, account].filter(Boolean).join(" · ");
              return (
                <button key={`${entry.cli}:${entry.account}`} type="button" className="chat-btn is-primary" onClick={() => handoff.start(entry, entry.cli === agent ? "native" : "transcript")}>
                  {t("chat.handoff.continueWith", { to: name })}
                </button>
              );
            })}
            {renderHandoff && !handoffBusy && (
              <button type="button" className="chat-btn" data-limit-handoff="" aria-haspopup="dialog" aria-expanded={limitHandoff} onClick={() => setLimitHandoff((on) => !on)}>
                {t("chat.handoff.other")}
              </button>
            )}
            <button type="button" className="chat-btn" onClick={() => setDismissedLimitId(limit.id)}>
              {t("chat.pond.limit.write")}
            </button>
          </ChatPondEnd>
          {limitHandoff && renderHandoff && (
            // Beside the card, not in it: the pond clips what leaves its box.
            <div className="chat-limit-handoff" ref={limitHandoffRef}>
              <div className="chat-menu chat-mode-menu is-handoff" role="dialog" aria-label={t("chat.handoff.title")}>
                {renderHandoff({ onBack: () => setLimitHandoff(false), onDone: () => setLimitHandoff(false) })}
              </div>
            </div>
          )}
          </>
        ) : (
          <div className={"chat-composer-wrap is-stack" + (composerSwapped ? " has-swap" : "")}>
            {offline ? (
              <div className="chat-offline-strip" role="status">
                <OfflineIcon size={14} />
                <span>{t("chat.offline.strip")}</span>
                <span className="chat-offline-muted"> · {t("chat.offline.queued")}</span>
                <span className="chat-offline-dot" aria-hidden="true" />
              </div>
            ) : backOnline ? (
              <div className="chat-offline-strip is-back" role="status">
                <span>✓ {t("chat.offline.back")}</span>
              </div>
            ) : null}
            <RevealList items={pending} getKey={(item) => item.id} render={(item) => <PermissionCard item={item} onAnswer={chat.answerPermission} />} />
            {notice && (
              <div className="chat-live" role="status">
                <span className="chat-spinner" aria-hidden="true" />
                <span className="chat-live-text">{noticeText}</span>
              </div>
            )}
            {menu && menuOpen && (
              <div className="chat-commands">
                <div className="chat-commands-scroll" role="listbox">
                  {suggestions.map(({ entry, hits }, i) => {
                    // Grouped by kind with no query; one "best matches" header once there is one.
                    const group: CommandKind | "best" | null = menu.grouped ? entry.kind : i === 0 ? "best" : null;
                    const first = group !== null && (!menu.grouped || suggestions[i - 1]?.entry.kind !== entry.kind);
                    return (
                      <Fragment key={entry.command.name}>
                        {first && group && (
                          <div className="chat-commands-group" role="presentation">
                            {t(`chat.cmd.group.${group}`)}
                            <span>{group === "best" ? suggestions.length : suggestions.filter((x) => x.entry.kind === group).length}</span>
                          </div>
                        )}
                        <button
                          id={`${listId}-${i}`}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={i === active}
                          className={`chat-command${i === active ? " is-active" : ""}`}
                          onMouseMove={() => i !== active && setActiveIndex(i)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => pickCommand(entry)}
                        >
                          <KindIcon kind={entry.kind} />
                          <CommandName entry={entry} hits={hits} />
                          <span className="chat-command-desc">{entry.command.description}</span>
                          {entry.hint && <span className="chat-command-hint">{entry.hint}</span>}
                          {entry.also.length > 0 && <span className="chat-command-badge">{`+ ${entry.also.join(", ")}`}</span>}
                        </button>
                      </Fragment>
                    );
                  })}
                </div>
                <div className="chat-commands-foot">
                  <span>
                    <kbd>{"↑"}</kbd>
                    <kbd>{"↓"}</kbd>
                    {t("chat.cmd.navigate")}
                  </span>
                  <span>
                    <kbd>{"↵"}</kbd>
                    {t("chat.cmd.use")}
                  </span>
                  <span>
                    <kbd>Esc</kbd>
                    {t("chat.cmd.close")}
                  </span>
                  <span className="chat-commands-count">{t("chat.cmd.count", { n: suggestions.length })}</span>
                </div>
              </div>
            )}
            {dictation.error && (
              <div className="chat-notice" role="alert">
                <span className="chat-notice-text">{dictation.error}</span>
                <button type="button" className="chat-chip-remove" aria-label={t("chat.dictate.dismiss")} title={t("chat.dictate.dismiss")} onClick={dictation.dismissError}>
                  {"×"}
                </button>
              </div>
            )}
            {dictation.noVoice && (
              <div className="chat-notice" role="alert">
                <span className="chat-notice-text">{t("chat.dictate.noVoice")}</span>
                <button type="button" className="chat-chip-remove" aria-label={t("chat.dictate.dismiss")} title={t("chat.dictate.dismiss")} onClick={dictation.dismissNoVoice}>
                  {"×"}
                </button>
              </div>
            )}
            {dictation.readyNotice && (
              <div className="chat-notice" role="status">
                <span className="chat-notice-text">{t("chat.dictate.ready")}</span>
                <button type="button" className="chat-chip-remove" aria-label={t("chat.dictate.dismiss")} title={t("chat.dictate.dismiss")} onClick={dictation.dismissReady}>
                  {"×"}
                </button>
              </div>
            )}
            {attachError && (
              <div className="chat-notice" role="alert">
                <span className="chat-notice-text">{attachError}</span>
                <button type="button" className="chat-chip-remove" aria-label={t("chat.dictate.dismiss")} title={t("chat.dictate.dismiss")} onClick={() => setAttachError(null)}>
                  {"×"}
                </button>
              </div>
            )}
            {/* An agent asking to use the browser (or run code in a page). */}
            <BrowserControlCards hostId={chat.chatId ?? null} remote={chat.remoteBrowserConsent} />
            {/* One glass object: the status line's card (one at a time) + the composer slot + the status strip. */}
            <div className={"chat-dock chat-bleed" + (cardShown ? " has-card" : "") + (stripShown ? " has-strip" : "") + (working ? " is-busy" : "")}>
            <SizeReveal show={cardShown}>
              <div className="chat-dockcard" ref={dockCardRef}>
                {dockKindRef.current === "subs" ? (
                  <SubagentTray
                    headless
                    items={runningSubs}
                    onOpen={
                      onOpenSubagent
                        ? (id) => {
                            closeSubs();
                            openSub(id);
                          }
                        : undefined
                    }
                    selectedId={navZone === "sub" ? (runningSubs[navIndex]?.id ?? null) : null}
                    expanded
                    onToggle={closeSubs}
                    onUngrouped={foldSubs}
                  />
                ) : dockKindRef.current === "waits" ? (
                  <WaitsCard waits={waits} outputOf={outputOfWait} t={waitText} onOpenUrl={(url, e) => openLink(e, url)} />
                ) : (
                  <BackgroundTerminalsCard
                    headless
                    terminals={terminals}
                    expanded
                    onToggle={closeTerms}
                    selected={navZone === "term" ? navIndex : -1}
                    openId={termOutId}
                    onRow={(i) => {
                      setNavZone("term");
                      setNavIndex(i);
                      setTermOutId(termOutId === terminals[i]?.id ? null : (terminals[i]?.id ?? null));
                      inputRef.current?.focus();
                    }}
                    idPrefix={listId}
                    labels={termLabels}
                    onStop={chat.cancelBackground ? (term) => void chat.cancelBackground?.(term.terminalId ?? null, term.id) : undefined}
                  />
                )}
                <div className="chat-dock-line" />
              </div>
            </SizeReveal>
            <div className="chat-slot">
            {/* The textarea stays mounted (hidden) so a half-typed message survives the question. */}
            <Reveal show={!!openAsk}>
              {openAsk && <AskComposer key={openAsk.id} item={openAsk} agent={cliName(agent)} onAnswer={chat.answerAsk} autoFocus={!hidden} />}
            </Reveal>
            <Reveal show={delegateAsk}>
              {delegateAsk && (
                <DelegateRequests
                  requests={delegateRequests}
                  onPermission={chat.answerDelegatePermission!}
                  onAsk={chat.answerDelegateAsk!}
                  onOpen={(request) => openDelegateOf(request.taskId)}
                  autoFocus={!hidden}
                />
              )}
            </Reveal>
            {/* The expired-cache card takes the composer's place (the composer stays mounted, hidden). */}
            <Reveal show={showCacheCard && !openAsk && !delegateAsk}>
              <div className="chat-cache-card" role="status">
                <button type="button" className="chat-cache-x" aria-label={t("chat.dictate.dismiss")} title={t("chat.dictate.dismiss")} onClick={cacheWarning.dismiss}>
                  {"✕"}
                </button>
                <span className="chat-cache-ico" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                    <path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5" />
                  </svg>
                </span>
                <div className="chat-cache-title">{t("chat.cache.title")}</div>
                <div className="chat-cache-text">
                  {t(cacheWarning.tokens === null ? "chat.cache.bodyNoTokens" : "chat.cache.body", {
                    min: Math.max(1, Math.round(cacheWarning.idleMs / 60_000)),
                    tokens: cacheWarning.tokens === null ? "" : formatCacheTokens(cacheWarning.tokens),
                  })
                    .split("**")
                    .map((part, i) => (i % 2 === 1 ? <b key={i}>{part}</b> : part))}
                </div>
                <div className="chat-cache-actions">
                  {chat.clear && (
                    <button type="button" className="chat-cache-btn is-main" onClick={runClear}>
                      {t("chat.cache.clear")}
                    </button>
                  )}
                  <button type="button" className="chat-cache-btn" onClick={cacheWarning.dismiss}>
                    {t("chat.cache.keep")}
                  </button>
                </div>
              </div>
            </Reveal>
            {!sub && !chat.attached && model.hibernation && (
              <div className={`chat-sleep-chip is-${model.hibernation}`} role="status" title={t("chat.sleep.hint")}>
                <span className="chat-sleep-dot" aria-hidden="true" />
                {t(model.hibernation === "waking" ? "chat.sleep.waking" : "chat.sleep.paused")}
              </div>
            )}
            <div inert={composerSwapped} className={`chat-composer${composerSwapped ? " is-ask-hidden" : ""}${listening ? " is-listening" : ""}${transcribing ? " is-transcribing" : ""}${dragOver ? " is-dragover" : ""}${goalTone === "active" ? " is-goal-active" : goalTone === "paused" ? " is-goal-paused" : ""}`} data-drop-label={t("chat.attach.drop")}>
              {goalChip && model.goal && <GoalChip chatId={chat.chatId ?? ""} goal={model.goal} actions={model.goalActions} items={model.items} goalAction={chat.goalAction} />}
              {attachments.length > 0 && (
                <div className="chat-attach-strip">
                  {attachments.map((file, i) => {
                    // A file attached by path has no bytes here to show: it gets a file tile.
                    const src = file.preview ?? (file.data ? `data:${file.mime};base64,${file.data}` : null);
                    const image = file.mime.startsWith("image/") && !!src;
                    const size = file.size ?? (file.data ? Math.floor((file.data.length * 3) / 4) : null);
                    return (
                      <div key={i} className={`chat-attach-tile${image ? " is-image" : " is-file"}${file.annotated ? " is-annotated" : ""}`} title={image ? t("chat.annotate.open") : file.name}
                        onClick={image ? () => setAnnotating(i) : undefined}>
                        {image ? (
                          <>
                            <img src={file.annotated?.preview ?? src ?? undefined} alt={file.name} />
                            {file.annotated && <span className="chat-attach-pen" title={t("chat.annotate.badge")}>{"✎"}</span>}
                          </>
                        ) : (
                          <>
                            <span className="chat-attach-ext">{fileExt(file.name)}</span>
                            <span className="chat-attach-meta">
                              <span className="chat-attach-name">{file.name}</span>
                              {size !== null && <span className="chat-attach-size">{formatBytes(size)}</span>}
                            </span>
                          </>
                        )}
                        <button type="button" className="chat-attach-x" aria-label={t("chat.attach.remove")} title={t("chat.attach.remove")} onClick={(e) => {
                            e.stopPropagation();
                            discardAttachment(file);
                            setAttachments((a) => a.filter((_, j) => j !== i));
                          }}>
                          {"✕"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {annotating !== null && attachments[annotating] && (() => {
                const file = attachments[annotating];
                const src = file.preview ?? (file.data ? `data:${file.mime};base64,${file.data}` : null);
                if (!src) return null;
                return <ImageAnnotator src={src} name={file.name} marks={file.marks ?? []}
                  onCancel={() => setAnnotating(null)}
                  onDone={(marks) => { setAnnotating(null); void applyMarks(file, src, marks); }} />;
              })()}
              {(listening || transcribing) && (
                <div className="chat-listening" aria-live="polite">
                  {transcribing ? (
                    <span className="chat-listening-meta">{t("chat.dictate.transcribingLabel")}</span>
                  ) : (
                    <>
                      <span className="chat-wave" aria-hidden="true">
                        {WAVE_BARS.map((h, i) => (
                          <span key={i} className="chat-wave-bar" style={{ height: h, transform: `scaleY(${waveHeight(h, dictation.level) / h})` }} />
                        ))}
                      </span>
                      <span className="chat-listening-meta">
                        {formatTimer(seconds)} {"·"} {t("chat.dictate.escHint")}
                      </span>
                    </>
                  )}
                  {dictation.partial && !(transcribing && dictation.partial === TRANSCRIBING_MARKER) && (
                    <span className="chat-listening-text">{dictation.partial === TRANSCRIBING_MARKER ? t("chat.dictate.transcribing") : dictation.partial}</span>
                  )}
                </div>
              )}
              <div className="chat-input-row">
                {pickedCommand && (
                  <CommandChip
                    kind={pickedCommand.kind}
                    name={displayName(pickedCommand)}
                    title={pickedCommand.command.description}
                    selected={chipSelected}
                    onRemove={() => removeChip(false)}
                    removeLabel={t("chat.cmd.remove")}
                  />
                )}
                <textarea
                  ref={inputRef}
                  className="chat-input"
                  rows={1}
                  aria-label={t("chat.composer.label")}
                  aria-activedescendant={menuOpen ? `${listId}-${active}` : navZone === "term" && termsOpen ? `${listId}-term-${navIndex}` : undefined}
                  placeholder={
                    handoffBusy
                      ? t("chat.handoff.moving")
                      : listening || transcribing
                      ? ""
                      : pickedCommand
                        ? pickedCommand.hint
                          ? `${pickedCommand.hint} · ${t("chat.cmd.optional")}`
                          : t("chat.cmd.addInstructions")
                        : goalTone
                        ? t("chat.goal.placeholder")
                        : dictation.supported && draft === "" && dictation.state === "idle" && (spaceShortcuts.tap || spaceShortcuts.hold)
                        ? t("chat.composer.placeholderSpace")
                        : t("chat.composer.placeholder")
                  }
                  value={draft}
                  disabled={(phase !== "ready" && phase !== "starting") || handoffBusy}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setChipSelected(false);
                  }}
                  onKeyDown={onComposerKeyDown}
                  onPaste={onPaste}
                />
                <SpellLayer fieldRef={inputRef} text={draft} />
              </div>
              <div className="chat-composer-actions">
                {/* One pill, three segments (+, mode, model); each menu opens from its own segment. */}
                <div className="chat-seg">
                  {chat.canAttach && <ChatAttachMenu disabled={phase !== "ready"} onPickFile={() => fileInputRef.current?.click()} onPasteImage={() => void pasteImage()} extraItems={connectorsRow} warning={brokenConnector && connectorsRow && !remoteConnectors && !chat.wslDistro ? t("connectors.problem.dot") : undefined} />}
                  <ChatModeSelect chat={chat} agent={agent} />
                  <ChatModelSelect chat={chat} agent={agent} renderHandoff={renderHandoff} />
                </div>
                <span className="chat-actions-spacer" />
                {chat.canAttach && (
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      void addFiles(Array.from(e.target.files ?? []));
                      e.target.value = "";
                    }}
                  />
                )}
                {dictation.supported && (
                  <button
                    type="button"
                    className={`chat-icon-btn is-mic${listening ? " is-listening" : ""}${transcribing ? " is-transcribing" : ""}`}
                    title={
                      transcribing
                        ? t("chat.dictate.transcribingLabel")
                        : dictation.downloadProgress !== null
                          ? t("chat.dictate.downloadingTip", { percent: dictation.downloadProgress })
                          : t(listening ? "chat.dictate.stop" : "chat.dictate", { keys: "Ctrl+Shift+Space" })
                    }
                    aria-label={t("chat.dictate.label")}
                    aria-pressed={listening}
                    aria-busy={transcribing}
                    disabled={phase !== "ready" && phase !== "starting"}
                    onClick={dictation.toggle}
                  >
                    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="9" y="3" width="6" height="11" rx="3" />
                      <path d="M5 11a7 7 0 0 0 14 0" />
                      <line x1="12" y1="18" x2="12" y2="21" />
                    </svg>
                    {dictation.downloadProgress !== null && (
                      <svg className="chat-mic-ring" viewBox="0 0 34 34" aria-hidden="true">
                        <circle className="chat-mic-ring-track" cx="17" cy="17" r="15" />
                        <circle
                          className="chat-mic-ring-value"
                          cx="17"
                          cy="17"
                          r="15"
                          transform="rotate(-90 17 17)"
                          strokeDasharray={RING_LENGTH}
                          strokeDashoffset={RING_LENGTH * (1 - dictation.downloadProgress / 100)}
                        />
                      </svg>
                    )}
                  </button>
                )}
                {canStop ? (
                  <button type="button" className="chat-icon-btn is-send is-stop" title={t("chat.stop")} aria-label={t("chat.stop")} onClick={chat.cancel}>
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" stroke="none" aria-hidden="true">
                      <rect x="6" y="6" width="12" height="12" rx="2" />
                    </svg>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="chat-icon-btn is-send"
                    title={t("chat.send")}
                    aria-label={t("chat.send")}
                    disabled={(phase !== "ready" && phase !== "starting") || handoffBusy || chat.authRequired || (!draft.trim() && attachments.length === 0 && !pickedCommand)}
                    onClick={submit}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="12" y1="19" x2="12" y2="5" />
                      <polyline points="5 12 12 5 19 12" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
            </div>
            {/* Under the composer: what runs in the background, only while something does. */}
            <SizeReveal show={stripShown}>
              <div className="chat-dockstatus" ref={dockStatusRef}>
                <div className="chat-dock-line" />
                <div className="chat-dockstatus-row">
                  <SizeReveal axis="width" show={runningSubs.length > 0 || done.subs}>
                    <button type="button" className={`chat-dockstatus-item${showSubsCard ? " is-open" : ""}`} title={`${t("chat.status.subagents")} · Alt S`} aria-expanded={showSubsCard} disabled={runningSubs.length === 0} onClick={toggleSubsCard}>
                      <span className={`chat-subtray-dot${done.subs && runningSubs.length === 0 ? " is-done" : ""}`} aria-hidden="true" />
                      <span className="chat-dockstatus-label">{t("chat.status.subagents")}</span>
                      <b key={runningSubs.length > 0 ? runningSubs.length : "done"}>{runningSubs.length > 0 ? runningSubs.length : "✓"}</b>
                      <kbd>Alt S</kbd>
                    </button>
                  </SizeReveal>
                  <SizeReveal axis="width" show={terminals.length > 0 || done.terms}>
                    <button type="button" className={`chat-dockstatus-item${showTermsCard ? " is-open" : ""}`} title={`${t("chat.status.terminals")} · Alt T`} aria-expanded={showTermsCard} disabled={terminals.length === 0} onClick={toggleTermsCard}>
                      <span className={`chat-subtray-dot is-term${done.terms && terminals.length === 0 ? " is-done" : ""}`} aria-hidden="true" />
                      <span className="chat-dockstatus-label">{t("chat.status.terminals")}</span>
                      <b key={terminals.length > 0 ? terminals.length : "done"}>{terminals.length > 0 ? terminals.length : "✓"}</b>
                      <kbd>Alt T</kbd>
                    </button>
                  </SizeReveal>
                  <SizeReveal axis="width" show={waitsItem}>
                    <button type="button" className={`chat-dockstatus-item${showWaitsCard ? " is-open" : ""}`} title={`${t("chat.status.waits")} · Alt A`} aria-expanded={showWaitsCard} disabled={runningWaits === 0} onClick={toggleWaitsCard}>
                      <WaitsSummary waits={waits} outputOf={outputOfWait} t={waitText} />
                      <kbd>Alt A</kbd>
                    </button>
                  </SizeReveal>
                  <span className="chat-dockstatus-grow" />
                  <span className="chat-dockstatus-hint">{t("chat.status.hint")}</span>
                </div>
              </div>
            </SizeReveal>
            </div>
          </div>
        )}
      </div>
      </div>
      {(phase === "starting" || previewing) && <div className="chat-loadbar" role="progressbar" aria-busy="true" />}
      {olderLoading && !sub && (
        <div className="chat-older-pill" role="status">
          <span>{t("chat.older.loading")}</span>
          <span className="chat-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
      )}
      {!sub && !attached && (phase === "ready" || phase === "starting") && status !== "exited" && !working && model.items.length === 0 && queued.length === 0 && !model.plan?.length && (
        <ChatEmptyFrog key={chat.clearCount} hidden={hidden} starting={phase === "starting"} cleared={cleared} />
      )}
      {!atBottom && (
        <button type="button" className={"chat-jump" + (working ? " is-busy" : "")} aria-label={t("chat.jumpToEnd")} title={t("chat.jumpToEnd")} onClick={jumpToEnd}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" />
          </svg>
        </button>
      )}
      </div>
      {dictation.setupOpen && <DictationSetupDialog onClose={dictation.closeSetup} />}
    </>
  );
}
