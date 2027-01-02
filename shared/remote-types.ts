// Wire types of the phone <-> desktop protocol, shared by the phone app
// (mobile/src/remote.ts) and the desktop (remotePublish.ts, the settings
// bridge). Types only, no runtime imports. The Rust source of truth is
// src-tauri/remote-proto/src/msg.rs (serde camelCase); keep the two in step.

import type { ProviderAuthRequest, ProviderAuthState } from "./providerAuth";

type AgentStatus = "busy" | "idle" | "waiting";

/** How full an agent's context window is (tokens). */
interface TabContext {
  used: number;
  window: number;
  model?: string;
}

export interface Tab {
  ptyId: string;
  tabId: string;
  /** Label of the desktop window showing the tab. */
  window: string;
  label: string;
  cwd: string;
  cols: number;
  rows: number;
  /** Agent running in the tab (`claude`, `codex`, `vibe`, `gemini`, `opencode`, `cline`). */
  cli?: string;
  /** Account profile the agent runs under; absent for the default one (and from desktops before 0.11.3). */
  profile?: string;
  /** The agent's session id, once known (absent from older desktops). */
  sessionId?: string;
  status?: AgentStatus;
  context?: TabContext;
  /** Position in its window's strip, terminals and chats counted together; absent from older desktops. */
  order?: number;
  /** `false` when the tab's agent notifications are muted on the desktop; absent: on, or an older desktop. */
  notify?: boolean;
  /** The tab's colour name; absent: none, or an older desktop. */
  color?: string;
  /** The tab's group; absent: none, or an older desktop. */
  group?: TabGroupInfo;
}

/** A desktop tab group (a per-window list; tabs with the same `id` are one group). */
export interface TabGroupInfo {
  id: string;
  /** May be empty. */
  name: string;
  /** One of red, orange, yellow, green, teal, blue, purple, pink, grey. */
  color: string;
  collapsed: boolean;
}

/** One account switch of a chat (the desktop's `RotationMarker`, with the names already resolved). */
export interface ChatRotation {
  at: number;
  /** "limit" = moved at a usage limit, "manual" = picked by the user. */
  reason: "limit" | "manual";
  /** Account (or agent and account) left behind / moved to. */
  from: string;
  to: string;
  /** The last user message at that moment (first 120 chars): the divider sits after that turn. Absent: top of the chat. */
  afterUser?: string;
  /** When the account left behind is free again (ms), if known. */
  resetAt?: number;
  /** The move failed; the chat stayed on `from`. */
  failed?: boolean;
  /** The agents left / moved to (absent from older desktops). */
  fromCli?: string;
  toCli?: string;
  /** A handoff to another agent: the chat left behind, whose saved events `chathandoffhistory` gives (cap "chatHandoff"). */
  prevSession?: { cli: string; sessionId: string };
}

/** A desktop chat tab (an agent hosted over ACP, see src/chat) a phone can follow. */
export interface ChatInfo {
  chatId: string;
  tabId: string;
  /** Label of the desktop window showing the tab. */
  window: string;
  label: string;
  /** `claude`, `codex`, `vibe`, `gemini`, `opencode` or `cline`. */
  agent: string;
  cwd: string;
  /** Account profile the agent runs under; absent for the default one. */
  profile?: string;
  /** The chat's account switches, oldest first; absent when there are none or from older desktops. */
  rotations?: ChatRotation[];
  /** Absent until the agent has started. */
  sessionId?: string;
  status?: "starting" | "idle" | "busy" | "waiting" | "exited";
  /** The ACP `modes` object the agent announced (`{ currentModeId, availableModes }`). */
  modes?: unknown;
  /** The models the agent offers, normalized by the desktop (`{ currentModelId, availableModels: [{ modelId, name, description?, group? }] }`); absent when the agent offers none, or from older desktops. */
  models?: unknown;
  /** The thinking levels the agent offers, normalized by the desktop (`{ currentId, available: [{ id, name, description? }] }`); absent when it offers none, or from older desktops. */
  thought?: unknown;
  /** What a new chat of the agent starts with: `{ model, mode }`, ids the chat offers or null; absent from older desktops. */
  defaults?: unknown;
  /** Position in its window's strip, terminals and chats counted together; absent from older desktops. */
  order?: number;
  /** `false` when muted; chat tabs cannot be muted on the desktop today, so normally absent. */
  notify?: boolean;
  /** When the chat last changed status (ms since the epoch, desktop clock); absent from older desktops. */
  activeAt?: number;
  /** As `Tab.color`. */
  color?: string;
  /** As `Tab.group`. */
  group?: TabGroupInfo;
  /** The tab's other conversations, still running behind the one shown; absent when none, or from older desktops. */
  background?: BackgroundChat[];
  /** The project whose history goes with the tab, when it isn't `cwd`. */
  projectCwd?: string;
}

/** A conversation running behind the one its chat tab shows. */
export interface BackgroundChat {
  chatId: string;
  sessionId: string;
  label: string;
  agent: string;
  cwd: string;
  profile?: string;
  status: NonNullable<ChatInfo["status"]>;
}

/** An installed agent view plugin offered to phones (its manifest, see
 * src-tauri/src/view_plugins.rs, plus what a phone needs to cache it). */
export interface ViewPackage {
  id: string;
  kind: "agentView";
  apiVersion: number;
  label: string;
  labels?: Record<string, string>;
  description?: string;
  version?: string;
  author?: string;
  entry: string;
  transport: "acp";
  devices: ("desktop" | "tablet" | "phone")[];
  permissions: ("send" | "cancel" | "setMode" | "openFile")[];
  /** SHA-256 (hex) over the package's files: a phone re-downloads only when it changes. */
  hash: string;
  files: { path: string; size: number }[];
}

