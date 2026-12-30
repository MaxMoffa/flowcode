import { GoalMarker } from "./GoalMarker";
import { WaitMarker } from "./WaitMarker";
import { DiagnosisAttachedCard } from "../crash/DiagnosisChatParts";
import { memo, useMemo, useState } from "react";
import { permissionDetail } from "./permissionDetail";
import { SubagentTray as SharedSubagentTray } from "../../shared/SubagentTray";
import { ToolTitle } from "../../shared/ToolTitle";
import { toolTitleText } from "./mcpToolLabel";
import { useI18n } from "../i18n";
import { askSummary } from "./askQuestions";
import { lineDiff, stopKind, toolImages, type ChatItem, type StopKind } from "./chatModel";
import { ChatMarkdown } from "./ChatMarkdown";
import { LinkPreviews } from "./LinkPreviews";
import { ChatImages } from "./ChatImage";
import { CompactionDivider } from "./CompactionDivider";
import { UserText } from "./CommandChip";
import { HandoffBriefCard } from "./HandoffBriefCard";
import { parseHandoffPrompt } from "../../shared/handoff";
import { ResumeSummaryCard } from "./ResumeSummaryCard";
import { parseResumeSummary } from "./resumeSummary";
import { PeerMessageCard, PeerOutStrip } from "./PeerMessageCard";
import { basename } from "../lib/path";
import { ChatPathLink } from "../lib/fileLinks";
import { STEP_CATEGORIES, subagentInfo, subagentReport, subagentState, summarizeSteps, type SubagentItem, type TimelineStep } from "./chatTimeline";
import type { ChatPermissionOption, ChatToolContent } from "./chatTypes";

/** Diff rows drawn before "… N more lines". */
const DIFF_ROWS_SHOWN = 80;
/** Characters of a tool's text output drawn. */
const TOOL_TEXT_MAX = 4000;

type DiffContent = Extract<ChatToolContent, { type: "diff" }>;

/** Characters of a diff drawn before "Show all" (a minified file is one huge line). */
const DIFF_CHARS_SHOWN = 64 * 1024;

/** The rows drawn while collapsed: at most `DIFF_ROWS_SHOWN`, and stop once `DIFF_CHARS_SHOWN` characters are used (the last row is cut). */
function capRows<T extends { text: string }>(rows: T[]): T[] {
  const out: T[] = [];
  let used = 0;
  for (const row of rows) {
    if (out.length >= DIFF_ROWS_SHOWN || used >= DIFF_CHARS_SHOWN) break;
    const room = DIFF_CHARS_SHOWN - used;
    out.push(row.text.length > room ? { ...row, text: `${row.text.slice(0, room)}…` } : row);
    used += row.text.length;
  }
  return out;
}

function ShowAll({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="chat-tool-showall" onClick={onClick}>
      {t("chat.tool.showAll")}
    </button>
  );
}

function DiffCard({ diff }: { diff: DiffContent }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  const rows = useMemo(() => lineDiff(diff.oldText, diff.newText), [diff.oldText, diff.newText]);
  const added = rows.filter((r) => r.type === "add").length;
  const removed = rows.filter((r) => r.type === "del").length;
  const shown = useMemo(() => (all ? rows : capRows(rows)), [all, rows]);
  const cut = !all && (shown.length < rows.length || shown.some((r, i) => r.text !== rows[i].text));
  return (
    <div className="chat-diff">
      <div className="chat-diff-head">
        <span className="chat-diff-path" title={diff.path}>
          <ChatPathLink parsed={{ path: diff.path }}>
            <bdi>{diff.path}</bdi>
          </ChatPathLink>
        </span>
        <span className="chat-diff-count is-add">+{added}</span>
        <span className="chat-diff-count is-del">{"−"}{removed}</span>
      </div>
      <div className="chat-diff-rows">
        {shown.map((row, i) => (
          <div key={i} className={`chat-diff-row is-${row.type}`}>
            <span className="chat-diff-sign">{row.type === "add" ? "+" : row.type === "del" ? "−" : " "}</span>
            <span className="chat-diff-text">{row.text}</span>
          </div>
        ))}
        {cut && (
          <div className="chat-diff-more">
            {shown.length < rows.length && `${t("chat.tool.moreLines", { count: rows.length - shown.length })} `}
            <ShowAll onClick={() => setAll(true)} />
          </div>
        )}
      </div>
    </div>
  );
}

