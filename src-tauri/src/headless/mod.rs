//! The headless host: Flowcode with no window (a container), where this module does what the React
//! frontend does for a remote client - it opens and closes the terminal and chat tabs, and tells the
//! remote access server which tabs exist (the frontend's `window_report_tabs`). Everything past that
//! (input, snapshots, prompts, permissions) already runs in Rust.

mod accounts;
pub mod agents_prefix;
mod authapi;
mod boot;
mod config;
pub mod confine;
mod mcp;
mod publish;
pub(crate) mod settings;
pub mod sessions;
mod space;
mod web;
pub mod screen;
pub mod users;

pub use boot::start;
pub(crate) use boot::set_config_dir;
pub use confine::RunAs;
pub(crate) use publish::{profiles_for, republish_profiles};

/// Whether this host has accounts: headless, with the account store opened at start. The desktop app never does,
/// and nothing of what depends on it changes there.
pub fn users_mode() -> bool {
    active() && users::get().is_some()
}

/// The account a child process of `cwd` runs as (its folder's owner; the first administrator for a folder that is
/// nobody's, like an MCP sandbox). `None` when there are no accounts: the process then runs as the host does.
pub(crate) fn child_identity(cwd: &str) -> Option<RunAs> {
    if !users_mode() {
        return None;
    }
    let store = users::get()?;
    confine::home_owner(cwd)
        .and_then(|name| store.find(&name))
        .filter(|u| !u.disabled)
        .or_else(|| store.first_admin())
        .map(|u| RunAs::of(&u))
}

/// The account `name` as a process identity, when it is an enabled one.
pub(crate) fn run_as_of(name: &str) -> Option<RunAs> {
    users::get()?.find(name).filter(|u| !u.disabled).map(|u| RunAs::of(&u))
}

/// What the host is called: see `confine::pick_host_name`. The system's name is read once.
pub fn host_name() -> String {
    static NAME: Mutex<Option<String>> = Mutex::new(None);
    let mut slot = lock(&NAME);
    if let Some(name) = slot.as_ref().filter(|_| !NAME_STALE.load(std::sync::atomic::Ordering::Acquire)) {
        return name.clone();
    }
    NAME_STALE.store(false, std::sync::atomic::Ordering::Release);
    let name = boot::read_host_name();
    *slot = Some(name.clone());
    name
}

/// Set when the name may have changed (a first run named the host), so the next `host_name` reads it again.
static NAME_STALE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn host_name_changed() {
    NAME_STALE.store(true, std::sync::atomic::Ordering::Release);
}

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use flowcode_remote_proto::ServerMsg;
use flowcode_shared::i18n::tr;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::pty::{PtyState, SpawnOpts};
use crate::util::lock;
use crate::windows::{ChatTabInfo, TabInfo, WindowTabs};

/// The owner label of everything the headless host starts: what a window's label is on the desktop.
pub const OWNER: &str = "headless";

/// The size of a new terminal until a client sizes it for its screen.
const COLS: u16 = 120;
const ROWS: u16 = 32;

/// How long a new shell may take to show its prompt before the command is typed anyway
/// (the frontend's limits, WSL booting its distro being the slow one).
const PROMPT_WAIT: Duration = Duration::from_secs(5);
const PROMPT_WAIT_WSL: Duration = Duration::from_secs(10);

/// Whether this process runs headless: `FLOWCODE_HEADLESS=1`, or `--headless` on the command line.
pub fn active() -> bool {
    static ACTIVE: OnceLock<bool> = OnceLock::new();
    *ACTIVE.get_or_init(|| {
        std::env::var("FLOWCODE_HEADLESS").is_ok_and(|v| v == "1") || std::env::args().any(|a| a == "--headless")
    })
}

/// The port the web server bound, so a preview tunnel never loops into it.
static WEB_PORT: OnceLock<u16> = OnceLock::new();

pub(crate) fn set_web_port(port: u16) {
    let _ = WEB_PORT.set(port);
}

pub(crate) fn web_port() -> Option<u16> {
    WEB_PORT.get().copied()
}

/// One tab, in the order the host opened them (the order clients list them in).
enum Tab {
    Terminal { tab_id: String, pty_id: String, label: String, cwd: String, owner: String },
    Chat { tab_id: String, chat_id: String, label: String, session_id: String, owner: String },
}