/** Every field but `kind` is optional and a client ignores a `kind` it doesn't know. */
export interface UsageMetric {
  kind: string;
  label?: string;
  /** 0-1. */
  percent?: number;
  /** When the window resets, as the CLI worded it. */
  resets?: string;
  command?: string;
  period?: string;
  cost?: number;
  tokens?: number;
  sessions?: number;
}

/** An agent's session token usage (Rust `SessionUsage`). */
export interface AgentSessionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  turns: number[];
  cost: number | null;
  model: string | null;
}

/** What an agent is configured with in its folder (Rust `AgentTools`). */
export interface AgentToolsInfo {
  mcp: { name: string; scope: string; transport: string; target: string }[];
  skills: { name: string; scope: string; estTokens: number }[];
  memoryChars: number;
  memoryFiles: string[];
}

export interface UsageItem {
  pluginId: string;
  label: string;
  profile?: string;
  /** Of `profile`, for grouping on the phone; absent for the default profile. */
  profileName?: string;
  profileColor?: string;
  metrics: UsageMetric[];
}

export interface Action {
  id: string;
  label: string;
  icon?: string;
  /** The agent CLI the action launches: the phone draws its logo instead of `icon`. */
  cli?: string;
}

export interface LsEntry {
  name: string;
  dir: boolean;
  size?: number;
  /** Hidden on the desktop (the Windows attribute); dot-files are recognised by name. */
  hidden?: boolean;
}

/** Standalone filesystem operations on the paired desktop (`fileExplorer`). */
export type FsRequest =
  | { op: "roots" }
  | { op: "list" | "read" | "delete"; path: string }
  | { op: "create"; path: string; name: string; dir: boolean }
  | { op: "rename"; path: string; name: string }
  | { op: "move"; path: string; destination: string }
  | { op: "write"; path: string; text: string; version: string }
  /** Needs the "fsSearch" cap. `maxDepth` 1 = just `path`'s children. */
  | { op: "search"; path: string; query: string; dirsOnly?: boolean; maxDepth?: number; showHidden?: boolean }
  /** Needs the "fsExtra" cap: copies next to the original, answered with `done` (the copy's path). */
  | { op: "duplicate" | "info"; path: string };

/** What the explorer's Info dialog shows: the host's `get_file_info` (snake_case, as the local command returns it). */
export interface FsInfo {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  entry_count: number | null;
  modified: number | null;
  created: number | null;
  permissions_mode: string | null;
  readonly: boolean;
}

/** A shell the host can start (`list_shell_options`). */
export interface HostShellOption { id: string; label: string }

/** The host's machine facts for the new-tab banner (`system_info`, snake_case). */
export interface HostSystemInfo {
  os_name: string | null;
  os_version: string | null;
  arch: string;
  memory_total: number;
  memory_available: number;
  disk: { total: number; available: number } | null;
}

/** Git panel operations on the paired desktop (`git` cap). Results are the desktop's `git_*` command values (src-tauri/src/git.rs); `null` for none. */
export type GitRequest =
  | { op: "toplevel"; path: string }
  | { op: "status" | "branches"; root: string }
  | { op: "stage" | "unstage"; root: string; paths: string[] }
  | { op: "commit"; root: string; message: string }
  | { op: "discard"; root: string; paths: string[]; untracked: boolean }
  | { op: "switch"; root: string; name: string; createFromRemote: boolean }
  | { op: "show"; root: string; path: string; rev: string };

/** One saved chat to delete on the host (`historydelete`, needs the `historyDelete` cap). */
export interface HistoryDeleteItem { cli: string; sessionId: string; profile?: string | null; wslDistro?: string | null }
/** The host refuses chats open in one of its tabs: they come back under `failed`. */
export interface HistoryDeleteResult { deleted: string[]; failed: { sessionId: string; error: string }[] }
/** Reply to `history` (`history` cap): session entries as in src/agents/entryTypes.ts. */
export interface HistoryResult { roots: string[]; /** Names given in the History, by `cli:sessionId`; absent on older hosts. */ titles?: Record<string, string>; claude: unknown[]; codex: unknown[]; vibe: unknown[]; opencode: unknown[]; /** Absent on hosts older than Cline history. */ cline?: unknown[] }
/** Reply to `stats` (`stats` cap): activity for the phone's home-screen widgets; `days` oldest first, last = today. */
export interface ActivityStats { days: number[]; streak: number; todayMinutes: number }

interface FsRoot { name: string; path: string }

export type FsResponse =
  | { kind: "roots"; roots: FsRoot[] }
  | { kind: "list"; path: string; parent: string | null; entries: LsEntry[]; truncated: boolean }
  | { kind: "file"; path: string; text: string; truncated: boolean; version: string | null }
  | { kind: "done"; path: string }
  | { kind: "search"; entries: { name: string; path: string; dir: boolean }[] }
  | { kind: "info"; info: FsInfo };

export type ProfileCli = "claude" | "codex" | "vibe" | "gemini" | "opencode" | "cline";

/** Who an agent is signed in as: an email, or the last characters of an API key - never the key. */
export interface AccountIdent {
  kind: "account" | "apiKey";
  /** account: the email; apiKey: "…a1B2" or null. */
  label: string | null;
  /** account: the org or plan; apiKey: the plan or null. */
  detail: string | null;
}

export type ProfileAccounts = Partial<Record<ProfileCli, AccountIdent>>;

/** One account of an agent in a profile's ordered list (cap "profileAccounts"). */
export interface ProfileEntryWire {
  cli: ProfileCli;
  /** `main` or `aN`. */
  account: string;
  /** The profile ref to launch it with: null = the default profile's main account, a profile id for a main account, `<base>@<cli>.aN` for an extra one. */
  ref: string | null;
  /** Whether rotation at a usage limit may move to it. */
  rotate: boolean;
  loggedIn: boolean;
  ident: AccountIdent | null;
}

