import type {
  ChatCommand,
  ChatImageRef,
  ChatEvent,
  ChatModelOption,
  ChatModels,
  ChatPermissionOption,
  ChatPlanEntry,
  ChatStatus,
  ChatThought,
  ChatThoughtOption,
  ChatToolCall,
  ChatUpdate,
} from "./chatTypes";
import { parseAskQuestions, type AskQuestion } from "./askQuestions";
import { closeCodexSubagents, isCodexSubagentLaunch, updateCodexSubagents } from "./codexSubagents";
import { PEER_FRAME_PREFIX, PEER_IN_METHOD, PEER_OUT_METHOD, parsePeerFrame, parsePeerIn, parsePeerOut, peerFromUserEvent, type PeerIn, type PeerOut } from "./peerMessage";
import { applyBrowserConsent, BROWSER_CONSENT_METHOD, type BrowserConsentInfo } from "../browser/consentRemote";

/** How a delegated task stands (the backend's `_flowcode/delegate` status). */
export type DelegateStatus = "running" | "waiting_for_user" | "done" | "failed" | "cancelled";

/** A task this chat's agent handed to another agent (the `_flowcode/delegate` event; the latest one per task wins). */
export interface DelegateInfo {
  taskId: string;
  /** The child's own chat: opened in a tab, and where its permissions and questions are answered. */
  childChatId: string;
  /** The child's agent session id, once it has one: the history finds the conversation again with it. */
  childSessionId?: string;
  /** The delegate's agent CLI id (`codex`, `gemini`, ...). */
  agent: string;
  title: string;
  prompt: string;
  status: DelegateStatus;
  /** Event time of the start, ms. */
  startedAt: number;
  endedAt?: number;
  steps: number;
  result?: string;
  error?: string;
  /** The child's latest tool call title, or "thinking". */
  lastActivity?: string;
}

/** A permission or question a delegate asked, waiting for the user (`_flowcode/delegate_request`). */
export interface DelegateRequest {
  taskId: string;
  childChatId: string;
  agent: string;
  title: string;
  kind: "permission" | "ask";
  requestId: string;
  /** `permission`: what the child wants to do, and the choices. */
  toolCall?: ChatToolCall;
  options?: ChatPermissionOption[];
  /** `ask`: the question(s), as the composer shows them. */
  message?: string;
  questions?: AskQuestion[];
}

/** What a delegated child chat was asked and by whom (its `_flowcode/task` event). */
export interface ChatTaskInfo {
  taskId: string;
  parentChatId: string;
  /** The orchestrator's agent CLI id. */
  parentAgent: string;
  parentTitle: string | null;
  prompt: string;
  /** What the orchestrator is: a terminal tab's agent (the pty id is `parentChatId`) or a chat. */
  parentKind?: "terminal" | "chat";
}

/** One thing in the conversation, in the order it happened. */
export type ChatItem =
  /** `local`: sent from this app (a `user` event), as opposed to history the agent replayed. */
  | { type: "user"; id: string; text: string; local?: boolean; /** Shown before the remote confirmed it (see remoteHosts/optimisticEcho). */ pending?: boolean;attachments?: string[]; images?: ChatImageRef[] }
  /** `parentToolUseId`: the text is a subagent's (the Agent/Task call it runs under), not the main agent's. */
  | { type: "agent"; id: string; text: string; images?: ChatImageRef[]; parentToolUseId?: string }
  | { type: "thought"; id: string; text: string; parentToolUseId?: string }
  | { type: "tool"; id: string; call: ChatToolCall }
  | {
      type: "permission";
      id: string;
      requestId: string;
      toolCall: ChatToolCall;
      options: ChatPermissionOption[];
      /** Unset while it waits for an answer; the chosen option id after it, null if cancelled. */
      resolved?: string | null;
    }
  /** The agent's questions (AskUserQuestion), answered in the composer. */
  | {
      type: "ask";
      id: string;
      requestId: string;
      message: string;
      questions: AskQuestion[];
      /** Unset while it waits for an answer; how it ended after it (`cancel`: nobody could answer). */
      resolved?: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
    }
  /** `local`: raised here (a send or an answer the backend refused), not an event of the agent's stream. */
  | { type: "error"; id: string; message: string; local?: boolean; limit?: boolean }
  /** A delegated task, anchored where its first event arrived (right after the tool call that started it). */
  | { type: "delegate"; id: string; delegate: DelegateInfo }
  /** A turn that ended for another reason than finishing or being cancelled (ACP `stopReason`: `max_tokens`, `max_turn_requests`, `refusal`, ...). */
  | { type: "stop"; id: string; reason: string }
  /** The agent compacted its context (ACP `compaction_update`): a divider at that point, everything above it is now only a summary for the agent. `status`: `in_progress`, `completed`, `failed` or `cancelled`; `manual`: the user asked for it (`/compact`), as opposed to the agent's own. */
  | { type: "compaction"; id: string; compactionId: string; status: string; summary: string; error?: string; at: number; manual: boolean }
  /** A notice of the agent itself, not of the conversation (ACP `notice`: a deprecated config key, a hook that blocked the turn, a model reroute...). `severity`: `info`, `warning`... */
  | { type: "notice"; id: string; severity: string; title: string; description?: string }
  /** The goal (`/goal`) ended at this point: reached, or given up as impossible (Claude). A marker in the conversation; the composer's chip says the rest. */
  | { type: "goal"; id: string; status: "complete" | "failed"; objective: string; at: number; durationMs?: number; iterations?: number; reason?: string }
  /** A CI run the chat waited on ended at this point (`_flowcode/waits`); a command's result is already on its tool row. */
  | { type: "waitEnd"; id: string; state: "ok" | "failed"; title: string; url: string | null; durationMs: number; at: number }
  /** The agent of a crash's diagnosis chat attached its diagnosis to the crash report (`_flowcode/crashdiagnosis`). */
  | { type: "diagnosis"; id: string }
  /** A message another tab's agent sent this chat (`_flowcode/peer_in`, then the `user` event that delivered it). `raw`: rebuilt from a replayed framed prompt, whose chunks may still come. */
  | { type: "peer"; id: string; peer: PeerIn; raw?: string }
  /** A message this chat's agent sent another tab (`_flowcode/peer_out`), anchored where it first arrived. */
  | { type: "peerOut"; id: string; out: PeerOut };

/** Where a goal stands (the backend's `_flowcode/goal`): `limited` = paused by a usage or budget limit, `blocked` = the agent says it can't go on (Codex), `failed` = judged impossible (Claude). */
export type GoalStatus = "active" | "paused" | "limited" | "blocked" | "complete" | "failed";

/** The chat's goal, as the backend last read it from the agent's own files. */
export interface ChatGoal {
  objective: string;
  status: GoalStatus;
  /** When it was set, ms; null when unknown. */
  setAt: number | null;
  /** Evaluations that found it not met yet (Claude). */
  iterations: number | null;
  /** Time spent on it (Codex) or until it was reached (Claude), ms. */
  durationMs: number | null;
  tokens: number | null;
  /** The agent's latest word on it: why it isn't met yet, or why it ended. */
  reason: string | null;
}

/** What the goal controls do: `pause`/`resume` (Codex only), `clear` stops it. */
export type GoalAction = "pause" | "resume" | "clear";

/** A goal that will not move again by itself. */
export const goalEnded = (g: Pick<ChatGoal, "status">): boolean => g.status === "complete" || g.status === "failed";

