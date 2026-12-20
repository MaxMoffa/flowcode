//! Mistral Vibe (`vibe`, Mistral's terminal coding agent) - everything this
//! app reads off its own files. Vibe has no registry of running sessions and
//! no usage/limit endpoint: like Codex it only leaves a folder per session
//! under `~/.vibe/logs/session/` (`$VIBE_HOME` when set), holding the
//! transcript (`messages.jsonl`) and a `meta.json` rewritten after every
//! model step - session id, title, working directory and the session's token
//! counts and cost. That's enough for the Agents panel (live and saved
//! sessions) and for a spend summary in the shortcut's popover: Vibe is
//! billed per token on a Mistral API key, so "how much did I spend" is the
//! number that matters, not a rate-limit window.
//!
//! Everything here is best-effort, like the Codex readers in agents.rs: a
//! folder or file that doesn't parse the way expected is skipped, never
//! surfaced as an error.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use crate::util::{lock, now_ms, same_dir};

/// The model Flowcode registers in Vibe's config (see `vibe_ensure_model`):
/// Mistral Large 4, which Vibe doesn't list on its own yet. Prices are
/// Mistral's public ones (USD per million tokens), so Vibe's own cost
/// counter - and so this app's spend summary - stays right.
const LARGE_4_ALIAS: &str = "mistral-large-4";
const LARGE_4_NAME: &str = "mistral-large-4";
const LARGE_4_DISPLAY: &str = "Mistral Large 4";
const LARGE_4_INPUT_PRICE: f64 = 0.68;
const LARGE_4_OUTPUT_PRICE: f64 = 2.09;
const LARGE_4_CACHED_PRICE: f64 = 0.07;
const LARGE_4_CONTEXT: i64 = 1_000_000;

/// Vibe's home folder: `$VIBE_HOME`, else `~/.vibe` - the same lookup as
/// Vibe's own `get_vibe_home`.
pub(crate) fn vibe_home() -> Option<PathBuf> {
    // An account of a headless host has its own home, whatever the host's environment says.
    if let Some(home) = std::env::var_os("VIBE_HOME").filter(|v| !v.is_empty()).filter(|_| !crate::homectx::active()) {
        return Some(PathBuf::from(home));
    }
    Some(crate::fs::user_home()?.join(".vibe"))
}

pub(crate) fn sessions_root(home: &Path) -> PathBuf {
    home.join("logs").join("session")
}

/// What this app needs out of one session's `meta.json`.
#[derive(Clone)]
struct SessionMeta {
    id: String,
    title: Option<String>,
    cwd: Option<String>,
    /// A sub-agent's session (it has a parent) - never listed on its own.
    child: bool,
    /// `meta.json`'s mtime (ms): when the session last wrote.
    updated_at: Option<u64>,
    cost: f64,
    tokens: u64,
    dir: PathBuf,
}

/// A session's `meta.json`, parsed again only when its mtime changes: the
/// agents poll asks for the same few sessions every couple of seconds.
fn read_meta(dir: &Path) -> Option<SessionMeta> {
    type MetaCache = HashMap<PathBuf, (Option<u64>, Option<SessionMeta>)>;
    static CACHE: LazyLock<Mutex<MetaCache>> = LazyLock::new(Default::default);
    /// Past this many remembered sessions the cache is dropped and refilled -
    /// a bound, not a policy: only the newest few are ever asked for.
    const MAX_CACHED: usize = 1024;

    let path = dir.join("meta.json");
    let updated_at = crate::fs::system_time_to_millis(std::fs::metadata(&path).and_then(|m| m.modified()));
    if let Some((at, meta)) = lock(&CACHE).get(dir) {
        if *at == updated_at && updated_at.is_some() {
            return meta.clone();
        }
    }
    let meta = crate::homectx::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|value| parse_meta(&value, dir.to_path_buf(), updated_at));
    let mut cache = lock(&CACHE);
    if cache.len() >= MAX_CACHED {
        cache.clear();
    }
    cache.insert(dir.to_path_buf(), (updated_at, meta.clone()));
    meta
}