/** An account profile on the desktop (the default one is not listed). */
export interface ProfileInfo {
  id: string;
  name: string;
  color: string;
  loggedIn: Record<ProfileCli, boolean>;
  accounts?: ProfileAccounts;
  /** Every account in rotation order (cap "profileAccounts"); absent from older desktops. */
  entries?: ProfileEntryWire[];
}

export type ProfileAction =
  | { op: "create"; name: string; color: string; copySettings: boolean }
  | { op: "update"; id: string; name: string; color: string }
  | { op: "delete"; id: string; deleteFiles: boolean }
  /** `id` `""` = the default profile (also for `logout`). */
  | { op: "login"; id: string; cli: ProfileCli }
  /** `logout` with cap "profileAccounts": `id` may be an account ref (`<base>@<cli>.aN`, `@<cli>.aN` for the default profile). */
  | { op: "logout"; id: string; cli: ProfileCli }
  /** Cap "profileAccounts": adds another account of `cli` and starts its sign-in (`id` `""` = the default profile). */
  | { op: "accountAdd"; id: string; cli: ProfileCli }
  /** Cap "profileAccounts": removes the account `ref` names (an extra account's folder is erased; a main one is only hidden). */
  | { op: "accountRemove"; ref: string; cli: ProfileCli }
  /** Cap "profileAccounts": the profile's accounts in their new order, with their rotation flags (`id` `""` = the default profile). */
  | { op: "entriesSet"; id: string; entries: { cli: ProfileCli; account: string; rotate: boolean }[] };

interface MirroredPalette {
  id: string;
  name: string;
  bg: string;
  accent: string;
  accent2: string;
}

/** When a chat shows link previews: on its own, on a tap, or not at all. */
export type LinkPreviewMode = "always" | "onClick" | "never";

/** What the desktop read from a web page (Rust: `LinkPreview` in src/link_preview.rs). The pictures are `data:` URIs. */
export interface LinkPreview {
  url: string;
  finalUrl: string;
  title?: string;
  description?: string;
  siteName?: string;
  image?: string;
  favicon?: string;
}

export interface MirroredSettings {
  theme: "auto" | "light" | "dark";
  resolvedTheme: "light" | "dark";
  palette: string;
  terminalPalette: string | null;
  contrast: number;
  glassOpacity: number;
  language: string;
  resolvedLanguage: string;
  languages: { id: string; name: string }[];
  colors: Record<string, string>;
  terminalColors: Record<string, string>;
  palettes: MirroredPalette[];
  terminalFontSize: number;
  bannerEnabled: boolean;
  confirmLinkOpen: boolean;
  /** Read-only: when the desktop fetches link previews; "never" makes it refuse `linkpreview`. */
  linkPreviews: LinkPreviewMode;
  /** Read-only: whether the desktop downloads web images for chats; absent on older desktops. */
  chatWebImages?: boolean;
  /** Read-only: whether the phone may ask for MCP server icons (`mcpicon`). */
  chatMcpIcons?: boolean;
  /** The desktop reaches the internet (see src/net/online.ts); absent from older desktops. */
  hostOnline?: boolean;
  restoreSession: boolean;
  newTabPage: boolean;
  notify: { done: boolean; input: boolean; exited: boolean; limitReset: boolean };
  autoResume: { enabled: boolean; message: string };
  /** Whether a chat moves to the next account at a usage limit; absent from older desktops. */
  accountRotation?: boolean;
}

/** The keys of `set` the desktop accepts (see src/remote/settingDefs.ts). */
export type SettingKey =
  | "theme"
  | "palette"
  | "terminalPalette"
  | "contrast"
  | "glassOpacity"
  | "language"
  | "terminalFontSize"
  | "bannerEnabled"
  | "confirmLinkOpen"
  | "restoreSession"
  | "newTabPage"
  | `notify.${keyof MirroredSettings["notify"]}`
  | `autoResume.${keyof MirroredSettings["autoResume"]}`
  | "accountRotation";

/**
 * Features a desktop advertises in `ready.caps` (Rust: `CAPABILITIES` in
 * remote-proto/src/lib.rs). A desktop that sends no `caps` is an old one.
 */
/** A file already uploaded to the desktop (`upload_chat_file`), sent with a chat message. `note` is read by the agent right before the file. */
export type ChatAttachmentRef = { id: string; name: string; mime: string; note?: string };

/**
 * One MCP connector (cap "chatConnectors", reply `chatconnectors`): a server in the agent's own config that applies to the chat
 * (its agent, folder and profile), as the "In this chat" section of the phone's "+" drawer shows it. Never carries urls, env values or headers.
 */
export type ChatConnector = {
  id: string;
  name: string;
  /** The agent CLI the entry belongs to. */
  agent: string;
  /** Where it is configured: every project ("user"), this project ("project") or only this user in this project ("local"). */
  scope: "user" | "project" | "local";
  on: boolean;
  /** Signed out: the row shows "needs login" instead of the switch. */
  needsLogin?: boolean;
  /** The config file that holds it, for the row's detail. */
  file?: string;
};

/** Who a connection to a host with accounts is (`ready.user`). */
export type RemoteUser = { name: string; display: string; defaultAgent: string | null; home: string; role: "admin" | "user" };

/** One step of copying a project folder between computers (`move`, needs the "projectMove" cap). The folder itself travels on the `projectpack` / `projectunpack` streams. */
export type MoveOp =
  | { op: "estimate"; path: string; exclude?: boolean; targetOs?: string }
  | { op: "prepare"; destName: string; bytes: number; files?: number; destDir?: string }
  | { op: "finish"; token: string; manifestHash: string }
  | { op: "cancel"; token: string }
  | { op: "deleteSource"; token: string }
  | { op: "exportHistory"; path: string }
  | { op: "historyChunk"; token: string; offset: number }
  | { op: "importHistory"; newPath: string; token?: string; data: string; last?: boolean };

