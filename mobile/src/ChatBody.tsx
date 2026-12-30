import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject } from "react";
import { askSummary } from "../../src/chat/askQuestions";
import { toolTitleText } from "../../src/chat/mcpToolLabel";
import { ToolTitle } from "../../shared/ToolTitle";
import { lineDiff, stopKind, toolImages, type ChatItem, type DelegateInfo, type StopKind } from "../../src/chat/chatModel";
import { hiddenDelegateTool, hiddenGuardian, nestSubagents, subagentInfo, subagentItems, subagentPrompt, subagentReport, subagentState, type SubagentItem } from "../../src/chat/chatTimeline";
import type { ChatImageRef, ChatPlanEntry, ChatToolCall, ChatToolContent } from "../../src/chat/chatTypes";
import { UserText } from "../../src/chat/CommandChip";
import { parseResumeSummary } from "../../src/chat/resumeSummary";
import { parseHandoffPrompt, withoutBriefTurns } from "../../shared/handoff";
import { ChatHandoffCard } from "./ChatHandoffCard";
import { agentName } from "./common";
import { topParts } from "./handoffSegments";
import { ChatCompaction } from "./ChatCompaction";
import { ChatResumeCard } from "./ChatResumeCard";
import { ChatRotationDivider, END_SLOT, TOP_SLOT, rotationSlots } from "./ChatRotationDivider";
import type { ChatRotation } from "./remote";
import { DelegateStrip } from "./ChatDelegates";
import { ChatPeerCard, ChatPeerOut } from "./ChatPeer";
import { ChatGoalMarker } from "./ChatGoalMarker";
import { ChatWaitMarker } from "./ChatWaitMarker";
import { ChatImages, ChatUserImages } from "./ChatImage";
import { ChatLinkPreviews } from "./ChatLinkPreviews";
import { ChatMarkdown } from "./ChatMarkdown";
import { TerminalBlock, TerminalsContext } from "./ChatTerminals";
import { t, type Key } from "./i18n";
import { ChevronDownIcon } from "./icons";

type DiffContent = Extract<ChatToolContent, { type: "diff" }>;

/** Diff rows shown before "Mostra tutto", and at most after it. */
const DIFF_ROWS_PREVIEW = 6;
const DIFF_ROWS_MAX = 80;
/** Characters of a tool's text output shown. */
const TOOL_TEXT_MAX = 3000;

/** An edit as a small card: the file, +added −removed, and the first rows of the change. */
function DiffCard({ diff }: { diff: DiffContent }) {
  const rows = useMemo(() => lineDiff(diff.oldText, diff.newText), [diff.oldText, diff.newText]);
  const [all, setAll] = useState(false);
  const added = rows.filter((r) => r.type === "add").length;
  const removed = rows.filter((r) => r.type === "del").length;
  const shown = rows.slice(0, all ? DIFF_ROWS_MAX : DIFF_ROWS_PREVIEW);
  return (
    <div className="chat-diff">
      <div className="chat-diff-head">
        <span className="chat-diff-path mono">
          <bdi>{diff.path}</bdi>
        </span>
        <b className="chat-diff-n is-add">+{added}</b>
        <b className="chat-diff-n is-del">−{removed}</b>
      </div>
      <div className="chat-diff-rows mono">
        {shown.map((row, i) => (
          <div key={i} className={"chat-diff-row is-" + row.type}>
            <span className="chat-diff-sign">{row.type === "add" ? "+" : row.type === "del" ? "−" : " "}</span>
            <span className="chat-diff-text">{row.text}</span>
          </div>
        ))}
      </div>
      {!all && rows.length > DIFF_ROWS_PREVIEW && (
        <button type="button" className="chat-diff-more" onClick={() => setAll(true)}>
          {t("chatShowAll")}
        </button>
      )}
      {all && rows.length > DIFF_ROWS_MAX && <div className="chat-diff-more is-static">{t("chatMoreLines", { n: rows.length - DIFF_ROWS_MAX })}</div>}
    </div>
  );
}

