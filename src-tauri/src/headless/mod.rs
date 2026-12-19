//! The headless host: Flowcode with no window (a container), where this module does what the React
//! frontend does for a remote client - it opens and closes the terminal and chat tabs, and tells the
//! remote access server which tabs exist (the frontend's `window_report_tabs`). Everything past that
//! (input, snapshots, prompts, permissions) already runs in Rust.

mod boot;
mod config;
mod mcp;
mod publish;
mod space;
mod web;
pub mod screen;

pub use boot::start;

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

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
    Terminal { tab_id: String, pty_id: String, label: String, cwd: String },
    Chat { tab_id: String, chat_id: String, label: String, session_id: String },
}

impl Tab {
    fn tab_id(&self) -> &str {
        match self {
            Tab::Terminal { tab_id, .. } | Tab::Chat { tab_id, .. } => tab_id,
        }
    }
}

static TABS: Mutex<Vec<Tab>> = Mutex::new(Vec::new());

/// Publishes the tab list as a window would, and wakes the remote server so clients see the change at once.
fn report(app: &AppHandle) {
    let (mut terminals, mut chats) = (Vec::new(), Vec::new());
    for (index, tab) in lock(&TABS).iter().enumerate() {
        let index = Some(index as u32);
        match tab {
            Tab::Terminal { tab_id, pty_id, label, cwd } => terminals.push(TabInfo {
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
                chats.push(ChatTabInfo { tab_id: tab_id.clone(), label: label.clone(), session_id: session_id.clone(), index, notify: None, accept: None, rotations: None, color: None, group: None })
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
pub fn new_tab(app: &AppHandle, payload: serde_json::Value) {
    let Ok(req) = serde_json::from_value::<NewTab>(payload) else { return };
    let app = app.clone();
    // Spawning a shell and waiting for its prompt block: not on the connection loop.
    std::thread::spawn(move || {
        if let Err(e) = open_terminal(&app, req) {
            eprintln!("headless: {}: {e}", tr("nuova scheda non aperta", "new tab not opened"));
        }
    });
}

fn open_terminal(app: &AppHandle, req: NewTab) -> Result<(), String> {
    let cfg = config::load(app);
    let shell = req.shell.clone().or(cfg.shell);
    let cwd = req.cwd.clone().filter(|c| !c.trim().is_empty());
    // As the frontend does: the project's default account when the request names none.
    let profile = match (&req.profile, &cwd) {
        (Some(p), _) => Some(p.clone()),
        (None, Some(dir)) => tauri::async_runtime::block_on(crate::profiles::profile_for_path(app.clone(), dir.clone()))?,
        (None, None) => None,
    };
    let opts = SpawnOpts { cwd: cwd.clone(), cols: COLS, rows: ROWS, shell: shell.clone(), profile, tools: Some(cfg.tools), no_browser: None };
    let pty_id = crate::pty::spawn(app.clone(), OWNER.to_string(), opts, None)?;
    let label = req.cli.clone().unwrap_or_else(|| shell_name(shell.as_deref()));
    add(app, Tab::Terminal { tab_id: uuid::Uuid::new_v4().to_string(), pty_id: pty_id.clone(), label, cwd: cwd.unwrap_or_default() });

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
struct NewChat {
    cwd: Option<String>,
    cli: String,
    profile: Option<String>,
}

/// A client's "new chat tab" (the payload of the `remote://new-chat` event).
pub fn new_chat(app: &AppHandle, payload: serde_json::Value) {
    let Ok(req) = serde_json::from_value::<NewChat>(payload) else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = open_chat(&app, req).await {
            eprintln!("headless: {}: {e}", tr("nuova chat non aperta", "new chat not opened"));
        }
    });
}

/// Whether the host answers a chat's permission requests itself (`permissions` in headless.json).
pub(crate) fn auto_permissions(app: &AppHandle) -> bool {
    config::load(app).auto_permissions()
}

/// Opens a chat tab of agent `cli` in `cwd` for the MCP server; the chat's id.
async fn open_chat_tab(app: &AppHandle, cli: &str, cwd: String) -> Result<String, String> {
    open_chat(app, NewChat { cwd: Some(cwd), cli: cli.to_string(), profile: None }).await
}

/// Closes the chat `chat_id` and its tab, whoever opened it.
async fn close_chat_by_id(app: &AppHandle, chat_id: &str) {
    remove(app, |t| matches!(t, Tab::Chat { chat_id: id, .. } if id == chat_id));
    let _ = crate::chat::chat_close(app.clone(), chat_id.to_string()).await;
}

async fn open_chat(app: &AppHandle, req: NewChat) -> Result<String, String> {
    let cfg = config::load(app);
    let cwd = match req.cwd.filter(|c| !c.trim().is_empty()) {
        Some(cwd) => cwd,
        None => app.path().home_dir().map_err(|e| e.to_string())?.to_string_lossy().into_owned(),
    };
    let profile = match req.profile {
        Some(p) => Some(p),
        None => crate::profiles::profile_for_path(app.clone(), cwd.clone()).await?,
    };
    let started = crate::chat::start_headless_chat(app.clone(), req.cli.clone(), cwd, profile, cfg.shell, cfg.tools, cfg.acp_v2).await?;
    // The session id is known from the start: the tab can be listed at once (a window learns it the same way).
    let chat_id = started.chat_id.clone();
    add(app, Tab::Chat { tab_id: uuid::Uuid::new_v4().to_string(), chat_id: started.chat_id, label: req.cli, session_id: started.session_id });
    watch_chats(app);
    Ok(chat_id)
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

    #[test]
    fn prompts_are_recognised_by_their_last_character() {
        assert!(looks_like_prompt("user@host:~/work$"));
        assert!(looks_like_prompt("PS C:\\>"));
        assert!(looks_like_prompt("~ \u{276f}"));
        assert!(!looks_like_prompt("Loading..."));
        assert!(!looks_like_prompt(""));
    }
}