export interface ChatModelState {
  items: ChatItem[];
  plan: ChatPlanEntry[] | null;
  commands: ChatCommand[];
  currentModeId: string | null;
  /** The model the agent last said it uses (a `_flowcode/model` event or a `config_option_update`); null until then. */
  currentModelId: string | null;
  /** The models the agent offers, as its events last said (a `_flowcode/model` event, or a `config_option_update` with a model option): null when it offers none, undefined until an event says (the ones announced at the start hold). */
  models?: ChatModels | null;
  /** The thinking levels the agent offers, as its `_flowcode/thought` events last said: null when it offers none, undefined until an event says (the one announced at the start holds). */
  thought?: ChatThought | null;
  status: ChatStatus;
  /** Highest event `seq` applied - replayed and live events never apply twice. */
  lastSeq: number;
  /** A turn is running (from the user's message to `turnEnd`). */
  turnActive: boolean;
  /** What the agent last said about itself (e.g. it is retrying a rate limit); cleared by the next real progress. */
  notice: { kind: "retrying"; category: string; detail: string } | null;
  /** The running turn: when it started (event time, ms) and how much text the agent streamed in it, for the "thinking" line. Null between turns. */
  turn: { startedAt: number; outChars: number } | null;
  /** Native ACP subagents announced (`subagent_update`) whose launch id (the `session_message` that follows) isn't known yet, by child session id. */
  nativeSubagents?: Record<string, { title?: string; description?: string }>;
  /** Delegates' permission requests and questions still open, oldest first: the composer asks them in turn. */
  delegateRequests: DelegateRequest[];
  /** Set on a delegated child chat: the task it runs and who asked. */
  task: ChatTaskInfo | null;
  /** The goal (`/goal`), as the last `_flowcode/goal` said; null without one. */
  goal: ChatGoal | null;
  /** The controls the agent takes for it (empty: none, or an agent without goals). */
  goalActions: GoalAction[];
  /** The message armed to go out by itself when the usage limit resets (`_flowcode/resume`, state `armed`); null when none. */
  resume: { at: number; text: string; limitId: string } | null;
  /** The limit the last resume event was about, whatever its state: a limit already handled isn't armed again after a cancel. */
  resumeLimitId: string | null;
  /** The agent's background commands as ACP v2 reports them (the last `_flowcode/background`); null until one came (v1 chats never get one). */
  background: BackgroundEntry[] | null;
  /** What the chat waits on (commands, CI runs), as the last `_flowcode/waits` listed it; ended ones stay in it. */
  waits: Wait[];
  /** Consent cards of the agent's browser use waiting on the host (`_flowcode/browser_consent`); a viewer on another device shows them (drop the expired with `liveConsents`). */
  browserConsents?: BrowserConsentInfo[];
  /** The backend put the idle agent to sleep (`hibernated`) or is bringing it back (`waking`); absent while it is up (`_flowcode/hibernation`). */
  hibernation?: "hibernated" | "waking";
}

/** One background command of the agent, exactly as the backend read it (ACP v2). */
export interface BackgroundEntry {
  /** The tool call that shows it. */
  toolCallId: string;
  terminalId: string | null;
  running: boolean;
  exitCode: number | null;
  /** The agent offered to stop it (`chat_cancel_background`). */
  cancellable: boolean;
}

/** The backend's event with the agent's background commands (params: `{ terminals: BackgroundEntry[] }`, the whole list each time). */
export const BACKGROUND_EXT_METHOD = "_flowcode/background";

/** The `_flowcode/background` list, checked; null when it is not one. */
export function parseBackground(params: unknown): BackgroundEntry[] | null {
  const list = (params as { terminals?: unknown } | null)?.terminals;
  if (!Array.isArray(list)) return null;
  const entries: BackgroundEntry[] = [];
  for (const raw of list) {
    const r = record(raw);
    if (typeof r.toolCallId !== "string" || r.toolCallId === "") continue;
    entries.push({
      toolCallId: r.toolCallId,
      terminalId: typeof r.terminalId === "string" ? r.terminalId : null,
      running: r.running === true,
      exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
      cancellable: r.cancellable === true,
    });
  }
  return entries;
}

export function initialChat(): ChatModelState {
  return { items: [], plan: null, commands: [], currentModeId: null, currentModelId: null, status: "starting", lastSeq: -1, turnActive: false, notice: null, turn: null, delegateRequests: [], task: null, goal: null, goalActions: [], resume: null, resumeLimitId: null, background: null, waits: [] };
}

/** How one job of a CI wait stands. */
export type WaitJobState = "queued" | "running" | "ok" | "failed" | "skipped";

export interface WaitJob {
  name: string;
  state: WaitJobState;
  startedAt: number | null;
  endedAt: number | null;
  stepsDone: number;
  stepsTotal: number;
  /** How long it usually takes, ms; null when unknown. */
  expectedMs: number | null;
}

/** Something the chat waits on, exactly as the backend says it (times in ms; the views compute progress and ETA). */
export interface Wait {
  /** `cmd:<toolCallId>` or `ci:<runId>`. */
  id: string;
  kind: "command" | "ci";
  /** The call that shows the command, or that led to the run. */
  toolCallId: string | null;
  /** The command, or `<workflow> · <branch>`. */
  title: string;
  state: "running" | "ok" | "failed" | "cancelled";
  startedAt: number;
  endedAt: number | null;
  /** p25, median and p75 of the past successful runs, and how many; null with too few. */
  estimate: { low: number; mid: number; high: number; runs: number } | null;
  /** CI only. */
  jobs: WaitJob[] | null;
  /** CI only. */
  url: string | null;
}

/** The backend's event with what the chat waits on (params: `{ waits: Wait[] }`, the whole list each time). */
export const WAITS_EXT_METHOD = "_flowcode/waits";

const WAIT_STATES: readonly string[] = ["running", "ok", "failed", "cancelled"];
const JOB_STATES: readonly string[] = ["queued", "running", "ok", "failed", "skipped"];

function parseWaitEstimate(raw: unknown): Wait["estimate"] {
  const e = record(raw);
  const low = numOrNull(e.low);
  const mid = numOrNull(e.mid);
  const high = numOrNull(e.high);
  return low === null || mid === null || high === null || mid <= 0 ? null : { low, mid, high, runs: numOrNull(e.runs) ?? 0 };
}

function parseWaitJob(raw: unknown): WaitJob | null {
  const j = record(raw);
  if (typeof j.name !== "string" || !JOB_STATES.includes(j.state as string)) return null;
  return {
    name: j.name,
    state: j.state as WaitJobState,
    startedAt: numOrNull(j.startedAt),
    endedAt: numOrNull(j.endedAt),
    stepsDone: numOrNull(j.stepsDone) ?? 0,
    stepsTotal: numOrNull(j.stepsTotal) ?? 0,
    expectedMs: numOrNull(j.expectedMs),
  };
}

/** The `_flowcode/waits` list, checked; null when it is not one. */
export function parseWaits(params: unknown): Wait[] | null {
  const list = (params as { waits?: unknown } | null)?.waits;
  if (!Array.isArray(list)) return null;
  const waits: Wait[] = [];
  for (const raw of list) {
    const w = record(raw);
    const startedAt = numOrNull(w.startedAt);
    if (typeof w.id !== "string" || w.id === "" || (w.kind !== "command" && w.kind !== "ci") || typeof w.title !== "string" || !WAIT_STATES.includes(w.state as string) || startedAt === null) continue;
    waits.push({
      id: w.id,
      kind: w.kind,
      toolCallId: str(w.toolCallId),
      title: w.title,
      state: w.state as Wait["state"],
      startedAt,
      endedAt: numOrNull(w.endedAt),
      estimate: parseWaitEstimate(w.estimate),
      jobs: Array.isArray(w.jobs) ? w.jobs.flatMap((j) => parseWaitJob(j) ?? []) : null,
      url: str(w.url),
    });
  }
  return waits;
}

/** Takes the waits the backend lists; a CI run that was running and now has an outcome leaves a line in the conversation. */
function applyWaits(state: ChatModelState, params: unknown, seq: number, at: number): ChatModelState {
  const waits = parseWaits(params);
  if (!waits) return state;
  const running = new Set(state.waits.filter((w) => w.kind === "ci" && w.state === "running").map((w) => w.id));
  const ended: ChatItem[] = waits.flatMap((w) =>
    running.has(w.id) && (w.state === "ok" || w.state === "failed")
      ? [{ type: "waitEnd" as const, id: `wait-${w.id}-${seq}`, state: w.state, title: w.title, url: w.url, durationMs: Math.max(0, (w.endedAt ?? at) - w.startedAt), at }]
      : [],
  );
  return ended.length > 0 ? { ...state, waits, items: [...state.items, ...ended] } : { ...state, waits };
}

/** The backend's event saying `/clear` replaced the session on the same agent process: the conversation starts over (params: `{}`). */
export const CLEARED_EXT_METHOD = "_flowcode/cleared";

/** The backend's event about the scheduled resume (params: `{ state: "armed" | "cancelled" | "sent", at, text, limitId }`). */
export const RESUME_EXT_METHOD = "_flowcode/resume";

/** The backend's event saying the chat's goal changed (params: `{ goal: ChatGoal | null, actions: GoalAction[] }`). */
export const GOAL_EXT_METHOD = "_flowcode/goal";

const GOAL_STATUSES: readonly string[] = ["active", "paused", "limited", "blocked", "complete", "failed"];
const GOAL_ACTIONS: readonly string[] = ["pause", "resume", "clear"];

const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The `_flowcode/goal` goal, checked; null when there is none (or it is malformed). */
function parseGoal(raw: unknown): ChatGoal | null {
  const p = record(raw);
  const objective = str(p.objective);
  if (!objective || !GOAL_STATUSES.includes(p.status as string)) return null;
  return {
    objective,
    status: p.status as GoalStatus,
    setAt: numOrNull(p.setAt),
    iterations: numOrNull(p.iterations),
    durationMs: numOrNull(p.durationMs),
    tokens: numOrNull(p.tokens),
    reason: str(p.reason),
  };
}

