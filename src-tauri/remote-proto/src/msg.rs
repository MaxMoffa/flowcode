//! Message types. Both enums are tagged by `"t"` (lowercase variant name) and
//! their fields are camelCase on the wire.

use serde::{Deserialize, Deserializer, Serialize};

/// A sequence number where a negative one means "none yet", i.e. 0.
fn seq_at_least_zero<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    // Through a JSON number: the tagged enum buffers its fields, and the buffer has no i128.
    let n = serde_json::Number::deserialize(d)?;
    match (n.as_u64(), n.as_i64()) {
        (Some(v), _) => Ok(v),
        (None, Some(v)) if v < 0 => Ok(0),
        _ => Err(serde::de::Error::custom(format!("invalid sequence number {n}"))),
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FsRequest {
    Roots,
    List { path: String },
    Read { path: String },
    Create { path: String, name: String, dir: bool },
    Rename { path: String, name: String },
    Move { path: String, destination: String },
    Delete { path: String },
    Write { path: String, text: String, version: String },
    /// Recursive name search under `path`, needs `fsSearch`. `dirs_only` keeps folders; `max_depth` caps the levels read (1: just `path`'s children).
    Search {
        path: String,
        query: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        dirs_only: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_depth: Option<u32>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        show_hidden: bool,
    },
    /// Copies the file or folder next to itself ("name copy.ext"), needs `fsExtra`. Answered with `Done` (the copy's path).
    Duplicate { path: String },
    /// What the explorer's Info dialog shows, needs `fsExtra`.
    Info { path: String },
}

/// Git panel operations, available only with the `git` capability.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum GitRequest {
    Toplevel { path: String },
    Status { root: String },
    Stage { root: String, paths: Vec<String> },
    Unstage { root: String, paths: Vec<String> },
    Commit { root: String, message: String },
    Discard { root: String, paths: Vec<String>, untracked: bool },
    Branches { root: String },
    Switch { root: String, name: String, create_from_remote: bool },
    Show { root: String, path: String, rev: String },
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct FsRoot {
    pub name: String,
    pub path: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FsResponse {
    Roots { roots: Vec<FsRoot> },
    List { path: String, parent: Option<String>, entries: Vec<LsEntry>, truncated: bool },
    File { path: String, text: String, truncated: bool, version: Option<String> },
    Done { path: String },
    Search { entries: Vec<FsHit> },
    /// The desktop's `get_file_info` result as is (snake_case: name, path, is_dir, size, entry_count, modified, created, permissions_mode, readonly).
    Info { info: serde_json::Value },
}

/// One match of an `FsRequest::Search`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct FsHit {
    pub name: String,
    pub path: String,
    pub dir: bool,
}

/// The tab a `TabOp` acts on: `{ "ptyId": .. }` or `{ "chatId": .. }`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum TabTarget {
    Pty { pty_id: String },
    Chat { chat_id: String },
}

/// Where a `BrowserOp::OpenFile` path is relative to: `{ "chatId": .. }` (the
/// chat's working folder) or `{ "ptyId": .. }` (the terminal tab's).
///
/// The wire format has no tag; a payload carrying both ids (or neither) is
/// refused instead of silently becoming one of them.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(untagged, rename_all_fields = "camelCase", try_from = "RawBrowserRoot")]
pub enum BrowserRoot {
    Pty { pty_id: String },
    Chat { chat_id: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBrowserRoot {
    pty_id: Option<String>,
    chat_id: Option<String>,
}

impl TryFrom<RawBrowserRoot> for BrowserRoot {
    type Error = &'static str;

    fn try_from(raw: RawBrowserRoot) -> Result<Self, Self::Error> {
        match (raw.pty_id, raw.chat_id) {
            (Some(pty_id), None) => Ok(BrowserRoot::Pty { pty_id }),
            (None, Some(chat_id)) => Ok(BrowserRoot::Chat { chat_id }),
            (Some(_), Some(_)) => Err("a browser root names either ptyId or chatId, not both"),
            (None, None) => Err("a browser root needs ptyId or chatId"),
        }
    }
}

/// A change the phone asks of the desktop's shared browser tabs (see
/// `ServerMsg::BrowserTabs`), available only with `browserTabs`. `OpenUrl` and
/// `Navigate` take http(s) URLs only; `OpenFile`'s `path` is relative to `root`.
/// `nonce` comes back in the snapshot's `opened`, so the phone finds the tab it got.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BrowserOp {
    OpenUrl { url: String, nonce: String },
    OpenFile { root: BrowserRoot, path: String, nonce: String },
    Close { id: String },
    Back { id: String },
    Forward { id: String },
    Navigate { id: String, url: String },
}

/// What a `TabOp` does: `duplicate`, `notify` (`on`: false mutes the tab's agent
/// notifications) or `move` (`index`: the new position in the tab's window strip,
/// terminals and chats together; at most 1000; with `group` / `wholeGroup`, see there) or `groupCollapse` (`collapsed`:
/// collapses or expands the group the target tab belongs to; ignored for an
/// ungrouped tab). With `tabDeco`: `color` (`color`: a tab colour name, null clears),
/// `groupNew` (a new group holding just the tab), `groupMove` (`groupId`: an
/// existing group of the tab's window), `ungroup`, `groupUpdate` (`name` /
/// `color` of the tab's group) and `groupDissolve` (the tabs stay).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum TabOp {
    Duplicate,
    Notify { on: bool },
    Move {
        index: u32,
        /// The group the tab ends up in there (`""` = none); absent = its group is left alone. Older desktops ignore it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        group: Option<String>,
        /// Moves the tab's whole group instead, to the side of the tab at `index`.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        whole_group: bool,
    },
    GroupCollapse { collapsed: bool },
    Color { color: Option<String> },
    GroupNew,
    GroupMove { group_id: String },
    Ungroup,
    GroupUpdate {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
    },
    GroupDissolve,
}

/// One saved agent session to delete (see `ClientMsg::HistoryDelete`).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryItem {
    pub cli: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wsl_distro: Option<String>,
}

/// One account of a profile in `ClientMsg::Profile` `entriesSet`: the profile's accounts in rotation order.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileEntrySpec {
    pub cli: String,
    pub account: String,
    pub rotate: bool,
}