impl Tab {
    fn tab_id(&self) -> &str {
        match self {
            Tab::Terminal { tab_id, .. } | Tab::Chat { tab_id, .. } => tab_id,
        }
    }
}

static TABS: Mutex<Vec<Tab>> = Mutex::new(Vec::new());

/// The account a terminal belongs to (`None`: no such terminal here).
pub fn owner_of_pty(pty_id: &str) -> Option<String> {
    lock(&TABS).iter().find_map(|t| match t {
        Tab::Terminal { pty_id: id, owner, .. } if id == pty_id => Some(owner.clone()),
        _ => None,
    })
}

/// The account whose home is exactly `home`, when it is an enabled one.
pub(crate) fn run_as_of_home(home: &std::path::Path) -> Option<RunAs> {
    if !users_mode() {
        return None;
    }
    let run_as = confine::home_owner(&home.to_string_lossy()).and_then(|name| run_as_of(&name))?;
    (run_as.home == home).then_some(run_as)
}

/// The home of the account whose folder `cwd` is in (what its children run with); `None` without accounts.
pub(crate) fn home_for_cwd(cwd: &str) -> Option<std::path::PathBuf> {
    child_identity(cwd).map(|r| r.home)
}

/// The account whose folder `cwd` is in; `None` without accounts or outside every account's folder.
pub(crate) fn account_of_cwd(cwd: &str) -> Option<String> {
    users_mode().then(|| confine::home_owner(cwd)).flatten()
}

/// The home a terminal's account has (see `homectx`): `None` without accounts.
pub(crate) fn pty_home(pty_id: &str) -> Option<std::path::PathBuf> {
    if !users_mode() {
        return None;
    }
    owner_of_pty(pty_id).and_then(|name| run_as_of(&name)).map(|r| r.home)
}

/// The account a chat belongs to.
pub fn owner_of_chat(chat_id: &str) -> Option<String> {
    lock(&TABS).iter().find_map(|t| match t {
        Tab::Chat { chat_id: id, owner, .. } if id == chat_id => Some(owner.clone()),
        _ => None,
    })
}

/// The account a tab (terminal or chat) belongs to, by the tab's id.
pub fn owner_of_tab(tab_id: &str) -> Option<String> {
    lock(&TABS).iter().find(|t| t.tab_id() == tab_id).map(|t| match t {
        Tab::Terminal { owner, .. } | Tab::Chat { owner, .. } => owner.clone(),
    })
}

/// Who a request without an account (the MCP server, flow-os) acts for: the first administrator.
fn default_owner() -> String {
    users::get().and_then(|u| u.first_admin()).map(|u| u.name).unwrap_or_default()
}

/// `user` or, with none, the default owner; and what that account's children run as.
fn owner_and_identity(user: Option<&str>) -> Result<(String, Option<RunAs>), String> {
    if !users_mode() {
        return Ok((String::new(), None));
    }
    let owner = user.map(str::to_string).unwrap_or_else(default_owner);
    match run_as_of(&owner) {
        Some(run_as) => Ok((owner, Some(run_as))),
        None => Err(tr("account non disponibile", "account not available").to_string()),
    }
}

/// The home the work for `user` (or, with none, the default owner) reads: its account's (see `homectx`).
fn owner_home(user: Option<&str>) -> Option<std::path::PathBuf> {
    owner_and_identity(user).ok().and_then(|(_, run_as)| run_as).map(|r| r.home)
}

/// Publishes the tab list as a window would, and wakes the remote server so clients see the change at once.
fn report(app: &AppHandle) {
    let (mut terminals, mut chats) = (Vec::new(), Vec::new());
    for (index, tab) in lock(&TABS).iter().enumerate() {
        let index = Some(index as u32);
        match tab {
            Tab::Terminal { tab_id, pty_id, label, cwd, .. } => terminals.push(TabInfo {
                pty_id: Some(pty_id.clone()),
                tab_id: tab_id.clone(),
                label: label.clone(),
                cwd: cwd.clone(),
                index,
                notify: None,
                accept: None,
                color: None,
                group: None,
            }),
            Tab::Chat { tab_id, label, session_id, .. } => {
                chats.push(ChatTabInfo { tab_id: tab_id.clone(), label: label.clone(), session_id: session_id.clone(), index, notify: None, accept: None, rotations: None, color: None, group: None, parked: Vec::new(), project_cwd: None })
            }
        }
    }
    app.state::<WindowTabs>().set_window(OWNER, terminals, chats);
    if let Some(remote) = app.try_state::<crate::remote::RemoteState>() {
        remote.tabs_reported();
    }
}