/** The answer to a `MoveOp`. `symlinkIssues` / `nameIssues` hold up to 50 example paths each. */
export type MoveResult =
  | { kind: "estimate"; token: string; files: number; bytes: number; hasGit: boolean; dirty: boolean; symlinkIssues: string[]; nameIssues: string[]; excludedFiles: number }
  | { kind: "prepare"; token: string; destPath: string; destName: string }
  | { kind: "finish"; verified: boolean; destPath: string; manifestHash: string }
  | { kind: "cancelled" }
  | { kind: "sourceDeleted" }
  | { kind: "historyReady"; token: string; bytes: number; sessions: number }
  | { kind: "historyData"; data: string; done: boolean }
  | { kind: "historyImported"; token: string; done: boolean; imported: number; skipped: number };

export type RemoteCap =
  /** Copying a project folder to / from this host: `move`, the `projectpack` / `projectunpack` streams. */
  | "projectMove"
  /** `move` also takes `deleteSource` and the history ops (`exportHistory`, `historyChunk`, `importHistory`). */
  | "projectMoveHistory"
  /** The host has accounts: `ready.user` names the logged-in one, `/auth/*` exists on its web server. */
  | "users"
  /** A headless host with a shared agent install: `agentversions` (everyone), `agentinstall` / `agentuninstall` (administrators). */
  | "agentAdmin"
  /** `newtab` / `newchat` take a `requestId`, and the host always answers how it went with `tabopen`. */
  | "tabOpen"
  | "fileExplorer"
  | "git"
  | "tabOps"
  /** `tabop` `color`, `groupNew`, `groupMove`, `ungroup`, `groupUpdate`, `groupDissolve`: colour and group a tab from afar. */
  | "tabDeco"
  | "history"
  | "historyDelete"
  /** `newtab` takes `shell`, `command` and `typeOnly`; `shells` lists the host's shells. */
  | "newTabShell"
  /** The `search` fs op. */
  | "fsSearch"
  /** `hostinfo`: the machine facts for the new-tab banner. */
  | "hostInfo"
  /** The `duplicate` and `info` fs ops. */
  | "fsExtra"
  | "stats"
  | "resume"
  | "chatAttach"
  /** `chatconnectors` / `chatconnectorset` / `chatreopen`: the chat's MCP connectors (`ChatConnector`), switching one, and reopening the chat so its agent re-reads them. The phone hides the "In this chat" section without it. */
  | "chatConnectors"
  | "rename"
  | "profiles"
  | "profileLogin"
  | "providerAuth"
  | "profileAgents"
  /** Several accounts per agent in a profile: `ProfileInfo.entries`, the `accountAdd` / `accountRemove` / `entriesSet` profile ops, account refs as `profile` of `newtab` / `newchat`, the `accountRotation` setting. */
  | "profileAccounts"
  | "newTabProfile"
  | "background"
  | "gemini"
  | "opencode"
  | "cline"
  | "closeTab"
  /** `resized`: the host tells viewers when a terminal's grid changes; a desktop client never claims a size of its own. */
  | "resized"
  /** `chats`, `chatevents` and the `chat*` / `newchat` client messages. */
  | "chat"
  /** `views` / `viewfile`: agent view plugins installed on the desktop. */
  | "agentViews"
  /** Extra QUIC streams opened by the phone for its in-app browser: HTTP to a desktop loopback port or to a terminal's folder (remote-proto `PreviewTarget`). */
  | "preview"
  /** Preview files rooted in a chat's working folder, without a terminal. */
  | "chatPreview"
  /** `browsertabs` / `browserop` and the `browserpage` preview stream: the phone shares the desktop browser's tabs. */
  | "browserTabs"
  /** `linkpreview`: link preview cards fetched by the desktop. */
  | "linkPreview"
  /** `agentinsight`: an agent's context, session usage and tools, for the phone's agent panel. */
  | "agentInsight"
  /** `terminalchat`: an agent's terminal tab reopened as a chat. */
  | "terminalChat"
  /** `typedagent`: a bare agent name typed in a remote terminal whose client defaults to chat. */
  | "typedAgent"
  /** `chatrename`: renaming a chat tab. */
  | "chatRename"
  /** `chatclosetab`: closing a chat tab. */
  | "chatCloseTab"
  /** `chatmodel`: switching a chat's model. */
  | "chatModel"
  /** `chatthought`: switching a chat's thinking level. */
  | "chatThought"
  /** `chatdefault`: what new chats of an agent start with (`ChatInfo.defaults`). */
  | "chatDefaults"
  /** `chatgoal`: pausing, resuming or stopping a chat's goal. */
  | "chatGoal"
  /** `chatresume`: editing or cancelling the message scheduled for the usage limit's reset. */
  | "chatResume"
  | "chatPaging"
  /** `peerdecide` / `chatqueuehint`, and the `_flowcode/peer_in` / `_flowcode/peer_out` cards: messages between the agents of different tabs. */
  | "agentMessages"
  /** `browserconsent`, and the `_flowcode/browser_consent` cards: the consent of an agent that wants to control the host's in-app browser, answered from here. */
  | "browserConsent"
  /** `chatclear`: starting a fresh conversation in a chat tab (`/clear`). */
  | "chatClear"
  /** `chathandoff` / `chathandoffhistory`: moving a chat to another agent from the phone, and the earlier part of such a chat. */
  | "chatHandoff"
  /** `resume` / `newchat` with `inChat`, `historyrename`, `ChatInfo.background`: many conversations of a project in one chat tab. */
  | "chatInTab"
  /** `updatecheck` / `updateinstall` / `update`: updating the desktop's Flowcode from the phone. */
  | "desktopUpdate";

