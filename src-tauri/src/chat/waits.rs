//! What a chat waits on - a long command, a GitHub Actions run - sent to the views as `_flowcode/waits`
//! (contract: `docs/design/chat-waits-plan.md`), only when a fact changes: the views do the clock.
//!
//! `Tracker` holds the rules (pure); the driver at the bottom is one thread per chat that promotes commands
//! past `PROMOTE_MS`, polls `gh` and writes the duration history.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::Manager;

use super::session::Chat;
use super::{AcpProtocol, ChatBody, ChatStatus};
use crate::util::{lock, now_ms};

/// The `Ext` event carrying the whole list: `{ waits: Wait[] }`.
pub(super) const WAITS_EXT_METHOD: &str = "_flowcode/waits";

/// A command is worth a wait only once it has run this long (and only such durations are remembered).
const PROMOTE_MS: u64 = 10_000;
const MAX_WAITS: usize = 20;
const MAX_CALLS: usize = 500;
const MAX_CI: usize = 4;
const MAX_JOBS: usize = 50;
const MAX_TITLE_CHARS: usize = 500;
/// Most of one output string searched for run URLs (its end: that is where `gh` and `git` print them).
const MAX_SCAN_BYTES: usize = 256 * 1024;
const POLL_MS: u64 = 15_000;
const CI_GIVE_UP_MS: u64 = 3 * 60 * 60 * 1000;
const CI_MAX_FAILURES: u8 = 3;
/// When, after a push ends, its runs are looked for: GitHub takes a moment to create them.
const PUSH_LOOKUPS_MS: &[u64] = &[5_000, 15_000, 30_000];
/// The same from the start of a command that itself waits for the runs of the current commit: a push before
/// the watch, in the same line, can take a while.
const WATCH_LOOKUPS_MS: &[u64] = &[5_000, 15_000, 30_000, 60_000, 120_000];
const GH_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum WaitState {
    Running,
    Ok,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Estimate {
    low: u64,
    mid: u64,
    high: u64,
    runs: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Job {
    name: String,
    state: &'static str,
    started_at: Option<u64>,
    ended_at: Option<u64>,
    steps_done: usize,
    steps_total: usize,
    expected_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Wait {
    id: String,
    kind: &'static str,
    tool_call_id: Option<String>,
    title: String,
    state: WaitState,
    started_at: u64,
    ended_at: Option<u64>,
    estimate: Option<Estimate>,
    jobs: Option<Vec<Job>>,
    url: Option<String>,
}

// --- what is read from the agent -------------------------------------------------------------------------

/// A run named in a command or an output: its id (digits) and, when known, `owner/repo`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RunRef {
    id: u64,
    repo: Option<String>,
}

/// What one v1-shaped tool call update says that matters here. No output is kept, only the runs it names.
#[derive(Debug, Default)]
pub(super) struct Note {
    id: String,
    execute: bool,
    command: Option<String>,
    title: Option<String>,
    cwd: Option<String>,
    status: Option<WaitState>,
    background: bool,
    runs: Vec<RunRef>,
}

impl Note {
    pub(super) fn of(update: &Value) -> Option<Note> {
        if !matches!(update.get("sessionUpdate").and_then(Value::as_str), Some("tool_call" | "tool_call_update")) {
            return None;
        }
        let id = update.get("toolCallId").and_then(Value::as_str).filter(|id| !id.is_empty())?.to_string();
        let input = update.get("rawInput");
        let text = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.trim().is_empty()).map(str::to_string);
        let command = input.and_then(|i| i.get("command")).and_then(|c| match c {
            Value::Array(parts) => Some(parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")).filter(|s| !s.is_empty()),
            other => text(Some(other)),
        });
        let flag = |key: &str| input.and_then(|i| i.get(key)).is_some_and(|v| v.as_bool() == Some(true) || v.as_str() == Some("true"));
        let status = match update.get("status").and_then(Value::as_str) {
            Some("completed") => Some(WaitState::Ok),
            Some("failed") => Some(WaitState::Failed),
            Some("cancelled") => Some(WaitState::Cancelled),
            _ => None,
        };
        let mut runs = Vec::new();
        for part in [update.get("content"), update.get("rawOutput"), update.pointer("/_meta/terminal_output/data")].into_iter().flatten() {
            scan_value(part, 0, &mut runs);
        }
        Some(Note {
            id,
            execute: update.get("kind").and_then(Value::as_str) == Some("execute"),
            command,
            title: text(update.get("title")),
            cwd: text(input.and_then(|i| i.get("cwd"))),
            status,
            background: flag("run_in_background") || flag("is_background") || flag("background"),
            runs,
        })
    }
}

/// Whether an update is the main agent's own, happening now: not a subagent's, nor history a load or resume replays.
pub(super) fn observable(starting: bool, replaying: bool, child_session: bool, update: &Value) -> bool {
    !starting && !replaying && !child_session && update.pointer("/_meta/claudeCode/parentToolUseId").is_none_or(Value::is_null)
}

fn scan_value(value: &Value, depth: u8, runs: &mut Vec<RunRef>) {
    match value {
        Value::String(text) => {
            let mut start = text.len().saturating_sub(MAX_SCAN_BYTES);
            while !text.is_char_boundary(start) {
                start += 1;
            }
            for run in runs_in_text(&text[start..]) {
                if runs.len() < 2 * MAX_CI && !runs.contains(&run) {
                    runs.push(run);
                }
            }
        }
        Value::Array(items) if depth < 6 => items.iter().for_each(|v| scan_value(v, depth + 1, runs)),
        Value::Object(map) if depth < 6 => map.values().for_each(|v| scan_value(v, depth + 1, runs)),
        _ => {}
    }
}

fn run_id(digits: &str) -> Option<u64> {
    (!digits.is_empty() && digits.len() <= 18 && digits.bytes().all(|b| b.is_ascii_digit())).then(|| digits.parse().ok()).flatten()
}

fn valid_owner(owner: &str) -> bool {
    !owner.is_empty() && owner.len() <= 39 && !owner.starts_with('-') && owner.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn valid_repo(repo: &str) -> bool {
    !repo.is_empty() && repo.len() <= 100 && !repo.starts_with('-') && repo != "." && repo != ".." && repo.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

/// `github.com/<owner>/<repo>/actions/runs/<id>` URLs in an output; anything not strictly that is ignored.
fn runs_in_text(text: &str) -> Vec<RunRef> {
    const HOST: &str = "github.com/";
    let mut out = Vec::new();
    for (at, _) in text.match_indices(HOST) {
        // Not the tail of another host (`evilgithub.com`, `gist.github.com`).
        if text[..at].bytes().next_back().is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')) {
            continue;
        }
        let mut parts = text[at + HOST.len()..].splitn(5, '/');
        let (Some(owner), Some(repo), Some("actions"), Some("runs"), Some(rest)) = (parts.next(), parts.next(), parts.next(), parts.next(), parts.next()) else { continue };
        let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        if let Some(id) = run_id(&rest[..digits]).filter(|_| valid_owner(owner) && valid_repo(repo)) {
            out.push(RunRef { id, repo: Some(format!("{owner}/{repo}")) });
        }
    }
    out
}

/// The words of each simple command of a shell line. Rough on purpose: only used to recognise `gh` and `git`.
fn segments(command: &str) -> Vec<Vec<&str>> {
    command
        .split(['\n', ';', '|', '&', '(', ')', '`'])
        .map(|segment| segment.split_whitespace().map(|w| w.trim_matches(['"', '\''])).collect::<Vec<_>>())
        .filter(|words| !words.is_empty())
        .collect()
}

fn is_program(word: &str, name: &str) -> bool {
    let base = word.rsplit(['/', '\\']).next().unwrap_or(word);
    base.eq_ignore_ascii_case(name) || base.strip_suffix(".exe").is_some_and(|b| b.eq_ignore_ascii_case(name))
}

/// The runs a command watches or views (`gh run watch|view <id>`), with whether it watches.
fn runs_in_command(command: &str) -> Vec<(RunRef, bool)> {
    const VALUED: [&str; 12] = ["-R", "--repo", "-j", "--job", "-i", "--interval", "--json", "-q", "--jq", "-t", "--template", "--attempt"];
    let mut out = Vec::new();
    for words in segments(command) {
        let Some(gh) = words.iter().position(|w| is_program(w, "gh")) else { continue };
        let (mut verb, mut id, mut repo, mut bad_repo, mut i) = (Vec::new(), None, None, false, gh + 1);
        while i < words.len() {
            let word = words[i];
            let named = if word == "-R" || word == "--repo" { words.get(i + 1).copied() } else { word.strip_prefix("--repo=") };
            if let Some(named) = named {
                match named.split_once('/').filter(|(o, r)| valid_owner(o) && valid_repo(r)) {
                    Some(_) => repo = Some(named.to_string()),
                    None => bad_repo = true,
                }
            }
            if VALUED.contains(&word) {
                i += 1;
            } else if word.starts_with('-') {
            } else if verb.len() < 2 {
                verb.push(word);
            } else if id.is_none() {
                id = run_id(word);
            }
            i += 1;
        }
        if let (["run", verb @ ("watch" | "view")], Some(id), false) = (verb.as_slice(), id, bad_repo) {
            out.push((RunRef { id, repo }, *verb == "watch"));
        }
    }
    out
}

/// Whether a command waits for the runs of the current commit without naming one we can read
/// (`git push && gh run watch $(...)`, `gh pr checks --watch`): they are looked up while it runs.
fn watches_head(command: &str) -> bool {
    let named = runs_in_command(command).iter().any(|(_, watches)| *watches);
    !named
        && segments(command).iter().any(|words| {
            let Some(gh) = words.iter().position(|w| is_program(w, "gh")) else { return false };
            let rest = &words[gh + 1..];
            // Another repository's runs are not this folder's commit's.
            if rest.iter().any(|w| matches!(*w, "-R" | "--help") || w.starts_with("--repo")) {
                return false;
            }
            matches!(rest, ["run", "watch", ..]) || (matches!(rest, ["pr", "checks", ..]) && rest.contains(&"--watch"))
        })
}

fn is_git_push(command: &str) -> bool {
    segments(command).iter().any(|words| {
        let Some(git) = words.iter().position(|w| is_program(w, "git")) else { return false };
        let mut rest = words[git + 1..].iter();
        while let Some(&word) = rest.next() {
            if matches!(word, "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace") {
                rest.next();
            } else if !word.starts_with('-') {
                return word == "push" && !rest.any(|w| matches!(*w, "--dry-run" | "-n" | "--help"));
            }
        }
        false
    })
}

// --- history ---------------------------------------------------------------------------------------------

const MAX_DURATIONS: usize = 20;
const MAX_KEYS: usize = 500;

/// The key of a command's durations: a hash, never the text (it can hold secrets).
fn history_key(cwd: &str, command: &str) -> String {
    let normalized = command.split_whitespace().collect::<Vec<_>>().join(" ");
    blake3::hash(format!("{cwd}\0{normalized}").as_bytes()).to_hex()[..32].to_string()
}

/// p25 / median / p75 with linear interpolation; nothing under 3 samples.
fn estimate(durations: &[u64]) -> Option<Estimate> {
    if durations.len() < 3 {
        return None;
    }
    let mut sorted = durations.to_vec();
    sorted.sort_unstable();
    let at = |q: f64| {
        let pos = q * (sorted.len() - 1) as f64;
        let (below, above) = (sorted[pos.floor() as usize] as f64, sorted[pos.ceil() as usize] as f64);
        (below + (above - below) * pos.fract()).round() as u64
    };
    Some(Estimate { low: at(0.25), mid: at(0.5), high: at(0.75), runs: sorted.len() })
}

#[derive(Default, Serialize, Deserialize)]
struct Past {
    ms: Vec<u64>,
    used: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct History {
    keys: BTreeMap<String, Past>,
}

impl History {
    /// A corrupt file is an empty history.
    fn parse(bytes: &[u8]) -> History {
        serde_json::from_slice(bytes).unwrap_or_default()
    }

    fn record(&mut self, key: &str, ms: u64, now: u64) {
        let past = self.keys.entry(key.to_string()).or_default();
        past.ms.push(ms);
        let extra = past.ms.len().saturating_sub(MAX_DURATIONS);
        past.ms.drain(..extra);
        past.used = now;
        while self.keys.len() > MAX_KEYS {
            let Some(oldest) = self.keys.iter().filter(|(k, _)| k.as_str() != key).min_by_key(|(_, p)| p.used).map(|(k, _)| k.clone()) else { break };
            self.keys.remove(&oldest);
        }
    }

    fn estimate(&mut self, key: &str, now: u64) -> Option<Estimate> {
        let past = self.keys.get_mut(key)?;
        past.used = now;
        estimate(&past.ms)
    }
}

/// The one history of the process, read from disk once.
static HISTORY: Mutex<Option<History>> = Mutex::new(None);

fn with_history<T>(path: &Path, f: impl FnOnce(&mut History) -> T) -> T {
    let mut slot = lock(&HISTORY);
    f(slot.get_or_insert_with(|| std::fs::read(path).map(|b| History::parse(&b)).unwrap_or_default()))
}

fn record_history(path: &Path, key: &str, ms: u64) {
    with_history(path, |history| {
        history.record(key, ms, now_ms());
        let Ok(bytes) = serde_json::to_vec(history) else { return };
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Err(e) = crate::fs::write_atomic(path, &bytes) {
            eprintln!("chat: could not save the wait history: {e}");
        }
    });
}

// --- gh answers ------------------------------------------------------------------------------------------

/// `gh`'s times; its zero value (`0001-01-01...`) means "not yet".
fn time_ms(value: Option<&Value>) -> Option<u64> {
    value.and_then(Value::as_str).filter(|s| !s.starts_with("0001")).and_then(crate::agents::claude_history::parse_rfc3339_ms)
}

fn job_state(status: &str, conclusion: &str) -> &'static str {
    match (status, conclusion) {
        ("in_progress", _) => "running",
        ("completed", "success" | "neutral") => "ok",
        ("completed", "skipped" | "cancelled") => "skipped",
        ("completed", _) => "failed",
        _ => "queued",
    }
}

fn parse_jobs(value: &Value) -> Vec<Job> {
    let str_of = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    value
        .get("jobs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_JOBS)
        .map(|job| {
            let steps = job.get("steps").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let state = job_state(&str_of(job, "status"), &str_of(job, "conclusion"));
            Job {
                name: str_of(job, "name"),
                state,
                started_at: (state != "queued").then(|| time_ms(job.get("startedAt"))).flatten(),
                ended_at: time_ms(job.get("completedAt")),
                steps_done: steps.iter().filter(|s| s.get("status").and_then(Value::as_str) == Some("completed")).count(),
                steps_total: steps.len(),
                expected_ms: None,
            }
        })
        .collect()
}

/// One `gh run view --json ...` answer.
#[derive(Debug)]
pub(super) struct RunView {
    state: WaitState,
    title: String,
    workflow: Option<u64>,
    started_at: Option<u64>,
    updated_at: Option<u64>,
    url: Option<String>,
    jobs: Vec<Job>,
}

fn parse_view(text: &str) -> Result<RunView, String> {
    let value: Value = serde_json::from_str(text).map_err(|e| format!("gh: unreadable answer: {e}"))?;
    let status = value.get("status").and_then(Value::as_str).ok_or("gh: no status")?;
    let state = match (status, value.get("conclusion").and_then(Value::as_str).unwrap_or("")) {
        ("completed", "success" | "neutral" | "skipped") => WaitState::Ok,
        ("completed", "cancelled") => WaitState::Cancelled,
        ("completed", _) => WaitState::Failed,
        _ => WaitState::Running,
    };
    let text_of = |key: &str| value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    let title = [text_of("workflowName"), text_of("headBranch")].into_iter().flatten().collect::<Vec<_>>().join(" \u{b7} ");
    Ok(RunView {
        state,
        title,
        workflow: value.get("workflowDatabaseId").and_then(Value::as_u64),
        started_at: time_ms(value.get("startedAt")),
        updated_at: time_ms(value.get("updatedAt")),
        url: text_of("url").filter(|u| u.starts_with("https://")).map(str::to_string),
        jobs: parse_jobs(&value),
    })
}

/// Past successful runs: their durations and the latest one's id.
fn parse_past_runs(text: &str) -> (Vec<u64>, Option<u64>) {
    let runs: Vec<Value> = serde_json::from_str(text).unwrap_or_default();
    let durations = runs.iter().filter_map(|r| Some(time_ms(r.get("updatedAt"))?.saturating_sub(time_ms(r.get("startedAt"))?)).filter(|ms| *ms > 0)).collect();
    (durations, runs.first().and_then(|r| r.get("databaseId")).and_then(Value::as_u64))
}

fn job_durations(jobs: &[Job]) -> HashMap<String, u64> {
    jobs.iter().filter(|j| j.state == "ok").filter_map(|j| Some((j.name.clone(), j.ended_at?.checked_sub(j.started_at?)?))).collect()
}

/// The runs of a `gh run list --json databaseId,status,url` answer still worth following.
fn parse_commit_runs(text: &str) -> Vec<RunRef> {
    let runs: Vec<Value> = serde_json::from_str(text).unwrap_or_default();
    runs.iter()
        .filter(|r| r.get("status").and_then(Value::as_str) != Some("completed"))
        .filter_map(|r| {
            let id = r.get("databaseId").and_then(Value::as_u64)?;
            let repo = r.get("url").and_then(Value::as_str).and_then(|u| runs_in_text(u).pop()).and_then(|run| run.repo);
            Some(RunRef { id, repo })
        })
        .collect()
}

// --- the rules -------------------------------------------------------------------------------------------

#[derive(Default)]
struct Call {
    execute: bool,
    command: Option<String>,
    title: Option<String>,
    cwd: Option<String>,
    started: u64,
    reported: Option<WaitState>,
    /// Ended from outside (cancel, exit): nothing reopens it.
    forced: Option<WaitState>,
    /// Launched in the background (`run_in_background` and the like).
    launched: bool,
    /// A permission request is open for it: it isn't running yet.
    awaiting: bool,
    /// The runs it watches (`gh run watch`).
    watches: Vec<u64>,
    /// It waits for the current commit's runs (`watches_head`).
    watches_head: bool,
    pushed: bool,
    recorded: bool,
}

impl Call {
    fn is_command(&self) -> bool {
        self.execute || self.command.is_some()
    }

    fn text(&self) -> Option<&str> {
        self.command.as_deref().or(self.title.as_deref())
    }
}

/// One entry of `_flowcode/background`.
struct Background {
    running: bool,
    exit: Option<i64>,
}

/// Where a call stands.
#[derive(Debug, PartialEq, Eq)]
enum Standing {
    Running,
    Ended(WaitState),
    /// A background launch that answered before the agent listed its work: neither running nor over.
    Unknown,
}

fn standing(call: &Call, background: Option<&Background>) -> Standing {
    if let Some(forced) = call.forced {
        return Standing::Ended(forced);
    }
    match (background, call.reported) {
        // A call that answered while its background work runs has not ended.
        (Some(bg), None | Some(WaitState::Ok)) if bg.running => Standing::Running,
        (Some(bg), reported) => match bg.exit {
            Some(0) => Standing::Ended(WaitState::Ok),
            Some(_) => Standing::Ended(WaitState::Failed),
            None if reported == Some(WaitState::Ok) => Standing::Ended(WaitState::Ok),
            None => Standing::Ended(WaitState::Cancelled),
        },
        (None, Some(WaitState::Ok)) if call.launched => Standing::Unknown,
        (None, Some(state)) => Standing::Ended(state),
        (None, None) => Standing::Running,
    }
}

struct Ci {
    run: RunRef,
    call: Option<String>,
    born: u64,
    next_at: u64,
    failures: u8,
    shown: bool,
    workflow: Option<u64>,
    estimated: bool,
    expected: HashMap<String, u64>,
}

impl Ci {
    fn wait_id(&self) -> String {
        format!("ci:{}", self.run.id)
    }
}

struct Push {
    call: String,
    at: u64,
    tried: usize,
    delays: &'static [u64],
}

impl Push {
    fn next_at(&self) -> Option<u64> {
        Some(self.at + self.delays.get(self.tried)?)
    }
}

/// Something the driver does with no lock held.
#[derive(Debug)]
enum Task {
    Record { key: String, ms: u64 },
    Lookup { call: String },
    View { run: RunRef },
    Estimate { run: RunRef, workflow: u64 },
}

#[derive(Default)]
struct Tracker {
    /// Numbers the sessions (`/clear`): what was computed for an older one is never sent.
    epoch: u64,
    stopped: bool,
    cwd: String,
    calls: HashMap<String, Call>,
    background: HashMap<String, Background>,
    /// Open permission requests: request id -> tool call id.
    permissions: HashMap<String, String>,
    list: Vec<Wait>,
    ci: Vec<Ci>,
    seen_runs: HashSet<u64>,
    pushes: Vec<Push>,
    records: VecDeque<(String, u64)>,
    sent: Option<Value>,
}

impl Tracker {
    fn reset(&mut self) {
        // Durations already measured are still worth keeping.
        let records = std::mem::take(&mut self.records);
        *self = Tracker { epoch: self.epoch + 1, stopped: self.stopped, records, ..Tracker::default() };
    }

    /// A tool call update of the main agent. `v1`: a background launch's end is then not reliably known.
    fn observe(&mut self, note: Note, cwd: &str, v1: bool, now: u64) {
        if self.stopped {
            return;
        }
        self.cwd = cwd.to_string();
        if !self.calls.contains_key(&note.id) && self.calls.len() >= MAX_CALLS {
            let background = &self.background;
            self.calls.retain(|id, call| standing(call, background.get(id)) == Standing::Running);
        }
        let id = note.id.clone();
        let call = self.calls.entry(note.id).or_insert_with(|| Call { started: now, ..Call::default() });
        call.execute |= note.execute;
        call.title = note.title.or(call.title.take());
        call.cwd = note.cwd.or(call.cwd.take());
        call.launched |= note.background;
        call.reported = call.reported.or(note.status);
        let mut runs = note.runs;
        if let Some(command) = note.command {
            if call.command.as_deref() != Some(command.as_str()) {
                call.watches.clear();
                for (run, watches) in runs_in_command(&command) {
                    if watches {
                        call.watches.push(run.id);
                    }
                    runs.insert(0, run);
                }
                if !call.watches_head && watches_head(&command) {
                    call.watches_head = true;
                    self.pushes.push(Push { call: id.clone(), at: now, tried: 0, delays: WATCH_LOOKUPS_MS });
                }
                call.command = Some(command);
            }
        }
        for run in runs {
            self.add_run(run, Some(id.clone()), now);
        }
        if v1 && self.calls.get(&id).is_some_and(|c| c.launched) {
            self.list.retain(|w| w.id != format!("cmd:{id}"));
        }
        self.sync(&id, v1, now);
    }

    /// Brings a call's wait in line with where it stands, and follows up on its end.
    fn sync(&mut self, id: &str, v1: bool, now: u64) {
        let Some(call) = self.calls.get_mut(id) else { return };
        let standing = standing(call, self.background.get(id));
        let ignored = v1 && call.launched;
        let wait_id = format!("cmd:{id}");
        if let Some(wait) = self.list.iter_mut().find(|w| w.id == wait_id) {
            match standing {
                Standing::Running => (wait.state, wait.ended_at) = (WaitState::Running, None),
                Standing::Ended(state) => {
                    wait.state = state;
                    wait.ended_at = wait.ended_at.or(Some(now));
                }
                Standing::Unknown => {}
            }
            if let Some(command) = &call.command {
                wait.title = title_of(command);
            }
        }
        if standing != Standing::Ended(WaitState::Ok) && !(ignored && call.reported == Some(WaitState::Ok)) {
            return;
        }
        if !call.pushed && call.command.as_deref().is_some_and(is_git_push) {
            call.pushed = true;
            self.pushes.push(Push { call: id.to_string(), at: now, tried: 0, delays: PUSH_LOOKUPS_MS });
        }
        let ms = now.saturating_sub(call.started);
        if standing == Standing::Ended(WaitState::Ok) && !ignored && !call.recorded && call.is_command() && ms >= PROMOTE_MS {
            let key = call.text().map(|text| history_key(call.cwd.as_deref().unwrap_or(&self.cwd), text));
            if let Some(key) = key {
                call.recorded = true;
                self.records.push_back((key, ms));
            }
        }
    }

    /// The `_flowcode/background` list (ACP v2), a complete snapshot.
    fn observe_background(&mut self, params: &Value, now: u64) {
        if self.stopped {
            return;
        }
        for item in params.get("terminals").and_then(Value::as_array).into_iter().flatten() {
            let Some(id) = item.get("toolCallId").and_then(Value::as_str) else { continue };
            let entry = Background { running: item.get("running").and_then(Value::as_bool).unwrap_or(false), exit: item.get("exitCode").and_then(Value::as_i64) };
            self.background.insert(id.to_string(), entry);
            self.sync(id, false, now);
        }
    }

    fn permission_asked(&mut self, request: String, tool_call: &Value, now: u64) {
        let Some(id) = tool_call.get("toolCallId").and_then(Value::as_str) else { return };
        if self.stopped {
            return;
        }
        self.permissions.insert(request, id.to_string());
        self.calls.entry(id.to_string()).or_insert_with(|| Call { started: now, ..Call::default() }).awaiting = true;
    }

    /// The command starts (or not) now: the time spent asking is not its own.
    fn permission_resolved(&mut self, request: &str, now: u64) {
        let Some(id) = self.permissions.remove(request) else { return };
        if let Some(call) = self.calls.get_mut(&id) {
            call.awaiting = false;
            call.started = now;
        }
    }

    /// The commands still running are over (a cancelled or failed turn, the process gone). `background` too when
    /// the process is; a cancelled turn leaves listed background work running.
    fn cancel_commands(&mut self, background: bool, now: u64) {
        let running: Vec<String> = self
            .calls
            .iter()
            .filter(|(id, call)| {
                let bg = self.background.get(*id);
                match standing(call, bg) {
                    Standing::Running => background || !bg.is_some_and(|b| b.running),
                    // A background launch not listed yet may well be running.
                    Standing::Unknown => background,
                    Standing::Ended(_) => false,
                }
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in running {
            if let Some(call) = self.calls.get_mut(&id) {
                call.forced = Some(WaitState::Cancelled);
            }
            self.sync(&id, false, now);
        }
    }

    /// The chat is over: commands end as cancelled, runs can't be followed any more.
    fn stop(&mut self, now: u64) {
        self.cancel_commands(true, now);
        self.list.retain(|w| !(w.kind == "ci" && w.state == WaitState::Running));
        self.ci.clear();
        self.pushes.clear();
        self.stopped = true;
    }

    fn add_run(&mut self, run: RunRef, call: Option<String>, now: u64) {
        if self.ci.len() >= MAX_CI || !self.seen_runs.insert(run.id) {
            return;
        }
        self.ci.push(Ci { run, call, born: now, next_at: now, failures: 0, shown: false, workflow: None, estimated: false, expected: HashMap::new() });
    }

    fn push_wait(&mut self, wait: Wait) {
        self.list.push(wait);
        while self.list.len() > MAX_WAITS {
            let at = self.list.iter().position(|w| w.state != WaitState::Running).unwrap_or(0);
            self.list.remove(at);
        }
    }

    /// The commands that are not shown yet but will be if they go on: (tool call id, when).
    fn due_commands(&self) -> impl Iterator<Item = (&String, u64)> {
        self.calls.iter().filter_map(|(id, call)| {
            let shown = || self.list.iter().any(|w| w.id.strip_prefix("cmd:") == Some(id.as_str()));
            let due = call.is_command() && call.text().is_some() && !call.awaiting && standing(call, self.background.get(id)) == Standing::Running && !shown();
            due.then(|| (id, call.started + PROMOTE_MS))
        })
    }

    /// Shows the commands that have run long enough; returns (wait id, history key) for their estimates.
    /// A background launch of a v1 chat is never shown.
    fn promote(&mut self, v1: bool, now: u64) -> Vec<(String, String)> {
        let mut due: Vec<(String, u64)> = self.due_commands().filter(|(_, at)| *at <= now).map(|(id, at)| (id.clone(), at)).collect();
        due.sort_by_key(|(_, at)| *at);
        let mut out = Vec::new();
        for (id, _) in due {
            let Some(call) = self.calls.get(&id) else { continue };
            if v1 && call.launched {
                continue;
            }
            let Some(text) = call.text() else { continue };
            let key = history_key(call.cwd.as_deref().unwrap_or(&self.cwd), text);
            let wait = Wait {
                id: format!("cmd:{id}"),
                kind: "command",
                tool_call_id: Some(id.clone()),
                title: title_of(text),
                state: WaitState::Running,
                started_at: call.started,
                ended_at: None,
                estimate: None,
                jobs: None,
                url: None,
            };
            out.push((wait.id.clone(), key));
            self.push_wait(wait);
        }
        out
    }

    fn set_estimate(&mut self, wait_id: &str, estimate: Option<Estimate>) {
        if let Some(wait) = self.list.iter_mut().find(|w| w.id == wait_id) {
            wait.estimate = estimate;
        }
    }

    fn next_task(&mut self, now: u64) -> Option<Task> {
        if let Some((key, ms)) = self.records.pop_front() {
            return Some(Task::Record { key, ms });
        }
        if let Some(push) = self.pushes.iter_mut().find(|p| p.next_at().is_some_and(|at| at <= now)) {
            push.tried += 1;
            let call = push.call.clone();
            self.pushes.retain(|p| p.next_at().is_some());
            return Some(Task::Lookup { call });
        }
        let expired: Vec<String> = self.ci.iter().filter(|c| now.saturating_sub(c.born) >= CI_GIVE_UP_MS).map(Ci::wait_id).collect();
        self.list.retain(|w| !expired.contains(&w.id));
        self.ci.retain(|c| !expired.contains(&c.wait_id()));
        if let Some(ci) = self.ci.iter_mut().find(|c| c.shown && !c.estimated) {
            ci.estimated = true;
            if let Some(workflow) = ci.workflow {
                return Some(Task::Estimate { run: ci.run.clone(), workflow });
            }
        }
        let ci = self.ci.iter_mut().filter(|c| c.next_at <= now).min_by_key(|c| c.next_at)?;
        ci.next_at = now + POLL_MS;
        Some(Task::View { run: ci.run.clone() })
    }

    /// When the driver has something to do next; `None`: it can end.
    fn next_wake(&self, v1: bool, now: u64) -> Option<u64> {
        let records = (!self.records.is_empty()).then_some(now);
        let commands = self.due_commands().filter(|(id, _)| !(v1 && self.calls.get(*id).is_some_and(|c| c.launched))).map(|(_, at)| at);
        let pushes = self.pushes.iter().filter_map(Push::next_at);
        records.into_iter().chain(commands).chain(pushes).chain(self.ci.iter().map(|c| c.next_at)).min()
    }

    /// The answer of a look at a run.
    fn viewed(&mut self, run: u64, view: Result<RunView, String>, now: u64) {
        let Some(at) = self.ci.iter().position(|c| c.run.id == run) else { return };
        let id = self.ci[at].wait_id();
        let view = match view {
            Ok(view) => view,
            Err(_) => {
                self.ci[at].failures += 1;
                if self.ci[at].failures >= CI_MAX_FAILURES {
                    self.ci.remove(at);
                    self.list.retain(|w| w.id != id);
                }
                return;
            }
        };
        let ci = &mut self.ci[at];
        ci.failures = 0;
        ci.workflow = view.workflow;
        let done = view.state != WaitState::Running;
        // Already over at the first look: never shown.
        if done && !ci.shown {
            self.ci.remove(at);
            return;
        }
        let mut jobs = view.jobs;
        for job in &mut jobs {
            job.expected_ms = ci.expected.get(&job.name).copied();
        }
        let title = if view.title.is_empty() { format!("run {run}") } else { view.title };
        let ended_at = done.then(|| view.updated_at.unwrap_or(now));
        match self.list.iter_mut().find(|w| w.id == id) {
            Some(wait) => {
                (wait.title, wait.state, wait.ended_at) = (title_of(&title), view.state, ended_at);
                wait.started_at = view.started_at.unwrap_or(wait.started_at);
                wait.jobs = Some(jobs);
                wait.url = view.url.or(wait.url.take());
            }
            None => {
                let wait = Wait {
                    id,
                    kind: "ci",
                    tool_call_id: ci.call.clone(),
                    title: title_of(&title),
                    state: view.state,
                    started_at: view.started_at.unwrap_or(now),
                    ended_at,
                    estimate: None,
                    jobs: Some(jobs),
                    url: view.url,
                };
                ci.shown = true;
                self.push_wait(wait);
            }
        }
        if done {
            self.ci.remove(at);
        }
    }

    fn estimated(&mut self, run: u64, past: Option<Estimate>, expected: HashMap<String, u64>) {
        let Some(ci) = self.ci.iter_mut().find(|c| c.run.id == run) else { return };
        ci.expected = expected;
        let id = ci.wait_id();
        if let Some(wait) = self.list.iter_mut().find(|w| w.id == id) {
            wait.estimate = past;
            for job in wait.jobs.iter_mut().flatten() {
                job.expected_ms = ci.expected.get(&job.name).copied();
            }
        }
    }

    /// The params to send, when they differ from the last ones sent. A `gh run watch` whose run is shown is
    /// one wait, not two.
    fn payload(&self) -> Option<Value> {
        let followed = |run: &u64| self.list.iter().any(|w| w.id == format!("ci:{run}"));
        let waits: Vec<&Wait> = self
            .list
            .iter()
            .filter(|w| {
                let Some((id, call)) = w.id.strip_prefix("cmd:").and_then(|id| Some((id, self.calls.get(id)?))) else { return true };
                let head_shown = call.watches_head && self.list.iter().any(|c| c.kind == "ci" && c.tool_call_id.as_deref() == Some(id));
                !head_shown && (call.watches.is_empty() || !call.watches.iter().all(followed))
            })
            .collect();
        if waits.is_empty() && self.sent.is_none() {
            return None;
        }
        let payload = json!({ "waits": waits });
        (self.sent.as_ref() != Some(&payload)).then_some(payload)
    }
}

fn title_of(text: &str) -> String {
    text.chars().take(MAX_TITLE_CHARS).collect()
}

// --- the driver ------------------------------------------------------------------------------------------

#[derive(Default)]
struct State {
    tracker: Tracker,
    driving: bool,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    wake: Condvar,
    /// One sender at a time, so an older list never lands after a newer one. Taken before the log lock.
    sending: Mutex<()>,
}

/// A chat's waits (`Chat::waits`). `state` is never held while taking another lock.
#[derive(Default)]
pub(super) struct Waits(Arc<Shared>);

impl Waits {
    /// `/clear`: the new session starts with an empty list. Called under the log lock, before the views are emptied.
    pub(super) fn reset(&self) {
        lock(&self.0.state).tracker.reset();
        self.0.wake.notify_all();
    }

    /// The chat is being killed: nobody is left to tell.
    pub(super) fn halt(&self) {
        lock(&self.0.state).tracker.stop(now_ms());
        self.0.wake.notify_all();
    }
}

impl Chat {
    fn waits_v1(&self) -> bool {
        self.protocol == AcpProtocol::V1
    }

    /// Sends the list if it changed.
    fn waits_flush(&self) {
        let _sending = lock(&self.waits.0.sending);
        let (epoch, payload) = {
            let state = lock(&self.waits.0.state);
            (state.tracker.epoch, state.tracker.payload())
        };
        let Some(params) = payload else { return };
        let body = ChatBody::Ext { method: WAITS_EXT_METHOD.to_string(), params: params.clone() };
        // Checked under the log lock: a `/clear` in between drops this list.
        let _ = self.emit_when(body, |_, _| {
            let mut state = lock(&self.waits.0.state);
            if state.tracker.epoch != epoch {
                return Err(String::new());
            }
            state.tracker.sent = Some(params);
            Ok(())
        });
    }

    /// After a change: send it, and have the driver running if there is something left to do.
    fn waits_changed(self: &Arc<Self>) {
        self.waits_flush();
        let start = {
            let mut state = lock(&self.waits.0.state);
            let start = !state.driving && state.tracker.next_wake(self.waits_v1(), now_ms()).is_some();
            state.driving |= start;
            start
        };
        if start {
            let (weak, shared) = (Arc::downgrade(self), Arc::clone(&self.waits.0));
            std::thread::spawn(move || drive(weak, shared));
        }
        self.waits.0.wake.notify_all();
    }

    /// One live tool call update of the main agent (see `observable`).
    pub(super) fn waits_observe(self: &Arc<Self>, note: Note) {
        lock(&self.waits.0.state).tracker.observe(note, &self.cwd, self.waits_v1(), now_ms());
        self.waits_changed();
    }

    pub(super) fn waits_background(self: &Arc<Self>, params: &Value) {
        if *lock(&self.status) == ChatStatus::Starting {
            return;
        }
        lock(&self.waits.0.state).tracker.observe_background(params, now_ms());
        self.waits_changed();
    }

    /// The chat's own events that move a wait: permissions, a cancelled or failed turn.
    pub(super) fn waits_event(&self, body: &ChatBody) {
        {
            let mut state = lock(&self.waits.0.state);
            match body {
                ChatBody::Permission { request_id, tool_call, .. } => state.tracker.permission_asked(request_id.to_string(), tool_call, now_ms()),
                ChatBody::PermissionResolved { request_id, .. } => state.tracker.permission_resolved(&request_id.to_string(), now_ms()),
                ChatBody::TurnEnd { stop_reason } if stop_reason == "cancelled" => state.tracker.cancel_commands(false, now_ms()),
                ChatBody::Error { .. } => state.tracker.cancel_commands(false, now_ms()),
                _ => return,
            }
        }
        self.waits_flush();
        self.waits.0.wake.notify_all();
    }

    /// The agent's process is gone for now (hibernation): its commands with it, the runs go on.
    pub(super) fn waits_commands_ended(&self) {
        lock(&self.waits.0.state).tracker.cancel_commands(true, now_ms());
        self.waits_flush();
        self.waits.0.wake.notify_all();
    }

    /// The chat exits or closes.
    pub(super) fn waits_stop(&self) {
        lock(&self.waits.0.state).tracker.stop(now_ms());
        self.waits_flush();
        self.waits.0.wake.notify_all();
    }
}

fn history_path(chat: &Chat) -> Option<PathBuf> {
    Some(chat.app.path().app_local_data_dir().ok()?.join("wait-history.json"))
}

/// The thread of one chat: ends when there is nothing left to wait for. Holds the chat only while working.
fn drive(chat: Weak<Chat>, shared: Arc<Shared>) {
    loop {
        let Some(chat) = chat.upgrade() else { return };
        let v1 = chat.waits_v1();
        let (epoch, promoted, task) = {
            let mut state = lock(&shared.state);
            let promoted = state.tracker.promote(v1, now_ms());
            let task = state.tracker.next_task(now_ms());
            (state.tracker.epoch, promoted, task)
        };
        if let Some(path) = history_path(&chat) {
            for (wait, key) in promoted {
                let past = with_history(&path, |h| h.estimate(&key, now_ms()));
                let mut state = lock(&shared.state);
                if state.tracker.epoch == epoch {
                    state.tracker.set_estimate(&wait, past);
                }
            }
        }
        chat.waits_flush();
        if let Some(task) = task {
            perform(&chat, &shared, epoch, task);
            chat.waits_flush();
            continue;
        }
        drop(chat);
        let mut state = lock(&shared.state);
        let now = now_ms();
        let Some(at) = state.tracker.next_wake(v1, now) else {
            state.driving = false;
            return;
        };
        let pause = Duration::from_millis(at.saturating_sub(now).max(50));
        drop(shared.wake.wait_timeout(state, pause));
    }
}

/// Runs one task with no lock held, then files its result (unless `/clear` came in between).
fn perform(chat: &Chat, shared: &Shared, epoch: u64, task: Task) {
    let apply = |f: &mut dyn FnMut(&mut Tracker)| {
        let mut state = lock(&shared.state);
        if state.tracker.epoch == epoch && !state.tracker.stopped {
            f(&mut state.tracker);
        }
    };
    match task {
        Task::Record { key, ms } => {
            if let Some(path) = history_path(chat) {
                record_history(&path, &key, ms);
            }
        }
        Task::Lookup { call } => {
            let Ok(sha) = run(chat, "git", &["rev-parse", "HEAD"]) else { return };
            let sha = sha.trim();
            if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                return;
            }
            if let Ok(text) = run(chat, "gh", &["run", "list", "--commit", sha, "--json", "databaseId,status,url"]) {
                for found in parse_commit_runs(&text) {
                    apply(&mut |t| t.add_run(found.clone(), Some(call.clone()), now_ms()));
                }
            }
        }
        Task::View { run: target } => {
            let id = target.id.to_string();
            let answer = gh(chat, &["run", "view", &id, "--json", "status,conclusion,workflowName,workflowDatabaseId,headBranch,startedAt,updatedAt,url,jobs"], &target);
            let mut view = Some(answer.and_then(|text| parse_view(&text)));
            apply(&mut |t| {
                if let Some(view) = view.take() {
                    t.viewed(target.id, view, now_ms());
                }
            });
        }
        Task::Estimate { run: target, workflow } => {
            let workflow = workflow.to_string();
            let Ok(text) = gh(chat, &["run", "list", "--workflow", &workflow, "--status", "success", "--limit", "20", "--json", "databaseId,startedAt,updatedAt"], &target) else { return };
            let (durations, latest) = parse_past_runs(&text);
            let expected = latest
                .and_then(|id| gh(chat, &["run", "view", &id.to_string(), "--json", "status,jobs"], &target).ok())
                .and_then(|text| parse_view(&text).ok())
                .map(|view| job_durations(&view.jobs))
                .unwrap_or_default();
            apply(&mut |t| t.estimated(target.id, estimate(&durations), expected.clone()));
        }
    }
}

/// `gh` on the run's repository (the folder's own when none is named).
fn gh(chat: &Chat, args: &[&str], target: &RunRef) -> Result<String, String> {
    let mut args = args.to_vec();
    if let Some(repo) = &target.repo {
        args.extend(["-R", repo]);
    }
    run(chat, "gh", &args)
}

/// Runs `program` where the chat's agent runs: in its WSL distro, or as the account of its folder on a host with
/// accounts. Arguments are passed one by one, never through a shell line.
fn run(chat: &Chat, program: &str, args: &[&str]) -> Result<String, String> {
    crate::acp_adapters::run_with_timeout(command(chat, program, args)?, program, GH_TIMEOUT)
}

#[cfg(target_os = "windows")]
fn command(chat: &Chat, program: &str, args: &[&str]) -> Result<Command, String> {
    use std::os::windows::process::CommandExt;
    let mut cmd = if chat.wsl {
        // No registered distro: the inbox `wsl.exe` stub would open an installer window.
        if !crate::util::wsl_present() {
            return Err("WSL is not installed on this PC".to_string());
        }
        let target = super::launch::wsl_target(&chat.cwd, chat.shell.as_deref()).ok_or("no WSL folder")?;
        let mut cmd = Command::new("wsl.exe");
        if let Some(distro) = &chat.wsl_distro {
            cmd.args(["-d", distro]);
        }
        // A login shell for the PATH; the script is fixed, everything else is `$0` / `$@`.
        cmd.args(["--cd", &target.cwd, "--exec", "bash", "-lc", r#"exec "$0" "$@""#, program]);
        cmd
    } else {
        let mut cmd = Command::new(program);
        cmd.current_dir(&chat.cwd);
        cmd
    };
    cmd.args(args).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1").creation_flags(flowcode_shared::CREATE_NO_WINDOW);
    Ok(cmd)
}

#[cfg(not(target_os = "windows"))]
fn command(chat: &Chat, program: &str, args: &[&str]) -> Result<Command, String> {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(&chat.cwd).env("GH_PROMPT_DISABLED", "1").env("GH_NO_UPDATE_NOTIFIER", "1");
    let Some(run_as) = crate::headless::child_identity(&chat.cwd) else { return Ok(cmd) };
    let mut wrapped = crate::headless::confine::wrap_std(&cmd, &run_as);
    // The host's own GitHub credentials are not the account's: `gh` finds the account's in its home.
    for name in ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"] {
        wrapped.env_remove(name);
    }
    Ok(wrapped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str, extra: Value) -> Note {
        let mut update = json!({ "sessionUpdate": "tool_call", "toolCallId": id });
        for (k, v) in extra.as_object().into_iter().flatten() {
            update[k] = v.clone();
        }
        Note::of(&update).expect("a tool call")
    }

    fn exec(id: &str, command: &str) -> Note {
        call(id, json!({ "kind": "execute", "rawInput": { "command": command } }))
    }

    fn done(id: &str, status: &str) -> Note {
        Note::of(&json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status })).expect("an update")
    }

    fn bg(id: &str, running: bool, exit: Option<i64>) -> Value {
        let mut item = json!({ "toolCallId": id, "running": running });
        if let Some(code) = exit {
            item["exitCode"] = json!(code);
        }
        json!({ "terminals": [item] })
    }

    fn states(t: &mut Tracker) -> Vec<(String, WaitState)> {
        t.list.iter().map(|w| (w.id.clone(), w.state)).collect()
    }

    fn view(status: &str, conclusion: &str) -> Result<RunView, String> {
        parse_view(&json!({
            "status": status, "conclusion": conclusion, "workflowName": "CI", "workflowDatabaseId": 7, "headBranch": "main",
            "startedAt": "2026-10-16T10:00:00Z", "updatedAt": "2026-10-16T10:05:00Z", "url": "https://github.com/o/r/actions/runs/5",
            "jobs": [{ "name": "build", "status": "in_progress", "conclusion": "", "startedAt": "2026-10-16T10:00:05Z", "completedAt": "0001-01-01T00:00:00Z",
                "steps": [{ "status": "completed" }, { "status": "in_progress" }] }],
        })
        .to_string())
    }

    #[test]
    fn history_keys_ignore_spacing_and_hide_the_command() {
        let key = history_key("/w", "npm   test -- --token=SECRET ");
        assert_eq!(key, history_key("/w", "npm test -- --token=SECRET"));
        assert_ne!(key, history_key("/x", "npm test -- --token=SECRET"));
        assert_ne!(key, history_key("/w", "npm test"));
        assert!(key.len() == 32 && !key.contains("SECRET"));
    }

    #[test]
    fn quantiles_are_interpolated_from_three_samples_up() {
        assert_eq!(estimate(&[1, 2]), None);
        assert_eq!(estimate(&[30, 10, 20]), Some(Estimate { low: 15, mid: 20, high: 25, runs: 3 }));
        assert_eq!(estimate(&[10, 20, 30, 40]), Some(Estimate { low: 18, mid: 25, high: 33, runs: 4 }));
    }

    #[test]
    fn history_is_capped_and_a_corrupt_file_is_empty() {
        assert!(History::parse(b"not json").keys.is_empty());
        let mut history = History::default();
        for i in 0..30 {
            history.record("a", 10_000 + i, i);
        }
        assert_eq!(history.keys["a"].ms.len(), 20);
        assert_eq!(history.keys["a"].ms[0], 10_010);
        for i in 0..MAX_KEYS as u64 {
            history.record(&format!("k{i}"), 10_000, 100 + i);
        }
        assert_eq!(history.keys.len(), MAX_KEYS);
        assert!(!history.keys.contains_key("a"), "the least recently used goes");
        let again = History::parse(&serde_json::to_vec(&history).expect("serializable"));
        assert_eq!(again.keys.len(), MAX_KEYS);
    }

    #[test]
    fn history_survives_a_round_on_disk() {
        let dir = std::env::temp_dir().join(format!("flowcode-waits-{}", std::process::id()));
        let path = dir.join("wait-history.json");
        for ms in [11_000, 12_000, 13_000] {
            record_history(&path, "round-trip", ms);
        }
        assert_eq!(History::parse(&std::fs::read(&path).expect("written")).estimate("round-trip", 1).map(|e| e.mid), Some(12_000));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn run_ids_are_read_from_urls_and_commands_and_hostile_ones_are_not() {
        let urls = runs_in_text("see https://github.com/own-er/re.po_1/actions/runs/123456/job/7 and (github.com/a/b/actions/runs/9)");
        assert_eq!(urls, vec![RunRef { id: 123456, repo: Some("own-er/re.po_1".into()) }, RunRef { id: 9, repo: Some("a/b".into()) }]);
        for hostile in [
            "https://evilgithub.com/a/b/actions/runs/1",
            "https://gist.github.com/a/b/actions/runs/1",
            "https://github.com/-a/b/actions/runs/1",
            "https://github.com/a/--upload=x/actions/runs/1",
            "https://github.com/a/b;rm -rf/actions/runs/1",
            "https://github.com/a/../actions/runs/1",
            "https://github.com/a/b/actions/runs/1234567890123456789012",
            "https://github.com/a/b/actions/runs/abc",
        ] {
            assert!(runs_in_text(hostile).is_empty(), "{hostile}");
        }
        assert_eq!(runs_in_command("gh run watch 42 --exit-status"), vec![(RunRef { id: 42, repo: None }, true)]);
        assert_eq!(runs_in_command("cd x && gh.exe run view --job 3 -R o/r 42 | cat"), vec![(RunRef { id: 42, repo: Some("o/r".into()) }, false)]);
        for hostile in ["gh run watch", "gh run watch 1x", "gh run watch $(id)", "gh run watch 5 -R 'o/r$x'", "gh run rerun 5", "echo run watch 5"] {
            assert!(runs_in_command(hostile).is_empty(), "{hostile}");
        }
        assert!(is_git_push("git add . && git -C sub -c a=b push origin main"));
        for other in ["git push --dry-run", "git log --grep push", "echo git-push", "git stash push"] {
            assert!(!is_git_push(other), "{other}");
        }
        let note = call("c", json!({ "content": [{ "type": "content", "content": { "type": "text", "text": "https://github.com/o/r/actions/runs/8" } }] }));
        assert_eq!(note.runs, vec![RunRef { id: 8, repo: Some("o/r".into()) }]);
    }

    #[test]
    fn gh_json_maps_to_jobs_and_states() {
        let running = view("in_progress", "").expect("parsed");
        assert_eq!((running.state, running.title.as_str(), running.workflow), (WaitState::Running, "CI \u{b7} main", Some(7)));
        let job = &running.jobs[0];
        assert_eq!((job.state, job.steps_done, job.steps_total, job.ended_at), ("running", 1, 2, None));
        assert!(job.started_at.is_some());
        for (conclusion, state) in [("success", WaitState::Ok), ("failure", WaitState::Failed), ("cancelled", WaitState::Cancelled), ("timed_out", WaitState::Failed)] {
            assert_eq!(view("completed", conclusion).expect("parsed").state, state);
        }
        for (status, conclusion, state) in [("queued", "", "queued"), ("waiting", "", "queued"), ("completed", "skipped", "skipped"), ("completed", "failure", "failed"), ("completed", "success", "ok")] {
            assert_eq!(job_state(status, conclusion), state);
        }
        assert!(parse_view("{}").is_err() && parse_view("nope").is_err());
        let past = r#"[{"databaseId":3,"startedAt":"2026-10-16T10:00:00Z","updatedAt":"2026-10-16T10:01:00Z"}]"#;
        assert_eq!(parse_past_runs(past), (vec![60_000], Some(3)));
        let list = r#"[{"databaseId":1,"status":"completed"},{"databaseId":2,"status":"queued","url":"https://github.com/o/r/actions/runs/2"}]"#;
        assert_eq!(parse_commit_runs(list), vec![RunRef { id: 2, repo: Some("o/r".into()) }]);
    }

    #[test]
    fn a_command_shows_after_ten_seconds_and_is_remembered_when_ok() {
        let mut t = Tracker::default();
        t.observe(exec("a", "cargo test"), "/w", true, 0);
        assert!(t.promote(true, 9_999).is_empty());
        assert_eq!(t.payload(), None, "nothing to say yet");
        assert_eq!(t.promote(true, 10_000).len(), 1);
        assert_eq!(states(&mut t), vec![("cmd:a".to_string(), WaitState::Running)]);
        t.observe(done("a", "completed"), "/w", true, 20_000);
        assert_eq!((t.list[0].state, t.list[0].ended_at), (WaitState::Ok, Some(20_000)));
        assert_eq!(t.records.pop_front(), Some((history_key("/w", "cargo test"), 20_000)));
        t.observe(exec("b", "cargo build"), "/w", true, 30_000);
        t.observe(done("b", "failed"), "/w", true, 45_000);
        assert!(t.records.is_empty() && t.list.len() == 1, "failed and never shown");
    }

    #[test]
    fn asking_permission_is_not_running() {
        let mut t = Tracker::default();
        t.observe(exec("a", "make"), "/w", true, 0);
        t.permission_asked("1".into(), &json!({ "toolCallId": "a" }), 1);
        assert!(t.promote(true, 60_000).is_empty());
        t.permission_resolved("1", 60_000);
        assert!(t.promote(true, 69_999).is_empty());
        assert_eq!(t.promote(true, 70_000).len(), 1);
    }

    #[test]
    fn a_completed_call_ends_with_its_background_work() {
        for (exit, status, state) in [(Some(0), "completed", WaitState::Ok), (Some(2), "completed", WaitState::Failed), (None, "completed", WaitState::Ok), (None, "", WaitState::Cancelled)] {
            let mut t = Tracker::default();
            t.observe(call("a", json!({ "kind": "execute", "rawInput": { "command": "serve", "run_in_background": true } })), "/w", false, 0);
            if !status.is_empty() {
                t.observe(done("a", status), "/w", false, 100);
                assert!(t.promote(false, 50_000).is_empty(), "not listed yet: not shown");
            }
            t.observe_background(&bg("a", true, None), 200);
            t.promote(false, 50_000);
            assert_eq!(states(&mut t), vec![("cmd:a".to_string(), WaitState::Running)]);
            t.observe_background(&bg("a", false, exit), 60_000);
            assert_eq!(t.list[0].state, state, "{exit:?} {status}");
            assert_eq!(t.records.len(), usize::from(state == WaitState::Ok));
        }
    }

    #[test]
    fn a_v1_background_launch_is_not_a_command_wait_but_its_push_counts() {
        let mut t = Tracker::default();
        t.observe(call("a", json!({ "kind": "execute", "rawInput": { "command": "git push", "is_background": true } })), "/w", true, 0);
        assert!(t.promote(true, 60_000).is_empty());
        t.observe(done("a", "completed"), "/w", true, 60_000);
        assert!(t.records.is_empty() && t.list.is_empty());
        assert_eq!(t.pushes.len(), 1);
        assert!(t.next_task(64_999).is_none());
        assert!(matches!(t.next_task(65_000), Some(Task::Lookup { .. })));
        assert!(matches!(t.next_task(90_000), Some(Task::Lookup { .. })));
        assert!(matches!(t.next_task(90_000), Some(Task::Lookup { .. })));
        assert!(t.next_task(999_000).is_none() && t.next_wake(true, 999_000).is_none());
    }

    #[test]
    fn cancel_exit_and_clear_end_the_commands() {
        let mut t = Tracker::default();
        t.observe(exec("a", "sleep 100"), "/w", false, 0);
        t.observe(exec("b", "npm run dev"), "/w", false, 0);
        t.observe_background(&bg("b", true, None), 1);
        t.promote(false, 20_000);
        t.cancel_commands(false, 21_000);
        let mut after = states(&mut t);
        after.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(after, vec![("cmd:a".to_string(), WaitState::Cancelled), ("cmd:b".to_string(), WaitState::Running)]);
        t.add_run(RunRef { id: 5, repo: None }, None, 21_000);
        t.viewed(5, view("in_progress", ""), 22_000);
        t.stop(23_000);
        assert!(t.list.iter().all(|w| w.kind == "command" && w.state == WaitState::Cancelled));
        assert!(t.next_wake(false, 23_000).is_none());
        t.sent = t.payload();
        t.reset();
        assert!(t.list.is_empty() && t.payload().is_none() && t.epoch == 1);
    }

    #[test]
    fn a_run_is_followed_once_and_a_finished_one_never_shows() {
        let mut t = Tracker::default();
        for id in 1..=6 {
            t.add_run(RunRef { id, repo: None }, None, 0);
        }
        assert_eq!(t.ci.len(), MAX_CI);
        t.viewed(1, view("completed", "success"), 1);
        t.add_run(RunRef { id: 1, repo: None }, None, 2);
        assert!(t.list.is_empty() && t.ci.len() == 3);
        t.viewed(2, view("in_progress", ""), 1);
        assert_eq!(states(&mut t), vec![("ci:2".to_string(), WaitState::Running)]);
        let first = t.payload().expect("changed");
        t.sent = Some(first);
        t.viewed(2, view("in_progress", ""), 2);
        assert_eq!(t.payload(), None, "nothing new, nothing sent");
        assert!(matches!(t.next_task(2), Some(Task::Estimate { .. })));
        t.estimated(2, estimate(&[1, 2, 3]), HashMap::from([("build".to_string(), 9)]));
        assert_eq!(t.list[0].jobs.as_ref().and_then(|j| j[0].expected_ms), Some(9));
        t.viewed(2, view("completed", "failure"), 3);
        assert_eq!((t.list[0].state, t.list[0].ended_at.is_some()), (WaitState::Failed, true));
        for _ in 0..CI_MAX_FAILURES {
            t.viewed(3, Err("gh: not found".into()), 4);
        }
        assert!(t.ci.iter().all(|c| c.run.id == 4) && t.list.len() == 1);
        t.next_task(CI_GIVE_UP_MS);
        assert!(t.ci.is_empty());
    }

    #[test]
    fn a_watched_run_is_one_wait() {
        let mut t = Tracker::default();
        t.observe(exec("a", "gh run watch 5"), "/w", true, 0);
        t.promote(true, 15_000);
        assert_eq!(t.payload().expect("shown")["waits"].as_array().map(Vec::len), Some(1));
        t.viewed(5, view("in_progress", ""), 15_000);
        let payload = t.payload().expect("changed");
        assert_eq!((payload["waits"].as_array().map(Vec::len), payload["waits"][0]["id"].as_str()), (Some(1), Some("ci:5")));
        assert_eq!(payload["waits"][0]["toolCallId"], "a");
        assert!(payload["waits"][0]["jobs"][0].get("stepsDone").is_some() && payload["waits"][0]["estimate"].is_null());
    }

    #[test]
    fn a_watch_of_the_current_commit_is_looked_up_while_it_runs() {
        for command in ["git push && gh run watch $(gh run list -L1 --json databaseId -q '.[0].databaseId') --exit-status", "gh run watch --compact", "gh pr checks 12 --watch"] {
            assert!(watches_head(command), "{command}");
        }
        for command in ["gh run watch 5", "gh pr checks 12", "gh run list", "gh run watch -R o/r", "echo gh-run watch"] {
            assert!(!watches_head(command), "{command}");
        }
        let mut t = Tracker::default();
        t.observe(exec("a", "git push && gh run watch $(id)"), "/w", false, 0);
        assert!(t.next_task(4_999).is_none());
        assert!(matches!(t.next_task(5_000), Some(Task::Lookup { .. })));
        t.promote(false, 10_000);
        t.add_run(RunRef { id: 5, repo: None }, Some("a".into()), 10_000);
        t.viewed(5, view("in_progress", ""), 11_000);
        let payload = t.payload().expect("changed");
        assert_eq!((payload["waits"].as_array().map(Vec::len), payload["waits"][0]["id"].as_str()), (Some(1), Some("ci:5")), "one wait, not two");
    }

    #[test]
    fn replayed_history_and_subagents_are_ignored() {
        let main = json!({ "sessionUpdate": "tool_call", "toolCallId": "a" });
        let child = json!({ "sessionUpdate": "tool_call", "toolCallId": "a", "_meta": { "claudeCode": { "parentToolUseId": "p" } } });
        assert!(observable(false, false, false, &main));
        assert!(!observable(true, false, false, &main) && !observable(false, true, false, &main));
        assert!(!observable(false, false, true, &main) && !observable(false, false, false, &child));
    }
}