/** Takes the goal the backend reports; a goal that just ended leaves a marker in the conversation, at this point. */
function applyGoal(state: ChatModelState, params: unknown, seq: number, at: number): ChatModelState {
  const p = record(params);
  const goal = parseGoal(p.goal);
  const goalActions = Array.isArray(p.actions) ? (p.actions.filter((a) => GOAL_ACTIONS.includes(a as string)) as GoalAction[]) : state.goalActions;
  const prev = state.goal;
  const justEnded = goal && goalEnded(goal) && !(prev && goalEnded(prev) && prev.objective === goal.objective && prev.status === goal.status);
  if (!justEnded) return { ...state, goal, goalActions };
  const marker: ChatItem = {
    type: "goal",
    id: `goal-${seq}`,
    status: goal.status as "complete" | "failed",
    objective: goal.objective,
    at,
    ...(goal.durationMs !== null ? { durationMs: goal.durationMs } : {}),
    ...(goal.iterations !== null ? { iterations: goal.iterations } : {}),
    ...(goal.reason ? { reason: goal.reason } : {}),
  };
  return { ...state, goal, goalActions, items: [...state.items, marker] };
}

/** The backend's event saying the chat's model changed (params: the normalized `ChatModels`). */
export const MODEL_EXT_METHOD = "_flowcode/model";

/** The backend's event saying the chat's thinking levels (or the current one) changed (params: the normalized `ChatThought`). */
export const THOUGHT_EXT_METHOD = "_flowcode/thought";

/** The backend's events about delegated tasks: on the orchestrator `delegate`, `delegate_request` and `delegate_request_resolved`, on the child `task`. */
const WARNING_EXT_METHOD = "_flowcode/warning";
const DELEGATE_EXT_METHOD = "_flowcode/delegate";
const DELEGATE_REQUEST_EXT_METHOD = "_flowcode/delegate_request";
const DELEGATE_RESOLVED_EXT_METHOD = "_flowcode/delegate_request_resolved";
const TASK_EXT_METHOD = "_flowcode/task";
const DIAGNOSIS_EXT_METHOD = "_flowcode/crashdiagnosis";

const DELEGATE_STATUSES: readonly string[] = ["running", "waiting_for_user", "done", "failed", "cancelled"];

/** A delegate is over: it will not change again. */
export const delegateFinished = (d: Pick<DelegateInfo, "status">): boolean => d.status === "done" || d.status === "failed" || d.status === "cancelled";

/** A JSON-RPC request id as the backend sends it: a string or a number, handed back as it came. */
export const requestIdOf = (v: unknown): string | null => (typeof v === "string" && v !== "") || typeof v === "number" ? (v as string) : null;

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});

/** The `_flowcode/delegate` params, checked; null when they are not a delegate. */
export function parseDelegate(raw: unknown): DelegateInfo | null {
  const p = record(raw);
  const taskId = str(p.taskId);
  const childChatId = str(p.childChatId);
  if (!taskId || !childChatId) return null;
  const status = DELEGATE_STATUSES.includes(p.status as string) ? (p.status as DelegateStatus) : "running";
  return {
    taskId,
    childChatId,
    agent: str(p.agent) ?? "",
    title: str(p.title) ?? "",
    prompt: typeof p.prompt === "string" ? p.prompt : "",
    status,
    startedAt: typeof p.startedAt === "number" ? p.startedAt : 0,
    steps: typeof p.steps === "number" ? p.steps : 0,
    ...(str(p.childSessionId) ? { childSessionId: str(p.childSessionId)! } : {}),
    ...(typeof p.endedAt === "number" ? { endedAt: p.endedAt } : {}),
    ...(str(p.result) ? { result: str(p.result)! } : {}),
    ...(str(p.error) ? { error: str(p.error)! } : {}),
    ...(str(p.lastActivity) ? { lastActivity: str(p.lastActivity)! } : {}),
  };
}

/** Request ids are the children's own JSON-RPC ids: only unique within one child chat. */
export const delegateRequestKey = (childChatId: string, requestId: string) => JSON.stringify([childChatId, requestId]);

/** The `_flowcode/delegate_request` params, checked. */
export function parseDelegateRequest(raw: unknown): DelegateRequest | null {
  const p = record(raw);
  const taskId = str(p.taskId);
  const childChatId = str(p.childChatId);
  const requestId = requestIdOf(p.requestId);
  if (!taskId || !childChatId || requestId === null) return null;
  const base = { taskId, childChatId, requestId, agent: str(p.agent) ?? "", title: str(p.title) ?? "" };
  if (p.kind === "permission") {
    const options = Array.isArray(p.options) ? (p.options as ChatPermissionOption[]) : [];
    return { ...base, kind: "permission", toolCall: record(p.toolCall) as unknown as ChatToolCall, options };
  }
  if (p.kind === "ask") {
    const message = typeof p.message === "string" ? p.message : "";
    return { ...base, kind: "ask", message, questions: parseAskQuestions(p.schema, message) };
  }
  return null;
}

/** The `_flowcode/task` params, checked. */
function parseTask(raw: unknown): ChatTaskInfo | null {
  const p = record(raw);
  const taskId = str(p.taskId);
  const parentChatId = str(p.parentChatId);
  if (!taskId || !parentChatId) return null;
  return { taskId, parentChatId, parentAgent: str(p.parentAgent) ?? "", parentTitle: str(p.parentTitle), prompt: typeof p.prompt === "string" ? p.prompt : "", ...(p.parentKind === "terminal" || p.parentKind === "chat" ? { parentKind: p.parentKind } : {}) };
}

/** Keeps a message's latest state: patched in place when its card exists, appended otherwise; a message the sender's `wait_for_reply` took shows no card. */
function upsertPeerIn(state: ChatModelState, peer: PeerIn): ChatModelState {
  const id = `peer-${peer.msgId}`;
  const known = state.items.some((i) => i.id === id);
  if (peer.hidden) return known ? withItems(state, state.items.filter((i) => i.id !== id)) : state;
  const item: ChatItem = { type: "peer", id, peer };
  return withItems(state, known ? state.items.map((i) => (i.id === id ? item : i)) : [...state.items, item]);
}

/** As `upsertDelegate`, for the messages this chat's agent sent. */
function upsertPeerOut(state: ChatModelState, out: PeerOut): ChatModelState {
  const id = `peerout-${out.msgId}`;
  const known = state.items.some((i) => i.id === id);
  const item: ChatItem = { type: "peerOut", id, out };
  return withItems(state, known ? state.items.map((i) => (i.id === id ? item : i)) : [...state.items, item]);
}

/** Every delegate of the conversation, in the order they started. */
export function delegatesOf(items: ChatItem[]): DelegateInfo[] {
  return items.flatMap((i) => (i.type === "delegate" ? [i.delegate] : []));
}

/** Keeps the latest state per task: patched in place when the task is known (so its card stays where it first appeared), appended otherwise. A finished task's open requests are dropped (nobody can answer them any more). */
function upsertDelegate(state: ChatModelState, delegate: DelegateInfo): ChatModelState {
  const id = `delegate-${delegate.taskId}`;
  // A status snapshot taken before cancellation can be emitted after it by another reader thread.
  const previous = state.items.find((i) => i.id === id);
  if (previous?.type === "delegate" && delegateFinished(previous.delegate)) return state;
  const known = state.items.some((i) => i.id === id);
  const item = { type: "delegate" as const, id, delegate };
  const items = known ? state.items.map((i) => (i.id === id ? item : i)) : [...state.items, item];
  const delegateRequests = delegateFinished(delegate) ? state.delegateRequests.filter((r) => r.taskId !== delegate.taskId) : state.delegateRequests;
  return { ...state, items, delegateRequests };
}

/** The current value of the model option among ACP session config options (category `model`, else id `model`); null without one. */
export function configModelValue(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  const options = configOptions.filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null);
  const option = options.find((o) => o.category === "model") ?? options.find((o) => o.id === "model");
  return option && typeof option.currentValue === "string" && option.currentValue !== "" ? option.currentValue : null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The backend's normalized models (`{ currentModelId, availableModels }`, the `_flowcode/model` params and `ChatInfo.models`), checked; null when there are none (`availableModels: []` = the agent offers no choice any more). */
export function normalizeModels(raw: unknown): ChatModels | null {
  const m = raw as Partial<ChatModels> | null | undefined;
  if (!m || typeof m !== "object" || !Array.isArray(m.availableModels)) return null;
  const availableModels = m.availableModels.filter(
    (x): x is ChatModelOption => !!x && typeof x.modelId === "string" && x.modelId !== "" && typeof x.name === "string",
  );
  if (availableModels.length === 0) return null;
  return withoutDefaultRow({ currentModelId: str(m.currentModelId) ?? availableModels[0].modelId, availableModels });
}