/// One MCP connector of a chat as the phone shows it. Never carries env values, headers or urls.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatConnectorInfo {
    pub id: String,
    pub name: String,
    /// The agent CLI the entry belongs to.
    pub agent: String,
    /// `user` | `project` | `local`.
    pub scope: String,
    pub on: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub needs_login: bool,
    /// The config file that holds it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "t", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ClientMsg {
    /// Provider sign-in over the authenticated control channel. Never log the request.
    ProviderAuth { request_id: String, request: serde_json::Value },
    /// First message of a new device: trades the pairing code for a token.
    Pair { code: String, device_name: String },
    /// First message of a new device on a host with accounts, instead of `pair`: trades an account name and its
    /// password for a device token (answered with `paired` and `ready`, like `pair`). Never log it.
    Login { user: String, password: String, device_name: String },
    /// First message of a known device.
    Auth { token: String },
    List,
    /// What this phone can do beyond the base protocol, sent once after `ready`
    /// to a desktop that listed the matching capability. `compress`: it reads
    /// deflated frames (see `write_frame_with`), so the desktop may send them.
    Hello { caps: Vec<String> },
    /// Start streaming a pty (snapshot first). With `cols`/`rows` the pty is
    /// resized to the phone's screen while it stays open.
    Open {
        pty_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cols: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rows: Option<u16>,
    },
    Resize { pty_id: String, cols: u16, rows: u16 },
    Close { pty_id: String },
    /// Keystrokes, at most `MAX_INPUT_BYTES`.
    Input { pty_id: String, data: String },
    /// Run one of the actions the desktop published in `actions`.
    Action {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pty_id: Option<String>,
    },
    /// Rename the desktop tab showing `pty_id`, as the user would on the desktop. At most 128 bytes; blank is ignored.
    Rename { pty_id: String, label: String },
    /// Close the desktop tab showing `pty_id`, as the user would on the desktop. The last tab of a window is left open.
    CloseTab { pty_id: String },
    /// List a directory under the tab's working directory.
    Ls {
        pty_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    /// Read a text file under the tab's working directory.
    Read { pty_id: String, path: String },
    /// Standalone explorer, available only with `fileExplorer`.
    Fs { request_id: String, request: FsRequest },
    /// Git panel operation, available only with `git`.
    Git { request_id: String, request: GitRequest },
    /// Agent session history for the project at `cwd`, available only with `history`.
    History { request_id: String, cwd: String },
    /// Permanently delete saved agent sessions, available only with `historyDelete`. Sessions open in a tab are refused.
    HistoryDelete { request_id: String, items: Vec<HistoryItem> },
    /// Names a saved session in the history (an empty title: the agent's own again), available only with `chatInTab`. No reply unless it fails.
    HistoryRename { cli: String, session_id: String, title: String },
    /// Activity stats for the phone's widgets (local midnight in ms), available only with `stats`.
    Stats { request_id: String, today_start: u64 },
    /// Resume an agent session in a new desktop tab, available only with `resume`.
    Resume {
        cwd: String,
        session_id: String,
        cli: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        wsl_distro: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile: Option<String>,
        /// "chat" or "terminal": how the phone wants it opened (it picked it from a chat or a terminal). None: the desktop's choice.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        view: Option<String>,
        /// The chat whose tab shows the session (the one it showed goes on in the background); absent = the desktop picks the tab.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        in_chat: Option<String>,
    },
    /// Change one desktop setting the phone mirrors (see `ServerMsg::Settings`).
    /// The desktop validates `key` and the value's type and ignores anything else.
    Set { key: String, value: serde_json::Value },
    /// Manage the account profiles (see `ServerMsg::Profiles`). `op` is
    /// `create` (`name`, `color`, optional `copySettings`), `update` (`id`,
    /// `name`, `color`), `delete` (`id`, optional `deleteFiles`), `login`
    /// (`id`, `cli`: opens that CLI's sign-in in a new desktop terminal tab) or
    /// `logout` (`id`, `cli`). For `login` / `logout` an `id` of `""` is the
    /// default profile. With cap `profileAccounts` also `accountAdd` (`id`, `cli`:
    /// another account of that agent, then its sign-in), `accountRemove` (`ref`,
    /// `cli`) and `entriesSet` (`id`, `entries`: the profile's ordered accounts).
    Profile {
        op: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        copy_settings: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        delete_files: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cli: Option<String>,
        /// `accountRemove`: the profile ref of the account to remove.
        #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
        profile_ref: Option<String>,
        /// `entriesSet`: the new order and rotation flags.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entries: Option<Vec<ProfileEntrySpec>>,
    },
    /// Open a new terminal tab on the desktop, in `cwd` (else the shell's
    /// start folder) and, with `cli` (`claude`, `codex`, `vibe`), starting
    /// that agent in it. The phone sees it in the next `tabs`.
    NewTab {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cli: Option<String>,
        /// Account profile id to start the tab under; `""` = the default
        /// profile; absent = automatic (the folder's project default).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile: Option<String>,
        /// Shell id (`system`, `cmd`, `powershell`, `pwsh`, `wsl`, `wsl:<distro>`, `bash`, `zsh`, `sh`; see `Shells`) to start instead of the default one. Needs `newTabShell`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shell: Option<String>,
        /// A command line (single line, no control characters) for the new terminal: run, or with `type_only` left typed on the prompt. Needs `newTabShell`; ignored with `cli`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        type_only: bool,
        /// Asks to be told when the tab cannot open (`ServerMsg::TabOpen`), by a host with the `tabOpen` cap.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// The shells this desktop can start (`ServerMsg::Shells`), needs `newTabShell`.
    Shells { request_id: String },
    /// The desktop's machine facts for the new-tab banner (`ServerMsg::HostInfo`), needs `hostInfo`.
    HostInfo { request_id: String },
    /// Copying a project folder between computers (`ServerMsg::Move`), needs `projectMove`. The folder itself
    /// travels on the `projectpack` / `projectunpack` streams (see `PreviewTarget`).
    Move { request_id: String, op: MoveOp },
    /// Follow a chat: the desktop answers with its events after `after_seq`
    /// (`ServerMsg::ChatEvents` with `replay`), then streams the new ones.
    ChatOpen {
        chat_id: String,
        /// Desktop clients up to 0.31 sent `-1` for "nothing seen yet": read as 0.
        #[serde(deserialize_with = "seq_at_least_zero")]
        after_seq: u64,
        /// Needs `chatPaging`: with `after_seq` 0 the answer is only the newest
        /// page of the log (`ChatEvents.has_more` / `first_seq` say whether older
        /// ones exist), not all of it. Absent = the whole log, as before.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        paged: bool,
    },
    /// Needs `chatPaging`: the page of a followed chat's log before `before_seq`,
    /// answered with `ServerMsg::ChatOlder`.
    ChatOlder { chat_id: String, before_seq: u64 },
    ChatClose { chat_id: String },
    /// A prompt for the chat's agent, at most `MAX_INPUT_BYTES`.
    ChatPrompt {
        chat_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        /// Files uploaded beforehand on a `chatupload` stream; `text` may be empty.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        attachments: Vec<ChatAttachmentRef>,
    },
    ChatCancel { chat_id: String },
    /// Edit the message scheduled for the usage limit's reset, or cancel it (`text: None`).
    ChatResume { chat_id: String, text: Option<String> },
    /// Answer an agent's permission request; `option_id: None` cancels it.
    ChatPermission { chat_id: String, request_id: serde_json::Value, option_id: Option<String> },
    /// Answer the consent card of a message from another agent (`_flowcode/peer_in`, state `pending_consent`):
    /// `decision` is `accept`, `always` (this sender, until a restart) or `decline`. Only with `agentMessages`.
    PeerDecide { message_id: String, decision: String },
    /// Answer the consent card of an agent that wants to control Flowcode's in-app browser (`_flowcode/browser_consent`):
    /// `choice` is `full`, `read`, `deny`, `once` or `site`, whichever the card offers. Only with `browserConsent`.
    BrowserConsent { consent_id: String, choice: String },
    /// How many messages the user queued in the chat's composer on the phone (count only): messages from other
    /// agents wait behind them. Only with `agentMessages`.
    ChatQueueHint { chat_id: String, count: u32 },
    /// Answer an agent's form question (`Ask`): `action` is `accept` (with
    /// the form's `content`), `decline` or `cancel`.
    ChatAsk {
        chat_id: String,
        request_id: serde_json::Value,
        action: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<serde_json::Value>,
    },
    ChatMode { chat_id: String, mode_id: String },
    /// Switch the chat's agent to another of the models it offers (`ChatInfo::models`).
    ChatModel { chat_id: String, model_id: String },
    /// Switch the chat's agent to another of the thinking levels it offers (`ChatInfo::thought`).
    ChatThought { chat_id: String, value: String },
    /// Make `value` what new chats of the chat's agent start with (`kind`: `model` or `mode`); absent: the agent's own again.
    ChatDefault {
        chat_id: String,
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        value: Option<String>,
    },
    /// Pause, resume or clear the chat's goal (`action`: `pause`, `resume` or `clear`).
    ChatGoal { chat_id: String, action: String },
    /// Hand the chat's session over to a desktop terminal tab, as Ctrl+` does there.
    ChatTerminal { chat_id: String },
    /// Reopen the agent running in the terminal tab of `pty_id` as a chat tab on the same session (the reverse of `ChatTerminal`).
    TerminalChat { pty_id: String },
    /// An Enter on a line that is a bare agent CLI name, typed in a remote terminal by a client whose default view is chat. The host opens it as a chat or, if it can't, sends the Enter.
    TypedAgent { pty_id: String, line: String },
    /// Rename the chat tab, at most 128 characters.
    ChatRename { chat_id: String, label: String },
    /// Close the chat tab (not the last tab of its window).
    ChatCloseTab { chat_id: String },
    /// Start a fresh conversation in the chat's tab, as `/clear` does on the desktop (the tab keeps its id). The chat keeps its `chat_id` and gets a new `session_id` when its agent can replace the session in place, otherwise it comes back under a new `chat_id`.
    ChatClear { chat_id: String },
    /// Move the chat to another agent (`cli`, optionally account `profile`): `mode` is "summary", "transcript" or "native". The desktop window showing the chat does it.
    ChatHandoff { chat_id: String, cli: String, profile: Option<String>, mode: String },
    /// The saved earlier part of a chat that was handed over (answered with `ServerMsg::ChatHandoffHistory`).
    ChatHandoffHistory { session_id: String },
    /// A tab-strip action on a terminal or chat tab, available only with `tabOps`.
    TabOp { target: TabTarget, op: TabOp },
    /// Open, close or navigate one of the desktop's shared browser tabs, available only with `browserTabs`.
    BrowserOp { op: BrowserOp },
    /// Open a new desktop chat tab for `cli`, in `cwd` (else the shell's start folder).
    NewChat {
        cli: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
        /// Account profile id; `""` = the default profile; absent = automatic.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile: Option<String>,
        /// The chat whose tab takes the new conversation (the one it showed stays in the History); absent = a new tab.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        in_chat: Option<String>,
        /// Asks to be told when the chat is slow to open or cannot (`ServerMsg::TabOpen`), by a host with the `tabOpen` cap.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
    },
    /// List the agent view plugins a phone may show (answered with `ServerMsg::Views`).
    Views,
    /// Ask the desktop to check GitHub for a newer release (answered by `ServerMsg::Update`).
    UpdateCheck,
    /// Install the release the desktop last found, only if the user allowed it on the desktop.
    UpdateInstall,
    /// The agent CLIs of this host and their versions (answered with `ServerMsg::AgentVersions`). Needs `agentAdmin`.
    AgentVersions {
        request_id: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        force: bool,
    },
    /// Installs or updates an agent in the host's shared install (administrators only; answered with `AgentOp`
    /// progress lines and a final one). Needs `agentAdmin`.
    AgentInstall {
        request_id: String,
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<String>,
    },
    /// Removes an agent from the host's shared install (administrators only). Needs `agentAdmin`.
    AgentUninstall { request_id: String, id: String },
    /// One file of a view plugin, answered with its `ServerMsg::ViewFile` chunks.
    ViewFile { view_id: String, path: String },
    /// The preview of a link in a chat (answered with `ServerMsg::LinkPreview`).
    LinkPreview { url: String },
    /// The icon of an MCP server named in a chat's tool calls (answered with `ServerMsg::McpIcon`).
    McpIcon {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        server: String,
    },
    /// The agent panel data (context, usage, tools) of a terminal tab (`pty_id`)
    /// or of a chat (`chat_id`), answered with `ServerMsg::AgentInsight`.
    /// Exactly one of the two.
    AgentInsight {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pty_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
    },
    /// The prompt-cache lifetime and last model call of a Claude chat, answered with `ServerMsg::ChatCacheInfo`.
    ChatCacheInfo { chat_id: String },
    /// The MCP connectors the chat's agent loads (answered with `ServerMsg::ChatConnectors`).
    ChatConnectors { chat_id: String },
    /// Switch one of the chat's connectors (`id` from `ChatConnectors`) on or off; answered with a fresh `ServerMsg::ChatConnectors`.
    ChatConnectorSet { chat_id: String, id: String, on: bool },
    /// Reopen the chat (the agent restarts on the same session) so it re-reads its connectors.
    ChatReopen { chat_id: String },
    /// An image of a chat (answered with `ServerMsg::ChatImage` chunks): a stored
    /// one by `id`, or a file the agent mentioned by `path` (resolved in the
    /// chat `chat_id`'s folder), or a web image by `url` (fetched by the desktop,
    /// only if its setting allows). Exactly one of `id`, `path` and `url`.
    ChatImage {
        /// With chatImageRequestId, echoed as the reply key.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        url: Option<String>,
    },
    /// Starts a remote dictation: the desktop's Whisper transcribes the audio the
    /// phone streams on a `dictaudio` stream. Answered with `dictready`, or with
    /// `dictend` (reason "error") if it can't start. `language` is a hint, used
    /// only when the desktop has no language of its own set. Needs "dictation".
    DictStart {
        session: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        language: Option<String>,
    },
    /// End of speech: transcribe what was sent, then end ("done").
    DictStop { session: String },
    /// Drops the session and whatever is left of its audio ("cancelled").
    DictCancel { session: String },
    /// The phone is in the background: send only notifications until it says
    /// otherwise (`on: false`).
    Background { on: bool },
    /// Answers `hostrelay`: the relay with this fingerprint (`RelaySpec::fingerprint`) is stored, so the desktop may
    /// move to it.
    RelayAck { fingerprint: String },
    Ping,
}

/// Why a remote dictation ended.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DictEndReason {
    Done,
    Cancelled,
    Error,
}