const isFinished = (call: ChatToolCall) => call.status === "completed" || call.status === "failed";

type Category = "read" | "search" | "edit" | "run" | "other";

/** The summary words per category: singular and plural. */
const SUMMARY: Record<Category, [Key, Key]> = {
  read: ["chatSumRead1", "chatSumReadN"],
  search: ["chatSumSearch1", "chatSumSearchN"],
  edit: ["chatSumEdit1", "chatSumEditN"],
  run: ["chatSumRun1", "chatSumRunN"],
  other: ["chatSumOther1", "chatSumOtherN"],
};
const CATEGORY_ORDER: Category[] = ["read", "search", "edit", "run", "other"];

function categoryOf(call: ChatToolCall): Category {
  switch (call.kind) {
    case "read":
      return "read";
    case "search":
      return "search";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "execute":
      return "run";
    default:
      return "other";
  }
}

/** "2 file letti · 1 modifica" for a run of finished steps, with the failed ones counted last. */
function summaryOf(calls: ChatToolCall[], withFailed = true): string {
  const counts = new Map<Category, number>();
  for (const call of calls) counts.set(categoryOf(call), (counts.get(categoryOf(call)) ?? 0) + 1);
  const parts = CATEGORY_ORDER.flatMap((c) => {
    const n = counts.get(c);
    return n ? [t(SUMMARY[c][n === 1 ? 0 : 1], { n })] : [];
  });
  const failed = withFailed ? calls.filter((c) => c.status === "failed").length : 0;
  if (failed > 0) parts.push(t(failed === 1 ? "chatSumFailed1" : "chatSumFailedN", { n: failed }));
  return parts.join(" · ");
}

