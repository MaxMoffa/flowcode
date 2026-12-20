//! Codex CLI side of agent discovery: rollout files, thread names and the
//! recent-sessions list (host and WSL).

use super::*;
use std::io::Read;

/// Metadata and legacy lookup each read at most this many bytes per rollout
/// (a real `session_meta` line, with its base instructions, is ~25 KiB).
const CODEX_ROLLOUT_HEAD_BYTES: u64 = 1024 * 1024;

/// Whether the rollout's last turn is still open: its latest `task_started`
/// has no `task_complete` / `turn_aborted` after it. Codex writes nothing
/// while a command runs or an approval waits on the user, so how recently
/// the file changed can't tell a long step from a finished turn - these
/// events can. Read backwards from the end, and only again once the file
/// has grown.
pub(super) fn rollout_turn_open(path: &Path) -> Option<bool> {
    const CHUNK: u64 = 64 * 1024;
    /// A turn's output can be long; past this, give up and let the caller
    /// fall back to the file's mtime.
    const MAX_SCAN: u64 = 4 * 1024 * 1024;
    /// Path -> (file length when read, answer).
    type TurnCache = HashMap<PathBuf, (u64, Option<bool>)>;
    static CACHE: LazyLock<Mutex<TurnCache>> = LazyLock::new(Default::default);

    let len = std::fs::metadata(path).ok()?.len();
    if let Some((at, open)) = lock(&CACHE).get(path) {
        if *at == len {
            return *open;
        }
    }
    let open = scan_lines_backwards(path, CHUNK, MAX_SCAN, |line| {
        // Escaped inside any message text, so only a real event's own
        // payload matches.
        let has = |needle: &[u8]| has_bytes(line, needle);
        if has(br#"{"type":"task_started""#) {
            return Some(true);
        }
        if has(br#"{"type":"task_complete""#) || has(br#"{"type":"turn_aborted""#) {
            return Some(false);
        }
        None
    });
    insert_bounded(&mut lock(&CACHE), path.to_path_buf(), (len, open));
    open
}