function ToolStep({ step, live, index }: { step: Extract<TimelineStep, { type: "tool" }>; live: boolean; index: number }) {
  const { t } = useI18n();
  const call = step.call;
  const content = call.content ?? [];
  const [allText, setAllText] = useState(false);
  const diffs = content.filter((c): c is DiffContent => c.type === "diff");
  const text = useMemo(
    () =>
      content
        .map((c) => (c.type === "content" && c.content.type === "text" ? (c.content.text ?? "") : ""))
        .filter(Boolean)
        .join("\n"),
    [content],
  );
  const failed = call.status === "failed";
  const running = live && call.status !== "completed" && !failed;
  const title = toolTitleText(call, call.toolCallId);
  const file = call.locations?.[0]?.path;
  const fileLine = call.locations?.[0]?.line ?? undefined;
  const fileName = file ? basename(file) : "";
  const images = toolImages(call);
  const header = (
    <>
      <span className="chat-step-num">{index}</span>
      <span className={`chat-dot${running ? " is-live" : failed ? " is-failed" : " is-done"}`} aria-hidden="true" />
      {running && <span className="chat-spinner" aria-hidden="true" />}
      <ToolTitle call={call} fallback={call.toolCallId} />
      {fileName && !title.includes(fileName) && (
        <span className="chat-step-file" title={file}>
          <ChatPathLink parsed={{ path: file ?? "", line: fileLine }}>{fileName}</ChatPathLink>
        </span>
      )}
      {failed && <span className="chat-step-failed">{t("chat.tool.failed")}</span>}
    </>
  );
  return (
    <div className={`chat-step${failed ? " is-failed" : ""}`}>
      {text ? (
        <details>
          <summary className="chat-step-row">{header}</summary>
          <pre className="chat-tool-output">{allText || text.length <= TOOL_TEXT_MAX ? text : `${text.slice(0, TOOL_TEXT_MAX)}…`}</pre>
          {!allText && text.length > TOOL_TEXT_MAX && <ShowAll onClick={() => setAllText(true)} />}
        </details>
      ) : (
        <div className="chat-step-row">{header}</div>
      )}
      {diffs.map((diff, i) => (
        <DiffCard key={i} diff={diff} />
      ))}
      {images.length > 0 && (
        <div className="chat-step-media">
          <ChatImages images={images} rev={call.toolCallId} />
        </div>
      )}
    </div>
  );
}

function PermissionStep({ step, index }: { step: Extract<TimelineStep, { type: "permission" }>; index: number }) {
  const { t } = useI18n();
  const title = toolTitleText(step.toolCall, t("chat.permission.title"));
  const option = step.options.find((o) => o.optionId === step.resolved);
  return (
    <div className="chat-step">
      <div className="chat-step-row is-quiet">
        <span className="chat-step-num">{index}</span>
        <span className="chat-dot is-done" aria-hidden="true" />
        <span className="chat-step-title">
          {option ? t("chat.permission.answered", { option: option.name }) : t("chat.permission.cancelled")}
          {" · "}
          {title}
        </span>
      </div>
    </div>
  );
}

function summaryText(steps: TimelineStep[], t: ReturnType<typeof useI18n>["t"], withFailed = true): string {
  const { counts, failed: failedCount } = summarizeSteps(steps);
  const failed = withFailed ? failedCount : 0;
  const parts: string[] = STEP_CATEGORIES.filter((c) => counts[c] > 0).map((c) =>
    t(`chat.group.${c}.${counts[c] === 1 ? "one" : "other"}`, { count: counts[c] }),
  );
  if (parts.length === 0) parts.push(t("chat.group.other.other", { count: steps.length }));
  if (failed > 0) parts.push(t(`chat.group.failed.${failed === 1 ? "one" : "other"}`, { count: failed }));
  return parts.join(" · ");
}