/** One step on the rail: a dot (muted when done, glowing while it runs, red when it failed), what it did, and its output on tap. */
function ToolStep({ call, index }: { call: ChatToolCall; index: number }) {
  const content = call.content ?? [];
  const diffs = content.filter((c): c is DiffContent => c.type === "diff");
  const text = content
    .map((c) => (c.type === "content" && c.content.type === "text" ? (c.content.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
  const images = toolImages(call);
  const state = call.status === "failed" ? "is-failed" : call.status === "completed" ? "is-done" : "is-live";
  const head = (
    <>
      <span className="chat-step-num">{index}</span>
      <i className={"chat-dot " + state} aria-hidden="true" />
      <ToolTitle call={call} fallback={call.toolCallId} />
      {state === "is-live" && <span className="chat-spinner" aria-hidden="true" />}
      {state === "is-failed" && <b className="chat-step-failed">{t("chatToolFailed")}</b>}
    </>
  );
  return (
    <div className={"chat-step " + state}>
      {text ? (
        <details>
          <summary className="chat-step-row">{head}</summary>
          <pre className="chat-tool-out mono">{text.length > TOOL_TEXT_MAX ? `${text.slice(0, TOOL_TEXT_MAX)}…` : text}</pre>
        </details>
      ) : (
        <div className="chat-step-row">{head}</div>
      )}
      {diffs.map((d, i) => (
        <DiffCard key={i} diff={d} />
      ))}
      {images.length > 0 && (
        <div className="chat-step-media">
          <ChatImages images={images} />
        </div>
      )}
    </div>
  );
}

/** The images the tools of a folded run produced: they stay visible without opening the steps. */
function ToolRunImages({ calls }: { calls: ChatToolCall[] }) {
  const images = calls.flatMap((c) => toolImages(c));
  return images.length > 0 ? (
    <div className="chat-step-media">
      <ChatImages images={images} />
    </div>
  ) : null;
}

/** A run of the agent's tool calls on a thin rail, always folded to one row: the step count + the latest step while running, the summary once done; tap opens the numbered steps. Redrawn only when one of its calls changed (the model replaces just the changed ones). */
const ToolRun = memo(function ToolRun({ calls }: { calls: ChatToolCall[] }) {
  const live = calls.some((c) => !isFinished(c));
  const [open, setOpen] = useState(false);
  const failed = calls.some((c) => c.status === "failed");
  const last = calls[calls.length - 1];
  return (
    <div className={"chat-tools" + (open ? " is-open" : "")}>
      <button type="button" className="chat-step-row chat-sum chat-tools-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDownIcon />
        <span className="chat-sum-count">{calls.length}</span>
        {live ? (
          <span className="chat-spinner" aria-hidden="true" />
        ) : (
          <i className={"chat-tools-status" + (failed ? " is-failed" : "")} aria-hidden="true" />
        )}
        <span key={live ? last.toolCallId : "summary"} className={"chat-sum-text" + (live ? " is-live" : "")}>
          {live ? toolTitleText(last, last.toolCallId) : summaryOf(calls)}
        </span>
      </button>
      {!open && <ToolRunImages calls={calls} />}
      {open && <div className="chat-tools-list">{calls.map((c, i) => <ToolStep key={c.toolCallId} call={c} index={i + 1} />)}</div>}
    </div>
  );
}, (a, b) => a.calls.length === b.calls.length && a.calls.every((c, i) => c === b.calls[i]));

const BOT_ICON = (
  <svg className="chat-sub-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="8" width="14" height="11" rx="3" />
    <path d="M12 4v4M9 13h.01M15 13h.01M9 16.5h6" />
  </svg>
);

const OPEN_ICON = (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 17 17 7M8 7h9v9" />
  </svg>
);

/** The small "open its chat" button of a subagent (over its card, and in the detail under the cards). */
function OpenSubagentButton({ id, onOpen, floating }: { id: string; onOpen: (id: string) => void; floating?: boolean }) {
  return (
    <button type="button" className={"chat-subcard-open" + (floating ? " is-floating" : "")} aria-label={t("chatSubOpen")} onClick={() => onOpen(id)}>
      {OPEN_ICON}
    </button>
  );
}

/** One subagent as a card: its task, type, step count and time, the step in progress (a summary and a tick once done) and a progress bar. Tap selects it; the open-chat button sits over the card, not inside it. */
function SubagentCard({ item, selected, onToggle, onOpen }: { item: SubagentItem; selected: boolean; onToggle: () => void; onOpen?: (id: string) => void }) {
  const { type, description } = subagentInfo(item.call);
  const state = subagentState(item);
  const calls = item.steps.map((s) => s.call);
  const last = calls[calls.length - 1];
  const bad = state.failed || (state.running && last?.status === "failed");
  const percent = state.running ? Math.min(92, 12 + calls.length * 17) : 100;
  const recovered = !state.failed && state.failedSteps > 0 ? t(state.failedSteps === 1 ? "chatSubRecovered1" : "chatSubRecoveredN", { n: state.failedSteps }) : "";
  const liveTitle = state.current ? toolTitleText(state.current, state.current.toolCallId) : t("chatSubStarting");
  return (
    <div className="chat-subcard-wrap">
      <button type="button" className={"chat-subcard" + (selected ? " is-selected" : "")} aria-expanded={selected} onClick={onToggle}>
        <span className={"chat-subcard-row" + (onOpen ? " has-open" : "")}>
          {BOT_ICON}
          <span className="chat-subcard-name">{description}</span>
        </span>
        <span className="chat-subcard-row">
          {type && <span className="chat-sub-tag">{type}</span>}
          <span className="chat-subcard-pill">{calls.length}</span>
          <span className="chat-subcard-time">{state.running ? t("chatSubRunning") : state.seconds !== null ? t("chatSubSeconds", { n: state.seconds }) : ""}</span>
        </span>
        <span className="chat-subcard-live">
          {state.running ? (
            <>
              <span className="chat-spinner" aria-hidden="true" />
              <span className="chat-subcard-text is-mono">{liveTitle}</span>
            </>
          ) : (
            <>
              <span className={"chat-sub-mark" + (state.failed ? " is-failed" : "")} title={state.failed ? t("chatSubFailed") : t("chatSubDone")}>
                {state.failed ? "\u2715" : "\u2713"}
              </span>
              <span className="chat-subcard-text">{[summaryOf(calls, false), recovered].filter(Boolean).join(" \u00b7 ")}</span>
            </>
          )}
        </span>
        <span className={"chat-subcard-bar" + (state.running ? " is-running" : "") + (bad ? " is-bad" : "")} aria-hidden="true">
          <i style={{ width: `${percent}%` }} />
        </span>
      </button>
      {onOpen && <OpenSubagentButton id={item.id} onOpen={onOpen} floating />}
    </div>
  );
}

/** A run of subagents launched together as cards side by side (one alone fills the row); the selected card shows its steps and final report under them. */
const SubagentCards = memo(function SubagentCards({ items, onOpen, onLink }: { items: SubagentItem[]; onOpen?: (id: string) => void; onLink?: (url: string) => void }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = items.find((item) => item.id === selectedId) ?? null;
  let detail: ReactNode = null;
  if (selected) {
    const { type, description } = subagentInfo(selected.call);
    const state = subagentState(selected);
    const report = subagentReport(selected.call);
    const recovered = !state.failed && state.failedSteps > 0 ? t(state.failedSteps === 1 ? "chatSubRecovered1" : "chatSubRecoveredN", { n: state.failedSteps }) : "";
    detail = (
      <div className="chat-subcards-detail">
        <div className="chat-subcards-detail-head">
          {type && <span className="chat-sub-tag">{type}</span>}
          <b>{description}</b>
          {recovered && <span className="chat-subcards-detail-note">{recovered}</span>}
          {onOpen && <OpenSubagentButton id={selected.id} onOpen={onOpen} />}
          <button type="button" className="chat-subcard-open" aria-label={t("chatSubClose")} onClick={() => setSelectedId(null)}>
            {"\u00d7"}
          </button>
        </div>
        {selected.steps.map((s, i) => (
          <ToolStep key={s.call.toolCallId} call={s.call} index={i + 1} />
        ))}
        {report && (
          <div className="chat-subcards-report">
            <span className="chat-subcards-report-label">{t("chatSubReport")}</span>
            <ChatMarkdown text={report} onLink={onLink ?? (() => {})} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="chat-subcards">
      <div className={"chat-subcards-grid" + (items.length === 1 ? " is-single" : "")}>
        {items.map((item) => (
          <SubagentCard key={item.id} item={item} selected={item.id === selectedId} onToggle={() => setSelectedId(item.id === selectedId ? null : item.id)} onOpen={onOpen} />
        ))}
      </div>
      {detail}
    </div>
  );
}, (a, b) => a.onOpen === b.onOpen && a.onLink === b.onLink && a.items.length === b.items.length && a.items.every((x, i) => x.call === b.items[i].call && x.steps.length === b.items[i].steps.length && x.steps.every((st, j) => st === b.items[i].steps[j])));

/** The words for why a turn stopped early. */
const STOP_TEXT: Record<StopKind, Key> = {
  maxTokens: "chatStopMaxTokens",
  maxTurnRequests: "chatStopMaxTurnRequests",
  refusal: "chatStopRefusal",
  skipped: "chatStopSkipped",
  other: "chatStopOther",
};

function PlanCard({ plan }: { plan: ChatPlanEntry[] }) {
  const done = plan.filter((p) => p.status === "completed").length;
  return (
    <section className="chat-plan" aria-label={t("chatPlan")}>
      <div className="chat-plan-head">
        <b>{t("chatPlan")}</b>
        <span>
          {done}/{plan.length}
        </span>
      </div>
      <ul>
        {plan.map((p, i) => (
          <li key={i} className={"is-" + p.status}>
            <i aria-hidden="true" />
            <span>{p.content}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What an agent wrote, with a card under it for its first links; rebuilt only when the text grows. */
const AgentText = memo(function AgentText({ text, images, onLink }: { text: string; images?: ChatImageRef[]; onLink: (url: string) => void }) {
  return (
    <div className="chat-agent">
      {text && <ChatMarkdown text={text} onLink={onLink} />}
      {text && <ChatLinkPreviews text={text} onLink={onLink} />}
      {images && images.length > 0 && <ChatImages images={images} />}
    </div>
  );
});

/** One item; redrawn only when it changed (the model keeps the object of an unchanged item). */
const Item = memo(function Item({ item, onLink }: { item: ChatItem; onLink: (url: string) => void }) {
  switch (item.type) {
    case "user": {
      const handoff = item.images?.length ? null : parseHandoffPrompt(item.text);
      if (handoff) return <ChatHandoffCard handoff={handoff} onLink={onLink} />;
      const resumed = item.images?.length ? null : parseResumeSummary(item.text);
      if (resumed) return <ChatResumeCard summary={resumed.summary} onLink={onLink} />;
      return (
        <>
          {item.images && item.images.length > 0 && <ChatUserImages images={item.images} />}
          {(item.text || !item.images?.length) && <div className="chat-user"><UserText text={item.text} /></div>}
        </>
      );
    }
    case "agent":
      return <AgentText text={item.text} images={item.images} onLink={onLink} />;
    case "thought":
      return (
        <details className="chat-thought">
          <summary>{t("chatThought")}</summary>
          <div>{item.text}</div>
        </details>
      );
    case "tool":
      return <ToolRun calls={[item.call]} />;
    case "error":
      return (
        <div className="chat-error" role="alert">
          {item.message}
        </div>
      );
    case "permission": {
      // The open request is answered from the card above the composer; here it only leaves a trace on the rail.
      const title = toolTitleText(item.toolCall, t("chatPermTitle"));
      const option = item.options.find((o) => o.optionId === item.resolved);
      const open = item.resolved === undefined;
      return (
        <div className="chat-rail">
          <div className={"chat-step chat-perm-line" + (open ? " is-open" : "")}>
            <div className="chat-step-row">
              <i className={"chat-dot " + (open ? "is-warn" : "is-done")} aria-hidden="true" />
              <span className="chat-step-title">{open ? t("chatAsks", { title }) : `${option ? t("chatPermAnswered", { option: option.name }) : t("chatPermCancelled")} · ${title}`}</span>
            </div>
          </div>
        </div>
      );
    }
    case "ask": {
      // The open question is answered from the panel in the composer's place; once answered it is a line in the conversation.
      if (!item.resolved) return null;
      const answer = item.resolved.action === "accept" ? askSummary(item.questions, item.resolved.content) : "";
      return (
        <div className="chat-ask-answer" role="status">
          {answer ? t("chatAskAnswered", { answer }) : t(item.resolved.action === "decline" ? "chatAskSkipped" : "chatAskCancelled")}
        </div>
      );
    }
    case "peer":
      return <ChatPeerCard peer={item.peer} onLink={onLink} />;
    case "peerOut":
      return <ChatPeerOut out={item.out} onLink={onLink} />;
    case "compaction":
      return <ChatCompaction item={item} onLink={onLink} />;
    case "notice":
      return (
        <div className={"chat-stop chat-notice" + (item.severity === "warning" || item.severity === "error" ? " is-warning" : "")} role="status">
          <div className="chat-notice-title">{item.title}</div>
          {item.description && <div className="chat-notice-detail">{item.description}</div>}
        </div>
      );
    case "goal":
      return <ChatGoalMarker item={item} />;
    case "waitEnd":
      return <ChatWaitMarker item={item} onLink={onLink} />;
    case "stop":
      return (
        <div className="chat-stop" role="status">
          {t(STOP_TEXT[stopKind(item.reason)], { reason: item.reason })}
        </div>
      );
    default:
      // An item kind added by a newer desktop: skipped, never a crash.
      return null;
  }
});

/** In the main chat, a subagent launch as one line: the bot, how many started, and a tag per subagent that opens its chat. */
function SubagentMarker({ items, onOpen }: { items: SubagentItem[]; onOpen?: (id: string) => void }) {
  return (
    <div className="chat-submark">
      {BOT_ICON}
      <b className="chat-submark-text">{t(items.length === 1 ? "chatSubLaunched1" : "chatSubLaunchedN", { n: items.length })}</b>
      {items.map((item) => {
        const type = subagentInfo(item.call).type ?? "agent";
        const state = subagentState(item);
        const status = state.running ? "live" : state.failed ? "failed" : "done";
        const label = t(state.running ? "chatSubRunning" : state.failed ? "chatSubFailed" : "chatSubDone");
        const color = `var(--${state.failed ? "danger" : state.running ? "accent" : "muted"})`;
        const tag = <><span aria-hidden="true" style={{ display: "inline-block", width: 6, height: 6, marginRight: 6, borderRadius: "50%", background: "currentColor", verticalAlign: "middle" }} />{type}</>;
        return onOpen ? (
          <button key={item.id} type="button" className={`chat-sub-tag chat-submark-tag is-${status}`} style={{ color }} title={label} aria-label={`${t("chatSubOpen")}: ${type}, ${label}`} onClick={() => onOpen(item.id)}>
            {tag}
          </button>
        ) : (
          <span key={item.id} className={`chat-sub-tag is-${status}`} style={{ color }} title={label} aria-label={`${type}: ${label}`}>
            {tag}
          </span>
        );
      })}
    </div>
  );
}

/** A turn's items in order, with each run of consecutive tool calls folded into one rail; a background terminal's launch stands on its own, as a block. */
const Turn = memo(function Turn({ group: flat, onLink, onOpenSubagent, onOpenChat, nested }: { group: ChatItem[]; onLink: (url: string) => void; onOpenSubagent?: (id: string) => void; onOpenChat?: (chatId: string) => void; nested?: boolean }) {
  const terminals = useContext(TerminalsContext);
  const out: ReactNode[] = [];
  // A subagent's tool calls fold into its own row, apart from the agent's run of calls.
  const group = nestSubagents(flat.filter((i) => !hiddenGuardian(i) && !hiddenDelegateTool(i)));
  for (let i = 0; i < group.length; i++) {
    const item = group[i];
    if (item.type === "subagent") {
      // Subagents launched together (nothing between them) are one block of cards.
      const subs: SubagentItem[] = [item];
      while (i + 1 < group.length) {
        const next = group[i + 1];
        if (next.type !== "subagent") break;
        subs.push(next);
        i++;
      }
      // In the main chat a launch is one line, the running state lives in the tray; a subagent's own chat keeps the cards.
      out.push(nested ? <SubagentCards key={item.id} items={subs} onOpen={onOpenSubagent} onLink={onLink} /> : <SubagentMarker key={item.id} items={subs} onOpen={onOpenSubagent} />);
      continue;
    }
    if (item.type === "delegate") {
      // Delegates of one launch (nothing between them) are one strip.
      const delegates: DelegateInfo[] = [item.delegate];
      while (i + 1 < group.length) {
        const next = group[i + 1];
        if (next.type !== "delegate") break;
        delegates.push(next.delegate);
        i++;
      }
      out.push(<DelegateStrip key={item.id} items={delegates} onOpen={onOpenChat} />);
      continue;
    }
    if (item.type !== "tool") {
      out.push(<Item key={item.id} item={item} onLink={onLink} />);
      continue;
    }
    const term = terminals.get(item.id);
    if (term) {
      out.push(<TerminalBlock key={item.id} term={term} />);
      continue;
    }
    const calls: ChatToolCall[] = [item.call];
    while (i + 1 < group.length) {
      const next = group[i + 1];
      if (next.type !== "tool" || terminals.has(next.id)) break;
      calls.push(next.call);
      i++;
    }
    out.push(<ToolRun key={item.id} calls={calls} />);
  }
  return <div className="chat-turn">{out}</div>;
}, (a, b) => a.onLink === b.onLink && a.onOpenSubagent === b.onOpenSubagent && a.onOpenChat === b.onOpenChat && a.nested === b.nested && a.group.length === b.group.length && a.group.every((item, i) => item === b.group[i]));

/** Turns and user messages rendered at first, and how many more each time the reader reaches the top. */
const WINDOW_STEP = 40;

/** Older history the desktop has not sent yet (chats.ts `loadOlderChat`). */
export interface OlderHistory {
  has: boolean;
  load: () => void;
}

/** The conversation: the user's small bubbles, and each run of agent output as one turn of plain text with its tool calls on a rail, then the plan. `onLink` gets a tapped link. Only the last turns are rendered: reaching the top shows more, then asks the desktop for older ones (`older`). `scrollRef` is the scrolling thread, kept in place when turns appear above. */
export const ChatBody = memo(function ChatBody({ items: all, plan, onLink, onOpenSubagent, onOpenChat, older, loadingOlder, scrollRef, rotations, prior }: { rotations?: ChatRotation[]; prior?: ReadonlyMap<string, ChatItem[] | null>; items: ChatItem[]; plan: ChatPlanEntry[] | null; onLink: (url: string) => void; onOpenSubagent?: (id: string) => void; onOpenChat?: (chatId: string) => void; older?: OlderHistory; loadingOlder?: boolean; scrollRef?: RefObject<HTMLDivElement | null> }) {
  // Rebuilt only when the items change; a turn whose items are the same objects is not redrawn (Turn compares them).
  const groups = useMemo(() => groupItems(withoutBriefTurns(all)), [all]);
  // The window starts at a group (not a count), so turns appended below don't shift what the reader sees.
  const windowAt = useRef<string | null>(null);
  let startIdx = 0;
  if (groups.length > WINDOW_STEP) {
    let idx = windowAt.current ? groups.findIndex((g) => g[0].id === windowAt.current) : -1;
    if (idx < 0) idx = groups.length - WINDOW_STEP;
    startIdx = idx;
    windowAt.current = groups[idx][0].id;
  } else {
    windowAt.current = null;
  }
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const hasOlder = !!older?.has;
  const live = useRef({ groups, startIdx, hasOlder, loadingOlder: !!loadingOlder, load: older?.load });
  live.current = { groups, startIdx, hasOlder, loadingOlder: !!loadingOlder, load: older?.load };
  const revealMore = useCallback(() => {
    const { groups: all, startIdx: from } = live.current;
    if (from <= 0) return false;
    windowAt.current = all[Math.max(0, from - WINDOW_STEP)][0].id;
    rerender();
    return true;
  }, []);
  // Turns added above the reader (the window grew, or an older page came in) push them down: the scroll is put back by the added height, unless the thread follows its end.
  const snap = useRef<{ height: number; top: number; first: string | null }>({ height: 0, top: 0, first: null });
  const firstId = groups[startIdx]?.[0].id ?? null;
  useLayoutEffect(() => {
    const el = scrollRef?.current;
    if (!el) return;
    const prev = snap.current;
    const atEnd = prev.height - prev.top - el.clientHeight < 40;
    if (prev.first !== null && firstId !== prev.first && !atEnd && groups.some((g) => g[0].id === prev.first)) {
      el.scrollTop = prev.top + (el.scrollHeight - prev.height);
    }
    snap.current = { height: el.scrollHeight, top: el.scrollTop, first: firstId };
  });
  useEffect(() => {
    const el = scrollRef?.current;
    if (!el) return;
    const keep = () => void (snap.current = { ...snap.current, height: el.scrollHeight, top: el.scrollTop });
    el.addEventListener("scroll", keep, { passive: true });
    return () => el.removeEventListener("scroll", keep);
  }, [scrollRef]);
  // The top sentinel: when it nears the viewport, show more of what is held, else fetch an older page (once per length, so a page that brought nothing isn't retried in a loop).
  const topRef = useRef<HTMLDivElement>(null);
  const askedAt = useRef(-1);
  const hasMoreAbove = startIdx > 0 || hasOlder;
  useEffect(() => {
    const el = topRef.current;
    const column = scrollRef?.current;
    if (!el || !column || !hasMoreAbove || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (revealMore()) return;
        const state = live.current;
        if (!state.hasOlder || state.loadingOlder || !state.load || askedAt.current === state.groups.length) return;
        askedAt.current = state.groups.length;
        state.load();
      },
      { root: column, rootMargin: "400px 0px 0px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMoreAbove, startIdx, groups.length, hasOlder, loadingOlder, revealMore, scrollRef]);
  const shown = startIdx > 0 ? groups.slice(startIdx) : groups;
  const slots = useMemo(() => (rotations?.length ? rotationSlots(groups, rotations, hasOlder) : null), [groups, rotations, hasOlder]);
  const dividers = (slot: string) => slots?.get(slot)?.map((r) => <ChatRotationDivider key={`rot${r.at}`} rotation={r} />);
  // At the very top, once nothing older is left: each handed-over chat read-only, then the divider that left it.
  const topSlot = useMemo(() => (slots?.get(TOP_SLOT) ? topParts(slots.get(TOP_SLOT)!, prior) : null), [slots, prior]);
  return (
    <>
      {hasMoreAbove && <div className="chat-top-sentinel" ref={topRef} aria-hidden="true" />}
      {startIdx === 0 &&
        topSlot?.map((p) =>
          p.kind === "divider" ? (
            <ChatRotationDivider key={`rot${p.rotation.at}`} rotation={p.rotation} />
          ) : (
            <PriorSegment key={p.key} id={p.key} items={p.items} agent={p.agent} onLink={onLink} />
          ),
        )}
      {shown.map((group) => (
        <Fragment key={group[0].id}>
          {dividers(group[0].id)}
          {group[0].type === "user" ? <Item item={group[0]} onLink={onLink} /> : <Turn group={group} onLink={onLink} onOpenSubagent={onOpenSubagent} onOpenChat={onOpenChat} />}
        </Fragment>
      ))}
      {dividers(END_SLOT)}
      {plan && plan.length > 0 && <PlanCard plan={plan} />}
    </>
  );
});

/** The turns of `items`: a user message stands alone, everything else up to the next one is one turn. */
function groupItems(items: ChatItem[]): ChatItem[][] {
  const out: ChatItem[][] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && item.type !== "user" && last[0].type !== "user") last.push(item);
    else out.push([item]);
  }
  return out;
}

/** A chat from before a handoff, shown read-only above the chat; `items` null when the desktop has none saved. */
const PriorSegment = memo(function PriorSegment({ id, items, agent, onLink }: { id: string; items: ChatItem[] | null; agent?: string; onLink: (url: string) => void }) {
  const groups = useMemo(() => (items ? groupItems(items) : []), [items]);
  if (!items) return <div className="chat-prior-none">{t("chatHandoffUnavailable", { agent: agent ? agentName(agent) : "" }).trim()}</div>;
  return (
    <div className="chat-prior">
      {groups.map((group) => (
        <Fragment key={`${id}-${group[0].id}`}>{group[0].type === "user" ? <Item item={group[0]} onLink={onLink} /> : <Turn group={group} onLink={onLink} />}</Fragment>
      ))}
    </div>
  );
});

/** An open subagent's own chat: the task it was given as a bubble from the main agent, then its messages and tool runs, then its final report. */
export const SubagentBody = memo(function SubagentBody({ sub, agent, onLink, onOpenSubagent }: { sub: SubagentItem; agent: string; onLink: (url: string) => void; onOpenSubagent?: (id: string) => void }) {
  const prompt = subagentPrompt(sub.call);
  const items = subagentItems(sub);
  return (
    <>
      <div className="chat-user is-task">
        <span className="chat-task-label">{t("chatSubTask", { agent })}</span>
        {prompt ? <ChatMarkdown text={prompt} onLink={onLink} /> : sub.call.title}
      </div>
      {items.length > 0 && <Turn group={items} onLink={onLink} onOpenSubagent={onOpenSubagent} nested />}
    </>
  );
});