export type DesktopUpdateState = "idle" | "checking" | "upToDate" | "available" | "installing" | "error";

/** The desktop's own app update (`update` message). `allowed` = the user enabled phone updates on the desktop. */
export interface DesktopUpdate {
  allowed: boolean;
  state: DesktopUpdateState;
  version?: string;
  currentVersion?: string;
  notes?: string;
  size?: number;
  stage?: "download" | "verify" | "install";
  downloaded?: number;
  total?: number;
  error?: string;
}

/** One agent CLI of the host, as `agentversions` lists it (the desktop's `AgentVersion`, see src/agents/agentUpdates.ts). */
export interface HostAgentVersion {
  id: string;
  installed: string | null;
  latest: string | null;
  /** "shared" is the host's own shared install; "npm" etc. are copies baked into the image. */
  source: string;
  canUpdate: boolean;
  command: string | null;
  notesUrl: string | null;
  news: string[];
  wsl: boolean;
  wslDistro: string | null;
  /** The binary is in the shared install. */
  shared: boolean;
  /** An administrator can install, update and remove it on this host. */
  canInstall: boolean;
  /** The binary is there even if its version could not be read; absent on older hosts (then `installed` says). */
  present?: boolean;
}

export type ServerMsg =
  | { t: "providerauthrequired"; cli: string; profile: string | null }
  /** How a `newtab` / `newchat` with a `requestId` is going, sent only to the connection that asked (cap "tabOpen"). "download": the agent's chat component is being fetched (first time only). "failed": no tab will come; `auth` when the agent wants a sign-in. */
  | { t: "tabopen"; requestId: string; state: "download" | "failed"; auth?: boolean; message?: string }
  | { t: "providerauth"; requestId: string; state: ProviderAuthState | null; error: string | null }
  /** Reply to `agentversions`, and again (same `requestId` as the op) after every finished `agentinstall` / `agentuninstall`. Needs the "agentAdmin" cap. */
  | { t: "agentversions"; requestId: string; agents: HostAgentVersion[]; checkedAtMs: number; offline: boolean; error?: string }
  /** Progress (`done: false`, a `line`) and the end (`done: true`, `ok`, `error` when it failed) of `agentinstall` / `agentuninstall`. Needs the "agentAdmin" cap. */
  | { t: "agentop"; requestId: string; id: string; done: boolean; ok?: boolean; error?: string; line?: string }
  | { t: "fs"; requestId: string; response?: FsResponse; error?: string }
  | { t: "git"; requestId: string; result?: unknown; error?: string }
  | { t: "history"; requestId: string; result?: HistoryResult; error?: string }
  | { t: "historydelete"; requestId: string; result?: HistoryDeleteResult; error?: string }
  | { t: "stats"; requestId: string; result?: ActivityStats; error?: string }
  | { t: "shells"; requestId: string; result?: HostShellOption[]; error?: string }
  | { t: "hostinfo"; requestId: string; result?: HostSystemInfo; error?: string }
  /** Reply to `move`. */
  | { t: "move"; requestId: string; result?: MoveResult; error?: string }
  /** Raw bytes and files a pack or unpack job has done so far, about twice a second. */
  | { t: "moveprogress"; token: string; bytes: number; files: number }
  | { t: "chatpromptack"; chatId: string; requestId: string; message?: string }
  | { t: "ready"; deviceName: string; hostName: string; appVersion?: string; proto?: number; caps?: string[]; user?: RemoteUser }
  /** `chatId`: the refusal concerns that chat (a failed `chatopen`: too many open chats, not found...); absent on hosts older than that. */
  | { t: "error"; message: string; ptyId?: string; chatId?: string; fatal: boolean }
  | { t: "tabs"; tabs: Tab[] }
  | { t: "snapshot"; ptyId: string; data: string; cols: number; rows: number }
  | { t: "output"; ptyId: string; data: string }
  | { t: "exit"; ptyId: string }
  /** The pty's grid changed on the host (its own window, or another client): the viewer follows. Needs the "resized" cap; older hosts only tell it in `snapshot`. */
  | { t: "resized"; ptyId: string; cols: number; rows: number }
  /** An app event of the terminal `ptyId` (what its agent does through Flowcode's tools): `method` is `_flowcode/open`, `_flowcode/call`, `_flowcode/delegate`, `_flowcode/delegate_request` or `_flowcode/delegate_request_resolved`. Sent only while the stream is open; the tab's delegations come first, as `_flowcode/delegate`. A desktop older than this never sends it. */
  | { t: "ext"; ptyId: string; method: string; params: unknown }
  | { t: "usage"; items: UsageItem[] }
  | { t: "actions"; actions: Action[] }
  | { t: "ls"; ptyId: string; path: string; entries: LsEntry[]; truncated?: boolean }
  | { t: "file"; ptyId: string; path: string; text: string; truncated: boolean }
  | { t: "settings"; settings: MirroredSettings }
  | { t: "browsertabs"; tabs: BrowserTabsSnapshot }
  /** The desktop's self-update state; sent after `ready` and on every change. Needs the "desktopUpdate" cap. */
  | { t: "update"; update: DesktopUpdate }
  | { t: "profiles"; profiles: ProfileInfo[]; defaultLoggedIn?: (Record<ProfileCli, boolean> & { accounts?: ProfileAccounts; entries?: ProfileEntryWire[] }) | null }
  | { t: "notify"; title: string; body: string; tabId?: string }
  /** Every chat tab of the desktop, sent on connect and whenever one changes. */
  | { t: "chats"; chats: ChatInfo[] }
  /** Events of a chat followed with `chatopen` (src/chat/chatTypes.ts ChatEvent):
   * `replay` = the answer to `chatopen` (every event after its `afterSeq`), then live batches. */
  | { t: "chatevents"; chatId: string; events: unknown[]; replay: boolean; /** A replay split over several messages: more follows. Absent = this one is the last. */ partial?: boolean; /** Only on the replay of a `paged` open: older events than these exist. */ hasMore?: boolean; /** With `hasMore`: `seq` of the first event sent, the `beforeSeq` of the next `chatolder`. */ firstSeq?: number }
  /** The answer to `chatolder` (needs "chatPaging"): that page's events in `seq` order, possibly over several messages (`partial`). */
  | { t: "chatolder"; chatId: string; events: unknown[]; partial?: boolean; hasMore: boolean; firstSeq: number }
  /** The agent view plugins a phone may show (only those listing "phone" or "tablet"). */
  | { t: "views"; views: ViewPackage[] }
  /** One chunk of a view plugin's file, base64; chunks of one file arrive in order. */
  | { t: "viewfile"; viewId: string; hash: string; path: string; offset: number; total: number; data: string }
  /** Reply to `linkpreview`; `preview` is null when there is none (or the desktop's setting is "never"). Needs the "linkPreview" cap, which is not in `RemoteCap`: an older desktop just lacks previews, nothing to warn about. */
  | { t: "linkpreview"; url: string; preview: LinkPreview | null }
  /** Reply to `mcpicon`: the server's icon as a data: URI, or null. Needs the "mcpIcon" cap (not in `RemoteCap`). */
  | { t: "mcpicon"; server: string; icon: string | null }
  /** Reply to `agentinsight`; `key` is the requested `ptyId` or `chatId` verbatim. Each part is null/absent when the desktop cannot read it (no session yet, an agent it cannot inspect, WSL...). Needs the "agentInsight" cap. */
  | { t: "agentinsight"; key: string; cli?: string | null; context?: { used: number; window: number; model?: string } | null; usage?: AgentSessionUsage | null; tools?: AgentToolsInfo | null }
  /** Reply to `chatcacheinfo`: the cache lifetime in ms and the ISO-8601 time of the last model call; both null/absent when the desktop cannot read them (not Claude, no session, no transcript). Needs the "chatCacheInfo" cap, which is not in `RemoteCap`. */
  | { t: "chatcacheinfo"; chatId: string; ttlMs?: number | null; lastCallAt?: string | null }
  /** Reply to `chatconnectors` and `chatconnectorset`: the connectors that apply to the chat (empty for an agent Flowcode does not manage). Needs the "chatConnectors" cap. */
  | { t: "chatconnectors"; chatId: string; connectors: ChatConnector[] }
  /** Reply to `chathandoffhistory`: the session's raw chat events (as `chatevents` carries them), null when none are saved. Needs the "chatHandoff" cap. */
  | { t: "chathandoffhistory"; sessionId: string; events: unknown[] | null }
  /** One chunk of an image of a chat (reply to `chatimage`), base64; `key` is the requested `id`, else the requested `path`, verbatim. A missing or unreadable one is a single message with `total: 0, missing: true`; an empty file is one chunk with `total: 0`. Needs the "chatImage" cap, which is not in `RemoteCap`: an older desktop just shows no images. */
  | { t: "chatimage"; key: string; offset: number; total: number; data: string; mime?: string; missing?: boolean }
  /** Remote dictation (see docs/design/remote-dictation-protocol.md). Needs the "dictation" cap, which is not in `RemoteCap`: an older desktop just leaves the phone on Android's recognizer. */
  | { t: "dictready"; session: string }
  | { t: "dictpartial"; session: string; text: string }
  | { t: "dictfinal"; session: string; text: string }
  | { t: "dictend"; session: string; reason: "done" | "cancelled" | "error"; code?: "model-missing" | "busy" | "failed"; message?: string }
  | { t: "pong" };

