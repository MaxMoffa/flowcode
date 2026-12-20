//! Private, bounded sign-in sessions shared by local windows and paired phones.
//! Native CLIs own OAuth, state/PKCE, token exchange and credential refresh.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Once};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::util::lock;

const LIFETIME: Duration = Duration::from_secs(15 * 60);
const MAX_OUTPUT: usize = 32 * 1024;
const MAX_SESSIONS: usize = 8;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthRequest {
    pub op: String,
    pub cli: String,
    pub profile: Option<String>,
    pub method: Option<String>,
    pub session_id: Option<String>,
    pub input: Option<String>,
    pub api_key: Option<String>,
    #[serde(default)]
    pub remote: bool,
    /// The terminal shell id chats run in (`wsl`, `wsl:<distro>`): Cline then lives in that distro.
    #[serde(default)]
    pub shell: Option<String>,
    /// The account a sign-in runs as on a host with accounts; set by the connection, never read from a request.
    #[serde(skip)]
    pub run_as: Option<crate::headless::RunAs>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthState {
    cli: String,
    profile: Option<String>,
    method: Option<String>,
    phase: String,
    session_id: Option<String>,
    installed: bool,
    authenticated: bool,
    can_browser: bool,
    can_api_key: bool,
    output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

enum Killer {
    Pty { killer: Box<dyn ChildKiller + Send + Sync>, pid: Option<u32> },
    Process(u32),
    Done,
}

impl Killer {
    /// Idempotent: the PTY command can own a provider's process tree.
    fn kill(&mut self) {
        match std::mem::replace(self, Self::Done) {
            Self::Pty { mut killer, pid } => {
                if let Some(pid) = pid { kill_process_tree(pid); }
                let _ = killer.kill();
            }
            Self::Process(pid) => kill_process_tree(pid),
            Self::Done => {}
        }
    }
}

struct KillGuard(Option<Killer>);

impl KillGuard {
    fn release(mut self) -> Killer { self.0.take().unwrap_or(Killer::Done) }
}

impl Drop for KillGuard {
    fn drop(&mut self) {
        if let Some(killer) = self.0.as_mut() { killer.kill(); }
    }
}

fn kill_process_tree(pid: u32) { crate::chat::kill_tree(pid); }

struct AuthSession {
    owner: String,
    created: Instant,
    state: Mutex<AuthState>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Killer>,
    _master: Option<Mutex<Box<dyn MasterPty + Send>>>,
    exit: Mutex<Option<bool>>,
    stamp: Vec<(PathBuf, Option<std::time::SystemTime>, u64)>,
    settings: Mutex<Option<crate::provider_auth_keys::BrowserSettingsGuard>>,
    operation: Mutex<()>,
    /// Sign-in checks already made after the login command exited (OpenCode retries a few).
    probes: std::sync::atomic::AtomicU8,
}

impl Drop for AuthSession {
    fn drop(&mut self) { lock(&self.killer).kill(); }
}

// Both browser and key reservations take this gate before their separate maps.
static RESERVATIONS: Mutex<()> = Mutex::new(());
static SESSIONS: LazyLock<Mutex<HashMap<String, Arc<AuthSession>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// API-key verifications in flight, keyed by (owner, cli, profile). A key has
/// no session id, so `cancel` without one (dialog closed, phone disconnected)
/// flips this flag and the save aborts before committing anything.
type KeyOp = (String, String, Option<String>);
static KEY_OPS: LazyLock<Mutex<HashMap<KeyOp, Arc<AtomicBool>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn cancel_key_ops(matches: impl Fn(&KeyOp) -> bool) {
    for (op, flag) in lock(&KEY_OPS).iter() { if matches(op) { flag.store(true, Ordering::Release); } }
}

fn key_busy(cli: &str, profile: Option<&str>) -> bool {
    lock(&KEY_OPS).keys().any(|(_, c, p)| c == cli && p.as_deref() == profile)
}

/// The distro Cline's login lives in, when the chat shell is WSL (see `cline::wsl_distro`).
fn cline_wsl(cli: &str, profile: Option<&str>, shell: Option<&str>) -> Option<Option<String>> {
    if cli == "cline" { crate::cline::wsl_distro(shell, profile) } else { None }
}

fn state_for(app: &AppHandle, cli: &str, profile: Option<&str>, shell: Option<&str>, probe: bool) -> AuthState {
    let wsl = cline_wsl(cli, profile, shell);
    let installed = match &wsl { Some(distro) => crate::cline::wsl_installed(distro.as_deref()), None => crate::plugins::cli_is_installed(cli) };
    // Cline's chat (ACP) only accepts the Cline account: a key saved for another provider is not a sign-in here.
    let signed_in = if let Some(distro) = &wsl { crate::cline::wsl_account_login(distro.as_deref()) } else if cli == "cline" { crate::cline::has_account_login(&crate::profiles::dirs(app, profile).map(|d| d.cline).unwrap_or_default()) } else { crate::plugins::cli_is_logged_in(app, cli, profile) };
    let authenticated = probe && installed && (crate::provider_auth_keys::has_key(app, cli, profile) || signed_in);
    AuthState {
        cli: cli.into(), profile: profile.map(str::to_owned),
        method: crate::provider_auth_keys::method(app, cli, profile), phase: "idle".into(), session_id: None,
        installed, authenticated, can_browser: true, can_api_key: cli != "opencode" && cli != "cline", output: String::new(), url: None, code: None, error: None,
    }
}

fn validate_provider(cli: &str) -> Result<(), String> {
    if crate::agents::registry::is_known(cli) { Ok(()) } else { Err("unsupported_provider".into()) }
}

/// This is only a sign-in URL allowlist, never a general external-link opener.
fn safe_auth_url(cli: &str, raw: &str) -> Option<String> {
    let parsed: tauri::Url = raw.parse().ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() { return None; }
    // OpenCode and Cline sign in to many providers: any https host, no fixed list.
    if matches!(cli, "opencode" | "cline") { return parsed.host_str().is_some().then(|| parsed.into()); }
    if parsed.port().is_some() { return None; }
    let host = parsed.host_str()?;
    let allowed = match cli {
        "claude" => matches!(host, "claude.ai" | "console.anthropic.com" | "platform.claude.com"),
        "codex" => matches!(host, "auth.openai.com" | "chatgpt.com"),
        "gemini" => matches!(host, "accounts.google.com"),
        "vibe" => matches!(host, "console.mistral.ai" | "chat.mistral.ai" | "auth.mistral.ai"),
        _ => false,
    };
    allowed.then(|| parsed.into())
}

/// Strip terminal protocol sequences before parsing links; keep the original
/// bounded stream for the optional native provider steps.
fn plain_output(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.next() {
                Some('[') => { for c in chars.by_ref() { if ('@'..='~').contains(&c) { break; } } }
                Some(']') => { while let Some(c) = chars.next() { if c == '\u{7}' || (c == '\u{1b}' && chars.peek() == Some(&'\\')) { if c == '\u{1b}' { chars.next(); } break; } } }
                _ => {}
            }
        } else if c == '\n' || c == '\r' || !c.is_control() { out.push(c); }
    }
    out
}