fn add(app: &AppHandle, tab: Tab) {
    lock(&TABS).push(tab);
    report(app);
}

/// Takes the first tab `pick` accepts out of the list; it, if there was one.
fn remove(app: &AppHandle, pick: impl Fn(&Tab) -> bool) -> Option<Tab> {
    let tab = {
        let mut tabs = lock(&TABS);
        let at = tabs.iter().position(pick)?;
        tabs.remove(at)
    };
    report(app);
    Some(tab)
}

// ---- answering a new tab request ---------------------------------------------------------------------------

/// The connection that asked for a tab with a request id: it alone is told how the opening goes.
pub struct Reply {
    request_id: String,
    out: tokio::sync::mpsc::Sender<ServerMsg>,
}

impl Reply {
    pub(crate) fn new(request_id: String, out: tokio::sync::mpsc::Sender<ServerMsg>) -> Self {
        Self { request_id, out }
    }

    fn msg(&self, state: &str, message: Option<&str>) -> ServerMsg {
        ServerMsg::TabOpen {
            request_id: self.request_id.clone(),
            state: state.to_string(),
            auth: message.is_some_and(|m| m.starts_with("auth_required")),
            message: message.map(str::to_string),
        }
    }

    pub(crate) fn failed_msg(&self, message: &str) -> ServerMsg {
        self.msg("failed", Some(message))
    }

    /// Never waits: a client that stopped reading must not hold the thread.
    fn try_failed(&self, message: &str) {
        let _ = self.out.try_send(self.failed_msg(message));
    }

    async fn failed(&self, message: &str) {
        let _ = self.out.send(self.failed_msg(message)).await;
    }

    async fn download(&self) {
        let _ = self.out.send(self.msg("download", None)).await;
    }
}

// ---- terminals --------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewTab {
    cwd: Option<String>,
    cli: Option<String>,
    profile: Option<String>,
    shell: Option<String>,
    command: Option<String>,
    #[serde(default)]
    type_only: bool,
}

/// A client's "new terminal tab" (the payload of the `remote://new-tab` event a window would get).
pub fn new_tab(app: &AppHandle, user: Option<&str>, payload: serde_json::Value, reply: Option<Reply>) {
    let req = match serde_json::from_value::<NewTab>(payload) {
        Ok(req) => req,
        Err(e) => {
            if let Some(reply) = &reply {
                reply.try_failed(&e.to_string());
            }
            return;
        }
    };
    let (app, user) = (app.clone(), user.map(str::to_string));
    let home = owner_home(user.as_deref());
    // Spawning a shell and waiting for its prompt block: not on the connection loop.
    std::thread::spawn(move || {
        // For the log line: which tab it was.
        let agent = req.cli.clone().unwrap_or_else(|| "shell".to_string());
        let cwd = req.cwd.clone().unwrap_or_default();
        if let Err(e) = crate::homectx::run(home, || open_terminal(&app, user.as_deref(), req)) {
            eprintln!("headless: {} ({agent}, {cwd:?}): {e}", tr("nuova scheda non aperta", "new tab not opened"));
            if let Some(reply) = &reply {
                reply.try_failed(&e);
            }
        }
    });
}