fn parse_meta(value: &serde_json::Value, dir: PathBuf, updated_at: Option<u64>) -> Option<SessionMeta> {
    let text = |v: Option<&serde_json::Value>| v.and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string);
    let id = text(value.get("session_id")).filter(|id| crate::agents::is_safe_session_id(id))?;
    let stats = value.get("stats");
    let num = |key: &str| stats.and_then(|s| s.get(key)).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let prompt = num("session_prompt_tokens");
    let completion = num("session_completion_tokens");
    // `session_cost` is a computed field Vibe writes alongside the counters;
    // worked out from the counters and the prices it recorded when missing
    // (an older Vibe). Cached input tokens are billed at their own price
    // when one is known, else as regular input - Vibe's own rule.
    let cost = stats
        .and_then(|s| s.get("session_cost"))
        .and_then(|v| v.as_f64())
        .unwrap_or_else(|| {
            let cached = num("session_cached_tokens").min(prompt);
            let input_price = num("input_price_per_million");
            let cached_price = stats
                .and_then(|s| s.get("cached_input_price_per_million"))
                .and_then(|v| v.as_f64())
                .unwrap_or(input_price);
            ((prompt - cached) * input_price + cached * cached_price + completion * num("output_price_per_million"))
                / 1_000_000.0
        });
    Some(SessionMeta {
        id,
        title: text(value.get("title")),
        cwd: text(value.get("environment").and_then(|e| e.get("working_directory")))
            .or_else(|| text(value.get("origin_directory"))),
        child: value.get("parent_session_id").is_some_and(|p| !p.is_null()),
        updated_at,
        cost: if cost.is_finite() { cost.max(0.0) } else { 0.0 },
        tokens: (prompt + completion).max(0.0) as u64,
        dir,
    })
}

type Dirs = Arc<Vec<(PathBuf, Option<u64>)>>;

/// Every session folder under `root` with its `meta.json` mtime, newest
/// first - so callers only open what they keep.
///
/// The listing is shared: every Vibe tab asks on each poll, and a folder with
/// months of sessions is a lot to list and stat that many times. It is reused
/// for `REUSE`; after that, if the root itself is unchanged (no session
/// added or removed) only the newest `RESTAT` folders' mtimes are read again
/// (an older session being written to is the rare case), and everything is
/// listed afresh when the root changed or `FULL_EVERY` has passed.
fn session_dirs(root: &Path) -> Dirs {
    const REUSE: Duration = Duration::from_secs(2);
    const RESTAT: usize = 64;
    const FULL_EVERY: Duration = Duration::from_secs(60);
    struct Listing {
        root_mtime: Option<std::time::SystemTime>,
        built: Instant,
        checked: Instant,
        dirs: Dirs,
    }
    static CACHE: LazyLock<Mutex<HashMap<PathBuf, Listing>>> = LazyLock::new(Default::default);
    let meta_mtime = |dir: &Path| std::fs::metadata(dir.join("meta.json")).and_then(|m| m.modified());

    let root_mtime = std::fs::metadata(root).and_then(|m| m.modified()).ok();
    let known = lock(&CACHE).get(root).map(|l| (l.root_mtime, l.built, l.checked, l.dirs.clone()));
    if let Some((cached_mtime, built, checked, dirs)) = known {
        if checked.elapsed() < REUSE {
            return dirs;
        }
        if root_mtime.is_some() && cached_mtime == root_mtime && built.elapsed() < FULL_EVERY {
            let mut fresh = (*dirs).clone();
            for (dir, mtime) in fresh.iter_mut().take(RESTAT) {
                *mtime = crate::fs::system_time_to_millis(meta_mtime(dir));
            }
            fresh.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime));
            let fresh = Arc::new(fresh);
            if let Some(l) = lock(&CACHE).get_mut(root) {
                l.checked = Instant::now();
                l.dirs = fresh.clone();
            }
            return fresh;
        }
    }

    let mut dirs: Vec<(PathBuf, Option<u64>)> = match crate::homectx::read_dir(root) {
        Ok(entries) => entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .filter_map(|p| {
                let mtime = meta_mtime(&p);
                if mtime.is_err() {
                    return None;
                }
                Some((p, crate::fs::system_time_to_millis(mtime)))
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    dirs.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime));
    let dirs = Arc::new(dirs);
    let now = Instant::now();
    lock(&CACHE).insert(root.to_path_buf(), Listing { root_mtime, built: now, checked: now, dirs: dirs.clone() });
    dirs
}

