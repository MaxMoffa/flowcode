import type { ComponentType, MutableRefObject, ReactNode } from "react";
import type { ChatEvent } from "../chat/chatTypes";
import type { AgentCli } from "../agents/cliInfo";
import type { MessageKey } from "../i18n";
import type { ChatSession } from "../chat/useChat";
import type { SubagentItem } from "../chat/chatTimeline";
import type { DelegateInfo } from "../chat/chatModel";
import type { ViewPluginDevice } from "../../shared/agentViewBridge";
import type { ProfileEntry } from "../profiles/profiles";
import type { RotationMarker } from "../tabs/types";
import type { HandoffMode } from "../../shared/handoff";

/** What a chat tells the tab about an account switch it asks for (see `RotationMarker`). */
export interface SwitchInfo {
  reason: "limit" | "manual";
  resetAt: number | null;
  afterUser?: string;
  /** The chat's session and WSL distro, for a handoff to read its transcript. */
  sessionId?: string;
  wslDistro?: string | null;
  /** Handoff only: what the new agent gets (a written brief or the transcript path), and the old chat's id for the log snapshot. */
  mode?: HandoffMode;
  brief?: string;
  chatId?: string;
}

/** How a view reaches the agent: "acp" is a chat session hosted by the app,
 * "pty" is the agent's own TUI in a terminal tab. */
export type ViewTransport = "acp" | "pty";

/** The kind of screen a view is offered on. */
export type ViewDevice = ViewPluginDevice;

export interface AgentViewProps {
  session: ChatSession;
  agent: AgentCli;
  /** Another tab is in front: the view stays mounted (the agent keeps running). */
  hidden: boolean;
  cwd: string;
  /** The tab's name. */
  title: string;
  /** Shows the session with another registered view. */
  onSwitchView: (viewId: string) => void;
  /** Opens a file in an editor tab. */
  onOpenFile: (path: string) => void;
  /** The subagent whose chat the tab shows instead of the conversation; the host owns it so its header can navigate back. Views that ignore it keep showing the conversation. */
  openSubagent?: SubagentItem | null;
  onOpenSubagent?: (id: string | null) => void;
  /** Opens a delegated task's chat in a tab of its own, next to this one. */
  onOpenDelegate?: (delegate: DelegateInfo) => void;
  /** The account switches this chat went through (dividers in its timeline). */
  rotations?: RotationMarker[];
  /** Moves the chat to another account of the same agent: the tab's profile changes and the agent restarts on the same session. Resolves false (nothing changed) when that account can't see the session. */
  onSwitchAccount?: (toRef: string | null, info: SwitchInfo) => Promise<boolean>;
  /** The restart an account switch caused ended: `ok` once the chat is back, false when it failed or timed out (the tab then returns to its previous account). */
  onSwitchSettled?: (ok: boolean) => void;
  /** Moves the work to another agent of the profile: a new chat takes this one's place. Resolves false when it couldn't. */
  onHandoffAgent?: (entry: ProfileEntry, info: SwitchInfo) => Promise<boolean>;
  /** Opens the chat a handoff left behind. */
  onOpenPrevious?: (prev: NonNullable<RotationMarker["prevSession"]>) => void;
  /** The view registers here how to start a handoff of this chat (the session menu's panel and a phone's request call it); false = it can't start now. */
  handoffStartRef?: MutableRefObject<((entry: ProfileEntry, mode: HandoffMode | "native") => boolean) | null>;
  /** The "continue with another agent" panel, for the places in the view that open it; absent when the chat can't be handed over. */
  renderHandoff?: HandoffPanelSlot;
  /** A handoff the view doesn't run itself (the chat of another PC, which does it there): what the timeline says meanwhile. */
  handoffPending?: { to: AgentCli; moving: boolean } | null;
  /** Reads the saved events of a chat a handoff left behind (null = none saved); absent: from this PC. */
  loadPrior?: (sessionId: string) => Promise<ChatEvent[] | null>;
}

/** Draws the handoff panel inside a popover of the caller: `onBack` returns to what it showed, `onDone` closes it. */
export type HandoffPanelSlot = (slot: { onBack: () => void; onDone: () => void }) => ReactNode;

/** One way to look at an agent session, picked from the registry. */
export interface AgentViewDef {
  id: string;
  /** Where a built-in view's name comes from. */
  labelKey?: MessageKey;
  /** A plugin view's name, and its translations by UI language. */
  label?: string;
  labels?: Record<string, string>;
  /** One line under the name in Settings; a built-in view's comes from `descriptionKey`. */
  description?: string;
  descriptionKey?: MessageKey;
  /** "plugin" views are installed by the user and can be removed again. */
  source: "builtin" | "plugin";
  transport: ViewTransport;
  devices: readonly ViewDevice[];
  /** Absent for "pty" views, which are opened by handing the session over to
   * a terminal tab. */
  component?: ComponentType<AgentViewProps>;
}