fn open_terminal(app: &AppHandle, user: Option<&str>, req: NewTab) -> Result<(), String> {
    let cfg = config::load(app);
    let shell = req.shell.clone().or(cfg.shell);
    let (owner, run_as) = owner_and_identity(user)?;
    let mut cwd = req.cwd.clone().filter(|c| !c.trim().is_empty());
    if let Some(run_as) = &run_as {
        // An account's terminal starts in its own folders, and nowhere else.
        let start = cwd.take().unwrap_or_else(|| run_as.projects().to_string_lossy().into_owned());
        let roots = users::get().and_then(|u| u.find(&run_as.name)).map(|u| confine::roots_of(&u)).unwrap_or_default();
        if user.is_some() {
            confine::guard(&roots, &start)?;
        }
        cwd = Some(start);
    }
    // As the frontend does: the project's default account when the request names none.
    let profile = match (&req.profile, &cwd) {
        (Some(p), _) => Some(p.clone()),
        (None, Some(dir)) => tauri::async_runtime::block_on(crate::profiles::profile_for_path(app.clone(), dir.clone()))?,
        (None, None) => None,
    };
    let opts = SpawnOpts { cwd: cwd.clone(), cols: COLS, rows: ROWS, shell: shell.clone(), profile, tools: Some(cfg.tools), no_browser: None, run_as };
    let pty_id = crate::pty::spawn(app.clone(), OWNER.to_string(), opts, None)?;
    let label = req.cli.clone().unwrap_or_else(|| shell_name(shell.as_deref()));
    add(app, Tab::Terminal { tab_id: uuid::Uuid::new_v4().to_string(), pty_id: pty_id.clone(), label, cwd: cwd.unwrap_or_default(), owner });

    // `command` is what the client asked to type; otherwise a `cli` means starting that agent.
    let line = match (&req.command, &req.cli) {
        (Some(command), _) => Some(command.clone()),
        (None, Some(cli)) => Some(agent_command(app, cli)),
        (None, None) => None,
    };
    let Some(line) = line else { return Ok(()) };
    let wsl = shell.as_deref().is_some_and(|s| s.starts_with("wsl"));
    if wait_for_prompt(app, &pty_id, wsl) {
        let data = if req.type_only { line } else { format!("{line}\r") };
        app.state::<PtyState>().write(&pty_id, &data)?;
    }
    Ok(())
}

/// A tab's label from its shell id (`None`: the system's): the program's name.
fn shell_name(shell: Option<&str>) -> String {
    let program = crate::pty::shells::resolve_shell(shell);
    std::path::Path::new(&program).file_stem().map_or_else(|| program.clone(), |s| s.to_string_lossy().into_owned())
}

/// What starts agent `cli` in a terminal: its plugin's command when there is one, else its name; Codex
/// gets `--no-daemon` where the host needs it.
fn agent_command(app: &AppHandle, cli: &str) -> String {
    let plugin = crate::plugins::list_plugins_blocking(app.clone())
        .ok()
        .and_then(|all| all.into_iter().find(|p| p.id == cli && !p.command.trim().is_empty()));
    let command = plugin.map_or_else(|| cli.to_string(), |p| p.command.trim().to_string());
    if cli == "codex" && tauri::async_runtime::block_on(crate::plugins::codex_needs_no_daemon()).unwrap_or(false) {
        return format!("{command} --no-daemon");
    }
    command
}

/// Whether the cursor's line ends like a shell prompt.
fn looks_like_prompt(line: &str) -> bool {
    line.ends_with(['$', '#', '%', '>', '\u{276f}', '\u{bb}'])
}

/// Waits until the shell of `pty_id` shows its prompt (what the frontend waits for before typing a start
/// command): a prompt-looking cursor line once the output settles, or - where a silent shell is no sign of
/// trouble - a long quiet; at the latest after `PROMPT_WAIT`. `false` when the session ended meanwhile.
fn wait_for_prompt(app: &AppHandle, pty_id: &str, wsl: bool) -> bool {
    let started = Instant::now();
    let cap = if wsl { PROMPT_WAIT_WSL } else { PROMPT_WAIT };
    loop {
        std::thread::sleep(Duration::from_millis(30));
        let Some(screen) = app.state::<PtyState>().screen_of(pty_id) else { return false };
        let ready = {
            let screen = lock(&screen);
            screen.idle().is_some_and(|idle| {
                (idle > Duration::from_millis(60) && looks_like_prompt(&screen.cursor_line())) || (!wsl && idle > Duration::from_millis(600))
            })
        };
        if ready || started.elapsed() > cap {
            return true;
        }
    }
}