const PTY_COLS: u16 = 160;
const URL_END: [char; 8] = [' ', '\t', '\n', '\r', '<', '>', '"', '\''];

/// CLI output may hard-wrap long OAuth links at the terminal width. Join a
/// continuation only when the line was completely full and the next line
/// starts without indentation; a shorter line ends the link.
fn link_at(plain: &str, start: usize) -> String {
    let line_start = plain[..start].rfind('\n').map_or(0, |i| i + 1);
    let mut col = plain[line_start..start].chars().filter(|c| *c != '\r').count();
    let mut rest = &plain[start..];
    let mut url = String::new();
    loop {
        let end = rest.find(URL_END).unwrap_or(rest.len());
        url.push_str(&rest[..end]);
        col += rest[..end].chars().count();
        let after = &rest[end..];
        let next = after.trim_start_matches(['\r', '\n']);
        if col == PTY_COLS as usize && next.len() < after.len() && next.starts_with(|c: char| !c.is_whitespace()) {
            rest = next;
            col = 0;
            continue;
        }
        return url;
    }
}

fn parse_link(cli: &str, output: &str) -> Option<String> {
    let plain = plain_output(output);
    for (start, _) in plain.rmatch_indices("https://") {
        let link = link_at(&plain, start);
        if let Some(url) = safe_auth_url(cli, link.trim_end_matches(['.', ')', ','])) { return Some(url); }
    }
    None
}

fn parse_device_code(output: &str) -> Option<String> {
    // Device codes look like `ABCD-1234`: 2-3 groups of 4-5 uppercase
    // letters/digits with at least one letter, so dates and ids never match.
    plain_output(output).split_whitespace().find(|word| {
        let groups: Vec<&str> = word.split('-').collect();
        (2..=3).contains(&groups.len())
            && groups.iter().all(|g| (4..=5).contains(&g.len()) && g.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))
            && word.bytes().any(|b| b.is_ascii_uppercase())
    }).map(str::to_owned)
}

fn append_output(session: &AuthSession, data: &str) {
    let mut state = lock(&session.state);
    if state.phase != "waiting" { return; }
    state.output.push_str(data);
    if state.output.len() > MAX_OUTPUT {
        let mut start = state.output.len() - MAX_OUTPUT;
        while !state.output.is_char_boundary(start) { start += 1; }
        state.output.drain(..start);
    }
    if let Some(url) = parse_link(&state.cli, &state.output) { state.url = Some(url); }
    if state.cli == "codex" { state.code = parse_device_code(&state.output); }
}

fn credential_stamp(app: &AppHandle, cli: &str, profile: Option<&str>) -> Vec<(PathBuf, Option<std::time::SystemTime>, u64)> {
    let Some(d) = crate::profiles::dirs(app, profile) else { return vec![]; };
    let paths = match cli {
        "claude" => vec![d.claude.join(".credentials.json")],
        "codex" => vec![d.codex.join("auth.json")],
        "gemini" => vec![d.gemini.join(".gemini/oauth_creds.json")],
        "vibe" => vec![d.vibe.join(".env")],
        "opencode" => vec![d.opencode_db.clone(), d.opencode_db.with_file_name("opencode.db-wal")],
        "cline" => vec![d.cline.join("data").join("settings").join("providers.json")],
        _ => vec![],
    };
    paths.into_iter().map(|p| { let m = std::fs::metadata(&p).ok(); let modified = m.as_ref().and_then(|m| m.modified().ok()); let len = m.map_or(0, |m| m.len()); (p, modified, len) }).collect()
}