/** The tool activity of one agent turn on a thin rail, always folded to one row: the step count, then the latest step while it runs or the summary (counts per kind) once done; it expands to the numbered steps. */
export const ToolGroup = memo(function ToolGroup({ steps, live }: { steps: TimelineStep[]; live: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const { failed } = summarizeSteps(steps);
  const last = steps[steps.length - 1];
  const lastTitle =
    last.type === "tool"
      ? toolTitleText(last.call, last.call.toolCallId)
      : toolTitleText(last.toolCall, t("chat.permission.title"));
  const summaryClass = live ? "chat-group-summary is-live" : failed > 0 ? "chat-group-summary has-failed" : "chat-group-summary";
  return (
    <div className={`chat-tools${expanded ? " is-open" : ""}`}>
      <button type="button" className="chat-group-toggle chat-tools-head" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        <svg className="chat-group-chevron" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="9 6 15 12 9 18" />
        </svg>
        <span className="chat-group-count">{steps.length}</span>
        {live ? (
          <span className="chat-spinner" aria-hidden="true" />
        ) : (
          <span className={`chat-tools-status${failed > 0 ? " is-failed" : ""}`} aria-hidden="true" />
        )}
        <span key={live ? last.id : "summary"} className={summaryClass}>
          {live ? lastTitle : summaryText(steps, t)}
        </span>
      </button>
      {expanded && (
        <div className="chat-tools-list">
          {steps.map((step, i) =>
            step.type === "tool" ? (
              <ToolStep key={step.id} step={step} live={live} index={i + 1} />
            ) : (
              <PermissionStep key={step.id} step={step} index={i + 1} />
            ),
          )}
        </div>
      )}
    </div>
  );
  // The timeline rebuilds its step arrays on every render; the steps themselves keep their identity until they change.
}, (a, b) => a.live === b.live && a.steps.length === b.steps.length && a.steps.every((s, i) => s === b.steps[i]));

const BOT_ICON = (
  <svg className="chat-sub-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5" y="8" width="14" height="11" rx="3" />
    <path d="M12 4v4M9 13h.01M15 13h.01M9 16.5h6" />
  </svg>
);

const OPEN_ICON = (
  <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 17 17 7M8 7h9v9" />
  </svg>
);

/** The small "open its chat" button of a subagent (on its card, and in the detail under the cards). */
function OpenSubagentButton({ id, onOpen, className }: { id: string; onOpen: (id: string) => void; className?: string }) {
  const { t } = useI18n();
  return (
    <button type="button" className={`chat-subcard-open${className ? ` ${className}` : ""}`} title={t("chat.subagent.open")} aria-label={t("chat.subagent.open")} onClick={() => onOpen(id)}>
      {OPEN_ICON}
    </button>
  );
}

/** One subagent as a card: its task, type, step count and time, the step in progress (a summary and a tick once done) and a progress bar. Clicking selects it; the open-chat button sits over the card, not inside it. */
function SubagentCard({ item, selected, onToggle, onOpen }: { item: SubagentItem; selected: boolean; onToggle: () => void; onOpen?: (id: string) => void }) {
  const { t } = useI18n();
  const { type, description } = subagentInfo(item.call);
  const state = subagentState(item);
  const steps = item.steps;
  const last = steps[steps.length - 1];
  const bad = state.failed || (state.running && last?.call.status === "failed");
  const percent = state.running ? Math.min(92, 12 + steps.length * 17) : 100;
  const recovered = !state.failed && state.failedSteps > 0 ? t(`chat.subagent.recovered.${state.failedSteps === 1 ? "one" : "other"}`, { count: state.failedSteps }) : "";
  const liveTitle = state.current ? toolTitleText(state.current, state.current.toolCallId) : t("chat.subagent.starting");
  return (
    <div className="chat-subcard-wrap">
      <button type="button" className={`chat-subcard${selected ? " is-selected" : ""}`} aria-expanded={selected} onClick={onToggle}>
        <span className={`chat-subcard-row${onOpen ? " has-open" : ""}`}>
          {BOT_ICON}
          <span className="chat-subcard-name" title={description}>
            {description}
          </span>
        </span>
        <span className="chat-subcard-row">
          {type && <span className="chat-sub-tag">{type}</span>}
          <span className="chat-subcard-pill" title={t("chat.subagent.steps", { count: steps.length })}>
            {steps.length}
          </span>
          <span className="chat-subcard-time">{state.running ? t("chat.subagent.running") : state.seconds !== null ? t("chat.subagent.seconds", { count: state.seconds }) : ""}</span>
        </span>
        <span className="chat-subcard-live">
          {state.running ? (
            <>
              <span className="chat-spinner" aria-hidden="true" />
              <span className="chat-subcard-text is-mono">{liveTitle}</span>
            </>
          ) : (
            <>
              <span className={state.failed ? "chat-sub-mark is-failed" : "chat-sub-mark"} title={state.failed ? t("chat.subagent.failed") : t("chat.subagent.done")}>
                {state.failed ? "\u2715" : "\u2713"}
              </span>
              <span className="chat-subcard-text">{[summaryText(steps, t, false), recovered].filter(Boolean).join(" \u00b7 ")}</span>
            </>
          )}
        </span>
        <span className={`chat-subcard-bar${state.running ? " is-running" : ""}${bad ? " is-bad" : ""}`} aria-hidden="true">
          <i style={{ width: `${percent}%` }} />
        </span>
      </button>
      {onOpen && <OpenSubagentButton id={item.id} onOpen={onOpen} className="is-floating" />}
    </div>
  );
}

/** A run of subagents launched together as cards side by side (one alone fills the row); the selected card shows its steps and final report under them. */
export const SubagentCards = memo(function SubagentCards({ items, onOpen }: { items: SubagentItem[]; onOpen?: (id: string) => void }) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = items.find((item) => item.id === selectedId) ?? null;
  let detail = null;
  if (selected) {
    const { type, description } = subagentInfo(selected.call);
    const state = subagentState(selected);
    const report = subagentReport(selected.call);
    const recovered = !state.failed && state.failedSteps > 0 ? t(`chat.subagent.recovered.${state.failedSteps === 1 ? "one" : "other"}`, { count: state.failedSteps }) : "";
    detail = (
      <div className="chat-subcards-detail">
        <div className="chat-subcards-detail-head">
          {type && <span className="chat-sub-tag">{type}</span>}
          <b title={description}>{description}</b>
          {recovered && <span className="chat-subcards-detail-note">{recovered}</span>}
          {onOpen && <OpenSubagentButton id={selected.id} onOpen={onOpen} />}
          <button type="button" className="chat-subcard-open" title={t("common.close")} aria-label={t("common.close")} onClick={() => setSelectedId(null)}>
            {"\u00d7"}
          </button>
        </div>
        {selected.steps.map((step, i) => (
          <ToolStep key={step.id} step={step} live={state.running} index={i + 1} />
        ))}
        {report && (
          <div className="chat-subcards-report">
            <span className="chat-subcards-report-label">{t("chat.subagent.report")}</span>
            <ChatMarkdown text={report} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="chat-subcards">
      <div className={`chat-subcards-grid${items.length === 1 ? " is-single" : ""}`}>
        {items.map((item) => (
          <SubagentCard key={item.id} item={item} selected={item.id === selectedId} onToggle={() => setSelectedId(item.id === selectedId ? null : item.id)} onOpen={onOpen} />
        ))}
      </div>
      {detail}
    </div>
  );
  // The timeline rebuilds the items on every render; their calls and steps keep their identity until they change.
}, (a, b) => a.onOpen === b.onOpen && a.items.length === b.items.length && a.items.every((x, i) => x.call === b.items[i].call && x.steps.length === b.items[i].steps.length && x.steps.every((s, j) => s === b.items[i].steps[j])));

/** In the main chat, a subagent launch as one line in the timeline: the bot, how many started, and a tag per subagent that opens its chat. */
export function SubagentMarker({ items, onOpen }: { items: SubagentItem[]; onOpen?: (id: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="chat-submark">
      {BOT_ICON}
      <span className="chat-submark-text">
        <b>{t(items.length === 1 ? "chat.subagent.launched.one" : "chat.subagent.launched.other", { count: items.length })}</b>
      </span>
      {items.map((item) => {
        const { type } = subagentInfo(item.call);
        return onOpen ? (
          <button key={item.id} type="button" className="chat-sub-tag chat-submark-tag" title={t("chat.subagent.open")} onClick={() => onOpen(item.id)}>
            {type ?? "agent"}
          </button>
        ) : (
          <span key={item.id} className="chat-sub-tag">
            {type ?? "agent"}
          </span>
        );
      })}
    </div>
  );
}

/** The shared running-subagent tray, with desktop translations. */
export function SubagentTray({ items, onOpen, selectedId, expanded, onToggle, onUngrouped, presence, headless }: { items: SubagentItem[]; onOpen?: (id: string) => void; selectedId?: string | null; expanded: boolean; onToggle: () => void; onUngrouped: () => void; presence?: boolean; headless?: boolean }) {
  const { t } = useI18n();
  return (
    <SharedSubagentTray
      items={items}
      onOpen={onOpen}
      openLabel={t("chat.subagent.open")}
      selectedId={selectedId}
      expanded={expanded}
      onToggle={onToggle}
      onUngrouped={onUngrouped}
      presence={presence}
      headless={headless}
      countLabel={(count) => t("chat.subagent.count", { count })}
      hint={t("chat.subagent.hint")}
      hintOpen={t("chat.subagent.hintOpen")}
    />
  );
}

/** The words for why a turn stopped early. */
const STOP_TEXT: Record<StopKind, Parameters<ReturnType<typeof useI18n>["t"]>[0]> = {
  maxTokens: "chat.stop.maxTokens",
  maxTurnRequests: "chat.stop.maxTurnRequests",
  refusal: "chat.stop.refusal",
  skipped: "chat.stop.skipped",
  other: "chat.stop.other",
};

/** A permission request waiting for an answer, anchored on the rail above the composer. */
export function PermissionCard({ item, onAnswer }: { item: Extract<ChatItem, { type: "permission" }>; onAnswer: ChatItemViewProps["onAnswer"] }) {
  const { t } = useI18n();
  const title = toolTitleText(item.toolCall, t("chat.permission.title"));
  const detail = permissionDetail(item.toolCall);
  const order = (o: ChatPermissionOption) => (o.kind.startsWith("reject") ? 0 : o.kind === "allow_always" ? 1 : 2);
  const options = [...item.options].sort((a, b) => order(a) - order(b));
  return (
    <div className="chat-rail">
      <span className="chat-dot is-warn" aria-hidden="true" />
      <div className="chat-permission" role="group" aria-label={t("chat.permission.title")}>
        <div className="chat-permission-text">
          <div className="chat-permission-label">{t("chat.permission.needed")}</div>
          <div className="chat-permission-title">{title}</div>
          {detail && <div className="chat-permission-detail">{detail}</div>}
        </div>
        <div className="chat-permission-options">
          {options.map((option) => (
            <button
              key={option.optionId}
              type="button"
              className={"chat-btn" + (option.kind === "allow_once" ? " is-primary" : "")}
              onClick={() => onAnswer(item.requestId, option.optionId)}
            >
              {option.name}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Ghost bubbles standing in for a resumed chat's conversation while it loads (shimmering, anchored at the bottom like the real one). */
export function ChatSkeleton() {
  return (
    <div className="chat-skeleton" aria-hidden="true">
      <div className="chat-sk-bub is-user">
        <span className="chat-sk-line" />
        <span className="chat-sk-line is-short" />
      </div>
      <div className="chat-sk-bub">
        <span className="chat-sk-line" />
        <span className="chat-sk-line" />
        <span className="chat-sk-line is-short" />
      </div>
      <div className="chat-sk-bub is-user">
        <span className="chat-sk-line is-short" />
      </div>
      <div className="chat-sk-bub">
        <span className="chat-sk-line" />
        <span className="chat-sk-line is-short" />
      </div>
    </div>
  );
}

export function PaperclipIcon({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m21.4 11.6-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" />
    </svg>
  );
}

interface ChatItemViewProps {
  item: ChatItem;
  onAnswer: (requestId: string, optionId: string | null) => void;
}

/** One entry of the conversation outside the tool rail; redrawn only when its item changed (the model keeps unchanged items as they are). */
export const ChatItemView = memo(function ChatItemView({ item }: ChatItemViewProps) {
  const { t } = useI18n();
  switch (item.type) {
    case "user": {
      const files = item.attachments ?? [];
      const handed = files.length === 0 && !item.images?.length ? parseHandoffPrompt(item.text) : null;
      if (handed) return <HandoffBriefCard handoff={handed} />;
      const resumed = files.length === 0 && !item.images?.length ? parseResumeSummary(item.text) : null;
      if (resumed) return <ResumeSummaryCard summary={resumed.summary} />;
      return (
        <>
          {item.images && item.images.length > 0 && <ChatImages images={item.images} variant="thumb" rev={item.id} />}
          {(item.text || files.length > 0) && (
            <div className={item.pending ? "chat-user is-echo" : "chat-user"}>
              <UserText text={item.text} />
              {files.length > 0 && (
                <div className="chat-user-files">
                  {files.map((name, i) => (
                    <span key={i} className="chat-file" title={name}>
                      <PaperclipIcon size={11} />
                      <span className="chat-chip-text">{name}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      );
    }
    case "agent":
      return (
        <>
          {item.text && (
            <>
              <ChatMarkdown text={item.text} />
              <LinkPreviews text={item.text} />
            </>
          )}
          {item.images && item.images.length > 0 && <ChatImages images={item.images} rev={item.id} />}
        </>
      );
    case "thought":
      return (
        <details className="chat-thought">
          <summary><span className="chat-thought-chev" aria-hidden="true">›</span>{t("chat.thought")}</summary>
          <div className="chat-thought-text">{item.text}</div>
        </details>
      );
    case "error":
      return (
        <div className="chat-error" role="alert">
          {item.message}
        </div>
      );
    case "stop":
      return (
        <div className="chat-stop" role="status">
          {t(STOP_TEXT[stopKind(item.reason)], { reason: item.reason })}
        </div>
      );
    case "compaction":
      return <CompactionDivider item={item} />;
    case "notice":
      return (
        <div className={"chat-stop chat-notice" + (item.severity === "warning" || item.severity === "error" ? " is-warning" : "")} role="status">
          <div className="chat-notice-title">{item.title}</div>
          {item.description && <div className="chat-notice-detail">{item.description}</div>}
        </div>
      );
    case "goal":
      return <GoalMarker item={item} />;
    case "waitEnd":
      return <WaitMarker item={item} />;
    case "diagnosis":
      return <DiagnosisAttachedCard />;
    case "peer":
      return <PeerMessageCard peer={item.peer} />;
    case "peerOut":
      return <PeerOutStrip out={item.out} />;
    case "ask": {
      if (!item.resolved) return null;
      const text = item.resolved.action === "accept" ? askSummary(item.questions, item.resolved.content) : "";
      return (
        <div className="chat-ask-answer" role="status">
          {text ? t("chat.ask.answered", { answer: text }) : t(item.resolved.action === "decline" ? "chat.ask.skipped" : "chat.ask.cancelled")}
        </div>
      );
    }
    default:
      // Tool calls and permission requests are drawn by the timeline; a kind added later is skipped.
      return null;
  }
});
