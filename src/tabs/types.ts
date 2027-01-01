import type { AgentCli } from "../agents/cliInfo";
import type { ChatStatus } from "../chat/chatTypes";
import type { ChatDiagnosis } from "../crash/diagnosis";
import type { TabColor } from "./tabGroups";

/** What every kind of tab carries for colours and groups. */
export interface TabDeco {
  /** User-picked tab colour (tab menu > Colore). */
  color?: TabColor;
  /** Id of the tab's group (see src/tabs/tabGroups.ts). */
  group?: string;
}

/** A tab's answer to messages from other tabs' agents (the backend's `agent_messages::Accept`). */
export type PeerAccept = "always" | "ask" | "never";

export interface TermTab extends TabDeco {
  kind: "terminal";
  id: string;
  /** The shell's real working directory, tracked from its prompt (OSC title). */
  cwd: string;
  /** The folder browsed in the sidebar for this tab - starts in sync with
   * `cwd` but can be navigated independently without typing into the shell. */
  explorerPath: string;
  label: string;
  customLabel?: boolean;
  /** The user muted this tab's agent notifications (tab context menu). */
  notifyMuted?: boolean;
  /** How this tab answers messages from other tabs' agents (tab context menu); absent = the global default. */
  peerAccept?: PeerAccept;
  /** Still showing the new tab page (see src/newtab) - no shell has been
   * started yet; it starts once the user picks a command, a shell, a recent
   * terminal or a favorite. `cwd` is already the default shell's start
   * folder, for the explorer and the page's prompt. */
  newTab?: boolean;
  /** A `newTab` whose page is a dialog over the current view (the "glass"
   * layout) rather than a tab: not in the strip, the session or the phone's
   * list, and never the active tab. It becomes a normal tab on launch and is
   * removed on dismiss. At most one exists. Not saved. */
  dialog?: boolean;
  /** Whether a full-screen program (an alternate-screen app: Claude Code,
   * Codex, vim, htop...) currently owns this tab's shell - see
   * `onBusyChange` in Terminal.tsx. */
  busy?: boolean;
  /** Set when this tab's shell has handed control to something whose title
   * updates can't be trusted as a real `cd` - either the user's own typed
   * command line looking like a shell-inside-the-shell (`wsl`, `ssh`,
   * `docker exec/run -it`, see App.tsx's `handleCommandLine`) or Claude
   * Code/Codex being launched (typed or via a shortcut, see
   * `checkCliAndMaybeLaunch`). `"wsl"` gets its cwd/explorerPath translated
   * through the `\\wsl.localhost\<distro>\...` UNC path so the explorer can
   * actually browse it; `"remote"` (ssh/docker, a filesystem this app has no
   * way to read) and `"agent"` (claude/codex - a filesystem this app *can*
   * read, but whose own title/console noise while it owns the screen isn't a
   * real cwd) both just freeze cwd/explorerPath in place instead of
   * following a title update into a meaningless local path, and skip
   * click-to-`cd` (typing into either one's stdin would just be garbage
   * input). Cleared the moment a title update reports a normal Windows path
   * again. */
  nestedShell?: "wsl" | "remote" | "agent";
  /** Only set for `nestedShell: "wsl"` - the distro an explicit `wsl -d
   * <name>` named, or the machine's default once resolved (see
   * `wslPath.ts`) for a bare `wsl`. */
  wslDistro?: string;
  /** The account profile (see src/profiles) this tab's shell was started
   * under - fixed at spawn, since the env vars it sets (CLAUDE_CONFIG_DIR,
   * CODEX_HOME, VIBE_HOME) can't change on a running process. `undefined` =
   * the default profile. */
  profileId?: string;
}

/** An agent hosted as a conversation view (see src/chat) rather than inside a
 * terminal. Host-only: there is no shell under it. */