/// Whether the rollout holds a conversation. Codex creates the file when the
/// session opens, with only its `session_meta` and settings: a session nobody
/// prompted has nothing `codex resume` or an ACP `session/load` could open.
pub(crate) fn rollout_has_turn(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else { return false };
    // A turn's first events come right after the meta line; a bounded look is enough.
    BufReader::new(file).split(b'\n').take(200).map_while(Result::ok).any(|line| {
        has_bytes(&line, br#""type":"task_started""#) || has_bytes(&line, br#""type":"user_message""#) || has_bytes(&line, br#""type":"turn_context""#)
    })
}

/// What a rollout's `session_meta` says - read once per file (it never
/// changes), since live threads are looked up on every poll.
#[derive(Clone)]
pub(super) struct RolloutMeta {
    pub(super) id: String,
    pub(super) cwd: String,
    pub(super) subagent: bool,
}

pub(super) fn rollout_meta(path: &Path) -> Option<RolloutMeta> {
    static CACHE: LazyLock<Mutex<HashMap<PathBuf, Option<RolloutMeta>>>> = LazyLock::new(Default::default);
    if let Some(hit) = lock(&CACHE).get(path) {
        return hit.clone();
    }
    // The outer `None`: the first line couldn't be read (a rollout Codex has
    // only just created) - not cached, so it is looked at again. The inner
    // one: read, but not a `session_meta` shape - final.
    let meta: Option<Option<RolloutMeta>> = (|| {
        let file = std::fs::File::open(path).ok()?;
        let line = BufReader::new(file.take(CODEX_ROLLOUT_HEAD_BYTES)).lines().next()?.ok()?;
        let value: serde_json::Value = serde_json::from_str(&line).ok()?;
        Some((|| {
            let payload = value.get("payload")?;
            Some(RolloutMeta {
                id: payload
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .or_else(|| uuid_from_filename(path))?,
                cwd: payload.get("cwd")?.as_str()?.to_string(),
                subagent: payload.get("parent_thread_id").is_some_and(|p| !p.is_null())
                    || payload.get("source").and_then(|s| s.get("subagent")).is_some(),
            })
        })())
    })();
    let meta = meta?;
    insert_bounded(&mut lock(&CACHE), path.to_path_buf(), meta.clone());
    meta
}

/// Thread names from a Codex home's `session_index.jsonl` - re-read only
/// when the file changes.
pub(super) fn thread_names_in(codex_home: &Path) -> HashMap<String, String> {
    type NameCache = HashMap<PathBuf, (Option<u64>, HashMap<String, String>)>;
    static CACHE: LazyLock<Mutex<NameCache>> = LazyLock::new(Default::default);
    let index = codex_home.join("session_index.jsonl");
    let mtime = crate::fs::system_time_to_millis(std::fs::metadata(&index).and_then(|m| m.modified()));
    let mut cache = lock(&CACHE);
    if let Some((at, names)) = cache.get(&index) {
        if *at == mtime {
            return names.clone();
        }
    }
    let names = codex_thread_names(&codex_home.join("sessions"));
    cache.insert(index, (mtime, names.clone()));
    names
}

/// Whether another process holds `lock` - how Codex marks the threads it
/// has open (`~/.codex/thread-writer-locks/<id>.lock`). Tried shared and
/// released at once, so it never stands in Codex's way.
pub(super) fn lock_is_held(lock: &Path) -> bool {
    let file = match std::fs::OpenOptions::new().read(true).open(lock) {
        Ok(file) => file,
        // Windows: opened without sharing by its holder.
        Err(e) => return e.raw_os_error() == Some(32),
    };
    match file.try_lock_shared() {
        Ok(()) => {
            let _ = file.unlock();
            false
        }
        Err(std::fs::TryLockError::WouldBlock) => true,
        Err(_) => false,
    }
}

/// Codex threads open right now on this machine itself (not in WSL), in the
/// Codex home of every profile: those whose writer lock is held.
pub(super) fn host_live_threads(homes: &[(Option<String>, PathBuf)]) -> Vec<LiveThread> {
    homes.iter().flat_map(|(profile, home)| host_live_threads_in(home, profile)).collect()
}

pub(super) fn host_live_threads_in(home: &Path, profile: &Option<String>) -> Vec<LiveThread> {
    let Ok(locks) = crate::homectx::read_dir(&home.join("thread-writer-locks")) else { return Vec::new() };
    let held: Vec<String> = locks
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.extension().is_some_and(|x| x == "lock")
                && !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'))
        })
        .filter(|p| lock_is_held(p))
        .filter_map(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .collect();
    if held.is_empty() {
        return Vec::new();
    }
    let sessions = home.join("sessions");
    let names = thread_names_in(home);
    held.iter()
        .filter_map(|id| {
            let path = &find_codex_rollout(&sessions, id)?;
            let meta = rollout_meta(path)?;
            if meta.subagent {
                return None;
            }
            Some(LiveThread {
                name: names.get(&meta.id).cloned(),
                id: meta.id,
                cwd: meta.cwd,
                updated_at: crate::fs::system_time_to_millis(std::fs::metadata(path).and_then(|m| m.modified())),
                turn_open: rollout_turn_open(path),
                wsl_distro: None,
                pty_id: None,
                profile: profile.clone(),
            })
        })
        .collect()
}

