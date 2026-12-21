import type { AnnotationMark } from "./annotate/marks";
/** Wire types of the chat mode: what the Rust side (an Agent Client Protocol
 * client, see the `chat_*` commands) hands the UI. */

type ChatToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";
type ChatToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type ChatToolContent =
  | { type: "content"; content: { type: string; text?: string; mimeType?: string; data?: string; uri?: string; flowcodeImageId?: string } }
  | { type: "diff"; path: string; oldText: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

interface ChatToolLocation {
  path: string;
  line?: number | null;
}

/** A tool call as the agent reports it - `tool_call_update` carries any subset. */
export interface ChatToolCall {
  toolCallId: string;
  title?: string;
  kind?: ChatToolKind;
  status?: ChatToolStatus;
  content?: ChatToolContent[];
  locations?: ChatToolLocation[];
  rawInput?: unknown;
  /** Claude's ACP adapter (`_meta.claudeCode`): the Agent/Task call a subagent's tool call belongs to. */
  parentToolUseId?: string;
  /** Claude's ACP adapter (`_meta.claudeCode.toolName`): the SDK tool name, "Agent" or "Task" for a subagent launch. */
  toolName?: string;
  /** Native ACP subagents (`subagent_update`): the id of the child session this launch stands for. */
  subagentSessionId?: string;
  /** Codex's child name, reported by its activity events. */
  subagentName?: string;
  /** Subagent launches only: when the call first appeared and when it finished (event time, ms). */
  startedAt?: number;
  endedAt?: number;
}

export interface ChatPlanEntry {
  content: string;
  priority?: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ChatCommand {
  name: string;
  description?: string;
  input?: unknown;
}

interface ChatMode {
  id: string;
  name: string;
  description?: string;
}

export interface ChatModes {
  currentModeId: string;
  availableModes: ChatMode[];
}

export interface ChatModelOption {
  modelId: string;
  name: string;
  description?: string;
  /** The caption of the group it is listed under, when the agent groups its models. */
  group?: string;
}

/** The models the agent offers, normalized by the backend from either ACP API (`models` or the `model` config option). */
export interface ChatModels {
  currentModelId: string;
  availableModels: ChatModelOption[];
}

export interface ChatThoughtOption {
  id: string;
  name: string;
  description?: string;
}

/** The thinking levels the agent offers (its `thought_level` config option); they can change with the model. */
export interface ChatThought {
  currentId: string;
  available: ChatThoughtOption[];
}

export interface ChatPermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

/** The raw ACP `session/update` object; `sessionUpdate` says which one. */
export interface ChatUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

interface EventBase {
  seq: number;
  at: number;
}

export type ChatEvent =
  | (EventBase & { kind: "update"; update: ChatUpdate })
  /** `peer`: the prompt is another tab's agent's message the backend delivered (`text` is the message as sent; see peerMessage.ts). */
  | (EventBase & { kind: "user"; text: string; attachments?: string[]; images?: { name: string; mimeType: string; id: string }[]; peer?: Record<string, unknown> })
  | (EventBase & { kind: "permission"; requestId: string; toolCall: ChatToolCall; options: ChatPermissionOption[] })
  | (EventBase & { kind: "permissionResolved"; requestId: string; optionId: string | null })
  /** The agent asks the user questions (AskUserQuestion, as an ACP elicitation): `schema` is the form schema, see `parseAskQuestions`. */
  | (EventBase & { kind: "ask"; requestId: string; message: string; schema: unknown; toolCallId?: string })
  | (EventBase & { kind: "askResolved"; requestId: string; action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> })
  | (EventBase & { kind: "turnEnd"; stopReason: string })
  /** `limit`: the turn failed on the plan's usage limit / quota / credits (the backend reads it off the adapter's structured error). */
  | (EventBase & { kind: "error"; message: string; limit?: boolean })
  | (EventBase & { kind: "exit"; code: number | null })
  | (EventBase & { kind: "ext"; method: string; params: unknown });

/** One image to show - exactly one of `id` (stored by the desktop, fetched by id), `path` (a file on the chat's PC, as written; resolved by the desktop against the chat's cwd/WSL), `url` (http(s) or data: url, used as is). */
export interface ChatImageRef {
  id?: string;
  path?: string;
  url?: string;
  mimeType?: string;
  name?: string;
  /** Which item the ref was shown in: part of a `path` ref's cache key, so a file rewritten later is read again, not served from the cache. */
  rev?: string;
}

/** A file sent with a prompt: its bytes (base64, no `data:` prefix) or a path on this PC. */
export interface ChatAttachment {
  name: string;
  mime: string;
  data?: string;
  path?: string;
  /** The id `chat_stage_attachment` stored the file under (the bytes stay in the backend). */
  upload?: string;
  /** Its size in bytes, for the tile. */
  size?: number;
  /** An object URL of an image's bytes, for the tile (never sent). */
  preview?: string;
  /** Text sent to the agent right before this file (e.g. "the next image is X annotated"). */
  note?: string;
  /** Hand-drawn marks on an image (composer only, never sent). */
  marks?: AnnotationMark[];
  /** The staged flattened copy of this image with `marks` drawn on it (composer only; expanded into its own attachment at send). */
  annotated?: ChatAttachment;
}

/** What `chat_start` answers. */
export interface ChatStartResult {
  chatId: string;
  sessionId: string;
  modes: ChatModes | null;
  models: ChatModels | null;
  thought?: ChatThought | null;
  /** The session was resumed: its history arrives as events. */
  loaded: boolean;
  /** The WSL distro the agent runs in (its paths are Linux ones); null/absent for a Windows chat. */
  wslDistro?: string | null;
  /** The ACP version the agent speaks: 1, or 2 when the experimental flag took effect. */
  acpVersion?: number;
}

export type ChatStatus = "starting" | "idle" | "busy" | "waiting" | "exited";