type CredentialStamp = Vec<(PathBuf, Option<std::time::SystemTime>, u64)>;

fn browser_ready_to_probe(cli: &str, exited: Option<bool>, before: &CredentialStamp, after: &CredentialStamp) -> bool {
    if exited.is_some() { return exited == Some(true); }
    // Claude/Codex/OpenCode/Cline login commands exit on success (OpenCode's server also writes its db on
    // start, so a db change proves nothing), and Cline's `auth` exits when done. Only Gemini stays open; unrelated credential refreshes
    // must not finish another provider's login.
    cli == "gemini" && after.iter().any(|(path, modified, len)| {
        *len > 0 && modified.is_some() && !before.iter().any(|(old_path, old_modified, _)| old_path == path && old_modified == modified)
    })
}

fn browser_env(app: &AppHandle, profile: Option<&str>) -> Vec<(String, String)> {
    let mut env = crate::profiles::env_for(app, profile);
    // Stored/inherited API keys must never override the explicit browser choice.
    const KEYS: &[&str] = &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY"];
    env.retain(|(key, _)| !KEYS.contains(&key.as_str()));
    env.extend(KEYS.iter().map(|key| (key.to_string(), String::new())));
    env.push(("NO_BROWSER".into(), "true".into()));
    env
}

fn mark_error(session: &AuthSession, error: &str) {
    let mut state = lock(&session.state);
    if state.phase != "waiting" { return; }
    state.phase = "error".into(); state.error = Some(error.into()); state.url = None; state.code = None;
    // Native failure output can contain URLs/codes; do not retain it after failure.
    state.output.clear();
    drop(state);
    lock(&session.killer).kill();
    lock(&session.settings).take();
}

fn finish(app: &AppHandle, session: &AuthSession) -> Result<(), String> {
    let (cli, profile) = { let state = lock(&session.state); if state.phase != "waiting" { return Ok(()); } (state.cli.clone(), state.profile.clone()) };
    crate::provider_auth_keys::save_browser(app, &cli, profile.as_deref())?;
    if let Some(settings) = lock(&session.settings).take() { settings.commit(); }
    {
        let mut state = lock(&session.state);
        state.phase = "success".into(); state.authenticated = true; state.method = Some("browser".into());
        state.output.clear(); state.url = None; state.code = None;
    }
    lock(&session.killer).kill();
    let _ = app.emit("provider-authenticated", json!({"cli":cli,"profile":profile}));
    Ok(())
}

fn reap_expired() {
    let expired: Vec<_> = {
        let mut sessions = lock(&SESSIONS);
        let ids: Vec<_> = sessions.iter().filter(|(_, s)| s.created.elapsed() > LIFETIME).map(|(id, _)| id.clone()).collect();
        ids.into_iter().filter_map(|id| sessions.remove(&id)).collect()
    };
    for session in expired {
        let _operation = lock(&session.operation);
        mark_error(&session, "auth_expired");
        lock(&session.killer).kill();
        lock(&session.settings).take();
    }
}

fn start_reaper() {
    static START: Once = Once::new();
    START.call_once(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_secs(30));
            reap_expired();
        });
    });
}

/// Cancels a removed session. Only quick locks here, so the caller may be the main thread: the child is killed
/// the settings restored and the phase set at once (`finish` then saves nothing). The `operation` lock - held by a poll running a CLI
/// (up to 15 s) or by `read_vibe`'s `finish` - is waited for by `settle_cancelled`.
fn cancel_session(session: &AuthSession) {
    lock(&session.killer).kill();
    // The browser settings are restored here, not behind the `operation` lock: shutdown waits only 3 s for that
    // lock, and a poll that holds it must not leave the CLI's settings changed. Taking is idempotent.
    let settings = lock(&session.settings).take();
    drop(settings);
    let mut state = lock(&session.state);
    if state.phase == "waiting" { state.phase = "cancelled".into(); }
    state.output.clear(); state.url = None; state.code = None;
}

/// What needs the `operation` lock once an operation in progress is done: the browser settings are dropped
/// (which restores them) and the session ends as cancelled.
fn settle_cancelled(session: &AuthSession) {
    let _operation = lock(&session.operation);
    lock(&session.killer).kill(); lock(&session.settings).take();
    let mut state = lock(&session.state); state.phase = "cancelled".into(); state.output.clear(); state.url = None; state.code = None;
}

pub fn cancel_owner(owner: &str) {
    cancel_key_ops(|(o, _, _)| o == owner);
    let removed: Vec<_> = {
        let mut sessions = lock(&SESSIONS);
        let ids: Vec<_> = sessions.iter().filter(|(_, s)| s.owner == owner).map(|(id, _)| id.clone()).collect();
        ids.into_iter().filter_map(|id| sessions.remove(&id)).collect()
    };
    if removed.is_empty() { return; }
    for session in &removed { cancel_session(session); }
    // The caller is the window's `Destroyed` handler (main thread): not blocked behind a running poll.
    let _ = std::thread::Builder::new().name("auth-cancel".into()).spawn(move || {
        for session in removed { settle_cancelled(&session); }
    });
}