/** Claude lists "Default" beside the model it stands for, naming that model in its description: the real one takes the row's place. Kept when no single model matches. The backend does the same (`without_default_row`); here for raw agent updates and older hosts. */
function withoutDefaultRow(models: ChatModels): ChatModels {
  const named = models.availableModels.find((m) => m.modelId === "default")?.description;
  const same = named ? models.availableModels.filter((m) => m.modelId !== "default" && (m.name === named || m.modelId === named)) : [];
  if (same.length !== 1) return models;
  return { currentModelId: models.currentModelId === "default" ? same[0].modelId : models.currentModelId, availableModels: models.availableModels.filter((m) => m.modelId !== "default") };
}

/** What a new chat of an agent starts with, among what the chat offers; null: unknown. */
export interface ChatDefaults {
  model: string | null;
  mode: string | null;
}

/** The backend's `{ model, mode }`, checked; null from a host that doesn't say. */
export function normalizeDefaults(raw: unknown): ChatDefaults | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  return { model: str(d.model), mode: str(d.mode) };
}

/** The backend's normalized thinking levels (`{ currentId, available }`, the `_flowcode/thought` params and `ChatInfo.thought`), checked; null when there are none (`available: []` = the agent offers no level any more). */
export function normalizeThought(raw: unknown): ChatThought | null {
  const m = raw as Partial<ChatThought> | null | undefined;
  if (!m || typeof m !== "object" || !Array.isArray(m.available)) return null;
  const available = m.available.filter((x): x is ChatThoughtOption => !!x && typeof x.id === "string" && x.id !== "" && typeof x.name === "string");
  if (available.length === 0) return null;
  return { currentId: str(m.currentId) ?? available[0].id, available };
}

/** The announced thinking levels, or null when there is no choice to make (fewer than two levels). */
export function liveThought(thought: ChatThought | null | undefined): ChatThought | null {
  return thought && thought.available.length >= 2 ? thought : null;
}

/** The models of ACP session config options, like the backend reads them: the `select` option of category `model` (else id `model`), its choices flat or grouped (the group's name as caption). Null without one. */
export function configModels(configOptions: unknown): ChatModels | null {
  if (!Array.isArray(configOptions)) return null;
  const options = configOptions.filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null);
  const option = options.find((o) => o.category === "model") ?? options.find((o) => o.id === "model");
  if (!option || (typeof option.type === "string" && option.type !== "select")) return null;
  const currentModelId = str(option.currentValue);
  if (!currentModelId || !Array.isArray(option.options)) return null;
  const choice = (v: unknown, group: string | null): ChatModelOption[] => {
    const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
    const modelId = str(o.value);
    if (!modelId) return [];
    const description = str(o.description);
    return [{ modelId, name: str(o.name) ?? modelId, ...(description ? { description } : {}), ...(group ? { group } : {}) }];
  };
  const availableModels = (option.options as unknown[]).flatMap((entry) => {
    const e = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    return Array.isArray(e.options) ? e.options.flatMap((v) => choice(v, str(e.name) ?? str(e.group))) : choice(entry, null);
  });
  return availableModels.length > 0 ? withoutDefaultRow({ currentModelId, availableModels }) : null;
}

/** The announced models with the live current one (from events) over the announced one; null when there is no choice to make (fewer than two models). */
export function liveModels(models: ChatModels | null | undefined, currentModelId: string | null): ChatModels | null {
  if (!models || models.availableModels.length < 2) return null;
  return currentModelId && currentModelId !== models.currentModelId ? { ...models, currentModelId } : models;
}

/** Updates that show the agent is making progress again, so a notice is stale. */
const PROGRESS_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "compaction_update", "compaction_summary_chunk"]);

function statusOf(items: ChatItem[], turnActive: boolean, current: ChatStatus): ChatStatus {
  if (current === "exited" || current === "starting") return current;
  if (items.some((i) => (i.type === "permission" || i.type === "ask") && i.resolved === undefined)) return "waiting";
  return turnActive ? "busy" : "idle";
}

function withItems(state: ChatModelState, items: ChatItem[], turnActive = state.turnActive): ChatModelState {
  return { ...state, items, turnActive, status: statusOf(items, turnActive, state.status) };
}

/** The agent is up: leaves "starting", and treats a turn that was only the
 * replay of a resumed session's history as over. */
export function settleChat(state: ChatModelState): ChatModelState {
  if (state.status === "exited") return state;
  return { ...state, items: closeWokenSteps(state.items), turnActive: false, turn: null, status: statusOf(state.items, false, "idle") };
}

/** An attached chat is up: leaves "starting" like `settleChat`, but keeps the turn it is in (it runs on, owned by someone else). */
export function settleAttached(state: ChatModelState): ChatModelState {
  if (state.status === "exited") return state;
  return { ...state, status: statusOf(state.items, state.turnActive, "idle") };
}

/** The tool calls still open under a subagent whose launch already finished (it was woken by a message and its turn is over): marked completed, so it does not stay "running". */
function closeWokenSteps(items: ChatItem[]): ChatItem[] {
  const done = new Set<string>();
  for (const i of items) if (i.type === "tool" && (i.call.status === "completed" || i.call.status === "failed")) done.add(i.id);
  let changed = false;
  const next = items.map((i) => {
    const parent = i.type === "tool" ? i.call.parentToolUseId : undefined;
    if (i.type !== "tool" || !parent || !done.has(parent) || i.call.status === "completed" || i.call.status === "failed") return i;
    changed = true;
    return { ...i, call: { ...i.call, status: "completed" as const } };
  });
  return changed ? next : items;
}

/** Appends `text` to the last item when it has `type`, else starts a new one. */
function appendText(state: ChatModelState, type: "user" | "agent" | "thought", text: string, seq: number, parent?: string): ChatModelState {
  // The last item of the same stream (the main agent's, or one subagent's): other streams' items in between don't break a run.
  const stream = parent ?? "";
  let at = state.items.length - 1;
  while (at >= 0 && streamOf(state.items[at]) !== stream) at--;
  const last = at >= 0 ? state.items[at] : undefined;
  // Some agents (Vibe) echo the prompt back as user chunks: already shown.
  if (type === "user" && last?.type === "user" && last.local) return state;
  if (type === "user") {
    // A message from another tab, delivered live: its echo is already the card.
    if (last?.type === "peer" && last.raw === undefined) return state;
    // A replayed history gives back the framed prompt: the card again, not raw XML (its chunks keep coming).
    if (last?.type === "peer" && last.raw !== undefined) {
      const raw = last.raw + text;
      const peer = parsePeerFrame(raw);
      return withItems(state, state.items.map((item, i) => (i === at ? { ...last, raw, ...(peer ? { peer: { ...peer, msgId: last.peer.msgId } } : {}) } : item)));
    }
    if (text.trimStart().startsWith(PEER_FRAME_PREFIX)) {
      const peer = parsePeerFrame(text);
      if (peer) return withItems(state, [...state.items, { type: "peer", id: `peer-replay-${seq}`, peer, raw: text }]);
    }
  }
  const items =
    last && last.type === type && !(last.type === "agent" && last.images)
      ? state.items.map((item, i) => (i === at ? { ...last, text: last.text + text } : item))
      : [...state.items, { type, id: `${type}-${seq}`, text, ...(parent && type !== "user" ? { parentToolUseId: parent } : {}) } as ChatItem];
  // Only a `user` event (a prompt sent from here) starts a turn: replayed
  // history streams the same chunks with no turn running, and treating them as
  // one left a resumed chat "busy" until a turnEnd that never comes.
  return withItems(state, items);
}

/** Whose item it is: a subagent's launch id, "" for the main conversation. */
export function streamOf(item: ChatItem): string {
  if (item.type === "tool") return item.call.parentToolUseId ?? "";
  if (item.type === "agent" || item.type === "thought") return item.parentToolUseId ?? "";
  // A CI outcome can land while the agent is writing: its own stream, so the text isn't cut in two.
  if (item.type === "waitEnd") return "\0wait";
  return "";
}