/// One saved Codex CLI session, read directly off disk. Codex CLI has no
/// `claude agents --json` equivalent - no daemon, no registry of which
/// sessions are currently alive - only a transcript per session under
/// `~/.codex/sessions`. So this can only ever offer "sessions that exist to
/// resume", not "sessions currently running elsewhere" (`list_agent_sessions`
/// above already covers the one case that's actually knowable: a codex
/// process running inside one of this app's own tabs).
///
/// The on-disk layout is undocumented and has shifted across Codex versions
/// (flat vs. nested by year/month/day) - everything here is best-effort:
/// any file, or any single record inside a file, that doesn't parse the way
/// expected is just skipped rather than surfaced as an error, exactly like
/// `list_claude_agents`'s own "not installed / old version" fallback above.
#[derive(Serialize, Clone)]
pub struct CodexSessionEntry {
    pub(super) cwd: String,
    #[serde(rename = "sessionId")]
    pub(super) session_id: String,
    /// The rollout file's own mtime - not a field read out of its content,
    /// which would need trusting a timestamp format that isn't documented
    /// either. Good enough for "how long ago" sorting/display.
    #[serde(rename = "startedAt")]
    started_at: Option<u64>,
    /// Set for a session saved by Codex inside WSL: resuming it means a WSL
    /// tab in that distro, and `cwd` is a Linux path.
    #[serde(rename = "wslDistro")]
    pub(super) wsl_distro: Option<String>,
    /// The thread's title in Codex (the one it generated, or the name the
    /// user gave it) - see `codex_thread_names`.
    name: Option<String>,
    /// Open right now in some terminal (see `LiveThread`) - not just saved.
    /// `startedAt` is then when it last wrote, `status` "busy"/"idle".
    live: bool,
    status: Option<String>,
    /// Running in a Flowcode tab (this app's or another instance's).
    #[serde(rename = "inFlowcode")]
    in_flowcode: bool,
    /// The account profile whose Codex home holds it (`None`: the default
    /// profile, and anything found in WSL).
    profile: Option<String>,
}

/// Thread id -> its current name, from Codex's `session_index.jsonl` next to
/// the sessions folder: one line per naming, oldest first, so a thread's
/// latest line (a rename included) wins.
pub(super) fn codex_thread_names(sessions_root: &Path) -> HashMap<String, String> {
    let Some(index) = sessions_root.parent().map(|home| home.join("session_index.jsonl")) else {
        return HashMap::new();
    };
    if !crate::homectx::plain(&index) {
        return HashMap::new();
    }
    let Ok(file) = std::fs::File::open(index) else { return HashMap::new() };
    let mut names = HashMap::new();
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if let (Some(id), Some(name)) = (
            value.get("id").and_then(|v| v.as_str()),
            value.get("thread_name").and_then(|v| v.as_str()),
        ) {
            names.insert(id.to_string(), name.to_string());
        }
    }
    names
}

/// Both desktop and remote callers list all projects, then filter by project.
/// Match Claude's history budget so other projects do not crowd out all but
/// one or two sessions before that filtering happens.
pub(super) const MAX_CODEX_SESSIONS: usize = 200;
/// Per home, inspect at most 2,000 rollout heads (including children) at depth
/// five. No full transcripts are read; cached scans serve polls for four seconds.
const MAX_CODEX_ROLLOUT_CANDIDATES: usize = 2_000;

pub(super) fn is_rollout_name(name: &str) -> bool {
    name.starts_with("rollout-") && name.ends_with(".jsonl")
}

/// The entries of `dir` by name, descending: Codex lays sessions out as
/// `YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl`, so that is newest first.
pub(super) fn entries_newest_first(dir: &Path) -> Vec<std::fs::DirEntry> {
    let Ok(entries) = crate::homectx::read_dir(dir) else { return Vec::new() };
    let mut entries: Vec<_> = entries.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| std::cmp::Reverse(e.file_name()));
    entries
}

type RolloutKey = (PathBuf, String);
static FOUND: LazyLock<Mutex<HashMap<RolloutKey, PathBuf>>> = LazyLock::new(Default::default);

/// Drops the remembered path of thread `id` (its rollout was deleted).
pub(crate) fn forget_codex_rollout(sessions: &Path, id: &str) {
    lock(&FOUND).remove(&(sessions.to_path_buf(), id.to_string()));
}