/// Exit also covers phone-owned login sessions and exits without window destruction.
pub(crate) fn shutdown() {
    let _reservation = lock(&RESERVATIONS);
    cancel_key_ops(|_| true);
    let sessions: Vec<_> = std::mem::take(&mut *lock(&SESSIONS)).into_values().collect();
    if sessions.is_empty() { return; }
    for session in &sessions { cancel_session(session); }
    // The main thread waits for the settings to be restored, but not for a poll that is stuck.
    let (done, wait) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new().name("auth-shutdown".into()).spawn(move || {
        for session in sessions { settle_cancelled(&session); }
        let _ = done.send(());
    });
    if spawned.is_ok() { let _ = wait.recv_timeout(Duration::from_secs(3)); }
}

fn send_rpc(session: &AuthSession, id: u64, method: &str, params: Value) -> Result<(), String> {
    let mut writer = lock(&session.writer);
    serde_json::to_writer(&mut *writer, &json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})).map_err(|_| "auth_failed".to_string())?;
    writer.write_all(b"\n").and_then(|_| writer.flush()).map_err(|_| "auth_failed".into())
}

/// Vibe advertises delegated browser authentication through ACP. Its server
/// polls Mistral, so this URL also works on a phone without a PC loopback URL.
fn read_vibe(app: AppHandle, session: Arc<AuthSession>, stdout: impl Read) {
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { break; };
        if line.len() > MAX_OUTPUT { mark_error(&session, "auth_failed"); break; }
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue; };
        if message.get("error").is_some() { mark_error(&session, "auth_failed"); break; }
        let result = &message["result"];
        let next = match message["id"].as_u64() {
            Some(1) => {
                let supported = result["authMethods"].as_array().is_some_and(|methods| methods.iter().any(|m| m["id"] == "browser-auth-delegated"));
                if !supported { mark_error(&session, "browser_unsupported"); break; }
                send_rpc(&session, 2, "authenticate", json!({"methodId":"browser-auth-delegated","action":"start"}))
            }
            Some(2) => {
                let meta = &result["_meta"]["browser-auth-delegated"];
                let Some(url) = meta["signInUrl"].as_str().and_then(|url| safe_auth_url("vibe", url)) else { mark_error(&session, "auth_failed"); break; };
                let Some(attempt) = meta["attemptId"].as_str() else { mark_error(&session, "auth_failed"); break; };
                lock(&session.state).url = Some(url);
                send_rpc(&session, 3, "authenticate", json!({"methodId":"browser-auth-delegated","action":"complete","attemptId":attempt}))
            }
            Some(3) => {
                if result["_meta"]["browser-auth-delegated"]["status"] == "completed" {
                    let _operation = lock(&session.operation);
                    if let Err(error) = finish(&app, &session) { mark_error(&session, &error); }
                } else { mark_error(&session, "auth_failed"); }
                break;
            }
            _ => Ok(()),
        };
        if next.is_err() { mark_error(&session, "auth_failed"); break; }
    }
    if lock(&session.state).phase == "waiting" { mark_error(&session, "auth_failed"); }
}