/// What a session's transcript says about its current turn: `Some(true)`
/// while the model still has work queued (the last message is a tool result,
/// or a tool call whose result isn't in yet), `Some(false)` once it last
/// answered. Vibe saves after every model step, so this follows a long turn
/// step by step; only the wait for the very first answer of a turn isn't
/// visible. Reads the file's tail only - never a whole transcript.
fn turn_open(dir: &Path) -> Option<bool> {
    const CHUNK: u64 = 16 * 1024;
    /// The last message is normally small; a huge one is given up on.
    const MAX_SCAN: u64 = 256 * 1024;
    /// Path -> (file length when read, answer): an idle session is asked
    /// about on every poll and its transcript hasn't changed.
    type TurnCache = HashMap<PathBuf, (u64, Option<bool>)>;
    static CACHE: LazyLock<Mutex<TurnCache>> = LazyLock::new(Default::default);

    let path = dir.join("messages.jsonl");
    let len = std::fs::metadata(&path).ok()?.len();
    if let Some((at, open)) = lock(&CACHE).get(&path) {
        if *at == len {
            return *open;
        }
    }
    // The last non-blank line decides, found from the end.
    let open = crate::agents::scan_lines_backwards(&path, CHUNK, MAX_SCAN, |line| {
        if line.iter().all(u8::is_ascii_whitespace) {
            return None;
        }
        Some((|| {
            let message: serde_json::Value = serde_json::from_slice(line).ok()?;
            let role = message.get("role")?.as_str()?;
            let pending_tools = message
                .get("tool_calls")
                .and_then(|c| c.as_array())
                .is_some_and(|c| !c.is_empty());
            Some(role == "tool" || role == "user" || (role == "assistant" && pending_tools))
        })())
    })
    .flatten();
    crate::util::insert_bounded(&mut lock(&CACHE), path, (len, open));
    open
}

/// The session a `vibe` using Vibe home `home` and running in `cwd` is working
/// on: the most recently written top-level session in that folder, other than
/// those in `skip` (taken by another tab or a chat). Id, title, "busy"/"idle".
pub(crate) fn live_session_in(
    home: &Path,
    cwd: &str,
    started_at: Option<u64>,
    skip: &HashSet<String>,
) -> Option<(String, Option<String>, &'static str)> {
    live_session_under(&sessions_root(home), cwd, started_at, skip)
}

pub(crate) fn live_session_under(
    root: &Path,
    cwd: &str,
    started_at: Option<u64>,
    skip: &HashSet<String>,
) -> Option<(String, Option<String>, &'static str)> {
    let meta = session_dirs(root)
        .iter()
        // A session last written before this process started belongs to an
        // earlier run, not this one (a fresh `vibe` writes nothing until its
        // first answer). A minute of slack covers clock rounding.
        .take_while(|(_, mtime)| match (mtime, started_at) {
            (Some(m), Some(s)) => *m + 60_000 >= s,
            _ => true,
        })
        .take(40)
        .filter_map(|(dir, _)| read_meta(dir))
        .find(|m| !m.child && !skip.contains(&m.id) && m.cwd.as_deref().is_some_and(|c| same_dir(c, cwd)))?;
    let status = match turn_open(&meta.dir) {
        Some(true) => "busy",
        _ => "idle",
    };
    Some((meta.id, meta.title, status))
}

/// One saved Vibe session for the Agents panel's "saved" list - resumed with
/// `vibe --resume <sessionId>` in its folder.
#[derive(Serialize, Clone)]
pub struct VibeSessionEntry {
    cwd: String,
    #[serde(rename = "sessionId")]
    session_id: String,
    /// When it last wrote (ms).
    #[serde(rename = "startedAt")]
    started_at: Option<u64>,
    /// Saved by Vibe inside this WSL distro - `cwd` is then a Linux path.
    #[serde(rename = "wslDistro")]
    wsl_distro: Option<String>,
    /// The title Vibe generated for it (or the one the user gave it).
    name: Option<String>,
    /// The account profile whose Vibe home holds it (`None`: the default
    /// profile, and anything found in WSL).
    profile: Option<String>,
}

/// Same budget as Claude/Codex: the frontend filters per project afterwards.
const MAX_VIBE_SESSIONS: usize = 200;
/// Fewer sessions are inspected over `\wsl.localhost` (every file access is slow).
const MAX_WSL_VIBE_SESSIONS: usize = 100;

fn scan_saved_sessions(root: &Path, wsl_distro: Option<&str>, profile: Option<&str>) -> Vec<VibeSessionEntry> {
    let max = if wsl_distro.is_some() { MAX_WSL_VIBE_SESSIONS } else { MAX_VIBE_SESSIONS };
    session_dirs(root)
        .iter()
        .take(max * 2)
        .filter_map(|(dir, _)| read_meta(dir))
        .filter(|m| !m.child)
        .filter_map(|m| {
            Some(VibeSessionEntry {
                cwd: m.cwd?,
                session_id: m.id,
                started_at: m.updated_at,
                wsl_distro: wsl_distro.map(str::to_string),
                name: m.title,
                profile: profile.map(str::to_string),
            })
        })
        .take(max)
        .collect()
}