/** Which tab a `tabop` acts on. */
type TabTarget = { ptyId: string } | { chatId: string };
/** `tabop` actions (`tabOps` cap; `color` and the `group*` / `ungroup` ones need `tabDeco`): `notify` `on: false` mutes; `move` `index` is the position in the tab's window strip, terminals and chats together (at most 1000). */
type TabOp = { kind: "duplicate" } | { kind: "notify"; on: boolean } | { kind: "move"; index: number; /** The group the tab ends up in ("" = none); absent = left alone. Older desktops ignore it. */ group?: string; /** Moves the tab's whole group instead. */ wholeGroup?: boolean } | { kind: "groupCollapse"; collapsed: boolean } | { kind: "color"; color: string | null } | { kind: "groupNew" } | { kind: "groupMove"; groupId: string } | { kind: "ungroup" } | { kind: "groupUpdate"; name?: string; color?: string } | { kind: "groupDissolve" };

export type ClientMsg =
  | { t: "tabop"; target: TabTarget; op: TabOp }
  | { t: "browserop"; op: BrowserOp }
  | { t: "providerauth"; requestId: string; request: ProviderAuthRequest }
  | { t: "fs"; requestId: string; request: FsRequest }
  | { t: "git"; requestId: string; request: GitRequest }
  | { t: "history"; requestId: string; cwd: string }
  | { t: "historydelete"; requestId: string; items: HistoryDeleteItem[] }
  /** Names a saved session (empty: the agent's own title again). Needs the "chatInTab" cap. */
  | { t: "historyrename"; cli: string; sessionId: string; title: string }
  | { t: "stats"; requestId: string; todayStart: number }
  | { t: "resume"; cwd: string; sessionId: string; cli: string; wslDistro?: string | null; profile?: string | null; view?: "chat" | "terminal"; /** The chat whose tab shows the session; absent (or an older desktop) = the desktop picks the tab. */ inChat?: string }
  | { t: "list" }
  | { t: "open"; ptyId: string; cols?: number; rows?: number }
  | { t: "resize"; ptyId: string; cols: number; rows: number }
  | { t: "close"; ptyId: string }
  | { t: "input"; ptyId: string; data: string }
  | { t: "action"; id: string; ptyId?: string }
  /** Renames the desktop tab showing `ptyId`. */
  | { t: "rename"; ptyId: string; label: string }
  /** Closes the desktop tab showing `ptyId` (not the last one of its window). */
  | { t: "closetab"; ptyId: string }
  | { t: "ls"; ptyId: string; path?: string }
  | { t: "read"; ptyId: string; path: string }
  | { t: "set"; key: SettingKey; value: unknown }
  | ({ t: "profile" } & ProfileAction)
  /** Opens a new desktop terminal tab, in `cwd` (else the start folder), starting `cli` in it if given. */
  | {
      t: "newtab";
      /** Echoed in `tabopen`; sent only to a host with the "tabOpen" cap. */
      requestId?: string;
      cwd?: string;
      cli?: string;
      /** Account profile id; "" = the default one; absent = automatic. */
      profile?: string;
      /** A shell id from `shells` (needs "newTabShell"); absent = the host's default. */
      shell?: string;
      /** A one-line command for the new terminal (needs "newTabShell"; not with `cli`): run, or with `typeOnly` left typed on the prompt. */
      command?: string;
      typeOnly?: boolean;
    }
  | { t: "shells"; requestId: string }
  | { t: "hostinfo"; requestId: string }
  | { t: "move"; requestId: string; op: MoveOp }
  /** Follows a chat: the desktop answers with its events after `afterSeq`, then streams new ones. */
  | { t: "chatopen"; chatId: string; afterSeq: number; /** Needs "chatPaging": with `afterSeq` 0 only the newest page of the log is sent, older ones come with `chatolder`. */ paged?: boolean }
  /** Needs "chatPaging": the page of a followed chat's log before `beforeSeq`, answered with `chatolder`. */
  | { t: "chatolder"; chatId: string; beforeSeq: number }
  | { t: "chatclose"; chatId: string }
  | { t: "chatprompt"; chatId: string; text: string; requestId?: string; attachments?: ChatAttachmentRef[] }
  | { t: "chatcancel"; chatId: string }
  /** Edits the message scheduled for the usage limit's reset; `text: null` cancels it. */
  | { t: "chatresume"; chatId: string; text: string | null }
  /** Answers an agent's permission request; `optionId: null` cancels it. */
  | { t: "chatpermission"; chatId: string; requestId: unknown; optionId: string | null }
  /** Needs "agentMessages": answers the consent card of a message from another tab's agent (`_flowcode/peer_in`). */
  | { t: "peerdecide"; messageId: string; decision: "accept" | "always" | "decline" }
  /** Needs "browserConsent": answers the consent card of an agent's browser use (`_flowcode/browser_consent`); `choice` is one of the card's buttons. */
  | { t: "browserconsent"; consentId: string; choice: "full" | "read" | "deny" | "once" | "site" }
  /** Needs "agentMessages": how many messages the phone queued for the chat (count only), so other agents' messages wait behind them. */
  | { t: "chatqueuehint"; chatId: string; count: number }
  /** Answers an agent's question (`ask` event): `accept` with the form `content`, `decline` (skip) or `cancel`. */
  | { t: "chatask"; chatId: string; requestId: unknown; action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }
  | { t: "chatmode"; chatId: string; modeId: string }
  /** Switches the chat's agent to another model it offers (`ChatInfo.models`). */
  | { t: "chatmodel"; chatId: string; modelId: string }
  /** Switches the chat's agent to another thinking level it offers (`ChatInfo.thought`). */
  | { t: "chatthought"; chatId: string; value: string }
  /** Needs "chatDefaults": makes `value` what new chats of the chat's agent start with; null: the agent's own again. The next `chats` carries the outcome. */
  | { t: "chatdefault"; chatId: string; kind: "model" | "mode"; value: string | null }
  /** Pauses, resumes or clears the chat's goal (the actions it advertises in its `_flowcode/goal` event). */
  | { t: "chatgoal"; chatId: string; action: "pause" | "resume" | "clear" }
  /** Starts a fresh conversation in the chat's tab, as `/clear` does on the desktop: the tab stays. The chat keeps its `chatId` and gets a new `sessionId` when its agent can replace the session in place, otherwise it gets a new `chatId`. */
  | { t: "chatclear"; chatId: string }
  /** Moves the chat to another agent (`mode`: "summary", "transcript" or "native"); no reply, the chat comes back as a new tab. Needs the "chatHandoff" cap. */
  | { t: "chathandoff"; chatId: string; cli: string; profile: string | null; mode: "summary" | "transcript" | "native" }
  /** The saved earlier events of a chat that was handed over; answered with `chathandoffhistory`. Needs the "chatHandoff" cap. */
  | { t: "chathandoffhistory"; sessionId: string }
  /** Asks the desktop to check for an update of itself (answered with `update`). */
  | { t: "updatecheck" }
  /** Asks the desktop to download and install its update, then restart (refused with `error` unless the user allowed it). */
  | { t: "updateinstall" }
  /** The agent CLIs of the host and their versions (answered with `agentversions`); allowed for every account. `force` skips the 12 hour cache. Needs "agentAdmin". */
  | { t: "agentversions"; requestId: string; force?: boolean }
  /** Installs or updates an agent in the host's shared install, administrators only (answered with `agentop`, then `agentversions`). `version` defaults to the latest. Needs "agentAdmin". */
  | { t: "agentinstall"; requestId: string; id: string; version?: string }
  /** Removes an agent from the host's shared install, administrators only (answered with `agentop`, then `agentversions`). Needs "agentAdmin". */
  | { t: "agentuninstall"; requestId: string; id: string }
  /** Hands the chat's session over to a desktop terminal tab (as Ctrl+` does on the desktop). */
  | { t: "chatterminal"; chatId: string }
  /** Reopens the agent running in the terminal tab of `ptyId` as a chat tab on the same session (the reverse of `chatterminal`). */
  | { t: "terminalchat"; ptyId: string }
  /** An Enter on a bare agent CLI name typed in a remote terminal by a client whose default view is chat: the host opens it as a chat or, if it can't, sends the Enter. */
  | { t: "typedagent"; ptyId: string; line: string }
  /** Renames the desktop chat tab. */
  | { t: "chatrename"; chatId: string; label: string }
  /** Closes the desktop chat tab (not the last one of its window). */
  | { t: "chatclosetab"; chatId: string }
  /** Opens a new desktop chat tab for `cli` in `cwd` (else the start folder). */
  | { t: "newchat"; cli: string; /** As in `newtab`. */ requestId?: string; cwd?: string; /** "" = the default profile; absent = automatic. */ profile?: string; /** The chat whose tab takes the new conversation; absent (or an older desktop) = a new tab. */ inChat?: string }
  | { t: "views" }
  /** Asks for one file of a view plugin; answered with its `viewfile` chunks. */
  | { t: "viewfile"; viewId: string; path: string }
  /** Sent by the core itself when the app goes out of sight; listed for completeness. */
  /** The context, session usage and tools of the agent in a terminal tab (`ptyId`) or a chat (`chatId`), exactly one of the two; answered with `agentinsight`. Needs the "agentInsight" cap. */
  | { t: "agentinsight"; ptyId?: string; chatId?: string }
  /** The prompt-cache lifetime and last model call of a Claude chat; answered with `chatcacheinfo`. Needs the "chatCacheInfo" cap, which is not in `RemoteCap`: an older desktop leaves the phone on the 5-minute default, nothing to warn about. */
  | { t: "chatcacheinfo"; chatId: string }
  /** The MCP connectors the chat's agent loads; answered with `chatconnectors`. Needs the "chatConnectors" cap. */
  | { t: "chatconnectors"; chatId: string }
  /** Switches one of the chat's connectors (`id` from `chatconnectors`); answered with a fresh `chatconnectors` (an `error` when it fails). The agent reads its files when it starts: see `chatreopen`. */
  | { t: "chatconnectorset"; chatId: string; id: string; on: boolean }
  /** Reopens the chat: the agent restarts on the same session (the chat gets a new `chatId` in the same tab), re-reading its connectors. */
  | { t: "chatreopen"; chatId: string }
  /** The preview of a link in a chat (answered with `linkpreview`). */
  | { t: "linkpreview"; url: string }
  /** The icon of an MCP server named in a chat's tool calls; answered with `mcpicon`. Needs the "mcpIcon" cap. */
  | { t: "mcpicon"; chatId?: string; server: string }
  /** An image of a chat, by the `id` the desktop stored it under or by `path` (a file on the chat's PC, resolved against its cwd/WSL) or by web `url` (downloaded by the desktop only if its `chatWebImages` setting is on, else `missing`; the reply `key` is the url); answered with `chatimage` chunks. Needs the "chatImage" cap (not in `RemoteCap`); `url` also needs "chatWebImages". */
  | { t: "chatimage"; chatId?: string; id?: string; path?: string; url?: string; requestId?: string }
  /** Starts a remote dictation: the desktop's Whisper transcribes the audio streamed on a `dictaudio` stream. `language` is only a hint. Needs the "dictation" cap. */
  | { t: "dictstart"; session: string; language?: string }
  /** End of speech: transcribe what was sent, then `dictend` "done". */
  | { t: "dictstop"; session: string }
  /** Drop the session; `dictend` "cancelled". */
  | { t: "dictcancel"; session: string }
  | { t: "background"; on: boolean }
  | { t: "ping" };