fn start(app: &AppHandle, owner: &str, mut state: AuthState, remote: bool, wsl: Option<Option<String>>, run_as: Option<&crate::headless::RunAs>) -> Result<AuthState, String> {
    reap_expired();
    let _reservation = lock(&RESERVATIONS);
    let mut sessions = lock(&SESSIONS);
    if sessions.len() >= MAX_SESSIONS || sessions.values().any(|session| {
        let current = lock(&session.state);
        current.cli == state.cli && current.profile == state.profile && current.phase == "waiting"
    }) || key_busy(&state.cli, state.profile.as_deref()) { return Err("auth_busy".into()); }
    let id = uuid::Uuid::new_v4().to_string();
    state.session_id = Some(id.clone()); state.phase = "waiting".into(); state.method = Some("browser".into()); state.authenticated = false;
    let settings = crate::provider_auth_keys::prepare_browser(app, &state.cli, state.profile.as_deref())?;
    let stamp = credential_stamp(app, &state.cli, state.profile.as_deref());
    let env = browser_env(app, state.profile.as_deref());
    let neutral = app.path().app_config_dir().map_err(|_| "auth_failed")?;
    std::fs::create_dir_all(&neutral).map_err(|_| "auth_failed")?;
    if state.cli == "vibe" {
        #[cfg(target_os = "windows")]
        let command = {
            use std::os::windows::process::CommandExt;
            let mut cmd = Command::new("cmd.exe"); cmd.args(["/D", "/C", "vibe-acp"]);
            cmd.creation_flags(flowcode_shared::CREATE_NO_WINDOW); cmd
        };
        #[cfg(not(target_os = "windows"))]
        let command = {
            use std::os::unix::process::CommandExt;
            let mut cmd = Command::new("vibe-acp"); cmd.process_group(0); cmd
        };
        let mut command = match run_as { Some(run_as) => crate::headless::confine::wrap_std(&command, run_as), None => command };
        command.current_dir(run_as.map_or(neutral.as_path(), |r| r.home.as_path())).envs(env).env("NoDefaultCurrentDirectoryInExePath", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = command.spawn().map_err(|_| "browser_unsupported")?;
        crate::process_job::assign(child.id());
        let killer = KillGuard(Some(Killer::Process(child.id())));
        let (Some(stdout), Some(stdin)) = (child.stdout.take(), child.stdin.take()) else {
            drop(killer);
            let _ = child.wait();
            return Err("auth_failed".into());
        };
        let session = Arc::new(AuthSession { owner: owner.into(), created: Instant::now(), state: Mutex::new(state.clone()), writer: Mutex::new(Box::new(stdin)), killer: Mutex::new(killer.release()), _master: None, exit: Mutex::new(None), stamp, settings: Mutex::new(settings), operation: Mutex::new(()), probes: std::sync::atomic::AtomicU8::new(0) });
        if let Err(error) = send_rpc(&session, 1, "initialize", json!({"protocolVersion":1,"clientInfo":{"name":"flowcode","version":env!("CARGO_PKG_VERSION")},"clientCapabilities":{"_meta":{"browser-auth-delegated":true}}})) {
            lock(&session.killer).kill();
            let _ = child.wait();
            return Err(error);
        }
        sessions.insert(id, Arc::clone(&session));
        let handle = app.clone();
        let reader = Arc::clone(&session);
        std::thread::spawn(move || read_vibe(handle, reader, stdout));
        std::thread::spawn(move || { let success = child.wait().is_ok_and(|s| s.success()); *lock(&session.killer) = Killer::Done; *lock(&session.exit) = Some(success); });
    } else {
        #[cfg(target_os = "windows")]
        crate::pty::warmup_conpty();
        let pair = native_pty_system().openpty(PtySize { rows: 24, cols: PTY_COLS, pixel_width: 0, pixel_height: 0 }).map_err(|_| "auth_failed")?;
        let line = match state.cli.as_str() { "claude" => "claude auth login".to_string(), "codex" if remote => "codex login --device-auth".to_string(), "codex" => "codex login".to_string(), "gemini" => "gemini".to_string(), "opencode" => crate::opencode::command_line(state.profile.is_some(), "auth login"), // Not the provider picker: only the Cline account works in chat (ACP), and this prints the sign-in link and code.
 "cline" => "cline auth cline".to_string(), _ => return Err("unsupported_provider".into()) };
        let line = line.as_str();
        #[cfg(target_os = "windows")]
        let mut command = match &wsl {
            // Cline's chat runs in the distro, so its sign-in is saved there too.
            // No registered distro: the inbox `wsl.exe` stub would open an installer window.
            Some(_) if !crate::util::wsl_present() => return Err("wsl_not_installed".into()),
            Some(distro) => { let mut cmd = CommandBuilder::new("wsl.exe"); if let Some(d) = distro { cmd.args(["-d", d]); } cmd.args(["--exec", "bash", "-lc", line]); cmd }
            None => { let mut cmd = CommandBuilder::new("cmd.exe"); cmd.args(["/D", "/C", line]); cmd }
        };
        #[cfg(not(target_os = "windows"))]
        // The user's login shell, like the install check (`$SHELL -lc`): a macOS app opened from Finder
        // has launchd's bare PATH, where npm/Homebrew CLIs are missing and the login exits at once.
        let mut command = {
            let _ = &wsl;
            let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into());
            let mut cmd = match run_as { Some(run_as) => crate::headless::confine::pty_command(run_as, &shell), None => CommandBuilder::new(&shell) };
            cmd.args(["-lc", &format!("exec {line}")]);
            cmd
        };
        command.cwd(run_as.map_or(neutral.as_path(), |r| r.home.as_path()));
        for (key, value) in env { command.env(key, value); }
        command.env("TERM", "xterm-256color"); command.env("NoDefaultCurrentDirectoryInExePath", "1");
        command.env_remove("CLAUDECODE"); command.env_remove("CLAUDE_CODE_ENTRYPOINT");
        let mut child = pair.slave.spawn_command(command).map_err(|_| "auth_failed")?;
        if let Some(pid) = child.process_id() { crate::process_job::assign(pid); }
        let killer = KillGuard(Some(Killer::Pty { killer: child.clone_killer(), pid: child.process_id() }));
        let reader = match pair.master.try_clone_reader() {
            Ok(reader) => reader,
            Err(_) => { drop(killer); let _ = child.wait(); return Err("auth_failed".into()); }
        };
        let writer = match pair.master.take_writer() {
            Ok(writer) => writer,
            Err(_) => { drop(killer); let _ = child.wait(); return Err("auth_failed".into()); }
        };
        drop(pair.slave);
        let session = Arc::new(AuthSession { owner: owner.into(), created: Instant::now(), state: Mutex::new(state.clone()), writer: Mutex::new(writer), killer: Mutex::new(killer.release()), _master: Some(Mutex::new(pair.master)), exit: Mutex::new(None), stamp, settings: Mutex::new(settings), operation: Mutex::new(()), probes: std::sync::atomic::AtomicU8::new(0) });
        sessions.insert(id, Arc::clone(&session));
        let reader_session = Arc::clone(&session);
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut bytes = [0; 4096];
            loop { match reader.read(&mut bytes) { Ok(0) | Err(_) => break, Ok(n) => append_output(&reader_session, &String::from_utf8_lossy(&bytes[..n])) } }
        });
        std::thread::spawn(move || { let success = child.wait().is_ok_and(|s| s.success()); *lock(&session.killer) = Killer::Done; *lock(&session.exit) = Some(success); });
    }
    // One reaper bounds all sessions, including vanished frontends.
    start_reaper();
    Ok(state)
}