/// The terminal `pty_id` says (see `screen::CwdScanner`) its shell is now in `cwd`. The value is read off the
/// terminal's output, so anything can print it: an account's terminal only moves within that account's folders.
/// `false` when the terminal has no tab (yet), so the caller offers the folder again.
pub(crate) fn cwd_changed(app: &AppHandle, pty_id: &str, cwd: String) -> bool {
    let tab = lock(&TABS).iter().find_map(|t| match t {
        Tab::Terminal { pty_id: id, cwd, owner, .. } if id == pty_id => Some((owner.clone(), cwd.clone())),
        _ => None,
    });
    let Some((owner, current)) = tab else { return false };
    // The filesystem and `report` are touched with the list unlocked.
    if current == cwd || !plausible_cwd(&cwd) {
        return true;
    }
    let allowed = if users_mode() {
        users::get().and_then(|u| u.find(&owner)).is_some_and(|u| confine::guard(&confine::roots_of(&u), &cwd).is_ok())
    } else {
        let path = std::path::Path::new(&cwd);
        path.is_absolute() && path.is_dir()
    };
    if !allowed {
        return true;
    }
    let changed = lock(&TABS).iter_mut().any(|t| match t {
        Tab::Terminal { pty_id: id, cwd: slot, .. } if id == pty_id => {
            slot.clone_from(&cwd);
            true
        }
        _ => false,
    });
    if changed {
        report(app);
    }
    true
}

/// Whether text from a terminal can be a shell's folder at all: a shell's `$PWD` never climbs.
fn plausible_cwd(cwd: &str) -> bool {
    !cwd.is_empty()
        && cwd.len() <= 4096
        && !cwd.chars().any(char::is_control)
        && !std::path::Path::new(cwd).components().any(|c| c == std::path::Component::ParentDir)
}

/// A client closing a terminal tab.
pub fn close_tab(app: &AppHandle, pty_id: &str) {
    app.state::<PtyState>().kill(pty_id);
    pty_exited(app, pty_id);
}

/// A terminal whose shell ended (see `pty::spawn`): its tab goes, as a closed window's tab would.
pub fn pty_exited(app: &AppHandle, pty_id: &str) {
    remove(app, |t| matches!(t, Tab::Terminal { pty_id: id, .. } if id == pty_id));
}

// ---- chats ------------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewChat {
    cwd: Option<String>,
    cli: String,
    profile: Option<String>,
    /// The chat tab that takes the new conversation; `None` = a new tab.
    #[serde(default)]
    tab_id: Option<String>,
}

/// A client's "new chat tab" (the payload of the `remote://new-chat` event).
pub fn new_chat(app: &AppHandle, user: Option<&str>, payload: serde_json::Value, reply: Option<Reply>) {
    let req = match serde_json::from_value::<NewChat>(payload) {
        Ok(req) => req,
        Err(e) => {
            if let Some(reply) = &reply {
                reply.try_failed(&e.to_string());
            }
            return;
        }
    };
    let (app, user) = (app.clone(), user.map(str::to_string));
    let home = owner_home(user.as_deref());
    tauri::async_runtime::spawn(crate::homectx::scope(home, async move {
        // For the log line: which chat it was.
        let (agent, cwd) = (req.cli.clone(), req.cwd.clone().unwrap_or_default());
        if let Err(e) = open_chat(&app, user.as_deref(), req, reply.as_ref()).await {
            eprintln!("headless: {} ({agent}, {cwd:?}): {e}", tr("nuova chat non aperta", "new chat not opened"));
            if let Some(reply) = &reply {
                reply.failed(&e).await;
            }
        }
    }));
}

/// Whether the host answers a chat's permission requests itself (`permissions` in headless.json).
pub(crate) fn auto_permissions(app: &AppHandle) -> bool {
    config::load(app).auto_permissions()
}

/// Opens a chat tab of agent `cli` in `cwd` for the MCP server; the chat's id.
async fn open_chat_tab(app: &AppHandle, cli: &str, cwd: String) -> Result<String, String> {
    crate::homectx::scope(owner_home(None), open_chat(app, None, NewChat { cwd: Some(cwd), cli: cli.to_string(), profile: None, tab_id: None }, None)).await
}

/// Closes the chat `chat_id` and its tab, whoever opened it.
async fn close_chat_by_id(app: &AppHandle, chat_id: &str) {
    remove(app, |t| matches!(t, Tab::Chat { chat_id: id, .. } if id == chat_id));
    let _ = crate::chat::chat_close(app.clone(), chat_id.to_string()).await;
}