/** The desktop browser's tabs as the phone mirrors them (`browsertabs`). See docs/design/mobile-browser-tabs-plan.md. */
export interface BrowserTabsSnapshot {
  pages: BrowserTabPage[];
  /** The page the desktop shows (the phone marks it "PC"). */
  activeId: string | null;
  /** Dev servers detected in desktop terminals. */
  servers: { url: string; port: number; alive: boolean }[];
  /** The last open the phone asked for, so it can select the tab it gets. */
  opened: { nonce: string; pageId: string } | null;
}

export type BrowserTabPage =
  | { id: string; kind: "url"; url: string; canBack: boolean; canForward: boolean }
  /** `path`: absolute, on the desktop. */
  | { id: string; kind: "file"; path: string }
  /** `src`: an http(s) URL or an absolute desktop path. */
  | { id: string; kind: "pdf"; src: string };

/** A change the phone asks of the desktop's browser tabs (`browserop`). `openFile`'s `path` is relative to the chat's or terminal's folder. */
export type BrowserOp =
  | { op: "openUrl"; url: string; nonce: string }
  | { op: "openFile"; root: { chatId: string } | { ptyId: string }; path: string; nonce: string }
  | { op: "close"; id: string }
  | { op: "back"; id: string }
  | { op: "forward"; id: string }
  | { op: "navigate"; id: string; url: string };

/** `remote://browser-op` as the desktop backend emits it to the leader window: `openFile`'s path made absolute. */
export type BrowserOpEvent =
  | { op: "openUrl"; url: string; nonce: string }
  | { op: "openFile"; path: string; nonce: string }
  | { op: "close"; id: string }
  | { op: "back"; id: string }
  | { op: "forward"; id: string }
  | { op: "navigate"; id: string; url: string };