/// The rollout of thread `id` under a Codex `sessions` folder
/// (`rollout-<timestamp>-<id>.jsonl`), found newest day first - a thread being
/// asked about is almost always recent. A found path is remembered (a
/// rollout doesn't move), and a miss for a few seconds, since the agents poll
/// asks again every couple of seconds.
pub(crate) fn find_codex_rollout(sessions: &Path, id: &str) -> Option<PathBuf> {
    const MISS_TTL: std::time::Duration = std::time::Duration::from_secs(5);
    static MISSED: LazyLock<Mutex<HashMap<RolloutKey, std::time::Instant>>> = LazyLock::new(Default::default);

    fn walk(dir: &Path, suffix: &str, depth: u8) -> Option<PathBuf> {
        if depth == 0 {
            return None;
        }
        for entry in entries_newest_first(dir) {
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if let Some(found) = walk(&entry.path(), suffix, depth - 1) {
                    return Some(found);
                }
            } else if entry.file_name().to_str().is_some_and(|n| is_rollout_name(n) && n.ends_with(suffix)) {
                return Some(entry.path());
            }
        }
        None
    }

    let key = (sessions.to_path_buf(), id.to_string());
    if let Some(path) = lock(&FOUND).get(&key).filter(|p| p.is_file()) {
        return Some(path.clone());
    }
    if lock(&MISSED).get(&key).is_some_and(|at| at.elapsed() < MISS_TTL) {
        return None;
    }
    match walk(sessions, &format!("-{id}.jsonl"), 4) {
        Some(path) => {
            insert_bounded(&mut lock(&FOUND), key, path.clone());
            Some(path)
        }
        None => {
            insert_bounded(&mut lock(&MISSED), key, std::time::Instant::now());
            None
        }
    }
}

/// Depth-first search through a parsed JSON value for the first string
/// found under a key named `key`, anywhere in the tree - the rollout
/// envelope's exact nesting isn't documented, so this doesn't assume one.
pub(super) fn find_string_field(value: &serde_json::Value, key: &str) -> Option<String> {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(serde_json::Value::String(s)) = map.get(key) {
                return Some(s.clone());
            }
            map.values().find_map(|v| find_string_field(v, key))
        }
        serde_json::Value::Array(items) => items.iter().find_map(|v| find_string_field(v, key)),
        _ => None,
    }
}

/// The uuid embedded in a rollout filename itself
/// (`rollout-2025-10-07T12-34-56-<uuid>.jsonl`) - the fallback session id
/// when the content's own id field isn't where expected, since `codex
/// resume` accepts this same id either way.
pub(super) fn uuid_from_filename(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    let parts: Vec<&str> = stem.split('-').collect();
    (0..parts.len())
        .map(|start| parts[start..].join("-"))
        .find(|candidate| uuid::Uuid::parse_str(candidate).is_ok())
}

/// Reads just enough of a rollout file (its first handful of lines) to
/// recover the session's cwd and id - never the whole transcript, which can
/// be an arbitrarily long conversation.
pub(super) fn read_codex_session(
    path: &Path,
    started_at: Option<u64>,
    wsl_distro: Option<&str>,
    profile: Option<&str>,
) -> Option<CodexSessionEntry> {
    let entry = |cwd: String, session_id: String| CodexSessionEntry {
        cwd,
        session_id,
        started_at,
        wsl_distro: wsl_distro.map(str::to_string),
        name: None,
        live: false,
        status: None,
        in_flowcode: false,
        profile: profile.map(str::to_string),
    };
    // Current Codex: the first record is `session_meta`, whose `id` is the
    // thread `codex resume` takes (its `session_id` can name another thread).
    // Sub-agent threads (a reviewer, a spawned helper) have one too, with a
    // parent - not something to resume on its own.
    if let Some(meta) = rollout_meta(path) {
        return if meta.subagent || !super::is_safe_session_id(&meta.id) { None } else { Some(entry(meta.cwd, meta.id)) };
    }
    // Older layouts: no `session_meta` envelope - best-effort search.
    let reader = BufReader::new(std::fs::File::open(path).ok()?.take(CODEX_ROLLOUT_HEAD_BYTES));
    let mut cwd: Option<String> = None;
    let mut session_id: Option<String> = None;
    for line in reader.lines().take(20).filter_map(|l| l.ok()) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if cwd.is_none() {
            cwd = find_string_field(&value, "cwd");
        }
        if session_id.is_none() {
            session_id = find_string_field(&value, "session_id").or_else(|| find_string_field(&value, "id"));
        }
        if cwd.is_some() && session_id.is_some() {
            break;
        }
    }
    let session_id = session_id.or_else(|| uuid_from_filename(path)).filter(|id| super::is_safe_session_id(id))?;
    Some(entry(cwd?, session_id))
}

/// Fewer rollouts are inspected over `\wsl.localhost` (every stat is slow).
const MAX_WSL_ROLLOUT_CANDIDATES: usize = 300;