/// One step of copying a project folder, in `ClientMsg::Move`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum MoveOp {
    /// Counts what `path` would send and registers a pack job: the answer's `token` opens the `projectpack` stream.
    /// `exclude` leaves out git-ignored / regenerable folders; `target_os` (`windows`, `macos`, `linux`) lets the
    /// host tell which names the target cannot hold (those files are then not sent).
    Estimate {
        path: String,
        #[serde(default = "yes")]
        exclude: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target_os: Option<String>,
    },
    /// Reserves room for `bytes` under `dest_name` (made unique: `name (2)`) and opens an unpack job: the answer's
    /// `token` opens the `projectunpack` stream. `dest_dir` picks the parent folder on a host without accounts
    /// (a host with accounts always uses the account's `~/progetti`).
    Prepare {
        dest_name: String,
        bytes: u64,
        #[serde(default)]
        files: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dest_dir: Option<String>,
    },
    /// After the unpack stream ended: compares the manifest hash of what was written with the sender's, and
    /// only then moves the staging folder into place.
    Finish { token: String, manifest_hash: String },
    /// Drops a job; an unpack job's staging folder is deleted. For a pack job's token it also forgets what
    /// `DeleteSource` needs.
    Cancel { token: String },
    /// Deletes the folder a pack job (the `token` of `Estimate`) packed, and only that folder, and only when it
    /// was packed whole and nothing in it changed since the estimate (the host walks it again and compares).
    /// The caller has verified the copy first (`Finish`); the host cannot know.
    DeleteSource { token: String },
    /// Reads the saved Claude and Codex chats of the project at `path` into an archive the host keeps for
    /// `HistoryChunk` reads (at most 32 MiB compressed). Other agents' chats are not included.
    ExportHistory { path: String },
    /// One piece (up to 384 KiB, base64) of an archive `ExportHistory` made, from byte `offset`.
    HistoryChunk { token: String, offset: u64 },
    /// Uploads an archive in pieces and, with `last`, writes its chats for the project now at `new_path`
    /// (the first piece has no `token`; the answer names it). The `cwd` of every line is rewritten to
    /// `new_path`; a chat whose id already exists there is left alone.
    ImportHistory {
        new_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        data: String,
        #[serde(default)]
        last: bool,
    },
}

fn yes() -> bool {
    true
}

/// The answer to a `MoveOp`, in `ServerMsg::Move`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum MoveResult {
    /// `symlink_issues` / `name_issues`: up to 50 example paths each.
    Estimate {
        token: String,
        files: u64,
        bytes: u64,
        has_git: bool,
        dirty: bool,
        symlink_issues: Vec<String>,
        name_issues: Vec<String>,
        /// What the exclusions left out.
        excluded_files: u64,
    },
    Prepare { token: String, dest_path: String, dest_name: String },
    Finish { verified: bool, dest_path: String, manifest_hash: String },
    Cancelled,
    /// The source folder is gone.
    SourceDeleted,
    /// An archive is ready for `HistoryChunk` reads: `bytes` long, holding `sessions` chats.
    HistoryReady { token: String, bytes: u64, sessions: u64 },
    HistoryData { data: String, done: bool },
    /// `done` is false until the last piece arrived; then `imported` / `skipped` (already there) count chats.
    HistoryImported { token: String, done: bool, imported: u64, skipped: u64 },
}