/// `~/.vibe/logs/session` of the default WSL distro, through its
/// `\\wsl.localhost` share - where Vibe keeps its sessions when it's used
/// from WSL.
pub(crate) fn wsl_sessions_root() -> Option<(String, PathBuf)> {
    let (distro, home) = crate::util::wsl_default_home()?;
    Some((distro.clone(), sessions_root(&crate::util::wsl_unc(&distro, &home).join(".vibe"))))
}

/// The folder of session `id` under a sessions root (matched on `meta.json`'s id).
pub(crate) fn find_session_dir(root: &Path, id: &str) -> Option<PathBuf> {
    session_dirs(root).iter().map(|(dir, _)| dir).find(|dir| read_meta(dir).is_some_and(|m| m.id == id)).cloned()
}

/// How long a scan of the WSL sessions folder is reused - every file access
/// crosses into the distro's file share, and the panel polls every few
/// seconds.
const WSL_SCAN_TTL: std::time::Duration = std::time::Duration::from_secs(20);

/// The WSL distro's saved sessions, stale-while-revalidate: a cached list is
/// returned at once and, past the TTL, refreshed by one background thread; the
/// lock is never held across the (slow) scan. Only the first call (no cache) or
/// an explicit `fresh` scans synchronously.
fn wsl_sessions_cached(fresh: bool) -> Vec<VibeSessionEntry> {
    type Cached = Option<(std::time::Instant, Vec<VibeSessionEntry>)>;
    static WSL_CACHE: Mutex<Cached> = Mutex::new(None);
    static REFRESHING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    use std::sync::atomic::Ordering;

    fn scan_into_cache() -> Vec<VibeSessionEntry> {
        let scanned = wsl_sessions_root()
            .map(|(distro, root)| scan_saved_sessions(&root, Some(&distro), None))
            .unwrap_or_default();
        *lock(&WSL_CACHE) = Some((std::time::Instant::now(), scanned.clone()));
        scanned
    }

    let cached = lock(&WSL_CACHE).clone();
    match cached {
        Some((at, list)) if !fresh => {
            if at.elapsed() >= WSL_SCAN_TTL && REFRESHING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok() {
                std::thread::spawn(|| {
                    scan_into_cache();
                    REFRESHING.store(false, Ordering::Release);
                });
            }
            list
        }
        _ => scan_into_cache(),
    }
}

/// Saved Vibe sessions (Windows' own and the default WSL distro's), newest
/// first. Async + blocking pool: it opens files on every panel poll.
#[tauri::command]
pub async fn list_vibe_sessions(app: tauri::AppHandle, fresh: Option<bool>) -> Result<Vec<VibeSessionEntry>, String> {
    crate::blocking(move || {
        // Every profile's Vibe home, the default one first; each entry says
        // which profile it came from.
        let mut sessions: Vec<VibeSessionEntry> = crate::profiles::all_dirs(&app)
            .into_iter()
            .flat_map(|(profile, dirs)| scan_saved_sessions(&sessions_root(&dirs.vibe), None, profile.as_deref()))
            .collect();
        let wsl = wsl_sessions_cached(fresh == Some(true));
        sessions.extend(wsl);
        sessions.sort_by_key(|s| std::cmp::Reverse(s.started_at));
        sessions.truncate(MAX_VIBE_SESSIONS);
        Ok(sessions)
    })
    .await
}

use crate::spend::SpendPeriod;

#[derive(Serialize)]
pub struct VibeUsage {
    /// A Mistral API key is configured (`MISTRAL_API_KEY` in the environment
    /// in `~/.vibe/.env`, or in the OS keyring, where `vibe --setup` saves it).
    #[serde(rename = "hasApiKey")]
    has_api_key: bool,
    /// Since local midnight.
    today: SpendPeriod,
    /// The last 7 and 30 days, today included.
    week: SpendPeriod,
    month: SpendPeriod,
}

/// Whether Vibe has a Mistral API key to work with, in the Vibe home `home`.
/// `use_keyring`: also look in the OS credential store, where Vibe saves the key
/// first (the `.env` file is only its fallback, and is even emptied once the
/// key is in the store). The store is shared by the whole OS user, so it only
/// counts for the default profile - named profiles run with Vibe's keyring off
/// (see `profiles::env_for`) and keep their key in their own `.env`.
pub(crate) fn has_api_key(home: Option<&Path>, use_keyring: bool) -> bool {
    if std::env::var_os("MISTRAL_API_KEY").is_some_and(|v| !v.is_empty()) {
        return true;
    }
    if home.and_then(|h| std::fs::read_to_string(h.join(".env")).ok()).is_some_and(|env| env_file_has_key(&env, "MISTRAL_API_KEY")) {
        return true;
    }
    use_keyring && keyring_has_key_cached("MISTRAL_API_KEY")
}