async fn open_chat(app: &AppHandle, user: Option<&str>, req: NewChat, reply: Option<&Reply>) -> Result<String, String> {
    let cfg = config::load(app);
    let (owner, run_as) = owner_and_identity(user)?;
    let cwd = match req.cwd.filter(|c| !c.trim().is_empty()) {
        Some(cwd) => cwd,
        None => match &run_as {
            Some(run_as) => run_as.projects().to_string_lossy().into_owned(),
            None => app.path().home_dir().map_err(|e| e.to_string())?.to_string_lossy().into_owned(),
        },
    };
    if let (Some(run_as), Some(_)) = (&run_as, user) {
        let roots = users::get().and_then(|u| u.find(&run_as.name)).map(|u| confine::roots_of(&u)).unwrap_or_default();
        confine::guard(&roots, &cwd)?;
    }
    let profile = match req.profile {
        Some(p) => Some(p),
        None => crate::profiles::profile_for_path(app.clone(), cwd.clone()).await?,
    };
    // The first start of an agent may have to fetch its chat component, which takes a while.
    if let Some(reply) = reply.filter(|_| crate::acp_adapters::needs_download(app, &req.cli)) {
        reply.download().await;
    }
    let started = crate::chat::start_headless_chat(app.clone(), req.cli.clone(), cwd, profile, cfg.shell, cfg.tools, true).await?;
    // The session id is known from the start: the tab can be listed at once (a window learns it the same way).
    let chat_id = started.chat_id.clone();
    let new = Tab::Chat { tab_id: uuid::Uuid::new_v4().to_string(), chat_id: started.chat_id, label: req.cli, session_id: started.session_id, owner };
    match req.tab_id {
        Some(tab_id) => put_in_tab(app, &tab_id, new),
        None => add(app, new),
    }
    watch_chats(app);
    Ok(chat_id)
}

/// Puts chat `new` in chat tab `tab_id`, whose conversation ends (it stays in the History). A conversation still
/// working is not cut short: the new one then gets a tab of its own, right after it.
fn put_in_tab(app: &AppHandle, tab_id: &str, new: Tab) {
    let live = app.state::<crate::chat::ChatState>().list();
    let working = |id: &str| live.iter().any(|c| c.chat_id == id && matches!(c.status, crate::chat::ChatStatus::Busy | crate::chat::ChatStatus::Waiting));
    let old = {
        let mut tabs = lock(&TABS);
        replace_or_insert(&mut tabs, tab_id, new, working)
    };
    report(app);
    if let Some(Tab::Chat { chat_id, .. }) = old {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = crate::chat::chat_close(app, chat_id).await;
        });
    }
}

/// The list side of `put_in_tab`: the chat that left the list, if one did.
fn replace_or_insert(tabs: &mut Vec<Tab>, tab_id: &str, mut new: Tab, working: impl Fn(&str) -> bool) -> Option<Tab> {
    let at = tabs.iter().position(|t| matches!(t, Tab::Chat { tab_id: id, .. } if id == tab_id));
    match at {
        Some(i) if !matches!(&tabs[i], Tab::Chat { chat_id, .. } if working(chat_id)) => {
            if let Tab::Chat { tab_id: id, .. } = &mut new {
                *id = tab_id.to_string();
            }
            Some(std::mem::replace(&mut tabs[i], new))
        }
        Some(i) => {
            tabs.insert(i + 1, new);
            None
        }
        None => {
            tabs.push(new);
            None
        }
    }
}

/// A client moving a tab to position `index` of the list (the `order` clients are told).
pub fn move_tab(app: &AppHandle, pty_id: Option<&str>, tab_id: Option<&str>, index: usize) {
    {
        let mut tabs = lock(&TABS);
        let Some(from) = tabs.iter().position(|t| match t {
            Tab::Terminal { pty_id: id, .. } => pty_id == Some(id.as_str()),
            Tab::Chat { tab_id: id, .. } => tab_id == Some(id.as_str()),
        }) else {
            return;
        };
        let tab = tabs.remove(from);
        let to = index.min(tabs.len());
        tabs.insert(to, tab);
    }
    report(app);
}