/** The ref of an ACP image block: stored by the desktop (`flowcodeImageId`), inline base64 (`data`) or a `uri` (web, data: or file://); null for anything else. */
export function imageRef(block: unknown): ChatImageRef | null {
  if (typeof block !== "object" || block === null) return null;
  const b = block as Record<string, unknown>;
  if (b.type !== "image") return null;
  const mimeType = str(b.mimeType) ?? undefined;
  const mime = mimeType ? { mimeType } : {};
  const id = str(b.flowcodeImageId);
  if (id) return { id, ...mime };
  const data = str(b.data);
  if (data) return { url: `data:${mimeType ?? "image/png"};base64,${data}`, ...mime };
  const uri = str(b.uri);
  if (!uri) return null;
  if (/^(https?:|data:)/i.test(uri)) return { url: uri, ...mime };
  if (/^file:\/\//i.test(uri)) return { path: fileUriPath(uri), ...mime };
  return null;
}

/** The local path of a `file://` uri (`file:///C:/x` is `C:/x`, `file:///home/x` is `/home/x`), percent-decoded. */
export function fileUriPath(uri: string): string {
  let path = uri.replace(/^file:\/\//i, "");
  if (/^\/[a-z]:/i.test(path)) path = path.slice(1);
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The images in a tool call's content (deduplicated). */
export function toolImages(call: ChatToolCall): ChatImageRef[] {
  const out: ChatImageRef[] = [];
  const seen = new Set<string>();
  for (const c of call.content ?? []) {
    const ref = c.type === "content" ? imageRef(c.content) : null;
    const key = ref && (ref.id ?? ref.url ?? ref.path);
    if (ref && key && !seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

/** A replayed user chunk that is a file, not text: an image joins the last user item's images, a file's name its attachments. */
function appendAttachment(state: ChatModelState, update: ChatUpdate, seq: number): ChatModelState {
  const content = update.content as { type?: string; name?: string } | undefined;
  if (content?.type !== "image" && content?.type !== "resource_link") return state;
  const ref = content.type === "image" ? imageRef(content) : null;
  if (content.type === "image" && !ref) return state;
  const name = content.name ? content.name : "image";
  const last = state.items[state.items.length - 1];
  // Vibe echoes the prompt back: already shown.
  if (last?.type === "user" && last.local) return state;
  const add = (item: Extract<ChatItem, { type: "user" }>) => (ref ? { ...item, images: [...(item.images ?? []), ref] } : { ...item, attachments: [...(item.attachments ?? []), name] });
  const items =
    last?.type === "user" ? [...state.items.slice(0, -1), add(last)] : [...state.items, add({ type: "user", id: `user-${seq}`, text: "" })];
  return withItems(state, items);
}

/** An agent image: joins the last item of its stream when that is an agent item, else starts one (so the text after it renders after it). */
function appendAgentImage(state: ChatModelState, ref: ChatImageRef, seq: number, parent?: string): ChatModelState {
  const stream = parent ?? "";
  let at = state.items.length - 1;
  while (at >= 0 && streamOf(state.items[at]) !== stream) at--;
  const last = at >= 0 ? state.items[at] : undefined;
  const items =
    last?.type === "agent"
      ? state.items.map((item, i) => (i === at ? { ...last, images: [...(last.images ?? []), ref] } : item))
      : [...state.items, { type: "agent" as const, id: `agent-${seq}`, text: "", images: [ref], ...(parent ? { parentToolUseId: parent } : {}) }];
  return withItems(state, items);
}

function textOf(update: ChatUpdate): string | null {
  const content = update.content as { type?: string; text?: string } | undefined;
  return content?.type === "text" && typeof content.text === "string" ? content.text : null;
}

/** Whether a tool call launches a Claude or Codex subagent. */
export function isSubagentLaunch(call: ChatToolCall): boolean {
  if (isCodexSubagentLaunch(call)) return true;
  if (call.toolName === "Agent" || call.toolName === "Task") return true;
  const input = call.rawInput as { subagent_type?: unknown } | null | undefined;
  return !!input && typeof input === "object" && typeof input.subagent_type === "string";
}

/** What the adapter's `_meta.claudeCode` says about an update: the SDK tool name and the subagent launch the call belongs to. */
function claudeMeta(update: ChatUpdate): { toolName?: string; parentToolUseId?: string } {
  const code = (update._meta as { claudeCode?: Record<string, unknown> } | undefined)?.claudeCode;
  if (!code || typeof code !== "object") return {};
  return {
    ...(typeof code.toolName === "string" && code.toolName !== "" ? { toolName: code.toolName } : {}),
    ...(typeof code.parentToolUseId === "string" && code.parentToolUseId !== "" ? { parentToolUseId: code.parentToolUseId } : {}),
  };
}

type ToolItem = Extract<ChatItem, { type: "tool" }>;

/** The tool item a `tool_call` / `tool_call_update` makes: a new one, or `prev` patched. */
function mergeTool(prev: ToolItem | undefined, update: ChatUpdate, at: number): ToolItem {
  const patch = { ...(update as unknown as ChatToolCall), ...claudeMeta(update) };
  if (!prev) return { type: "tool", id: patch.toolCallId, call: isSubagentLaunch(patch) || patch.kind === "execute" ? { ...patch, startedAt: at } : patch };
  const merged = { ...prev.call } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && value !== null) merged[key] = value;
  }
  // Some agents (Cline) send the `tool_call` after its updates, starting again from `pending`: never go back.
  if (patch.status === "pending" && (prev.call.status === "in_progress" || prev.call.status === "completed" || prev.call.status === "failed")) {
    merged.status = prev.call.status;
  }
  const call = merged as unknown as ChatToolCall;
  // A promoted Codex activity launch keeps its child thread when a later update resends the bare activity input.
  const prevInput = prev.call.rawInput;
  if (isCodexSubagentLaunch(prev.call) && prevInput && typeof prevInput === "object" && patch.rawInput && typeof patch.rawInput === "object") {
    call.rawInput = { ...(prevInput as Record<string, unknown>), ...(patch.rawInput as Record<string, unknown>) };
  }
  // A command is timed from its first event (the background terminals show how long it runs).
  if (call.kind === "execute" && call.startedAt === undefined) call.startedAt = at;
  // A subagent launch is timed: from its first event to its final status.
  if (isSubagentLaunch(call) && !isCodexSubagentLaunch(call)) {
    if (call.startedAt === undefined) call.startedAt = at;
    if ((call.status === "completed" || call.status === "failed") && call.endedAt === undefined) call.endedAt = at;
  }
  return { ...prev, call };
}

function upsertTool(state: ChatModelState, update: ChatUpdate, at: number): ChatModelState {
  const toolCallId = (update as unknown as ChatToolCall).toolCallId;
  const index = state.items.findIndex((i) => i.type === "tool" && i.id === toolCallId);
  const items = [...state.items];
  const item = mergeTool(index < 0 ? undefined : (items[index] as ToolItem), update, at);
  if (index < 0) items.push(item);
  else items[index] = item;
  // Like text: a tool call alone (replayed history) doesn't start a turn.
  return withItems(state, updateCodexSubagents(items, toolCallId, at));
}

const launchOfChild = (state: ChatModelState, sessionId: string): ToolItem | undefined =>
  state.items.find((i): i is ToolItem => i.type === "tool" && i.call.subagentSessionId === sessionId);

/**
 * Native ACP subagents (RFD #1992; the adapter sends them when the client declares `subagents`): there is no Agent tool call, so the launch
 * item is built from the events. `subagent_update` announces the child session (title, description) and its state; the `session_message`
 * that follows carries the launch id (`messageId`, the one the child's tool calls name as `parentToolUseId`) and the prompt; the child's
 * `<id>:reply` message is its report. `running` / `idle` are the launch's in_progress / completed, so a woken subagent re-opens.
 */
function applyNativeSubagent(state: ChatModelState, update: ChatUpdate, at: number): ChatModelState {
  if (update.sessionUpdate === "subagent_update") {
    const child = str(update.sessionId);
    if (!child) return state;
    const phase = str((update.state as { state?: unknown } | undefined)?.state);
    const launch = launchOfChild(state, child);
    if (!launch) {
      const known = state.nativeSubagents?.[child];
      const title = str(update.title) ?? known?.title ?? undefined;
      const description = str(update.description) ?? known?.description ?? undefined;
      return { ...state, nativeSubagents: { ...state.nativeSubagents, [child]: { title, description } } };
    }
    // v2 (`state_update` mirrored on the parent): `requires_action` is still working, an idle that ended in an error or a refusal failed.
    const stop = str((update.state as { stopReason?: unknown } | undefined)?.stopReason);
    const status = phase === "running" || phase === "requires_action" ? "in_progress"
      : phase === "idle" ? (stop === "error" || stop === "refusal" ? "failed" : "completed")
      : phase ? "failed" : undefined;
    if (!status || launch.call.status === status) return state;
    const call: ChatToolCall = { ...launch.call, status, endedAt: status === "in_progress" ? undefined : launch.call.endedAt ?? at };
    return withItems(state, state.items.map((i) => (i === launch ? { ...launch, call } : i)));
  }
  const to = str(update.recipientSessionId);
  const from = str(update.senderSessionId);
  const id = str(update.messageId);
  const blocks = Array.isArray(update.content) ? (update.content as { type?: string; text?: string }[]) : [];
  const text = blocks.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
  const pending = to ? state.nativeSubagents?.[to] : undefined;
  if (to && id && pending && !launchOfChild(state, to)) {
    const { [to]: _announced, ...rest } = state.nativeSubagents ?? {};
    const launched = upsertTool(
      { ...state, nativeSubagents: rest },
      {
        sessionUpdate: "tool_call", toolCallId: id, kind: "think", status: "in_progress", subagentSessionId: to,
        title: pending.description ?? pending.title ?? "Subagent",
        rawInput: { description: pending.description, subagent_type: pending.title ?? "general-purpose", prompt: text },
        _meta: { claudeCode: { toolName: "Agent" } },
      },
      at,
    );
    return launched;
  }
  const launch = from && id?.endsWith(":reply") ? launchOfChild(state, from) : undefined;
  if (launch && text) {
    const call: ChatToolCall = { ...launch.call, content: [{ type: "content", content: { type: "text", text } }] };
    return withItems(state, state.items.map((i) => (i === launch ? { ...launch, call } : i)));
  }
  return state;
}

/** The agent is gone: a native subagent launch still running has nobody left to say it ended. */
function closeNativeSubagents(items: ChatItem[], at: number): ChatItem[] {
  return items.map((item) => item.type === "tool" && item.call.subagentSessionId && item.call.status === "in_progress"
    ? { ...item, call: { ...item.call, status: "failed" as const, endedAt: at } }
    : item);
}

type CompactionItem = Extract<ChatItem, { type: "compaction" }>;

const COMPACTION_DONE = new Set(["completed", "failed", "cancelled"]);

/** Creates or patches the compaction item of `compactionId`; the others are kept as they are. */
function upsertCompaction(state: ChatModelState, compactionId: string, at: number, patch: (prev: CompactionItem) => CompactionItem): ChatModelState {
  const index = state.items.findIndex((i) => i.type === "compaction" && i.compactionId === compactionId);
  if (index >= 0) {
    const prev = state.items[index] as CompactionItem;
    const next = patch(prev);
    return next === prev ? state : withItems(state, state.items.map((item, i) => (i === index ? next : item)));
  }
  // The adapters don't say who asked: manual when the user's last message was `/compact`.
  const lastUser = [...state.items].reverse().find((i) => i.type === "user");
  const manual = lastUser?.type === "user" && lastUser.text.trim().startsWith("/compact");
  const fresh: CompactionItem = { type: "compaction", id: `compaction:${compactionId}`, compactionId, status: "in_progress", summary: "", at, manual };
  return withItems(state, [...state.items, patch(fresh)]);
}

function applyCompaction(state: ChatModelState, update: ChatUpdate, at: number): ChatModelState {
  const compactionId = str(update.compactionId);
  if (!compactionId) return state;
  if (update.sessionUpdate === "compaction_summary_chunk") {
    const text = textOf(update);
    if (!text) return state;
    return upsertCompaction(state, compactionId, at, (prev) => ({ ...prev, summary: prev.summary + text }));
  }
  const status = str(update.status);
  const blocks = Array.isArray(update.summary) ? (update.summary as { type?: string; text?: string }[]) : [];
  const summary = blocks.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
  const error = str(update.error);
  return upsertCompaction(state, compactionId, at, (prev) => {
    // A late in_progress after the end (or a second end) changes nothing about the status.
    const settled = COMPACTION_DONE.has(prev.status);
    const nextStatus = status && !(settled && !COMPACTION_DONE.has(status)) ? status : prev.status;
    if (nextStatus === prev.status && !summary && !error) return prev;
    return { ...prev, status: nextStatus, ...(summary ? { summary } : {}), ...(error ? { error } : {}) };
  });
}

/** A notice, once per text: Codex repeats its config warnings at every start and resume. */
function applyNotice(state: ChatModelState, update: ChatUpdate, seq: number): ChatModelState {
  const title = (str(update.title) ?? "").trim();
  const description = (str(update.description) ?? "").trim();
  if (!title && !description) return state;
  if (state.items.some((i) => i.type === "notice" && i.title === title && (i.description ?? "") === description)) return state;
  const notice: ChatItem = { type: "notice", id: `notice:${seq}`, severity: str(update.severity) ?? "info", title: title || description, ...(title && description ? { description } : {}) };
  return withItems(state, [...state.items, notice]);
}

function applyUpdate(state: ChatModelState, update: ChatUpdate, seq: number, at: number): ChatModelState {
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const text = textOf(update);
      if (text === null) {
        if (update.sessionUpdate === "user_message_chunk") return appendAttachment(state, update, seq);
        const ref = update.sessionUpdate === "agent_message_chunk" ? imageRef(update.content) : null;
        return ref ? appendAgentImage(state, ref, seq, claudeMeta(update).parentToolUseId) : state;
      }
      const type = update.sessionUpdate === "user_message_chunk" ? "user" : update.sessionUpdate === "agent_message_chunk" ? "agent" : "thought";
      return appendText(state, type, text, seq, type === "user" ? undefined : claudeMeta(update).parentToolUseId);
    }
    case "tool_call":
    case "tool_call_update":
      return upsertTool(state, update, at);
    case "subagent_update":
    case "session_message":
      return applyNativeSubagent(state, update, at);
    case "compaction_update":
    case "compaction_summary_chunk":
      return applyCompaction(state, update, at);
    case "notice":
      return applyNotice(state, update, seq);
    case "plan":
      return { ...state, plan: (update.entries as ChatPlanEntry[]) ?? [] };
    case "available_commands_update":
      return { ...state, commands: (update.availableCommands as ChatCommand[]) ?? [] };
    case "current_mode_update":
      return { ...state, currentModeId: (update.currentModeId as string) ?? state.currentModeId };
    case "config_option_update": {
      // The list too when the option carries it (the backend's `_flowcode/model` that follows says the same).
      const models = configModels(update.configOptions);
      const modelId = models?.currentModelId ?? configModelValue(update.configOptions);
      if (modelId === null || (modelId === state.currentModelId && !models)) return state;
      return { ...state, currentModelId: modelId, ...(models ? { models } : {}) };
    }
    default:
      return state;
  }
}

/** Keeps the turn stats after an update: a turn joined mid-way (a phone opening a busy chat) starts at this event, and streamed text counts toward it. */
function trackTurn(next: ChatModelState, update: ChatUpdate, at: number): ChatModelState {
  let turn = next.turn;
  if (!turn && next.turnActive) turn = { startedAt: at, outChars: 0 };
  if (turn && (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")) {
    turn = { ...turn, outChars: turn.outChars + (textOf(update)?.length ?? 0) };
  }
  return turn === next.turn ? next : { ...next, turn };
}

/** The backend's event about the idle agent's sleep (params: `{ state: "hibernated" | "waking" | "awake" }`); a view that doesn't know it ignores it. */
export const HIBERNATION_EXT_METHOD = "_flowcode/hibernation";

/** The backend saw the agent start a turn by itself (a cross-session message, a finished background task): busy until its `turnEnd`. */
export const AUTONOMOUS_EXT_METHOD = "_flowcode/autonomous";

function reduce(state: ChatModelState, ev: ChatEvent): ChatModelState {
  switch (ev.kind) {
    case "update": {
      const next = applyUpdate(state, ev.update, ev.seq, ev.at);
      return trackTurn(PROGRESS_UPDATES.has(ev.update.sessionUpdate) ? { ...next, notice: null } : next, ev.update, ev.at);
    }
    case "ext": {
      // The agent was given a fresh session: everything before is gone (the models and thinking levels come again as events).
      if (ev.method === CLEARED_EXT_METHOD) return { ...initialChat(), status: "idle" };
      if (ev.method === AUTONOMOUS_EXT_METHOD) {
        if (state.status !== "idle" || state.turnActive) return state;
        const next = withItems(state, state.items, true);
        return next.turn ? next : { ...next, turn: { startedAt: ev.at, outChars: 0 } };
      }
      if (ev.method === HIBERNATION_EXT_METHOD) {
        const sleep = record(ev.params).state;
        if (sleep === "hibernated" || sleep === "waking") return state.hibernation === sleep ? state : { ...state, hibernation: sleep };
        if (sleep === "awake" && state.hibernation) {
          const { hibernation: _asleep, ...awake } = state;
          return awake;
        }
        return state;
      }
      if (ev.method === MODEL_EXT_METHOD) {
        const params = (ev.params ?? {}) as Record<string, unknown>;
        if (!Array.isArray(params.availableModels) && str(params.currentModelId) === null) return state;
        // Normalized by the backend: the whole list, `availableModels: []` when the agent offers none any more.
        const models = Array.isArray(params.availableModels) ? normalizeModels(params) : state.models;
        return { ...state, models, currentModelId: str(params.currentModelId) ?? state.currentModelId };
      }
      if (ev.method === THOUGHT_EXT_METHOD) {
        const params = (ev.params ?? {}) as Record<string, unknown>;
        if (!Array.isArray(params.available)) return state;
        // Normalized by the backend: the whole list, `available: []` when the agent offers none any more.
        return { ...state, thought: normalizeThought(params) };
      }
      if (ev.method === DELEGATE_EXT_METHOD) {
        const delegate = parseDelegate(ev.params);
        return delegate ? upsertDelegate(state, delegate) : state;
      }
      if (ev.method === DELEGATE_REQUEST_EXT_METHOD) {
        const request = parseDelegateRequest(ev.params);
        if (!request || state.delegateRequests.some((r) => r.childChatId === request.childChatId && r.requestId === request.requestId)) return state;
        if (state.items.some((i) => i.type === "delegate" && i.delegate.taskId === request.taskId && delegateFinished(i.delegate))) return state;
        return { ...state, delegateRequests: [...state.delegateRequests, request] };
      }
      if (ev.method === DELEGATE_RESOLVED_EXT_METHOD) {
        const params = record(ev.params);
        const requestId = requestIdOf(params.requestId);
        const childChatId = str(params.childChatId);
        if (requestId === null || !childChatId) return state;
        const same = (r: DelegateRequest) => r.childChatId === childChatId && r.requestId === requestId;
        return state.delegateRequests.some(same) ? { ...state, delegateRequests: state.delegateRequests.filter((r) => !same(r)) } : state;
      }
      if (ev.method === RESUME_EXT_METHOD) {
        const p = record(ev.params);
        if (typeof p.limitId !== "string" || (p.state !== "armed" && p.state !== "cancelled" && p.state !== "sent")) return state;
        if (p.state !== "armed") return { ...state, resume: null, resumeLimitId: p.limitId };
        if (typeof p.at !== "number" || !Number.isFinite(p.at) || typeof p.text !== "string") return state;
        return { ...state, resume: { at: p.at, text: p.text, limitId: p.limitId }, resumeLimitId: p.limitId };
      }
      // The agent sent a message too big to read: it was skipped, so the answer may be incomplete. Said in the conversation.
      if (ev.method === WARNING_EXT_METHOD) return withItems(state, [...state.items, { type: "stop", id: `stop-${ev.seq}`, reason: SKIPPED_MESSAGE_REASON }]);
      if (ev.method === BACKGROUND_EXT_METHOD) {
        const background = parseBackground(ev.params);
        return background ? { ...state, background } : state;
      }
      if (ev.method === WAITS_EXT_METHOD) return applyWaits(state, ev.params, ev.seq, ev.at);
      if (ev.method === GOAL_EXT_METHOD) return applyGoal(state, ev.params, ev.seq, ev.at);
      if (ev.method === DIAGNOSIS_EXT_METHOD) return withItems(state, [...state.items, { type: "diagnosis", id: `diagnosis-${ev.seq}` }]);
      if (ev.method === PEER_IN_METHOD) {
        const peer = parsePeerIn(ev.params);
        if (!peer) return state;
        // Delivered: its `user` event already put the card where the turn starts (an update after it must not bring back a stale one).
        const delivered = state.items.find((i) => i.id === `peer-${peer.msgId}`);
        if (delivered?.type === "peer" && delivered.peer.state === "delivered" && peer.state === "delivered") return upsertPeerIn(state, { ...delivered.peer, ...peer });
        return upsertPeerIn(state, peer);
      }
      if (ev.method === PEER_OUT_METHOD) {
        const out = parsePeerOut(ev.params);
        return out ? upsertPeerOut(state, out) : state;
      }
      if (ev.method === BROWSER_CONSENT_METHOD) {
        const browserConsents = applyBrowserConsent(state.browserConsents ?? [], ev.params);
        return browserConsents === state.browserConsents || (browserConsents.length === 0 && !state.browserConsents) ? state : { ...state, browserConsents };
      }
      if (ev.method === TASK_EXT_METHOD) {
        const task = parseTask(ev.params);
        return task ? { ...state, task } : state;
      }
      // A retry reported after the turn ended (e.g. it was cancelled) is stale.
      if (ev.method !== "_session/retrying" || !state.turnActive) return state;
      const params = (ev.params ?? {}) as Record<string, unknown>;
      return {
        ...state,
        notice: {
          kind: "retrying",
          category: typeof params.category === "string" ? params.category : "",
          detail: typeof params.detail === "string" ? params.detail : "",
        },
      };
    }
    case "user": {
      // Another tab's message, delivered as this prompt: its card (moved here, where the turn starts) instead of a bubble of the user's.
      const peer = ev.peer ? peerFromUserEvent(ev.peer, ev.text, ev.at) : null;
      if (peer) {
        const id = `peer-${peer.msgId}`;
        const items = [...state.items.filter((i) => i.id !== id), { type: "peer" as const, id, peer }];
        return { ...withItems(state, items, true), turn: { startedAt: ev.at, outChars: 0 } };
      }
      const images: ChatImageRef[] = (ev.images ?? []).map((m) => ({ id: m.id, mimeType: m.mimeType, name: m.name }));
      // The event lists every file name, images included: one occurrence per image goes.
      const attachments = [...(ev.attachments ?? [])];
      for (const m of ev.images ?? []) {
        const at = attachments.indexOf(m.name);
        if (at >= 0) attachments.splice(at, 1);
      }
      return {
        ...withItems(state, [...state.items, { type: "user", id: `user-${ev.seq}`, text: ev.text, local: true, ...(attachments.length ? { attachments } : {}), ...(images.length ? { images } : {}) }], true),
        turn: { startedAt: ev.at, outChars: 0 },
      };
    }
    case "permission":
      return withItems(state, [
        ...state.items,
        { type: "permission", id: `perm-${ev.requestId}`, requestId: ev.requestId, toolCall: ev.toolCall, options: ev.options },
      ]);
    case "permissionResolved":
      return withItems(
        state,
        state.items.map((i) => (i.type === "permission" && i.requestId === ev.requestId ? { ...i, resolved: ev.optionId } : i)),
      );
    case "ask":
      return withItems(state, [
        ...state.items,
        { type: "ask", id: `ask-${ev.requestId}`, requestId: ev.requestId, message: ev.message, questions: parseAskQuestions(ev.schema, ev.message) },
      ]);
    case "askResolved":
      return withItems(
        state,
        state.items.map((i) => (i.type === "ask" && i.requestId === ev.requestId ? { ...i, resolved: { action: ev.action, ...(ev.content ? { content: ev.content } : {}) } } : i)),
      );
    case "turnEnd": {
      // Finishing and a cancel the user asked for need no word; anything else (a length or step limit, a refusal) is said.
      const reason = typeof ev.stopReason === "string" ? ev.stopReason : "";
      const closed = closeWokenSteps(reason === "cancelled" ? closeCodexSubagents(state.items, ev.at) : state.items);
      const items = !reason || QUIET_STOPS.has(reason) ? closed : [...closed, { type: "stop" as const, id: `stop-${ev.seq}`, reason }];
      return { ...withItems(state, items, false), notice: null, turn: null };
    }
    case "error": {
      // The same failure already shown from the refused call (the backend reports it both ways, in either order): shown once.
      const last = state.items[state.items.length - 1];
      const dup = last?.type === "error" && last.local && last.message === ev.message;
      return {
        ...withItems(state, dup ? state.items : [...state.items, { type: "error", id: `error-${ev.seq}`, message: ev.message, ...(ev.limit ? { limit: true } : {}) }], false),
        notice: null,
        turn: null,
      };
    }
    case "exit": {
      // Nobody is left to answer an open permission request: it reads as cancelled (the backend says so too, this is in case it didn't).
      // Same for an open question.
      const woken = closeWokenSteps(closeNativeSubagents(closeCodexSubagents(state.items, ev.at), ev.at));
      const items = woken.some((i) => (i.type === "permission" || i.type === "ask") && i.resolved === undefined)
        ? woken.map((i) =>
            i.type === "permission" && i.resolved === undefined
              ? { ...i, resolved: null }
              : i.type === "ask" && i.resolved === undefined
                ? { ...i, resolved: { action: "cancel" as const } }
                : i,
          )
        : woken;
      return { ...state, items, turnActive: false, status: "exited", notice: null, turn: null, delegateRequests: [], resume: null, browserConsents: [] };
    }
    default:
      // A kind added by a newer desktop: an older phone or view plugin must not break on it.
      return state;
  }
}

/** Stop reasons that need no notice: the turn finished, or the user cancelled it. */
const QUIET_STOPS = new Set(["end_turn", "cancelled"]);

/** How a `stop` item reads: one of the ACP stop reasons the UI words, or "other" (shown with the raw reason). */
export type StopKind = "maxTokens" | "maxTurnRequests" | "refusal" | "skipped" | "other";

/** The `stop` reason of the notice the backend's `_flowcode/warning` (an agent message it had to skip) becomes. */
const SKIPPED_MESSAGE_REASON = "message_skipped";

export function stopKind(reason: string): StopKind {
  switch (reason) {
    case "max_tokens":
      return "maxTokens";
    case "max_turn_requests":
      return "maxTurnRequests";
    case "refusal":
      return "refusal";
    case SKIPPED_MESSAGE_REASON:
      return "skipped";
    default:
      return "other";
  }
}

/** Folds one event into the conversation. Pure: the same events in the same
 * order always give the same state, and one already applied (by `seq`) is skipped. */
export function applyEvent(state: ChatModelState, ev: ChatEvent): ChatModelState {
  if (ev.seq <= state.lastSeq) return state;
  return { ...reduce(state, ev), lastSeq: ev.seq };
}

/** Whether a tool call goes through `updateCodexSubagents`' scans (Codex collaboration calls); a plain one never touches another item. */
function codexSensitive(call: ChatToolCall): boolean {
  if (isCodexSubagentLaunch(call)) return true;
  const input = call.rawInput;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const i = input as Record<string, unknown>;
  return i.agentThreadId !== undefined || i.senderThreadId !== undefined || i.agentsStates !== undefined;
}

/**
 * Folds many events into the conversation: exactly `events.reduce(applyEvent, state)`,
 * but the hot kinds (streamed text, plain tool calls and their updates) work on one
 * copy of the items array instead of one per event, with a tool-id index and the last
 * item of each stream at hand. Anything else goes through `applyEvent`, in order.
 */
export function applyEvents(state: ChatModelState, events: readonly ChatEvent[]): ChatModelState {
  let cur = state;
  // The items array this call may mutate (a copy made on first need), and what is pending for `cur` after the fast events folded into it.
  let items: ChatItem[] | null = null;
  let toolIndex: Map<string, number> | null = null;
  let streamLast: Map<string, number> | null = null;
  let seq = cur.lastSeq;
  let turn = cur.turn;
  let dirty = false;

  const sync = () => {
    if (!dirty || !items) return;
    cur = { ...cur, items, status: statusOf(items, cur.turnActive, cur.status), notice: null, turn, lastSeq: seq };
    dirty = false;
  };
  const own = (): ChatItem[] => {
    if (!items) {
      items = cur.items.slice();
      toolIndex = null;
      streamLast = null;
    }
    return items;
  };
  const fast = (ev: Extract<ChatEvent, { kind: "update" }>): boolean => {
    const update = ev.update;
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const text = textOf(update);
      if (text === null) return false;
      const list = own();
      const type = kind === "agent_message_chunk" ? "agent" : "thought";
      const parent = claudeMeta(update).parentToolUseId;
      const stream = parent ?? "";
      if (!streamLast) {
        streamLast = new Map();
        list.forEach((item, i) => streamLast!.set(streamOf(item), i));
      }
      const at = streamLast.get(stream) ?? -1;
      const last = at >= 0 ? list[at] : undefined;
      if (last && last.type === type && !(last.type === "agent" && last.images)) list[at] = { ...last, text: last.text + text };
      else {
        list.push({ type, id: `${type}-${ev.seq}`, text, ...(parent ? { parentToolUseId: parent } : {}) } as ChatItem);
        streamLast.set(stream, list.length - 1);
      }
      if (!turn && cur.turnActive) turn = { startedAt: ev.at, outChars: 0 };
      if (turn) turn = { ...turn, outChars: turn.outChars + text.length };
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const id = (update as { toolCallId?: unknown }).toolCallId;
      if (typeof id !== "string") return false;
      const list = own();
      if (!toolIndex) {
        toolIndex = new Map();
        list.forEach((item, i) => {
          if (item.type === "tool" && !toolIndex!.has(item.id)) toolIndex!.set(item.id, i);
        });
      }
      const index = toolIndex.get(id) ?? -1;
      const prev = index >= 0 ? (list[index] as ToolItem) : undefined;
      const item = mergeTool(prev, update, ev.at);
      if (codexSensitive(item.call)) return false;
      if (prev) {
        list[index] = item;
        if (streamOf(prev) !== streamOf(item)) streamLast = null;
      } else {
        list.push(item);
        toolIndex.set(id, list.length - 1);
        streamLast?.set(streamOf(item), list.length - 1);
      }
      if (!turn && cur.turnActive) turn = { startedAt: ev.at, outChars: 0 };
    } else return false;
    seq = ev.seq;
    dirty = true;
    return true;
  };

  for (const ev of events) {
    if (ev.seq <= seq) continue;
    if (ev.kind === "update" && fast(ev)) continue;
    sync();
    cur = applyEvent(cur, ev);
    // The reducer may have built another array: mine (and its indexes) is only good while it is the one in `cur`.
    if (items !== cur.items) {
      items = null;
      toolIndex = null;
      streamLast = null;
    }
    seq = cur.lastSeq;
    turn = cur.turn;
  }
  sync();
  return cur;
}

/** An error raised here rather than by the agent (a send or answer the backend
 * refused). It is not an event: `lastSeq` is left alone, so the backend's next
 * events are never mistaken for already applied. Shown once if the same error
 * is the last thing in the conversation. */
export function applyLocalError(state: ChatModelState, message: string): ChatModelState {
  const last = state.items[state.items.length - 1];
  if (last?.type === "error" && last.message === message) return state;
  // A client may drop the oldest items (see shared/remoteChatSession.ts), so the count alone could repeat: a running number keeps the id unique.
  return withItems(state, [...state.items, { type: "error", id: `error-local-${++localErrors}`, message, local: true }]);
}
let localErrors = 0;

/** The backend refused a prompt because the agent is still working on a turn: the message wasn't sent and should wait for the next idle. */
export const isAgentBusy = (message: string): boolean => message.startsWith("agent_busy");

/** The backend refused a prompt because the agent process is gone. */
export const isAgentExited = (message: string): boolean => message.startsWith("agent_exited");

/**
 * The events to fold when a chat starts: its replay (`chat_events`) and what
 * the live listener caught meanwhile, in `seq` order and each once. Applying
 * the live ones first would raise `lastSeq` past the replay, which would then
 * be skipped as already applied - the whole resumed history lost. The replay
 * is authoritative up to its last `seq`: the backend's log merges runs of
 * text chunks into one entry carrying the last chunk's `seq`, so a live
 * chunk below it is already inside that entry - only newer live events count.
 */
export function mergeReplay(past: ChatEvent[], live: ChatEvent[]): ChatEvent[] {
  const bySeq = new Map<number, ChatEvent>();
  for (const ev of past) if (!bySeq.has(ev.seq)) bySeq.set(ev.seq, ev);
  const maxPast = past.reduce((max, ev) => Math.max(max, ev.seq), -Infinity);
  for (const ev of live) if (ev.seq > maxPast && !bySeq.has(ev.seq)) bySeq.set(ev.seq, ev);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** "Send now" interrupts the agent when a turn runs, or when the last prompt is still on its way (sent, its turn not started yet): otherwise the forced one would be refused as busy behind it. */
export const forceCancels = (status: ChatStatus, promptInFlight: boolean): boolean => status === "busy" || status === "waiting" || promptInFlight;

export interface DiffRow {
  type: "ctx" | "add" | "del";
  text: string;
}

const DIFF_MAX_LINES = 400;
const DIFF_FALLBACK_LINES = 200;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Line diff by longest common subsequence. Past 400 lines on either side it
 * gives up on matching and lists the first 200 new lines as additions. */
export function lineDiff(oldText: string | null, newText: string): DiffRow[] {
  const a = splitLines(oldText ?? "");
  const b = splitLines(newText);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    return b.slice(0, DIFF_FALLBACK_LINES).map((text) => ({ type: "add", text }));
  }
  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ type: "ctx", text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      rows.push({ type: "del", text: a[i++] });
    } else {
      rows.push({ type: "add", text: b[j++] });
    }
  }
  while (i < a.length) rows.push({ type: "del", text: a[i++] });
  while (j < b.length) rows.push({ type: "add", text: b[j++] });
  return rows;
}