/// Removes Vibe's Mistral API key from `<home>/.env` and, with `use_keyring`
/// (the default profile), from the OS keyring - everywhere `has_api_key`
/// looks except the environment, which Flowcode can't change.
pub(crate) fn remove_api_key(home: &Path, use_keyring: bool) -> Result<(), String> {
    let env_path = home.join(".env");
    if let Ok(env) = std::fs::read_to_string(&env_path) {
        // Keeps the file's line endings, writes only when a key line was removed,
        // and goes through a temp file + rename so a crash never truncates it.
        let nl = if env.contains("\r\n") { "\r\n" } else { "\n" };
        let kept: Vec<&str> = env
            .lines()
            .filter(|line| {
                let line = line.trim().trim_start_matches("export ").trim();
                !line.split_once('=').is_some_and(|(k, _)| k.trim() == "MISTRAL_API_KEY")
            })
            .collect();
        if kept.len() != env.lines().count() {
            let mut out = kept.join(nl);
            if env.ends_with('\n') && !out.is_empty() {
                out.push_str(nl);
            }
            let tmp = home.join(".env.flowcode-tmp");
            if let Err(e) = std::fs::write(&tmp, out).and_then(|()| std::fs::rename(&tmp, &env_path)) {
                let _ = std::fs::remove_file(&tmp);
                return Err(e.to_string());
            }
        }
    }
    if use_keyring {
        keyring_delete_key("MISTRAL_API_KEY");
    }
    forget_keyring_cache();
    if std::env::var_os("MISTRAL_API_KEY").is_some_and(|v| !v.is_empty()) {
        return Err("MISTRAL_API_KEY is set in the environment".to_string());
    }
    Ok(())
}

/// Vibe's keyring entry: service `ai.mistral.vibe`, username = the env var name.
const KEYRING_SERVICE: &str = "ai.mistral.vibe";

#[cfg(windows)]
fn wide_nul(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// The user name stored on the generic credential `target`, when it exists
/// and holds a secret.
#[cfg(windows)]
fn cred_user(target: &str) -> Option<String> {
    use windows_sys::Win32::Security::Credentials::{CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC};
    let target = wide_nul(target);
    let mut cred: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: `target` is NUL-terminated; on success `cred` points to a
    // credential we read from and then release with CredFree.
    unsafe {
        if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) == 0 || cred.is_null() {
            return None;
        }
        let c = &*cred;
        let mut user = Vec::new();
        if !c.UserName.is_null() {
            let mut p = c.UserName;
            while *p != 0 {
                user.push(*p);
                p = p.add(1);
            }
        }
        let filled = c.CredentialBlobSize > 0;
        CredFree(cred as *const _);
        filled.then(|| String::from_utf16_lossy(&user))
    }
}

/// python-keyring stores `<service>` or, when that was taken by another
/// user name, `<username>@<service>`.
#[cfg(windows)]
fn keyring_targets(username: &str) -> [String; 2] {
    [KEYRING_SERVICE.to_string(), format!("{username}@{KEYRING_SERVICE}")]
}

#[cfg(windows)]
fn keyring_has_key(username: &str) -> bool {
    keyring_targets(username).iter().any(|t| cred_user(t).as_deref() == Some(username))
}

#[cfg(windows)]
fn keyring_delete_key(username: &str) {
    use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
    for t in keyring_targets(username) {
        // Only the entry holding `username`: the bare service name may hold
        // another of Vibe's keys.
        if cred_user(&t).as_deref() == Some(username) {
            let target = wide_nul(&t);
            // SAFETY: `target` is NUL-terminated.
            unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        }
    }
}

/// Runs a keyring CLI for its output, giving up after 3s: a locked or
/// unresponsive keyring (a prompt, a stuck daemon) must not hang the caller.
#[cfg(not(windows))]
fn keyring_output(mut cmd: std::process::Command) -> Option<std::process::Output> {
    use std::process::Stdio;
    let child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    flowcode_shared::wait_with_timeout(child, std::time::Duration::from_secs(3)).ok()
}