fn scoped_session(owner: &str, request: &AuthRequest) -> Result<Arc<AuthSession>, String> {
    let id = request.session_id.as_deref().ok_or("auth_session_missing")?;
    let session = lock(&SESSIONS).get(id).cloned().ok_or("auth_session_expired")?;
    let state = lock(&session.state);
    if session.owner != owner || state.cli != request.cli || state.profile != request.profile { return Err("auth_owner_mismatch".into()); }
    drop(state);
    Ok(session)
}

pub fn handle(app: &AppHandle, owner: &str, mut request: AuthRequest) -> Result<AuthState, String> {
    validate_provider(&request.cli)?;
    request.profile = request.profile.filter(|profile| !profile.is_empty());
    if crate::profiles::dirs(app, request.profile.as_deref()).is_none() { return Err("profile_not_found".into()); }
    match request.op.as_str() {
        "status" => Ok(state_for(app, &request.cli, request.profile.as_deref(), request.shell.as_deref(), true)),
        "start" => {
            if request.method.as_deref().is_some_and(|method| method != "browser") { return Err("unsupported_method".into()); }
            let state = state_for(app, &request.cli, request.profile.as_deref(), request.shell.as_deref(), false);
            if !state.installed { return Err("provider_not_installed".into()); }
            start(app, owner, state, request.remote, cline_wsl(&request.cli, request.profile.as_deref(), request.shell.as_deref()), request.run_as.as_ref())
        }
        "key" => {
            let mut state = state_for(app, &request.cli, request.profile.as_deref(), request.shell.as_deref(), false);
            if !state.installed { return Err("provider_not_installed".into()); }
            let api_key = request.api_key.as_deref().ok_or("key_invalid")?;
            let op: KeyOp = (owner.to_owned(), request.cli.clone(), request.profile.clone());
            let cancelled = Arc::new(AtomicBool::new(false));
            {
                let _reservation = lock(&RESERVATIONS);
                if lock(&SESSIONS).values().any(|session| { let state = lock(&session.state); state.cli == request.cli && state.profile == request.profile && state.phase == "waiting" }) { return Err("auth_busy".into()); }
                let mut ops = lock(&KEY_OPS);
                if ops.keys().any(|(_, c, p)| *c == op.1 && *p == op.2) { return Err("auth_busy".into()); }
                ops.insert(op.clone(), Arc::clone(&cancelled));
            }
            let saved = crate::provider_auth_keys::save_key_cancellable(app, &request.cli, request.profile.as_deref(), api_key, &cancelled);
            lock(&KEY_OPS).remove(&op);
            saved?;
            state.phase = "success".into(); state.authenticated = true; state.method = Some("apiKey".into());
            let _ = app.emit("provider-authenticated", json!({"cli":request.cli,"profile":request.profile}));
            Ok(state)
        }
        // A key verification has no session id: cancel it by owner/provider/profile.
        "cancel" if request.session_id.is_none() => {
            cancel_key_ops(|(o, c, p)| o == owner && *c == request.cli && *p == request.profile);
            let mut state = state_for(app, &request.cli, request.profile.as_deref(), request.shell.as_deref(), false);
            state.phase = "cancelled".into();
            Ok(state)
        }
        "poll" | "input" | "cancel" => {
            let session = scoped_session(owner, &request)?;
            let _operation = lock(&session.operation);
            if request.op == "cancel" {
                lock(&SESSIONS).remove(request.session_id.as_deref().unwrap_or_default());
                lock(&session.killer).kill(); lock(&session.settings).take();
                let mut state = lock(&session.state); state.phase = "cancelled".into(); state.output.clear(); state.url = None; state.code = None;
                return Ok(state.clone());
            }
            if lock(&session.state).phase != "waiting" { return Ok(lock(&session.state).clone()); }
            if session.created.elapsed() > LIFETIME { mark_error(&session, "auth_expired"); lock(&session.killer).kill(); }
            if request.op == "input" {
                if request.cli == "vibe" { return Err("unsupported_input".into()); }
                let input = request.input.as_deref().ok_or("invalid_input")?;
                if input.len() > 8192 { return Err("invalid_input".into()); }
                let normalized = normalize_input(&request.cli, input)?;
                lock(&session.writer).write_all(normalized.as_bytes()).map_err(|_| "auth_session_ended")?;
            } else if request.cli != "vibe" {
                let exited = *lock(&session.exit);
                let stamp = credential_stamp(app, &request.cli, request.profile.as_deref());
                if exited == Some(false) {
                    // The output is cleared on failure; keep its last line in the log so a CLI that
                    // dies at startup (ConPTY, missing runtime) can be told from a refused sign-in.
                    let last = lock(&session.state).output.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").chars().take(200).collect::<String>();
                    eprintln!("[provider_auth] {} login exited with an error; last output: {last:?}", request.cli);
                    mark_error(&session, "auth_failed");
                }
                else if browser_ready_to_probe(&request.cli, exited, &session.stamp, &stamp) {
                    let env = browser_env(app, request.profile.as_deref());
                    let authenticated = match cline_wsl(&request.cli, request.profile.as_deref(), request.shell.as_deref()) {
                        Some(distro) => crate::cline::wsl_account_login(distro.as_deref()),
                        None => crate::plugins::cli_browser_is_logged_in(app, &request.cli, request.profile.as_deref(), &env),
                    };
                    if authenticated { finish(app, &session)?; }
                    else if exited.is_some() {
                        // OpenCode's private server (fresh profile db, migrations) can answer `auth list` late or
                        // time out right after the login exits: ask again on the next polls before giving up.
                        let retry = request.cli == "opencode" && session.probes.fetch_add(1, Ordering::AcqRel) < 4;
                        if !retry { eprintln!("[provider_auth] {} sign-in not confirmed after login exit", request.cli); mark_error(&session, "auth_failed"); }
                    }
                }
            }
            let response = lock(&session.state).clone();
            Ok(response)
        }
        _ => Err("unsupported_auth_operation".into()),
    }
}