/// Closes every terminal and chat of `user` (their account was turned off or removed).
pub fn close_user_tabs(app: &AppHandle, user: &str) {
    let owned: Vec<(Option<String>, String)> = lock(&TABS)
        .iter()
        .filter_map(|t| match t {
            Tab::Terminal { pty_id, tab_id, owner, .. } if owner == user => Some((Some(pty_id.clone()), tab_id.clone())),
            Tab::Chat { tab_id, owner, .. } if owner == user => Some((None, tab_id.clone())),
            _ => None,
        })
        .collect();
    for (pty, tab_id) in owned {
        match pty {
            Some(pty_id) => close_tab(app, &pty_id),
            None => close_chat(app, &tab_id),
        }
    }
}

/// A client closing a chat tab.
pub fn close_chat(app: &AppHandle, tab_id: &str) {
    let Some(Tab::Chat { chat_id, .. }) = remove(app, |t| t.tab_id() == tab_id) else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = crate::chat::chat_close(app, chat_id).await;
    });
}

/// Keeps the chat tabs true to their chats, once the first one exists. A chat's session id changes under
/// its tab (`/clear` starts a new session) and the agent can be gone without a client closing it; a
/// window learns both from its chat component, here the chat list is the source.
fn watch_chats(app: &AppHandle) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut changes = app.state::<crate::chat::ChatState>().watch_changes();
            while changes.changed().await.is_ok() {
                sync_chats(&app);
            }
        });
    });
}

fn sync_chats(app: &AppHandle) {
    let live = app.state::<crate::chat::ChatState>().list();
    let changed = {
        let mut tabs = lock(&TABS);
        let before = tabs.len();
        // A chat that no longer exists leaves with its tab.
        tabs.retain(|t| !matches!(t, Tab::Chat { chat_id, .. } if !live.iter().any(|c| &c.chat_id == chat_id)));
        let mut changed = tabs.len() != before;
        for tab in tabs.iter_mut() {
            let Tab::Chat { chat_id, session_id, .. } = tab else { continue };
            // No session while `/clear` renews it: the old id stays until the new one is there.
            let Some(new) = live.iter().find(|c| &c.chat_id == chat_id).and_then(|c| c.session_id.clone()) else { continue };
            if new != *session_id {
                *session_id = new;
                changed = true;
            }
        }
        changed
    };
    if changed {
        report(app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(tab: &str, chat: &str) -> Tab {
        Tab::Chat { tab_id: tab.into(), chat_id: chat.into(), label: String::new(), session_id: String::new(), owner: String::new() }
    }

    #[test]
    fn a_new_conversation_takes_the_chats_tab_unless_it_works() {
        let mut tabs = vec![chat("t1", "c1"), chat("t2", "c2")];
        let old = replace_or_insert(&mut tabs, "t1", chat("new", "c3"), |_| false);
        assert!(matches!(old, Some(Tab::Chat { chat_id, .. }) if chat_id == "c1"));
        assert_eq!(tabs.iter().map(Tab::tab_id).collect::<Vec<_>>(), ["t1", "t2"]);
        let old = replace_or_insert(&mut tabs, "t1", chat("new", "c4"), |id| id == "c3");
        assert!(old.is_none());
        assert_eq!(tabs.iter().map(Tab::tab_id).collect::<Vec<_>>(), ["t1", "new", "t2"]);
    }

    #[test]
    fn a_folder_from_the_terminal_is_checked_as_text_first() {
        assert!(plausible_cwd("/home/u/my project"));
        for bad in ["", "/a\n/b", "/a\u{1b}[0m", "/home/u/../other"] {
            assert!(!plausible_cwd(bad), "{bad:?}");
        }
        assert!(!plausible_cwd(&format!("/{}", "a".repeat(4096))));
    }

    #[test]
    fn prompts_are_recognised_by_their_last_character() {
        assert!(looks_like_prompt("user@host:~/work$"));
        assert!(looks_like_prompt("PS C:\\>"));
        assert!(looks_like_prompt("~ \u{276f}"));
        assert!(!looks_like_prompt("Loading..."));
        assert!(!looks_like_prompt(""));
    }
}

/// A login by the desktop app (see `remote::handshake`): written down as the web's are.
pub(crate) fn note_login(name: &str) {
    accounts::touch_login(name);
}