#[cfg(target_os = "macos")]
fn keyring_has_key(username: &str) -> bool {
    let mut cmd = std::process::Command::new("/usr/bin/security");
    cmd.args(["find-generic-password", "-s", KEYRING_SERVICE, "-a", username]);
    keyring_output(cmd).is_some_and(|o| o.status.success())
}

#[cfg(target_os = "macos")]
fn keyring_delete_key(username: &str) {
    // One call deletes one matching item, there may be several.
    for _ in 0..8 {
        let mut cmd = std::process::Command::new("/usr/bin/security");
        cmd.args(["delete-generic-password", "-s", KEYRING_SERVICE, "-a", username]);
        let deleted = keyring_output(cmd).is_some_and(|o| o.status.success());
        if !deleted {
            break;
        }
    }
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn keyring_has_key(username: &str) -> bool {
    let mut cmd = std::process::Command::new("secret-tool");
    cmd.args(["lookup", "service", KEYRING_SERVICE, "username", username]);
    keyring_output(cmd).is_some_and(|o| o.status.success() && !o.stdout.is_empty())
}

#[cfg(all(not(windows), not(target_os = "macos")))]
fn keyring_delete_key(username: &str) {
    let mut cmd = std::process::Command::new("secret-tool");
    cmd.args(["clear", "service", KEYRING_SERVICE, "username", username]);
    let _ = keyring_output(cmd);
}

/// Last keyring answer and when it was read: profile refreshes come in bursts.
static KEYRING_CACHE: std::sync::Mutex<Option<(std::time::Instant, bool)>> = std::sync::Mutex::new(None);
const KEYRING_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);

/// `keyring_has_key`, answered from `KEYRING_CACHE` while it is younger than
/// `KEYRING_CACHE_TTL`. The cache is one slot, not a map per key: it is only
/// ever asked about "MISTRAL_API_KEY".
fn keyring_has_key_cached(username: &str) -> bool {
    {
        let cache = KEYRING_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, has)) = *cache {
            if at.elapsed() < KEYRING_CACHE_TTL {
                return has;
            }
        }
    }
    // The (possibly slow) keyring lookup runs with the cache unlocked; two
    // concurrent misses just both ask, and store the same answer.
    let has = keyring_has_key(username);
    *KEYRING_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((std::time::Instant::now(), has));
    has
}