/// One whole key or terminal reply as the embedded xterm sends it: arrows in both
/// cursor modes (`ESC [ A`, `ESC O A`) and the answers to a TUI's startup queries
/// (`ESC [ ? 1 ; 2 c`, `ESC [ 5 ; 1 R`). OpenCode's and Cline's login menus wait
/// for those answers, so dropping them froze the menu. Nothing may follow the
/// final byte, and bracketed-paste markers stay refused.
fn is_terminal_sequence(input: &str) -> bool {
    let bytes = input.as_bytes();
    match bytes {
        [0x1b, b'O', last] => last.is_ascii_alphabetic(),
        [0x1b, b'[', rest @ .., last] => {
            (0x40..=0x7e).contains(last)
                && rest.iter().all(|b| b.is_ascii_digit() || matches!(b, b';' | b'?' | b'>' | b'='))
                && !(*last == b'~' && matches!(rest, b"200" | b"201"))
        }
        _ => false,
    }
}

fn normalize_input(cli: &str, input: &str) -> Result<String, String> {
    // Native login menus need these keys; pasted commands never need controls.
    if matches!(input, "\r" | "\t" | "\u{8}" | "\u{7f}" | "\u{1b}") || is_terminal_sequence(input) { return Ok(input.into()); }
    let line = input.strip_suffix('\r').unwrap_or(input);
    if line.chars().any(char::is_control) { return Err("invalid_input".into()); }
    let trimmed = line.trim();
    // A phone may receive a failed localhost redirect instead of a displayed
    // code. Forward only the OAuth code (and Claude's state), never fetch a URL.
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        let url: tauri::Url = trimmed.parse().map_err(|_| "invalid_input")?;
        let code = url.query_pairs().find(|(key, _)| key == "code").map(|(_, v)| v.into_owned()).ok_or("invalid_input")?;
        let state = url.query_pairs().find(|(key, _)| key == "state").map(|(_, v)| v.into_owned());
        if code.is_empty() || code.chars().any(|c| c.is_control() || c.is_whitespace()) || state.as_deref().is_some_and(|state| state.chars().any(|c| c.is_control() || c.is_whitespace())) { return Err("invalid_input".into()); }
        return Ok(if cli == "claude" { state.map_or_else(|| format!("{code}\r"), |state| format!("{code}#{state}\r")) } else { format!("{code}\r") });
    }
    Ok(input.to_owned())
}