/// The WSL distro's Codex sessions, stale-while-revalidate: a cached list is
/// returned at once and, past the TTL, refreshed by one background thread; the
/// lock is never held across the (slow) scan. Only the first call (no cache) or
/// an explicit `fresh` scans synchronously.
fn wsl_codex_sessions_cached(fresh: bool) -> Vec<CodexSessionEntry> {
    type Cached = Option<(std::time::Instant, Vec<CodexSessionEntry>)>;
    static WSL_CACHE: Mutex<Cached> = Mutex::new(None);
    static REFRESHING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    use std::sync::atomic::Ordering;

    fn scan_into_cache() -> Vec<CodexSessionEntry> {
        let list = wsl_codex_sessions_root()
            .map(|(distro, root)| scan_codex_sessions_limited(&root, Some(&distro), None, MAX_WSL_ROLLOUT_CANDIDATES))
            .unwrap_or_default();
        *lock(&WSL_CACHE) = Some((std::time::Instant::now(), list.clone()));
        list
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

/// Async + blocking pool: walks and opens files under `~/.codex/sessions`
/// (Windows' own, and the default WSL distro's) on every sidebar poll.
#[tauri::command]
pub async fn list_codex_sessions(app: tauri::AppHandle, fresh: Option<bool>) -> Result<Vec<CodexSessionEntry>, String> {
    let homes = ProfileHomes::of(&app);
    crate::blocking(move || {
        // Every profile's Codex home, the default one first; each entry says
        // which profile it came from.
        let mut sessions: Vec<CodexSessionEntry> = homes
            .codex
            .iter()
            .flat_map(|(profile, home)| scan_codex_sessions(&home.join("sessions"), None, profile.as_deref()))
            .collect();
        let wsl = wsl_codex_sessions_cached(fresh == Some(true));
        sessions.extend(wsl);
        sessions.sort_by_key(|s| std::cmp::Reverse(s.started_at));

        // Threads open right now go first, marked live - wherever they run -
        // and are left out of the saved ones.
        let mut live: Vec<LiveThread> = host_live_threads(&homes.codex);
        if wsl_codex_sessions_root().is_some() {
            live.extend(wsl_live_threads(None));
        }
        sessions.retain(|s| !live.iter().any(|t| t.id == s.session_id));
        sessions.truncate(MAX_CODEX_SESSIONS);
        let mut all: Vec<CodexSessionEntry> = live
            .iter()
            .filter(|t| super::is_safe_session_id(&t.id))
            .map(|t| CodexSessionEntry {
                cwd: t.cwd.clone(),
                session_id: t.id.clone(),
                started_at: t.updated_at,
                wsl_distro: t.wsl_distro.clone(),
                name: t.name.clone(),
                live: true,
                status: Some(t.status().to_string()),
                in_flowcode: t.pty_id.is_some(),
                profile: t.profile.clone(),
            })
            .collect();
        all.extend(sessions);
        Ok(all)
    })
    .await
}

/// How long one scan of a sessions folder serves: the sidebar and the agents
/// list poll every few seconds, once per profile.
pub(super) const CODEX_SCAN_REUSE: std::time::Duration = std::time::Duration::from_secs(4);

pub(super) fn scan_codex_sessions(root: &Path, wsl_distro: Option<&str>, profile: Option<&str>) -> Vec<CodexSessionEntry> {
    scan_codex_sessions_limited(root, wsl_distro, profile, MAX_CODEX_ROLLOUT_CANDIDATES)
}

/// Day folders past the newest few are re-listed (and their files re-stat'ed)
/// only this often: a rollout in an old day folder rarely changes.
const OLD_DAYS_RELIST: std::time::Duration = std::time::Duration::from_secs(60);
/// Newest leaf (day) folders re-listed on every scan.
const RESTAT_LEAVES: usize = 3;

type LeafListing = Vec<(PathBuf, Option<u64>)>;
#[derive(Default)]
struct RootListing {
    leaves: HashMap<PathBuf, LeafListing>,
    full_at: Option<std::time::Instant>,
}

/// Rollouts under `dir` with their mtimes, newest folder first, stopping at
/// `limit`. Leaf folders beyond the newest `RESTAT_LEAVES` come from `state`
/// until the next full relist.
fn walk_rollouts(
    dir: &Path,
    depth: u8,
    limit: usize,
    full: bool,
    state: &mut RootListing,
    seen_leaves: &mut usize,
    out: &mut LeafListing,
) {
    if depth == 0 {
        return;
    }
    if !full && *seen_leaves >= RESTAT_LEAVES {
        if let Some(cached) = state.leaves.get(dir) {
            *seen_leaves += 1;
            out.extend(cached.iter().cloned());
            return;
        }
    }
    let mut is_leaf = true;
    let mut files: LeafListing = Vec::new();
    for entry in entries_newest_first(dir) {
        if out.len() + files.len() >= limit {
            break;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            is_leaf = false;
            walk_rollouts(&entry.path(), depth - 1, limit, full, state, seen_leaves, out);
        } else if entry.file_name().to_str().is_some_and(is_rollout_name) {
            let path = entry.path();
            let mtime = crate::fs::system_time_to_millis(entry.metadata().and_then(|m| m.modified()));
            files.push((path, mtime));
        }
    }
    if is_leaf && !files.is_empty() {
        *seen_leaves += 1;
        state.leaves.insert(dir.to_path_buf(), files.clone());
        out.extend(files);
    } else {
        out.extend(files);
    }
}

fn scan_codex_sessions_limited(
    root: &Path,
    wsl_distro: Option<&str>,
    profile: Option<&str>,
    max_candidates: usize,
) -> Vec<CodexSessionEntry> {
    type Cache = HashMap<PathBuf, (std::time::Instant, Vec<CodexSessionEntry>)>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
    if let Some((at, sessions)) = lock(&CACHE).get(root) {
        if at.elapsed() < CODEX_SCAN_REUSE {
            return sessions.clone();
        }
    }

    // Search beyond recent children and other projects, but bound file count
    // and depth. read_codex_session bounds bytes and skips child threads before
    // the session cap is applied. Old day folders come from a listing cache.
    type Listings = Mutex<HashMap<PathBuf, RootListing>>;
    static LISTINGS: LazyLock<Listings> = LazyLock::new(Default::default);
    let mut state = lock(&LISTINGS).remove(root).unwrap_or_default();
    let full = state.full_at.is_none_or(|at| at.elapsed() >= OLD_DAYS_RELIST);
    if full {
        state.leaves.clear();
        state.full_at = Some(std::time::Instant::now());
    }
    let mut files: LeafListing = Vec::new();
    walk_rollouts(root, 5, max_candidates, full, &mut state, &mut 0, &mut files);
    lock(&LISTINGS).insert(root.to_path_buf(), state);

    // By mtime before opening anything: a thread written to recently outranks
    // one merely started later.
    files.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime));

    let mut sessions: Vec<CodexSessionEntry> = files
        .iter()
        .filter_map(|(path, mtime)| cached_codex_session(path, *mtime, wsl_distro, profile))
        .take(MAX_CODEX_SESSIONS)
        .collect();
    if !sessions.is_empty() {
        // Cached per mtime of session_index.jsonl (in the Codex home, the sessions folder's parent).
        let names = root.parent().map(thread_names_in).unwrap_or_default();
        for session in &mut sessions {
            session.name = names.get(&session.session_id).cloned();
        }
    }
    lock(&CACHE).insert(root.to_path_buf(), (std::time::Instant::now(), sessions.clone()));
    sessions
}