/// Drops the cached keyring answer, so the next check asks the store again.
fn forget_keyring_cache() {
    *KEYRING_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn env_file_has_key(env: &str, key: &str) -> bool {
    env.lines().any(|line| {
        let line = line.trim().trim_start_matches("export ").trim();
        line.split_once('=').is_some_and(|(k, v)| {
            k.trim() == key && !v.trim().trim_matches(|c| c == '"' || c == '\'').is_empty()
        })
    })
}

/// Today's UTC midnight (ms) - only the fallback: the backend has no
/// timezone data, so the frontend passes its own local midnight in (see
/// `vibe_usage_stats`).
fn utc_midnight(now: u64) -> u64 {
    now - now % 86_400_000
}

/// The spend summary shown in the Vibe shortcut's popover: cost, tokens and
/// sessions today and over the last 7 / 30 days, summed from the sessions'
/// own `meta.json` (a session counts in the period it last wrote in).
/// `today_start` is the frontend's local midnight (ms) - the backend has no
/// timezone data of its own.
#[tauri::command]
pub async fn vibe_usage_stats(
    app: tauri::AppHandle,
    today_start: Option<u64>,
    profile: Option<String>,
) -> Result<VibeUsage, String> {
    crate::blocking(move || {
        let home = crate::profiles::dirs(&app, profile.as_deref()).ok_or("Unknown profile")?.vibe;
        let now = now_ms();
        let today = today_start.filter(|t| *t <= now).unwrap_or_else(|| utc_midnight(now));
        let metas: Vec<SessionMeta> = session_dirs(&sessions_root(&home))
            .iter()
            .take_while(|(_, mtime)| mtime.is_none_or(|m| now.saturating_sub(m) < 31 * 86_400_000))
            .filter_map(|(dir, _)| read_meta(dir))
            .collect();
        Ok(summarize(&metas, now, today, has_api_key(Some(&home), profile.is_none())))
    })
    .await
}

fn summarize(metas: &[SessionMeta], now: u64, today_start: u64, has_api_key: bool) -> VibeUsage {
    let mut usage = VibeUsage {
        has_api_key,
        today: SpendPeriod::default(),
        week: SpendPeriod::default(),
        month: SpendPeriod::default(),
    };
    let add = |p: &mut SpendPeriod, m: &SessionMeta| {
        p.cost += m.cost;
        p.tokens += m.tokens;
        p.sessions += 1;
    };
    // Sub-agent sessions are billed too - they're counted in the spend, just
    // never listed as sessions of their own.
    for m in metas {
        let Some(at) = m.updated_at else { continue };
        let age = now.saturating_sub(at);
        if age < 30 * 86_400_000 {
            add(&mut usage.month, m);
            if m.child {
                usage.month.sessions -= 1;
            }
        }
        if age < 7 * 86_400_000 {
            add(&mut usage.week, m);
            if m.child {
                usage.week.sessions -= 1;
            }
        }
        if at >= today_start {
            add(&mut usage.today, m);
            if m.child {
                usage.today.sessions -= 1;
            }
        }
    }
    usage
}

/// Makes Mistral Large 4 available in Vibe: adds it to the `config.toml` of
/// the given profile's Vibe home (`~/.vibe` for the default one) (`[[models]]`, with its context window and prices) when it isn't there
/// yet, and makes it the active model when the user hasn't pinned one of
/// their own - a model they picked in Vibe (`/model`) is never overridden.
/// Edited with `toml_edit`, so the rest of the file - comments, order,
/// everything Vibe or the user wrote - stays exactly as it was. Returns
/// whether the file changed.
#[tauri::command]
pub async fn vibe_ensure_model(app: tauri::AppHandle, profile: Option<String>) -> Result<bool, String> {
    crate::blocking(move || {
        let home = crate::profiles::dirs(&app, profile.as_deref()).ok_or("Unknown profile")?.vibe;
        let path = home.join("config.toml");
        let current = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.to_string()),
        };
        let Some(updated) = with_large_4(&current)? else { return Ok(false) };
        std::fs::create_dir_all(&home).map_err(|e| e.to_string())?;
        crate::fs::write_atomic(&path, updated.as_bytes()).map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
}

/// `config` with Mistral Large 4 registered (and active, if no model is
/// pinned) - `None` when there's nothing to change. Refuses a file it can't
/// parse rather than risk rewriting it.
fn with_large_4(config: &str) -> Result<Option<String>, String> {
    use toml_edit::{value, ArrayOfTables, DocumentMut, Item, Table};

    let mut doc: DocumentMut = config.parse().map_err(|e: toml_edit::TomlError| e.to_string())?;
    let mut changed = false;

    let known = match doc.get("models") {
        None => false,
        Some(Item::ArrayOfTables(models)) => models.iter().any(|m| {
            let alias = m.get("alias").and_then(|v| v.as_str());
            let name = m.get("name").and_then(|v| v.as_str());
            alias.or(name) == Some(LARGE_4_ALIAS)
        }),
        // `[models.<alias>]` - the alias-map form Vibe also reads.
        Some(Item::Table(models)) => models.contains_key(LARGE_4_ALIAS),
        // An inline array or anything else: not a shape to edit by hand.
        Some(_) => return Ok(None),
    };

    if !known {
        let mut entry = Table::new();
        entry["name"] = value(LARGE_4_NAME);
        entry["provider"] = value("mistral");
        entry["alias"] = value(LARGE_4_ALIAS);
        entry["display_name"] = value(LARGE_4_DISPLAY);
        entry["input_price"] = value(LARGE_4_INPUT_PRICE);
        entry["output_price"] = value(LARGE_4_OUTPUT_PRICE);
        entry["cached_input_price"] = value(LARGE_4_CACHED_PRICE);
        entry["supports_images"] = value(true);
        entry["max_context_length"] = value(LARGE_4_CONTEXT);
        match doc.get_mut("models") {
            Some(Item::ArrayOfTables(models)) => models.push(entry),
            Some(Item::Table(models)) => {
                entry.remove("alias");
                models.insert(LARGE_4_ALIAS, Item::Table(entry));
            }
            _ => {
                let mut models = ArrayOfTables::new();
                models.push(entry);
                doc.insert("models", Item::ArrayOfTables(models));
            }
        }
        changed = true;
    }

    let pinned = doc.get("active_model").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty());
    if !pinned {
        doc["active_model"] = value(LARGE_4_ALIAS);
        changed = true;
    }

    Ok(changed.then(|| doc.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_large_4_in_an_empty_config() {
        let out = with_large_4("").unwrap().unwrap();
        let doc: toml_edit::DocumentMut = out.parse().unwrap();
        assert_eq!(doc["active_model"].as_str(), Some("mistral-large-4"));
        let models = doc["models"].as_array_of_tables().unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models.get(0).unwrap()["name"].as_str(), Some("mistral-large-4"));
    }

    #[test]
    fn keeps_the_users_model_and_file() {
        let config = "# mine\nactive_model = \"mistral-medium-3.5\"\n\n[[models]]\nname = \"x\"\nprovider = \"mistral\"\nalias = \"x\"\n";
        let out = with_large_4(config).unwrap().unwrap();
        assert!(out.starts_with("# mine\nactive_model = \"mistral-medium-3.5\""));
        let doc: toml_edit::DocumentMut = out.parse().unwrap();
        assert_eq!(doc["models"].as_array_of_tables().unwrap().len(), 2);
        // Already there and pinned: nothing more to do.
        assert!(with_large_4(&out).unwrap().is_none());
    }

    #[test]
    fn reads_the_alias_map_form() {
        let config = "active_model = \"mistral-large-4\"\n[models.mistral-large-4]\nname = \"mistral-large-4\"\nprovider = \"mistral\"\n";
        assert!(with_large_4(config).unwrap().is_none());
    }

    #[test]
    fn refuses_an_unparsable_config() {
        assert!(with_large_4("active_model = ").is_err());
    }

    #[test]
    fn reads_a_session_meta() {
        let value = serde_json::json!({
            "session_id": "abc123",
            "parent_session_id": null,
            "title": "Fix the parser",
            "environment": { "working_directory": "C:\\work\\p" },
            "config": { "active_model": "mistral-large-4" },
            "stats": {
                "session_prompt_tokens": 1_000_000,
                "session_completion_tokens": 500_000,
                "session_cached_tokens": 0,
                "input_price_per_million": 0.68,
                "output_price_per_million": 2.09
            }
        });
        let meta = parse_meta(&value, PathBuf::from("x"), Some(5)).unwrap();
        assert_eq!(meta.id, "abc123");
        assert_eq!(meta.tokens, 1_500_000);
        assert!((meta.cost - (0.68 + 2.09 / 2.0)).abs() < 1e-9);
        assert!(!meta.child);
        assert_eq!(meta.cwd.as_deref(), Some("C:\\work\\p"));
    }

    #[test]
    fn sums_spend_per_period() {
        let day = 86_400_000;
        let now = 100 * day + 12 * 3_600_000;
        let meta = |at: u64, cost: f64, child: bool| SessionMeta {
            id: "s".into(),
            title: None,
            cwd: None,
            child,
            updated_at: Some(at),
            cost,
            tokens: 10,
            dir: PathBuf::new(),
        };
        let metas = vec![meta(now - 1000, 1.0, false), meta(now - 1000, 0.5, true), meta(now - 3 * day, 2.0, false), meta(now - 20 * day, 4.0, false)];
        let usage = summarize(&metas, now, utc_midnight(now), true);
        assert!((usage.today.cost - 1.5).abs() < 1e-9);
        assert_eq!(usage.today.sessions, 1);
        assert!((usage.week.cost - 3.5).abs() < 1e-9);
        assert!((usage.month.cost - 7.5).abs() < 1e-9);
        assert_eq!(usage.month.sessions, 3);
        assert_eq!(usage.month.tokens, 40);
    }

    #[test]
    fn finds_the_api_key_in_vibes_env_file() {
        assert!(env_file_has_key("MISTRAL_API_KEY=abc\n", "MISTRAL_API_KEY"));
        assert!(env_file_has_key("export MISTRAL_API_KEY=\"abc\"", "MISTRAL_API_KEY"));
        assert!(!env_file_has_key("MISTRAL_API_KEY=\n", "MISTRAL_API_KEY"));
        assert!(!env_file_has_key("OTHER=1", "MISTRAL_API_KEY"));
    }

    #[test]
    fn tells_a_running_turn_from_a_finished_one() {
        let dir = std::env::temp_dir().join(format!("vibe-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |lines: &str| std::fs::write(dir.join("messages.jsonl"), lines).unwrap();
        write("{\"role\":\"user\",\"content\":\"hi\"}\n{\"role\":\"assistant\",\"content\":\"\",\"tool_calls\":[{\"id\":\"1\"}]}\n{\"role\":\"tool\",\"content\":\"ok\"}\n");
        assert_eq!(turn_open(&dir), Some(true));
        write("{\"role\":\"user\",\"content\":\"hi\"}\n{\"role\":\"assistant\",\"content\":\"done\"}\n");
        assert_eq!(turn_open(&dir), Some(false));
        let _ = std::fs::remove_dir_all(dir);
    }
}