#[tauri::command]
pub async fn provider_auth(app: AppHandle, window: tauri::Window, request: AuthRequest) -> Result<AuthState, String> {
    let owner = format!("desktop:{}", window.label());
    crate::blocking(move || handle(&app, &owner, request)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn auth_links_are_exact_vendor_origins() {
        assert!(safe_auth_url("claude", "https://claude.ai/oauth/authorize?state=a").is_some());
        assert!(safe_auth_url("codex", "https://auth.openai.com/codex/device").is_some());
        assert!(safe_auth_url("gemini", "https://accounts.google.com/o/oauth2/auth").is_some());
        assert!(safe_auth_url("vibe", "https://console.mistral.ai/login").is_some());
        assert!(safe_auth_url("opencode", "https://auth.example.org:8443/login?x=1").is_some());
        assert!(safe_auth_url("opencode", "http://auth.example.org/login").is_none());
        assert!(safe_auth_url("opencode", "https://u:p@auth.example.org/login").is_none());
        assert!(safe_auth_url("cline", "https://auth.example.org/login").is_some());
        assert!(safe_auth_url("cline", "http://auth.example.org/login").is_none());
        for url in ["https://claude.ai.evil.com/login", "http://claude.ai/login", "https://evil@claude.ai/login", "https://claude.ai:8443/login", "javascript:alert(1)"] { assert!(safe_auth_url("claude", url).is_none()); }
    }
    #[test]
    fn reads_the_cline_device_link() {
        let out = "\u{1b}[2m[auth] Enter this code in your browser: DNTN-DNSJ\u{1b}[0m\r\n\u{1b}[2m[auth] https://authkit.cline.bot/device?user_code=DNTN-DNSJ\u{1b}[0m\r\n";
        assert_eq!(parse_link("cline", out).as_deref(), Some("https://authkit.cline.bot/device?user_code=DNTN-DNSJ"));
    }
    #[test]
    fn extracts_ansi_links_and_device_codes_without_control_sequences() {
        assert_eq!(parse_link("codex", "Open \u{1b}[32mhttps://auth.openai.com/codex/device\u{1b}[0m\r\nCode: ABCD-1234"), Some("https://auth.openai.com/codex/device".into()));
        assert_eq!(parse_device_code("Code: \u{1b}[1mABCD-1234\u{1b}[0m"), Some("ABCD-1234".into()));
        assert!(parse_device_code("WARNING auth_failed 2026-11-07").is_none());
    }
    #[test]
    fn joins_links_hard_wrapped_at_terminal_width_only() {
        let url = format!("https://claude.ai/oauth/authorize?code=true&state={}", "a".repeat(200));
        let (head, tail) = url.split_at(PTY_COLS as usize - 4);
        assert_eq!(parse_link("claude", &format!("    {head}\r\n{tail}\r\nPaste code here")), Some(url.clone()));
        // A line shorter than the terminal is a complete link.
        assert_eq!(parse_link("claude", "Visit https://claude.ai/login\r\nPaste code here"), Some("https://claude.ai/login".into()));
    }
    #[test]
    fn sessionless_cancel_flags_only_matching_key_operation() {
        let mine: KeyOp = ("desktop:test-a".into(), "codex".into(), None);
        let other: KeyOp = ("desktop:test-b".into(), "codex".into(), None);
        let (a, b) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        lock(&KEY_OPS).insert(mine.clone(), Arc::clone(&a));
        lock(&KEY_OPS).insert(other.clone(), Arc::clone(&b));
        cancel_owner("desktop:test-a");
        assert!(a.load(Ordering::Acquire) && !b.load(Ordering::Acquire));
        lock(&KEY_OPS).remove(&mine);
        lock(&KEY_OPS).remove(&other);
    }
    #[test]
    fn spawn_guard_kills_on_failure_and_transfers_ownership_on_success() {
        #[derive(Clone, Debug)]
        struct CountKiller(Arc<std::sync::atomic::AtomicUsize>);
        impl ChildKiller for CountKiller {
            fn kill(&mut self) -> std::io::Result<()> { self.0.fetch_add(1, Ordering::Relaxed); Ok(()) }
            fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> { Box::new(self.clone()) }
        }
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let guarded = || KillGuard(Some(Killer::Pty { killer: Box::new(CountKiller(Arc::clone(&calls))), pid: None }));
        drop(guarded());
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        let mut transferred = guarded().release();
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        transferred.kill();
        transferred.kill();
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }
    #[test]
    fn browser_completion_ignores_unrelated_or_removed_credentials() {
        let first = std::time::UNIX_EPOCH + Duration::from_secs(1);
        let next = first + Duration::from_secs(1);
        let stamp = |modified, len| vec![(PathBuf::from("oauth_creds.json"), modified, len)];
        let old = stamp(Some(first), 100);
        let written = stamp(Some(next), 100);
        for cli in ["claude", "codex", "opencode", "cline"] {
            assert!(!browser_ready_to_probe(cli, None, &old, &written));
            assert!(browser_ready_to_probe(cli, Some(true), &old, &old));
            assert!(!browser_ready_to_probe(cli, Some(false), &old, &written));
        }
        assert!(browser_ready_to_probe("gemini", None, &old, &written));
        assert!(!browser_ready_to_probe("gemini", None, &old, &old));
        assert!(!browser_ready_to_probe("gemini", None, &old, &stamp(None, 0)));
        assert!(!browser_ready_to_probe("gemini", None, &old, &stamp(Some(next), 0)));
        assert!(!browser_ready_to_probe("gemini", Some(false), &old, &written));
    }
    #[test]
    fn native_input_refuses_multiline_pastes_and_encoded_controls() {
        for input in ["hello\n/shell whoami\r", "hello\r/shell whoami", "\u{1b}[200~pasted", "a\tbad", "http://localhost/?code=abc%0D%0Ashell", "http://localhost/?code=abc&state=x%0Dexit"] {
            assert!(normalize_input("gemini", input).is_err(), "{input:?}");
        }
        assert_eq!(normalize_input("gemini", "code-value\r").unwrap(), "code-value\r");
        for input in ["\r", "\t", "\u{7f}", "\u{1b}[A", "\u{1b}[B", "\u{1b}OA", "\u{1b}[?1;2c", "\u{1b}[5;1R", "\u{1b}[I"] {
            assert_eq!(normalize_input("opencode", input).unwrap(), input);
        }
        for input in ["\u{1b}[200~", "\u{1b}[201~", "\u{1b}[Ax", "\u{1b}[A\r", "\u{1b}O", "\u{1b}[1;2"] {
            assert!(normalize_input("opencode", input).is_err(), "{input:?}");
        }
    }
    #[test]
    fn callback_urls_become_codes_and_are_never_fetched() {
        assert_eq!(normalize_input("claude", "http://localhost:5321/callback?code=abc&state=def\r").unwrap(), "abc#def\r");
        assert_eq!(normalize_input("gemini", "http://localhost:5321/oauth2callback?code=abc&state=def").unwrap(), "abc\r");
        assert!(normalize_input("claude", "https://example.com/?error=denied").is_err());
        assert_eq!(normalize_input("gemini", "\u{1b}[A").unwrap(), "\u{1b}[A");
    }
}