/// `read_codex_session`, remembered per file until its mtime changes.
fn cached_codex_session(
    path: &Path,
    mtime: Option<u64>,
    wsl_distro: Option<&str>,
    profile: Option<&str>,
) -> Option<CodexSessionEntry> {
    type Cache = HashMap<PathBuf, (Option<u64>, Option<CodexSessionEntry>)>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Default::default);
    const MAX_CACHED: usize = 4096;
    if mtime.is_some() {
        if let Some((at, parsed)) = lock(&CACHE).get(path) {
            if *at == mtime {
                return parsed.clone();
            }
        }
    }
    let parsed = read_codex_session(path, mtime, wsl_distro, profile);
    let mut cache = lock(&CACHE);
    if cache.len() >= MAX_CACHED {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), (mtime, parsed.clone()));
    parsed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sessions_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flowcode-codex-history-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_session(root: &Path, index: usize, cwd: &str, extra: serde_json::Value) {
        let mut payload = serde_json::json!({"id": format!("session-{index}"), "cwd": cwd, "source": "cli"});
        payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let path = root.join(format!("rollout-{index:05}.jsonl"));
        std::fs::write(&path, serde_json::json!({"type": "session_meta", "payload": payload}).to_string()).unwrap();
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(index as u64))).unwrap();
    }

    #[test]
    fn history_keeps_project_sessions_past_other_projects_and_children() {
        let root = sessions_dir();
        for i in 0..12 {
            write_session(&root, i, "/project", serde_json::json!({}));
        }
        for i in 12..24 {
            write_session(&root, i, "/other", serde_json::json!({}));
        }
        for i in 24..84 {
            // Both child markers occur in real Codex session_meta records.
            let extra = if i % 2 == 0 {
                serde_json::json!({"parent_thread_id": "parent"})
            } else {
                serde_json::json!({"source": {"subagent": {"thread_spawn": {"parent_thread_id": "parent", "depth": 1}}}})
            };
            write_session(&root, i, "/project", extra);
        }
        let sessions = scan_codex_sessions(&root, Some("Ubuntu"), Some("work"));
        assert_eq!(sessions.len(), 24);
        assert_eq!(sessions.iter().filter(|s| s.cwd == "/project").count(), 12);
        assert!(sessions.iter().all(|s| s.wsl_distro.as_deref() == Some("Ubuntu") && s.profile.as_deref() == Some("work")));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn history_caps_sessions_after_sorting_by_last_write() {
        let root = sessions_dir();
        for i in 0..MAX_CODEX_SESSIONS + 5 {
            write_session(&root, i, "/project", serde_json::json!({}));
        }
        // An older filename with a newer write must outrank newer filenames.
        let file = std::fs::File::options().write(true).open(root.join("rollout-00000.jsonl")).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(std::time::SystemTime::now())).unwrap();
        drop(file);
        let sessions = scan_codex_sessions(&root, None, None);
        assert_eq!(sessions.len(), MAX_CODEX_SESSIONS);
        assert_eq!(sessions[0].session_id, "session-0");
        assert_eq!(sessions[1].session_id, format!("session-{}", MAX_CODEX_SESSIONS + 4));
        assert!(!sessions.iter().any(|s| s.session_id == "session-1"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn history_does_not_scan_past_candidate_budget() {
        let root = sessions_dir();
        write_session(&root, 0, "/project", serde_json::json!({}));
        for i in 1..=MAX_CODEX_ROLLOUT_CANDIDATES {
            write_session(&root, i, "/project", serde_json::json!({"parent_thread_id": "parent"}));
        }
        // The only resumable session lies outside the bounded candidate set.
        assert!(scan_codex_sessions(&root, None, None).is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rollout_readers_stop_at_the_head_byte_limit() {
        let root = sessions_dir();
        let meta_path = root.join("rollout-meta.jsonl");
        let meta = serde_json::json!({
            "type": "session_meta",
            "payload": {"id": "session", "cwd": "/project", "padding": "x".repeat(CODEX_ROLLOUT_HEAD_BYTES as usize)},
        });
        std::fs::write(&meta_path, meta.to_string()).unwrap();
        assert!(read_codex_session(&meta_path, None, None, None).is_none());

        let legacy_path = root.join("rollout-legacy.jsonl");
        let legacy = r#"{"session_id":"legacy","cwd":"/project"}"#;
        std::fs::write(&legacy_path, format!("{}\n{legacy}\n", " ".repeat(CODEX_ROLLOUT_HEAD_BYTES as usize))).unwrap();
        assert!(read_codex_session(&legacy_path, None, None, None).is_none());

        let valid_path = root.join("rollout-valid-legacy.jsonl");
        std::fs::write(&valid_path, legacy).unwrap();
        assert_eq!(read_codex_session(&valid_path, None, None, None).unwrap().session_id, "legacy");
        std::fs::remove_dir_all(root).unwrap();
    }
}