/// The account of a connection to a host with accounts (`ServerMsg::Ready`).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadyUser {
    pub name: String,
    pub display: String,
    pub default_agent: Option<String>,
    pub home: String,
    pub role: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(tag = "t", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ServerMsg {
    /// Actionable provider error, only delivered to phones that advertise providerAuth.
    ProviderAuthRequired {
        cli: String,
        profile: Option<String>,
        /// The account it concerns on a host with accounts: who it is delivered to, never on the wire.
        #[serde(skip)]
        user: Option<String>,
    },
    /// How a `newtab` / `newchat` is going. Only sent for a request carrying requestId, by hosts with the `tabOpen`
    /// cap. `state` is `"download"` (the agent's chat component is being fetched, first time only) or `"failed"`
    /// (`auth`: the agent wants a sign-in).
    TabOpen {
        request_id: String,
        state: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        auth: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    /// A correlated provider-auth result; secrets are never returned.
    ProviderAuth { request_id: String, state: Option<serde_json::Value>, error: Option<String> },
    /// Only sent for a prompt carrying requestId; old clients never receive it.
    ChatPromptAck {
        chat_id: String,
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    /// Reply to `pair`. The token is shown to the phone once; keep it.
    Paired { token: String, device_name: String },
    /// Reply to a successful `auth` (or to `pair`, right after `paired`).
    /// `app_version`, `proto` and `caps` tell the phone what this desktop can
    /// do (see `PROTOCOL_VERSION` / `CAPABILITIES`); a desktop that predates
    /// them sends none, which the phone reads as "old".
    Ready {
        device_name: String,
        host_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app_version: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        proto: Option<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        caps: Vec<String>,
        /// Who the connection is, on a host with accounts (a desktop app that logged in).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<ReadyUser>,
    },
    Error {
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pty_id: Option<String>,
        /// The chat a chat-scoped request was about (open, older page, prompt...), so a client can
        /// settle that chat's state. Absent for everything else, and from older desktops.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        chat_id: Option<String>,
        /// The server closes the connection after a fatal error.
        fatal: bool,
    },
    /// The size of a pty changed (a client's size claim applied or released, or the desktop's own
    /// window resized it). Only sent to connections that advertised the `resized` capability and
    /// follow the pty.
    Resized { pty_id: String, cols: u16, rows: u16 },
    Tabs { tabs: Vec<Tab> },
    /// The desktop's current screen for a pty, sent right after `open`.
    Snapshot { pty_id: String, data: String, cols: u16, rows: u16 },
    Output { pty_id: String, data: String },
    Exit { pty_id: String },
    /// An event of the app itself for the terminal `pty_id` (what the desktop's tab gets as
    /// `PtyEvent::Ext`): what its agent does through Flowcode's MCP tools. `method` is one of
    /// `_flowcode/open`, `_flowcode/call`, `_flowcode/delegate`, `_flowcode/delegate_request`,
    /// `_flowcode/delegate_request_resolved`, and with `agentMessages` `_flowcode/peer_in` / `_flowcode/peer_out` (the
    /// messages the tab's agent received / sent). A phone that predates it skips the frame (unknown tag); an older
    /// phone ignores the methods it does not know.
    Ext { pty_id: String, method: String, params: serde_json::Value },
    Usage { items: Vec<UsageItem> },
    Actions { actions: Vec<Action> },
    /// `truncated`: the folder had more entries than were listed (absent from older desktops: false).
    Ls {
        pty_id: String,
        path: String,
        entries: Vec<LsEntry>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        truncated: bool,
    },
    File { pty_id: String, path: String, text: String, truncated: bool },
    Fs {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        response: Option<FsResponse>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Reply to `git`: the operation's JSON result (`null` for none) or an error.
    Git {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Reply to `history`: `{roots, claude, codex, vibe, opencode}` or an error.
    History {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Reply to `historyDelete`: `{deleted: [sessionId], failed: [{sessionId, error}]}` or an error.
    HistoryDelete {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Reply to `move`: the step's result or an error.
    Move {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<MoveResult>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// How far a pack or unpack job (`token`) has come: raw bytes and files so far. Sent about twice a second
    /// to the connection that opened the job.
    MoveProgress { token: String, bytes: u64, files: u64 },
    /// Reply to `shells`: a JSON array of `{id, label}` (the desktop's `list_shell_options`) or an error.
    Shells {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Reply to `hostinfo`: the desktop's `system_info` JSON (`os_name`, `os_version`, `arch`, `memory_total`, `memory_available`, `disk`) or an error.
    HostInfo {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Reply to `stats`: `{days, streak, todayMinutes}` or an error.
    Stats {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// The desktop settings the phone mirrors, as one JSON object. Sent after
    /// `ready` once the desktop has published them, and again on every change.
    Settings { settings: serde_json::Value },
    /// The desktop's browser tabs, as one JSON object (the shared `BrowserTabsSnapshot`:
    /// `{pages, activeId, servers, opened}`). Sent after `ready` once the desktop has
    /// published them, and again on every change. Needs `browserTabs`.
    BrowserTabs { tabs: serde_json::Value },
    /// The relay of its own the desktop uses (`current`; absent: the public ones) and the one it moves to once every
    /// device knows it (`next`). Sent after a `hello` with `hostRelay` and on every change; the client stores both and
    /// answers `relayack` for `next`, or else `current`. They hold access tokens: never log them, never hand them to a
    /// page.
    HostRelay {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current: Option<crate::RelaySpec>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next: Option<crate::RelaySpec>,
    },
    /// The desktop's update state, as one JSON object:
    /// `{state, version?, currentVersion?, notes?, size?, stage?, downloaded?, total?, error?, allowed}`.
    /// `allowed` tells whether the user lets phones install updates.
    Update { update: serde_json::Value },
    /// Reply to `agentversions`, and again after every finished install or removal: `agents` is the host's report
    /// entries (`{id, installed, latest, source, canUpdate, command, notesUrl, news, wsl, wslDistro, shared,
    /// canInstall}`; `source` is `"shared"` for the host's shared install).
    AgentVersions {
        request_id: String,
        agents: Vec<serde_json::Value>,
        #[serde(default)]
        checked_at_ms: u64,
        #[serde(default)]
        offline: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// Progress (`done: false`, one `line`) and the end (`done: true`, `ok`, and `error` when it failed) of an
    /// `agentinstall` / `agentuninstall`.
    AgentOp {
        request_id: String,
        id: String,
        done: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ok: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        line: Option<String>,
    },
    /// The account profiles, as a JSON array of
    /// `{id, name, color, loggedIn: {claude, codex, vibe, gemini, opencode, cline}}`. Sent after `ready`
    /// once the desktop has published them, and again on every change.
    /// `default_logged_in` is the default profile's `{claude, codex, vibe, gemini, opencode, cline}`
    /// login state, when the desktop knows it.
    Profiles {
        profiles: serde_json::Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_logged_in: Option<serde_json::Value>,
    },
    /// A desktop notification mirrored to phones; `tab_id` matches
    /// `Tab::tab_id` when it is about a tab.
    Notify {
        title: String,
        body: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tab_id: Option<String>,
    },
    /// Every chat tab of the desktop, sent after `ready` and on every change.
    Chats { chats: Vec<ChatInfo> },
    /// Events of a chat followed with `chatopen`, in `seq` order. `replay`
    /// marks the answer to `chatopen` (possibly split over several messages),
    /// `false` the live ones after it. Each event is a `ChatEvent` of src/chat.
    ChatEvents {
        chat_id: String,
        events: Vec<serde_json::Value>,
        replay: bool,
        /// A replay split over several messages: more of it follows this one.
        /// Absent (an older desktop) = this is the whole message / the last.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        partial: bool,
        /// Only on the replay of a `paged` open: older events than these exist.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        has_more: Option<bool>,
        /// Only with `has_more`: `seq` of the first event sent (0 if none), the
        /// `before_seq` of the next `ChatOlder`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        first_seq: Option<u64>,
    },
    /// The answer to `ChatOlder`: that page's events in `seq` order (possibly
    /// over several messages: `partial` = more follow), `has_more` / `first_seq`
    /// as in `ChatEvents`.
    ChatOlder {
        chat_id: String,
        events: Vec<serde_json::Value>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        partial: bool,
        has_more: bool,
        first_seq: u64,
    },
    /// The agent view plugins a phone may show.
    Views { views: Vec<ViewPackage> },
    /// One chunk of a view plugin file (base64), `offset` and `total` in raw
    /// bytes; the chunks of a file arrive in order.
    ViewFile { view_id: String, hash: String, path: String, offset: u64, total: u64, data: String },
    /// Reply to `linkpreview`: what the desktop read from the page (the JSON
    /// shape of the shared `LinkPreview`), or null if there is none.
    LinkPreview { url: String, preview: Option<serde_json::Value> },
    /// Reply to `mcpicon`: the server's icon as a `data:` URI, or null.
    McpIcon { server: String, icon: Option<String> },
    /// Reply to `agentinsight`. `key` is the requested `pty_id` / `chat_id`,
    /// verbatim. `usage` and `tools` are the JSON of the desktop's
    /// `SessionUsage` / `AgentTools`; each is left out when it can't be read.
    AgentInsight {
        key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cli: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        context: Option<TabContext>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tools: Option<serde_json::Value>,
    },
    /// Reply to `chatcacheinfo`. `ttl_ms` is the prompt-cache lifetime and
    /// `last_call_at` the ISO-8601 time of the last model call; both are left
    /// out when unreadable (not Claude, no session, no transcript).
    ChatCacheInfo {
        chat_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_call_at: Option<String>,
    },
    /// Reply to `chatconnectors` / `chatconnectorset`: the connectors that apply to the chat (its agent, folder and profile).
    ChatConnectors { chat_id: String, connectors: Vec<ChatConnectorInfo> },
    /// Reply to `chathandoffhistory`: the session's raw chat events, `null` when none are saved.
    ChatHandoffHistory { session_id: String, events: Option<Vec<serde_json::Value>> },
    /// One chunk of a chat image (base64), `offset` and `total` in raw bytes,
    /// in order. `key` is the requested `id` (else `path`), verbatim. `mime` is
    /// known for files only. `missing`: no such image (one chunk, no data).
    ChatImage {
        key: String,
        offset: u64,
        total: u64,
        data: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        mime: Option<String>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        missing: bool,
    },
    /// The model of remote dictation `session` is loaded: audio is welcome.
    DictReady { session: String },
    /// The words of the phrase being spoken so far (refreshed as it goes; "…"
    /// while a phrase is being transcribed with no preview yet; "" clears it).
    DictPartial { session: String, text: String },
    /// A phrase settled; it also clears the partial.
    DictFinal { session: String, text: String },
    /// The last message of a session. `code` ("model-missing", "busy" or
    /// "failed") and `message` (human text) go with reason "error".
    DictEnd {
        session: String,
        reason: DictEndReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Pong,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tab {
    pub pty_id: String,
    pub tab_id: String,
    /// Label of the desktop window showing the tab.
    pub window: String,
    pub label: String,
    pub cwd: String,
    /// Agent running in the tab (`claude`, `codex`, `vibe`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<String>,
    /// Account profile the agent runs under (absent: the default one, or no agent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    /// The agent's session id, once known: the phone's History matches the tab to its saved session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// `busy` / `idle` / `waiting`, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub cols: u16,
    pub rows: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<TabContext>,
    /// Position of the tab in its window's strip, counted over terminals and
    /// chats together (absent from an older desktop).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<u32>,
    /// `false` when the tab's agent notifications are muted; absent: on or unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify: Option<bool>,
    /// The tab's colour (`red`, `orange`, `yellow`, `green`, `teal`, `blue`, `purple`, `pink`, `grey`); absent: none, or an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// The group the tab belongs to; absent: none, or an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<TabGroupWire>,
}

/// A tab group of a desktop window: tabs with the same `id` are one group.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabGroupWire {
    pub id: String,
    /// May be empty (an unnamed group).
    pub name: String,
    /// A colour name as `Tab::color`.
    pub color: String,
    pub collapsed: bool,
}

/// A desktop chat tab (an agent hosted over ACP) a phone can follow.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatInfo {
    pub chat_id: String,
    pub tab_id: String,
    /// Label of the desktop window showing the tab.
    pub window: String,
    pub label: String,
    /// `claude`, `codex`, `vibe`, `gemini`, `opencode` or `cline`.
    pub agent: String,
    pub cwd: String,
    /// Account profile the agent runs under (absent: the default one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// `starting` / `idle` / `busy` / `waiting` / `exited`, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// The ACP `modes` object the agent announced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modes: Option<serde_json::Value>,
    /// The models the agent offers, normalized from either ACP API:
    /// `{ currentModelId, availableModels: [{ modelId, name, description?, group? }] }`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<serde_json::Value>,
    /// The thinking levels the agent offers (they follow the model):
    /// `{ currentId, available: [{ id, name, description? }] }`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought: Option<serde_json::Value>,
    /// What a new chat of the agent starts with: `{ model, mode }` (ids the chat offers, or null). Absent from an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub defaults: Option<serde_json::Value>,
    /// Position of the tab in its window's strip, counted over terminals and
    /// chats together (absent from an older desktop).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<u32>,
    /// `false` when the tab's notifications are muted; absent: on or unknown
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notify: Option<bool>,
    /// When the chat last changed status (ms since the epoch, desktop
    /// clock): phones list idle and ended chats most recent first. Absent
    /// from an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_at: Option<u64>,
    /// The chat's account switches, oldest first: `[{ at, reason: "limit" | "manual", from, to, afterUser?, resetAt?, failed? }]`
    /// (`from` / `to` are display names). Absent: none, or an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotations: Option<serde_json::Value>,
    /// The tab's colour (`red`, `orange`, `yellow`, `green`, `teal`, `blue`, `purple`, `pink`, `grey`); absent: none, or an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// The group the tab belongs to; absent: none, or an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<TabGroupWire>,
    /// The tab's other conversations, still running behind the one shown. Absent: none, or an older desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<Vec<BackgroundChat>>,
    /// The project whose history goes with the tab, when it isn't `cwd` (a conversation of a subfolder or worktree was picked there).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_cwd: Option<String>,
}

/// A conversation running behind the one its chat tab shows (see `ChatInfo::background`).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundChat {
    pub chat_id: String,
    pub session_id: String,
    pub label: String,
    pub agent: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    /// As `ChatInfo::status`.
    pub status: String,
}

/// An installed agent view plugin: its manifest plus what a phone needs to
/// cache it.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ViewPackage {
    pub id: String,
    pub kind: String,
    pub api_version: u32,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<std::collections::BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub entry: String,
    pub transport: String,
    pub devices: Vec<String>,
    pub permissions: Vec<String>,
    /// SHA-256 (hex) over the package's files: a phone re-downloads only when it changes.
    pub hash: String,
    pub files: Vec<ViewFileInfo>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ViewFileInfo {
    pub path: String,
    pub size: u64,
}

/// How full an agent's context window is (tokens).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabContext {
    pub used: u64,
    pub window: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageItem {
    pub plugin_id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    /// The profile's display name, so the phone can title its usage group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    /// The profile's color (CSS value), for the group's dot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_color: Option<String>,
    pub metrics: Vec<UsageMetric>,
}

/// Mirrors the desktop's usage metric; every field but `kind` is optional and
/// a client should ignore a `kind` it doesn't know.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageMetric {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// 0-1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    /// When the window resets, as the CLI worded it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sessions: Option<u64>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// The agent CLI the action launches ("claude", "codex", "vibe", "gemini", "opencode", "cline"): the phone draws its logo.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LsEntry {
    pub name: String,
    pub dir: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Windows' hidden attribute; dot-files are recognised by name on the phone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

#[cfg(test)]
mod tests {
    #[test]
    fn provider_auth_messages_keep_correlation_and_profile_scope() {
        use super::*;
        let request = serde_json::json!({ "t":"providerauth", "requestId":"auth-1", "request": {"op":"key","cli":"codex","profile":"work","apiKey":"invented-test-key","remote":true} });
        let parsed: ClientMsg = serde_json::from_value(request.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), request);
        let reply = ServerMsg::ProviderAuth { request_id: "auth-1".into(), state: Some(serde_json::json!({"cli":"codex","profile":"work","authenticated":true})), error: None };
        let wire = serde_json::to_value(&reply).unwrap();
        assert_eq!(wire["requestId"], "auth-1");
        assert_eq!(wire["state"]["profile"], "work");
        assert!(!wire.to_string().contains("invented-test-key"));
        assert_eq!(serde_json::from_value::<ServerMsg>(wire).unwrap(), reply);
        let required = ServerMsg::ProviderAuthRequired { cli: "claude".into(), profile: None, user: None };
        let wire = serde_json::to_value(&required).unwrap();
        assert_eq!(wire["t"], "providerauthrequired");
        assert!(wire["profile"].is_null());
        assert_eq!(serde_json::from_value::<ServerMsg>(wire).unwrap(), required);
    }
    #[test]
    fn standalone_explorer_preserves_request_ids_and_write_versions() {
        use super::*;
        let json = serde_json::json!({ "t": "fs", "requestId": "r1", "request": { "op": "write", "path": "C:/project/a.txt", "text": "new", "version": "sha256" } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let reply = ServerMsg::Fs { request_id: "r1".into(), response: Some(FsResponse::List { path: "C:/project".into(), parent: Some("C:/".into()), entries: vec![], truncated: false }), error: None };
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json["response"]["kind"], "list");
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);
    }
    #[test]
    fn chats_in_one_tab_round_trip() {
        use super::*;
        let json = serde_json::json!({ "t": "historyrename", "cli": "claude", "sessionId": "s1", "title": "Login" });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::HistoryRename { cli: "claude".into(), session_id: "s1".into(), title: "Login".into() });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let json = serde_json::json!({ "t": "resume", "cwd": "C:/p", "sessionId": "s1", "cli": "claude", "view": "chat", "inChat": "c1" });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let json = serde_json::json!({ "chatId": "c2", "sessionId": "s2", "label": "Parser", "agent": "codex", "cwd": "C:/p", "status": "busy" });
        let chat: BackgroundChat = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(chat).unwrap(), json);
    }
    #[test]
    fn git_history_and_resume_round_trip() {
        use super::*;
        let json = serde_json::json!({ "t": "git", "requestId": "g1", "request": { "op": "switch", "root": "C:/p", "name": "dev", "createFromRemote": true } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::Git { request_id: "g1".into(), request: GitRequest::Switch { root: "C:/p".into(), name: "dev".into(), create_from_remote: true } });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let json = serde_json::json!({ "t": "git", "requestId": "g2", "request": { "op": "discard", "root": "C:/p", "paths": ["a"], "untracked": false } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let reply = ServerMsg::Git { request_id: "g1".into(), result: Some(serde_json::json!({ "x": 1 })), error: None };
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "git", "requestId": "g1", "result": { "x": 1 } }));
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);
        let json = serde_json::json!({ "t": "history", "requestId": "h1", "cwd": "C:/p" });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let reply = ServerMsg::History { request_id: "h1".into(), result: None, error: Some("no".into()) };
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "history", "requestId": "h1", "error": "no" }));
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);
        let json = serde_json::json!({ "t": "historydelete", "requestId": "d1", "items": [{ "cli": "claude", "sessionId": "s1", "profile": "w" }] });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::HistoryDelete { request_id: "d1".into(), items: vec![HistoryItem { cli: "claude".into(), session_id: "s1".into(), profile: Some("w".into()), wsl_distro: None }] });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let reply = ServerMsg::HistoryDelete { request_id: "d1".into(), result: Some(serde_json::json!({ "deleted": ["s1"], "failed": [] })), error: None };
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "historydelete", "requestId": "d1", "result": { "deleted": ["s1"], "failed": [] } }));
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"resume","cwd":"C:/p","sessionId":"s1","cli":"claude"}"#).unwrap();
        assert_eq!(msg, ClientMsg::Resume { cwd: "C:/p".into(), session_id: "s1".into(), cli: "claude".into(), wsl_distro: None, profile: None, view: None, in_chat: None });
        let json = serde_json::to_value(ClientMsg::Resume { cwd: "/p".into(), session_id: "s".into(), cli: "codex".into(), wsl_distro: Some("Ubuntu".into()), profile: Some("w".into()), view: Some("chat".into()), in_chat: Some("c1".into()) }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "resume", "cwd": "/p", "sessionId": "s", "cli": "codex", "wslDistro": "Ubuntu", "profile": "w", "view": "chat", "inChat": "c1" }));
    }
    #[test]
    fn prompt_receipts_and_image_ids_expand_the_old_protocol() {
        let legacy: super::ClientMsg = serde_json::from_str(r#"{"t":"chatprompt","chatId":"c","text":"hello"}"#).unwrap();
        assert!(matches!(legacy, super::ClientMsg::ChatPrompt { request_id: None, .. }));
        let modern: super::ClientMsg = serde_json::from_str(r#"{"t":"chatprompt","chatId":"c","text":"hello","requestId":"123-id"}"#).unwrap();
        assert!(matches!(modern, super::ClientMsg::ChatPrompt { request_id: Some(id), .. } if id == "123-id"));
        let image: super::ClientMsg = serde_json::from_str(r#"{"t":"chatimage","chatId":"c","path":"a.png","requestId":"image-id"}"#).unwrap();
        assert!(matches!(image, super::ClientMsg::ChatImage { request_id: Some(id), .. } if id == "image-id"));
        assert!(matches!(legacy, super::ClientMsg::ChatPrompt { ref attachments, .. } if attachments.is_empty()));
        let json = r#"{"t":"chatprompt","chatId":"c","text":"","attachments":[{"id":"u","name":"a.txt","mime":"text/plain"}]}"#;
        let with: super::ClientMsg = serde_json::from_str(json).unwrap();
        assert!(matches!(&with, super::ClientMsg::ChatPrompt { attachments, .. } if attachments.len() == 1 && attachments[0].name == "a.txt" && attachments[0].note.is_none()));
        let noted = json.replace(r#""mime":"text/plain"}"#, r#""mime":"text/plain","note":"drawn on"}"#);
        assert!(matches!(serde_json::from_str(&noted).unwrap(), super::ClientMsg::ChatPrompt { attachments, .. } if attachments[0].note.as_deref() == Some("drawn on")));
        assert_eq!(serde_json::to_value(&with).unwrap(), serde_json::from_str::<serde_json::Value>(json).unwrap());
        let ack = super::ServerMsg::ChatPromptAck { chat_id: "c".into(), request_id: "123-id".into(), message: None };
        assert_eq!(serde_json::to_value(ack).unwrap(), serde_json::json!({"t":"chatpromptack","chatId":"c","requestId":"123-id"}));
    }
    use super::*;

    #[test]
    fn wire_shape_is_tagged_camel_case() {
        let json = serde_json::to_value(ClientMsg::Open { pty_id: "p1".into(), cols: Some(50), rows: None }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "open", "ptyId": "p1", "cols": 50 }));
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"pair","code":"c","deviceName":"Pixel"}"#).unwrap();
        assert_eq!(msg, ClientMsg::Pair { code: "c".into(), device_name: "Pixel".into() });
        let login: ClientMsg = serde_json::from_str(r#"{"t":"login","user":"max","password":"p","deviceName":"PC"}"#).unwrap();
        assert_eq!(login, ClientMsg::Login { user: "max".into(), password: "p".into(), device_name: "PC".into() });
        let json = serde_json::to_value(ServerMsg::Error { message: "no".into(), pty_id: None, chat_id: None, fatal: true }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "error", "message": "no", "fatal": true }));
        let json = serde_json::to_value(ServerMsg::Error { message: "no".into(), pty_id: None, chat_id: Some("c1".into()), fatal: false }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "error", "message": "no", "chatId": "c1", "fatal": false }));
        let old: ServerMsg = serde_json::from_str(r#"{"t":"error","message":"no","fatal":false}"#).unwrap();
        assert_eq!(old, ServerMsg::Error { message: "no".into(), pty_id: None, chat_id: None, fatal: false });
        let json = serde_json::to_value(ServerMsg::Resized { pty_id: "p".into(), cols: 80, rows: 24 }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "resized", "ptyId": "p", "cols": 80, "rows": 24 }));
        assert_eq!(serde_json::to_string(&ServerMsg::Pong).unwrap(), r#"{"t":"pong"}"#);
        let json = serde_json::to_value(ServerMsg::Notify { title: "T".into(), body: "B".into(), tab_id: Some("t1".into()) }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "notify", "title": "T", "body": "B", "tabId": "t1" }));
        let msg: ServerMsg = serde_json::from_str(r#"{"t":"notify","title":"T","body":"B"}"#).unwrap();
        assert_eq!(msg, ServerMsg::Notify { title: "T".into(), body: "B".into(), tab_id: None });
    }

    #[test]
    fn settings_messages_carry_free_form_json() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"set","key":"palette","value":"ocean"}"#).unwrap();
        assert_eq!(msg, ClientMsg::Set { key: "palette".into(), value: serde_json::json!("ocean") });
        let json = serde_json::to_value(ServerMsg::Settings { settings: serde_json::json!({ "a": 1 }) }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "settings", "settings": { "a": 1 } }));
    }

    #[test]
    fn agent_admin_messages_round_trip() {
        let versions = serde_json::json!({ "t": "agentversions", "requestId": "r1", "force": true });
        let parsed: ClientMsg = serde_json::from_value(versions.clone()).unwrap();
        assert_eq!(parsed, ClientMsg::AgentVersions { request_id: "r1".into(), force: true });
        assert_eq!(serde_json::to_value(&parsed).unwrap(), versions);
        assert_eq!(serde_json::to_string(&ClientMsg::AgentVersions { request_id: "r".into(), force: false }).unwrap(), r#"{"t":"agentversions","requestId":"r"}"#);
        let install: ClientMsg = serde_json::from_str(r#"{"t":"agentinstall","requestId":"r","id":"codex","version":"1.0.0"}"#).unwrap();
        assert_eq!(install, ClientMsg::AgentInstall { request_id: "r".into(), id: "codex".into(), version: Some("1.0.0".into()) });
        let gone: ClientMsg = serde_json::from_str(r#"{"t":"agentuninstall","requestId":"r","id":"codex"}"#).unwrap();
        assert_eq!(gone, ClientMsg::AgentUninstall { request_id: "r".into(), id: "codex".into() });
        let op = ServerMsg::AgentOp { request_id: "r".into(), id: "codex".into(), done: false, ok: None, error: None, line: Some("added 1 package".into()) };
        let wire = serde_json::to_value(&op).unwrap();
        assert_eq!(wire, serde_json::json!({ "t": "agentop", "requestId": "r", "id": "codex", "done": false, "line": "added 1 package" }));
        assert_eq!(serde_json::from_value::<ServerMsg>(wire).unwrap(), op);
        let report = ServerMsg::AgentVersions { request_id: "r".into(), agents: vec![serde_json::json!({ "id": "claude" })], checked_at_ms: 5, offline: false, error: None };
        let wire = serde_json::to_value(&report).unwrap();
        assert_eq!(wire["t"], "agentversions");
        assert_eq!(serde_json::from_value::<ServerMsg>(wire).unwrap(), report);
    }

    #[test]
    fn update_messages_round_trip() {
        assert_eq!(serde_json::to_string(&ClientMsg::UpdateCheck).unwrap(), r#"{"t":"updatecheck"}"#);
        assert_eq!(serde_json::to_string(&ClientMsg::UpdateInstall).unwrap(), r#"{"t":"updateinstall"}"#);
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"updateinstall"}"#).unwrap();
        assert_eq!(msg, ClientMsg::UpdateInstall);
        let update = serde_json::json!({ "state": "available", "version": "1.2.3", "allowed": false });
        let json = serde_json::to_value(ServerMsg::Update { update: update.clone() }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "update", "update": update }));
        let back: ServerMsg = serde_json::from_value(json).unwrap();
        assert_eq!(back, ServerMsg::Update { update });
    }

    #[test]
    fn profile_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r##"{"t":"profile","op":"create","name":"Work","color":"#112233","copySettings":true}"##).unwrap();
        assert_eq!(
            msg,
            ClientMsg::Profile {
                op: "create".into(),
                id: None,
                name: Some("Work".into()),
                color: Some("#112233".into()),
                copy_settings: Some(true),
                delete_files: None,
                cli: None,
                profile_ref: None,
                entries: None
            }
        );
        let json = serde_json::to_value(ServerMsg::Profiles { profiles: serde_json::json!([]), default_logged_in: None }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "profiles", "profiles": [] }));
        let json = serde_json::to_value(ServerMsg::Profiles { profiles: serde_json::json!([]), default_logged_in: Some(serde_json::json!({ "claude": true })) }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "profiles", "profiles": [], "defaultLoggedIn": { "claude": true } }));
    }

    #[test]
    fn ready_advertises_version_and_caps_but_old_ones_omit_them() {
        let old: ServerMsg = serde_json::from_str(r#"{"t":"ready","deviceName":"d","hostName":"h"}"#).unwrap();
        assert_eq!(old, ServerMsg::Ready { device_name: "d".into(), host_name: "h".into(), app_version: None, proto: None, caps: vec![], user: None });
        let json = serde_json::to_value(ServerMsg::Ready {
            device_name: "d".into(),
            host_name: "h".into(),
            app_version: Some("0.10.0".into()),
            proto: Some(2),
            caps: vec!["rename".into()],
            user: None,
        })
        .unwrap();
        assert_eq!(json, serde_json::json!({ "t": "ready", "deviceName": "d", "hostName": "h", "appVersion": "0.10.0", "proto": 2, "caps": ["rename"] }));
    }

    #[test]
    fn background_hint_round_trips() {
        let json = serde_json::to_value(ClientMsg::Background { on: true }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "background", "on": true }));
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"background","on":false}"#).unwrap();
        assert_eq!(msg, ClientMsg::Background { on: false });
    }

    #[test]
    fn tab_open_round_trips() {
        let json = serde_json::json!({ "t": "tabopen", "requestId": "r", "state": "failed", "auth": true, "message": "x" });
        let reply = ServerMsg::TabOpen { request_id: "r".into(), state: "failed".into(), auth: true, message: Some("x".into()) };
        assert_eq!(serde_json::to_value(&reply).unwrap(), json);
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);
        let plain = ServerMsg::TabOpen { request_id: "r".into(), state: "download".into(), auth: false, message: None };
        assert_eq!(serde_json::to_value(plain).unwrap(), serde_json::json!({ "t": "tabopen", "requestId": "r", "state": "download" }));
        let json = serde_json::json!({ "t": "newchat", "cli": "claude", "requestId": "r" });
        assert_eq!(serde_json::to_value(serde_json::from_value::<ClientMsg>(json.clone()).unwrap()).unwrap(), json);
    }

    #[test]
    fn newtab_round_trips() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"newtab","cwd":"C:\\x","cli":"claude","profile":"p1"}"#).unwrap();
        assert_eq!(msg, ClientMsg::NewTab { cwd: Some("C:\\x".into()), cli: Some("claude".into()), profile: Some("p1".into()), shell: None, command: None, type_only: false, request_id: None });
        let json = serde_json::to_value(ClientMsg::NewTab { cwd: None, cli: None, profile: None, shell: None, command: None, type_only: false, request_id: None }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "newtab" }));
        let json = serde_json::json!({ "t": "newtab", "cwd": "/p", "shell": "wsl:Ubuntu", "command": "make", "typeOnly": true });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::NewTab { cwd: Some("/p".into()), cli: None, profile: None, shell: Some("wsl:Ubuntu".into()), command: Some("make".into()), type_only: true, request_id: None });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
    }

    #[test]
    fn shells_hostinfo_and_extra_fs_ops_round_trip() {
        let json = serde_json::json!({ "t": "shells", "requestId": "s1" });
        assert_eq!(serde_json::to_value(serde_json::from_value::<ClientMsg>(json.clone()).unwrap()).unwrap(), json);
        let json = serde_json::json!({ "t": "hostinfo", "requestId": "i1" });
        assert_eq!(serde_json::to_value(serde_json::from_value::<ClientMsg>(json.clone()).unwrap()).unwrap(), json);
        let reply = ServerMsg::Shells { request_id: "s1".into(), result: Some(serde_json::json!([{ "id": "system", "label": "" }])), error: None };
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json["t"], "shells");
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);
        let reply = ServerMsg::HostInfo { request_id: "i1".into(), result: None, error: Some("no".into()) };
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "hostinfo", "requestId": "i1", "error": "no" }));
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), reply);

        let json = serde_json::json!({ "t": "fs", "requestId": "r", "request": { "op": "search", "path": "/p", "query": "a", "dirsOnly": true, "maxDepth": 3 } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::Fs { request_id: "r".into(), request: FsRequest::Search { path: "/p".into(), query: "a".into(), dirs_only: true, max_depth: Some(3), show_hidden: false } });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        for json in [serde_json::json!({ "op": "duplicate", "path": "/p/a" }), serde_json::json!({ "op": "info", "path": "/p/a" })] {
            let req: FsRequest = serde_json::from_value(json.clone()).unwrap();
            assert_eq!(serde_json::to_value(req).unwrap(), json);
        }
        for resp in [
            FsResponse::Search { entries: vec![FsHit { name: "a".into(), path: "/p/a".into(), dir: true }] },
            FsResponse::Info { info: serde_json::json!({ "name": "a", "is_dir": true }) },
        ] {
            let json = serde_json::to_value(&resp).unwrap();
            assert_eq!(serde_json::from_value::<FsResponse>(json).unwrap(), resp);
        }
        assert_eq!(serde_json::to_value(FsResponse::Search { entries: vec![] }).unwrap()["kind"], "search");
    }

    #[test]
    fn optional_fields_may_be_absent() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"open","ptyId":"p"}"#).unwrap();
        assert_eq!(msg, ClientMsg::Open { pty_id: "p".into(), cols: None, rows: None });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"action","id":"git"}"#).unwrap();
        assert_eq!(msg, ClientMsg::Action { id: "git".into(), pty_id: None });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"rename","ptyId":"p","label":"x"}"#).unwrap();
        assert_eq!(msg, ClientMsg::Rename { pty_id: "p".into(), label: "x".into() });
    }

    #[test]
    fn chat_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatopen","chatId":"c1","afterSeq":12}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatOpen { chat_id: "c1".into(), after_seq: 12, paged: false });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatopen","chatId":"c1","afterSeq":-1}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatOpen { chat_id: "c1".into(), after_seq: 0, paged: false });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatopen","chatId":"c1","afterSeq":0,"paged":true}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatOpen { chat_id: "c1".into(), after_seq: 0, paged: true });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatolder","chatId":"c1","beforeSeq":40}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatOlder { chat_id: "c1".into(), before_seq: 40 });
        let json = serde_json::to_value(ServerMsg::ChatOlder { chat_id: "c1".into(), events: Vec::new(), partial: false, has_more: true, first_seq: 40 }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "chatolder", "chatId": "c1", "events": [], "hasMore": true, "firstSeq": 40 }));
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"peerdecide","messageId":"m-1","decision":"always"}"#).unwrap();
        assert_eq!(msg, ClientMsg::PeerDecide { message_id: "m-1".into(), decision: "always".into() });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"browserconsent","consentId":"k-1","choice":"site"}"#).unwrap();
        assert_eq!(msg, ClientMsg::BrowserConsent { consent_id: "k-1".into(), choice: "site".into() });
        let json = serde_json::to_value(ClientMsg::ChatQueueHint { chat_id: "c1".into(), count: 2 }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "chatqueuehint", "chatId": "c1", "count": 2 }));
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatpermission","chatId":"c1","requestId":"a1","optionId":null}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatPermission { chat_id: "c1".into(), request_id: serde_json::json!("a1"), option_id: None });
        let json = serde_json::to_value(ClientMsg::ChatMode { chat_id: "c1".into(), mode_id: "plan".into() }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "chatmode", "chatId": "c1", "modeId": "plan" }));
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatmodel","chatId":"c1","modelId":"opus"}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatModel { chat_id: "c1".into(), model_id: "opus".into() });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatthought","chatId":"c1","value":"high"}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatThought { chat_id: "c1".into(), value: "high".into() });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatdefault","chatId":"c1","kind":"model","value":null}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatDefault { chat_id: "c1".into(), kind: "model".into(), value: None });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"newchat","cli":"claude"}"#).unwrap();
        assert_eq!(msg, ClientMsg::NewChat { cli: "claude".into(), cwd: None, profile: None, in_chat: None, request_id: None });
        let events = vec![serde_json::json!({ "seq": 1 })];
        let json = serde_json::to_value(ServerMsg::ChatEvents { chat_id: "c1".into(), events, replay: true, partial: false, has_more: None, first_seq: None }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "chatevents", "chatId": "c1", "events": [{ "seq": 1 }], "replay": true }));
        let info = ChatInfo {
            chat_id: "c1".into(),
            tab_id: "chat-1".into(),
            window: "main".into(),
            label: "Claude".into(),
            agent: "claude".into(),
            cwd: "/work".into(),
            profile: None,
            session_id: Some("s1".into()),
            status: Some("idle".into()),
            modes: None,
            models: None,
            thought: None,
            defaults: None,
            order: None,
            notify: None,
            active_at: None,
            rotations: None,
            color: None,
            group: None,
            background: None,
            project_cwd: None,
        };
        let json = serde_json::to_value(ServerMsg::Chats { chats: vec![info] }).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "t": "chats", "chats": [{
                "chatId": "c1", "tabId": "chat-1", "window": "main", "label": "Claude", "agent": "claude",
                "cwd": "/work", "sessionId": "s1", "status": "idle"
            }] })
        );
    }

    #[test]
    fn view_messages_round_trip() {
        assert_eq!(serde_json::to_string(&ClientMsg::Views).unwrap(), r#"{"t":"views"}"#);
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"viewfile","viewId":"timeline","path":"index.html"}"#).unwrap();
        assert_eq!(msg, ClientMsg::ViewFile { view_id: "timeline".into(), path: "index.html".into() });
        let chunk = ServerMsg::ViewFile {
            view_id: "timeline".into(),
            hash: "ab".into(),
            path: "index.html".into(),
            offset: 0,
            total: 5,
            data: "aGVsbG8=".into(),
        };
        assert_eq!(
            serde_json::to_value(chunk).unwrap(),
            serde_json::json!({ "t": "viewfile", "viewId": "timeline", "hash": "ab", "path": "index.html", "offset": 0, "total": 5, "data": "aGVsbG8=" })
        );
        let package = ViewPackage {
            id: "timeline".into(),
            kind: "agentView".into(),
            api_version: 1,
            label: "Timeline".into(),
            labels: None,
            description: None,
            version: None,
            author: None,
            entry: "index.html".into(),
            transport: "acp".into(),
            devices: vec!["phone".into()],
            permissions: vec![],
            hash: "ab".into(),
            files: vec![ViewFileInfo { path: "index.html".into(), size: 5 }],
        };
        let json = serde_json::to_value(&package).unwrap();
        assert_eq!(json["apiVersion"], 1);
        assert_eq!(json["files"], serde_json::json!([{ "path": "index.html", "size": 5 }]));
        assert!(json.get("labels").is_none());
        assert_eq!(serde_json::from_value::<ViewPackage>(json).unwrap(), package);
    }

    #[test]
    fn link_preview_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"linkpreview","url":"https://a.b"}"#).unwrap();
        assert_eq!(msg, ClientMsg::LinkPreview { url: "https://a.b".into() });
        let reply = ServerMsg::LinkPreview { url: "https://a.b".into(), preview: Some(serde_json::json!({ "url": "https://a.b", "title": "T" })) };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({ "t": "linkpreview", "url": "https://a.b", "preview": { "url": "https://a.b", "title": "T" } })
        );
        let none = ServerMsg::LinkPreview { url: "https://a.b".into(), preview: None };
        assert_eq!(serde_json::to_value(none).unwrap(), serde_json::json!({ "t": "linkpreview", "url": "https://a.b", "preview": null }));
    }

    #[test]
    fn mcp_icon_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"mcpicon","chatId":"c1","server":"notion"}"#).unwrap();
        assert_eq!(msg, ClientMsg::McpIcon { chat_id: Some("c1".into()), server: "notion".into() });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"mcpicon","server":"notion"}"#).unwrap();
        assert_eq!(msg, ClientMsg::McpIcon { chat_id: None, server: "notion".into() });
        let reply = ServerMsg::McpIcon { server: "notion".into(), icon: Some("data:image/png;base64,AA".into()) };
        assert_eq!(serde_json::to_value(reply).unwrap(), serde_json::json!({ "t": "mcpicon", "server": "notion", "icon": "data:image/png;base64,AA" }));
        let none = ServerMsg::McpIcon { server: "notion".into(), icon: None };
        assert_eq!(serde_json::to_value(none).unwrap(), serde_json::json!({ "t": "mcpicon", "server": "notion", "icon": null }));
    }

    #[test]
    fn agent_insight_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"agentinsight","ptyId":"p1"}"#).unwrap();
        assert_eq!(msg, ClientMsg::AgentInsight { pty_id: Some("p1".into()), chat_id: None });
        assert_eq!(serde_json::to_value(&msg).unwrap(), serde_json::json!({ "t": "agentinsight", "ptyId": "p1" }));
        let chat: ClientMsg = serde_json::from_str(r#"{"t":"agentinsight","chatId":"c1"}"#).unwrap();
        assert_eq!(chat, ClientMsg::AgentInsight { pty_id: None, chat_id: Some("c1".into()) });
        let reply = ServerMsg::AgentInsight {
            key: "p1".into(),
            cli: Some("claude".into()),
            context: Some(TabContext { used: 10, window: 100, model: Some("m".into()) }),
            usage: Some(serde_json::json!({ "input": 1 })),
            tools: Some(serde_json::json!({ "mcp": [] })),
        };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({
                "t": "agentinsight", "key": "p1", "cli": "claude",
                "context": { "used": 10, "window": 100, "model": "m" },
                "usage": { "input": 1 }, "tools": { "mcp": [] }
            })
        );
        let none = ServerMsg::AgentInsight { key: "p1".into(), cli: None, context: None, usage: None, tools: None };
        assert_eq!(serde_json::to_value(none).unwrap(), serde_json::json!({ "t": "agentinsight", "key": "p1" }));
    }

    #[test]
    fn chat_resume_message_parses() {
        let edit: ClientMsg = serde_json::from_str(r#"{"t":"chatresume","chatId":"c1","text":"continue"}"#).unwrap();
        assert_eq!(edit, ClientMsg::ChatResume { chat_id: "c1".into(), text: Some("continue".into()) });
        let cancel: ClientMsg = serde_json::from_str(r#"{"t":"chatresume","chatId":"c1","text":null}"#).unwrap();
        assert_eq!(cancel, ClientMsg::ChatResume { chat_id: "c1".into(), text: None });
    }

    #[test]
    fn chat_connector_messages_round_trip() {
        let set: ClientMsg = serde_json::from_str(r#"{"t":"chatconnectorset","chatId":"c1","id":"claude:user:::x","on":false}"#).unwrap();
        assert_eq!(set, ClientMsg::ChatConnectorSet { chat_id: "c1".into(), id: "claude:user:::x".into(), on: false });
        let reopen: ClientMsg = serde_json::from_str(r#"{"t":"chatreopen","chatId":"c1"}"#).unwrap();
        assert_eq!(reopen, ClientMsg::ChatReopen { chat_id: "c1".into() });
        let reply = ServerMsg::ChatConnectors {
            chat_id: "c1".into(),
            connectors: vec![ChatConnectorInfo { id: "i".into(), name: "n".into(), agent: "claude".into(), scope: "user".into(), on: true, needs_login: false, file: None }],
        };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({ "t": "chatconnectors", "chatId": "c1", "connectors": [{ "id": "i", "name": "n", "agent": "claude", "scope": "user", "on": true }] })
        );
    }

    #[test]
    fn chat_cache_info_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatcacheinfo","chatId":"c1"}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatCacheInfo { chat_id: "c1".into() });
        assert_eq!(serde_json::to_value(&msg).unwrap(), serde_json::json!({ "t": "chatcacheinfo", "chatId": "c1" }));
        let reply = ServerMsg::ChatCacheInfo { chat_id: "c1".into(), ttl_ms: Some(3_600_000), last_call_at: Some("t1".into()) };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            serde_json::json!({ "t": "chatcacheinfo", "chatId": "c1", "ttlMs": 3600000, "lastCallAt": "t1" })
        );
        let none = ServerMsg::ChatCacheInfo { chat_id: "c1".into(), ttl_ms: None, last_call_at: None };
        assert_eq!(serde_json::to_value(none).unwrap(), serde_json::json!({ "t": "chatcacheinfo", "chatId": "c1" }));
    }

    #[test]
    fn dictation_messages_round_trip() {
        let start: ClientMsg = serde_json::from_str(r#"{"t":"dictstart","session":"s1","language":"it"}"#).unwrap();
        assert_eq!(start, ClientMsg::DictStart { session: "s1".into(), language: Some("it".into()) });
        let bare: ClientMsg = serde_json::from_str(r#"{"t":"dictstart","session":"s1"}"#).unwrap();
        assert_eq!(serde_json::to_value(&bare).unwrap(), serde_json::json!({ "t": "dictstart", "session": "s1" }));
        let stop: ClientMsg = serde_json::from_str(r#"{"t":"dictstop","session":"s1"}"#).unwrap();
        assert_eq!(stop, ClientMsg::DictStop { session: "s1".into() });
        let cancel: ClientMsg = serde_json::from_str(r#"{"t":"dictcancel","session":"s1"}"#).unwrap();
        assert_eq!(cancel, ClientMsg::DictCancel { session: "s1".into() });
        assert_eq!(serde_json::to_value(ServerMsg::DictReady { session: "s1".into() }).unwrap(), serde_json::json!({ "t": "dictready", "session": "s1" }));
        assert_eq!(
            serde_json::to_value(ServerMsg::DictFinal { session: "s1".into(), text: "ciao".into() }).unwrap(),
            serde_json::json!({ "t": "dictfinal", "session": "s1", "text": "ciao" })
        );
        let end = ServerMsg::DictEnd { session: "s1".into(), reason: DictEndReason::Error, code: Some("busy".into()), message: Some("m".into()) };
        assert_eq!(
            serde_json::to_value(end).unwrap(),
            serde_json::json!({ "t": "dictend", "session": "s1", "reason": "error", "code": "busy", "message": "m" })
        );
        let done = ServerMsg::DictEnd { session: "s1".into(), reason: DictEndReason::Done, code: None, message: None };
        assert_eq!(serde_json::to_value(done).unwrap(), serde_json::json!({ "t": "dictend", "session": "s1", "reason": "done" }));
    }

    #[test]
    fn chat_image_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"chatimage","chatId":"c","path":"a.png"}"#).unwrap();
        assert_eq!(msg, ClientMsg::ChatImage { request_id: None, chat_id: Some("c".into()), id: None, path: Some("a.png".into()), url: None });
        assert_eq!(serde_json::to_value(&msg).unwrap(), serde_json::json!({ "t": "chatimage", "chatId": "c", "path": "a.png" }));
        let by_id: ClientMsg = serde_json::from_str(r#"{"t":"chatimage","id":"ab"}"#).unwrap();
        assert_eq!(by_id, ClientMsg::ChatImage { request_id: None, chat_id: None, id: Some("ab".into()), path: None, url: None });
        let by_url: ClientMsg = serde_json::from_str(r#"{"t":"chatimage","url":"https://a.b/i.png"}"#).unwrap();
        assert_eq!(by_url, ClientMsg::ChatImage { request_id: None, chat_id: None, id: None, path: None, url: Some("https://a.b/i.png".into()) });
        assert_eq!(serde_json::to_value(&by_url).unwrap(), serde_json::json!({ "t": "chatimage", "url": "https://a.b/i.png" }));
        let chunk = ServerMsg::ChatImage { key: "a.png".into(), offset: 0, total: 5, data: "aGVsbG8=".into(), mime: Some("image/png".into()), missing: false };
        assert_eq!(
            serde_json::to_value(chunk).unwrap(),
            serde_json::json!({ "t": "chatimage", "key": "a.png", "offset": 0, "total": 5, "data": "aGVsbG8=", "mime": "image/png" })
        );
        let gone = ServerMsg::ChatImage { key: "ab".into(), offset: 0, total: 0, data: String::new(), mime: None, missing: true };
        assert_eq!(
            serde_json::to_value(gone).unwrap(),
            serde_json::json!({ "t": "chatimage", "key": "ab", "offset": 0, "total": 0, "data": "", "missing": true })
        );
    }

    #[test]
    fn chat_tab_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"terminalchat","ptyId":"p"}"#).unwrap();
        assert_eq!(msg, ClientMsg::TerminalChat { pty_id: "p".into() });
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"typedagent","ptyId":"p","line":"claude"}"#).unwrap();
        assert_eq!(msg, ClientMsg::TypedAgent { pty_id: "p".into(), line: "claude".into() });
        let json = serde_json::to_value(ClientMsg::ChatRename { chat_id: "c1".into(), label: "Notes".into() }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "chatrename", "chatId": "c1", "label": "Notes" }));
    }

    #[test]
    fn tab_op_round_trips() {
        let json = serde_json::to_value(ClientMsg::TabOp { target: TabTarget::Pty { pty_id: "p1".into() }, op: TabOp::Duplicate }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "tabop", "target": { "ptyId": "p1" }, "op": { "kind": "duplicate" } }));
        let json = serde_json::to_value(ClientMsg::TabOp { target: TabTarget::Chat { chat_id: "c1".into() }, op: TabOp::Notify { on: false } }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "tabop", "target": { "chatId": "c1" }, "op": { "kind": "notify", "on": false } }));
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"tabop","target":{"ptyId":"p"},"op":{"kind":"move","index":3}}"#).unwrap();
        assert_eq!(msg, ClientMsg::TabOp { target: TabTarget::Pty { pty_id: "p".into() }, op: TabOp::Move { index: 3, group: None, whole_group: false } });
        assert!(serde_json::from_str::<ClientMsg>(r#"{"t":"tabop","target":{},"op":{"kind":"duplicate"}}"#).is_err());
        for (json, op) in [
            (r#"{"kind":"color","color":"red"}"#, TabOp::Color { color: Some("red".into()) }),
            (r#"{"kind":"color","color":null}"#, TabOp::Color { color: None }),
            (r#"{"kind":"move","index":2,"group":""}"#, TabOp::Move { index: 2, group: Some(String::new()), whole_group: false }),
            (r#"{"kind":"move","index":2,"wholeGroup":true}"#, TabOp::Move { index: 2, group: None, whole_group: true }),
            (r#"{"kind":"groupNew"}"#, TabOp::GroupNew),
            (r#"{"kind":"groupMove","groupId":"g1"}"#, TabOp::GroupMove { group_id: "g1".into() }),
            (r#"{"kind":"ungroup"}"#, TabOp::Ungroup),
            (r#"{"kind":"groupUpdate","name":"Work"}"#, TabOp::GroupUpdate { name: Some("Work".into()), color: None }),
            (r#"{"kind":"groupUpdate","color":"blue"}"#, TabOp::GroupUpdate { name: None, color: Some("blue".into()) }),
            (r#"{"kind":"groupDissolve"}"#, TabOp::GroupDissolve),
        ] {
            let parsed: TabOp = serde_json::from_str(json).unwrap();
            assert_eq!(parsed, op);
            assert_eq!(serde_json::to_value(&op).unwrap(), serde_json::from_str::<serde_json::Value>(json).unwrap());
        }
    }

    #[test]
    fn browser_root_refuses_both_or_neither_id() {
        assert_eq!(serde_json::from_str::<BrowserRoot>(r#"{"ptyId":"p"}"#).unwrap(), BrowserRoot::Pty { pty_id: "p".into() });
        assert_eq!(serde_json::from_str::<BrowserRoot>(r#"{"chatId":"c"}"#).unwrap(), BrowserRoot::Chat { chat_id: "c".into() });
        assert!(serde_json::from_str::<BrowserRoot>(r#"{"ptyId":"p","chatId":"c"}"#).is_err());
        assert!(serde_json::from_str::<BrowserRoot>("{}").is_err());
    }

    #[test]
    fn browser_messages_round_trip() {
        let json = serde_json::json!({ "t": "browserop", "op": { "op": "openUrl", "url": "https://a.b", "nonce": "n1" } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::BrowserOp { op: BrowserOp::OpenUrl { url: "https://a.b".into(), nonce: "n1".into() } });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let json = serde_json::json!({ "t": "browserop", "op": { "op": "openFile", "root": { "chatId": "c1" }, "path": "a/b.html", "nonce": "n2" } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::BrowserOp { op: BrowserOp::OpenFile { root: BrowserRoot::Chat { chat_id: "c1".into() }, path: "a/b.html".into(), nonce: "n2".into() } });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        let json = serde_json::json!({ "t": "browserop", "op": { "op": "openFile", "root": { "ptyId": "p1" }, "path": "x.md", "nonce": "n3" } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        for (name, op) in [("close", BrowserOp::Close { id: "i".into() }), ("back", BrowserOp::Back { id: "i".into() }), ("forward", BrowserOp::Forward { id: "i".into() })] {
            let json = serde_json::json!({ "t": "browserop", "op": { "op": name, "id": "i" } });
            assert_eq!(serde_json::from_value::<ClientMsg>(json.clone()).unwrap(), ClientMsg::BrowserOp { op });
        }
        let json = serde_json::json!({ "t": "browserop", "op": { "op": "navigate", "id": "i", "url": "http://localhost:3000" } });
        let msg: ClientMsg = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(msg, ClientMsg::BrowserOp { op: BrowserOp::Navigate { id: "i".into(), url: "http://localhost:3000".into() } });
        assert_eq!(serde_json::to_value(msg).unwrap(), json);
        assert!(serde_json::from_str::<ClientMsg>(r#"{"t":"browserop","op":{"op":"openFile","root":{},"path":"a","nonce":"n"}}"#).is_err());
        let tabs = serde_json::json!({ "pages": [], "activeId": null, "servers": [], "opened": null });
        let json = serde_json::to_value(ServerMsg::BrowserTabs { tabs: tabs.clone() }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "browsertabs", "tabs": tabs }));
        assert_eq!(serde_json::from_value::<ServerMsg>(json).unwrap(), ServerMsg::BrowserTabs { tabs });
    }

    #[test]
    fn chat_close_tab_round_trips() {
        let json = serde_json::to_value(ClientMsg::ChatCloseTab { chat_id: "c1".into() }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "chatclosetab", "chatId": "c1" }));
        let msg: ClientMsg = serde_json::from_value(json).unwrap();
        assert_eq!(msg, ClientMsg::ChatCloseTab { chat_id: "c1".into() });
    }

    #[test]
    fn closetab_round_trips() {
        let msg: ClientMsg = serde_json::from_str(r#"{"t":"closetab","ptyId":"p"}"#).unwrap();
        assert_eq!(msg, ClientMsg::CloseTab { pty_id: "p".into() });
        let json = serde_json::to_value(ClientMsg::CloseTab { pty_id: "p".into() }).unwrap();
        assert_eq!(json, serde_json::json!({ "t": "closetab", "ptyId": "p" }));
    }

    #[test]
    fn project_move_messages_round_trip() {
        let msg: ClientMsg = serde_json::from_value(serde_json::json!({ "t": "move", "requestId": "m1", "op": { "op": "estimate", "path": "/p" } })).unwrap();
        assert_eq!(msg, ClientMsg::Move { request_id: "m1".into(), op: MoveOp::Estimate { path: "/p".into(), exclude: true, target_os: None } });
        let prepare = ClientMsg::Move { request_id: "m2".into(), op: MoveOp::Prepare { dest_name: "app".into(), bytes: 5, files: 2, dest_dir: None } };
        assert_eq!(serde_json::to_value(&prepare).unwrap(), serde_json::json!({ "t": "move", "requestId": "m2", "op": { "op": "prepare", "destName": "app", "bytes": 5, "files": 2 } }));
        let finish: ClientMsg = serde_json::from_value(serde_json::json!({ "t": "move", "requestId": "m3", "op": { "op": "finish", "token": "t", "manifestHash": "ab" } })).unwrap();
        assert_eq!(finish, ClientMsg::Move { request_id: "m3".into(), op: MoveOp::Finish { token: "t".into(), manifest_hash: "ab".into() } });
        let import = ClientMsg::Move { request_id: "m4".into(), op: MoveOp::ImportHistory { new_path: "/h/app".into(), token: None, data: "QQ==".into(), last: true } };
        let json = serde_json::to_value(&import).unwrap();
        assert_eq!(json["op"]["op"], "importHistory");
        assert_eq!(json["op"]["newPath"], "/h/app");
        assert!(json["op"].get("token").is_none());
        assert_eq!(serde_json::from_value::<ClientMsg>(json).unwrap(), import);
        let delete = ClientMsg::Move { request_id: "m5".into(), op: MoveOp::DeleteSource { token: "t".into() } };
        assert_eq!(serde_json::from_value::<ClientMsg>(serde_json::to_value(&delete).unwrap()).unwrap(), delete);
        let chunk = ServerMsg::Move { request_id: "m6".into(), result: Some(MoveResult::HistoryImported { token: "t".into(), done: true, imported: 2, skipped: 1 }), error: None };
        assert_eq!(serde_json::to_value(&chunk).unwrap()["result"]["kind"], "historyImported");
        let reply = ServerMsg::Move { request_id: "m1".into(), result: Some(MoveResult::Finish { verified: true, dest_path: "/h/app".into(), manifest_hash: "ab".into() }), error: None };
        assert_eq!(serde_json::to_value(&reply).unwrap(), serde_json::json!({ "t": "move", "requestId": "m1", "result": { "kind": "finish", "verified": true, "destPath": "/h/app", "manifestHash": "ab" } }));
        assert_eq!(serde_json::to_value(ServerMsg::MoveProgress { token: "t".into(), bytes: 1, files: 2 }).unwrap(), serde_json::json!({ "t": "moveprogress", "token": "t", "bytes": 1, "files": 2 }));
    }
}

/// A file the phone uploaded (`PreviewTarget::ChatUpload`) and now attaches to a prompt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatAttachmentRef {
    pub id: String,
    pub name: String,
    pub mime: String,
    /// Text the agent reads right before this file (a picture with the user's drawings on it says so). Older desktops ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}