export interface ChatTab extends TabDeco {
  kind: "chat";
  id: string;
  agent: AgentCli;
  /** The folder the agent works in. */
  cwd: string;
  label: string;
  /** The account profile (see src/profiles) the agent runs under - fixed at
   * start, like a terminal's. */
  profileId?: string;
  /** The agent's session, reported once it exists; saved so a restart
   * resumes the conversation. */
  sessionId?: string;
  /** As `TermTab.peerAccept`. */
  peerAccept?: PeerAccept;
  /** As `TermTab.notifyMuted`. */
  notifyMuted?: boolean;
  /** The agent view the chat is shown with (see src/agentViews); absent = the
   * default. */
  viewId?: string;
  /** The shell id the chat's agent runs where (`wsl`, `wsl:<distro>`; `host` = on this PC, never WSL): a session lives
   * in the environment that saved it. Absent (older tabs) = the configured shell. */
  shell?: string;
  status?: ChatStatus;
  /** `false` while a chat that started fresh has had no prompt sent: its session
   * isn't on disk, so a switch to the terminal starts a new one instead of
   * resuming. Absent (restored, resumed) = there is a conversation. Not saved. */
  talked?: boolean;
  /** The chat investigates a crash report (see src/crash/diagnosis.ts); never saved: a restored tab is a normal chat. */
  diagnosis?: ChatDiagnosis;
  /** A message sent once the agent is up (a browser page diagnosis, see src/browser/browserDiagnosis.ts); cleared by the
   * view when sent. Not saved: a restored tab never sends it again. */
  firstPrompt?: string;
  /** A chat still running from before the page died: the view takes it back instead of starting an agent. Cleared
   * once used. Not saved. */
  rejoinChatId?: string;
  /** The terminal tab whose agent this chat takes over; closed once the session has loaded, kept if it fails. Not saved. */
  handoffFrom?: string;
  /** The folder the sidebar explorer browses while this chat is in front;
   * absent = `cwd`. Not saved. */
  explorerPath?: string;
  /** When the conversation last had real activity (ms epoch): a turn started or ended here, or the history said so for a session resumed from it. Saved; drives the "prompt cache expired" notice. */
  lastActiveAt?: number;
  /** The ACP version the agent speaks for this chat (2 under the experimental flag). Not saved: the chat reports it once started. */
  acpVersion?: number | null;
  /** A delegated child's chat shown read-only next to its orchestrator's tab (see src/chat/DelegateCards): the tab attaches to
   * the child's running chat instead of starting an agent, and closing it only detaches. Never saved: after a restart the
   * child is gone, and so is the tab. */
  delegate?: DelegateTab;
  /** Stable key of the conversation shown (its view keeps running across swaps); absent = the tab id. Not saved. */
  paneKey?: string;
  /** The project the History lists while this chat is in front, once a conversation of another folder of it (a worktree, a
   * subfolder) was picked there: the list must not narrow to that folder. Absent = `cwd`. Not saved. */
  historyCwd?: string;
  /** Other conversations of this tab (each with its own agent, profile, folder and shell), kept running in the background
   * while another is shown; picking one in the History swaps it in. Not saved. */
  parked?: ChatPane[];
  /** Where the chat moved to another account (or agent) of its profile, in order; drawn as a divider in the timeline. Saved. */
  rotations?: RotationMarker[];
  /** An account switch of this chat is restarting it: the restart must resume the same session (strict) and, if it fails, the tab returns to `fromRef`. Not saved. */
  accountSwitch?: { fromRef: string | null };
}

/** One account switch of a chat: an automatic rotation at a usage limit, or a manual pick from the composer's account pill. */
export interface RotationMarker {
  at: number;
  /** Why: "limit" = rotation at the usage limit, "manual" = picked by the user. */
  reason: "limit" | "manual";
  /** The last user message when it happened (first 120 chars): the divider sits at the end of that turn. Absent = top of the chat (a handoff's new chat). Item ids change with every replay, so they can't anchor it. */
  afterUser?: string;
  fromCli: AgentCli;
  fromRef?: string | null;
  toCli: AgentCli;
  toRef?: string | null;
  /** When the account left behind is free again (ms), if known. */
  resetAt?: number | null;
  /** The restart under the new account failed: the chat stayed on `fromRef`. */
  failed?: boolean;
  /** A handoff to another agent: the chat before it, reachable from the divider. */
  prevSession?: { cli: AgentCli; sessionId: string; profileId?: string; cwd: string; wslDistro?: string };
  /** A handoff: what the new agent was given, shown on the "context passed" card. */
  brief?: string;
  mode?: "summary" | "transcript";
  /** The accounts as their own PC names them: set on the markers of another PC's chat, whose profiles this one can't look up. */
  names?: { from: string; to: string };
}

/** What makes a chat tab a delegated child's view. */
interface DelegateTab {
  /** The child's chat (`chat_start` of the delegation), the one the tab attaches to. */
  chatId: string;
  taskId: string;
  /** The orchestrator's tab: the child's tab sits next to it and goes with it. */
  parentTabId: string;
  /** The WSL distro the child runs in (its orchestrator's), for its Linux paths. */
  wslDistro: string | null;
}

/** The per-conversation fields of a chat tab: those of the shown one live on the tab itself, parked ones here. */
export interface ChatPane {
  paneKey: string;
  agent: AgentCli;
  /** The folder and shell it runs in; no `cwd` = both the tab's. */
  cwd?: string;
  shell?: string;
  profileId?: string;
  rotations?: RotationMarker[];
  firstPrompt?: string;
  rejoinChatId?: string;
  diagnosis?: ChatDiagnosis;
  label: string;
  sessionId?: string;
  viewId?: string;
  status?: ChatStatus;
  talked?: boolean;
  lastActiveAt?: number;
  acpVersion?: number | null;
}

export interface EditorTab extends TabDeco {
  kind: "editor";
  id: string;
  path: string;
  label: string;
}

/** A file's git diff, opened from the Git tab of the sidebar. Not saved in the
 * session: it is a view of the repository's current state, nothing to restore. */
interface DiffTab extends TabDeco {
  kind: "diff";
  id: string;
  /** The repository working tree root. */
  root: string;
  /** Repo-relative, forward slashes. */
  path: string;
  /** Staged: HEAD vs. the index. Otherwise: the index vs. the file on disk. */
  staged: boolean;
  label: string;
}

interface SettingsTab extends TabDeco {
  kind: "settings";
  id: string;
  label: string;
}

interface ChangelogTab extends TabDeco {
  kind: "changelog";
  id: string;
  label: string;
}

/** Opened by itself on the first launch after an update: what changed in
 * `version`, the one just installed. */
interface WhatsNewTab extends TabDeco {
  kind: "whatsNew";
  id: string;
  label: string;
  version: string;
}

export type AppTab = TermTab | ChatTab | EditorTab | DiffTab | SettingsTab | ChangelogTab | WhatsNewTab;
