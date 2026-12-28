use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::sync::mpsc;

use crate::util::lock;

/// Every change of a session's size (id, cols, rows), for the remote host.
fn size_events_tx() -> &'static tokio::sync::broadcast::Sender<(String, u16, u16)> {
    static TX: std::sync::OnceLock<tokio::sync::broadcast::Sender<(String, u16, u16)>> = std::sync::OnceLock::new();
    TX.get_or_init(|| tokio::sync::broadcast::channel(64).0)
}

/// Subscribes to size changes of any session.
pub fn size_events() -> tokio::sync::broadcast::Receiver<(String, u16, u16)> {
    size_events_tx().subscribe()
}

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
use flowcode_shared::CREATE_NO_WINDOW;

mod foreground;
pub use self::foreground::*;
pub(crate) mod shells;
pub(crate) mod hibernate;
pub use self::shells::*;
use self::shells::{resolve_shell, split_wsl_unc};

struct PtySession {
    /// Shared with the session's writer thread, which does the resizes: a
    /// ConPTY resize can stall, and must not do so under the map-wide lock.
    /// Only read here for `pty_foreground` on Unix.
    #[cfg_attr(not(unix), allow(dead_code))]
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    /// Feeds the session's writer thread (see `spawn_writer`). One queue for
    /// writes *and* resizes, so keystrokes and size changes reach the pty in
    /// the order they were issued. Dropping the session ends the thread.
    ops: std::sync::mpsc::Sender<PtyOp>,
    /// Bytes of `PtyOp::Write` queued and not yet written (see `MAX_QUEUED_WRITE`).
    queued: Arc<AtomicUsize>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
    /// Where this session's output goes - swapped when its tab moves to
    /// another window (see `pty_detach`/`pty_attach`).
    sink: Arc<Mutex<Sink>>,
    /// Label of the window showing this session; `None` while its tab is in
    /// transit between windows. Closing a window kills what it owns (see
    /// `kill_owned_by`).
    owner: Option<String>,
    /// When `pty_detach` left it without a window (cleared on attach): a tab
    /// that no window ever picks up again is reaped (see `take_stale`).
    detached_at: Option<Instant>,
    /// Account profile this tab was launched under (`None` = the default
    /// one) - lets other modules tell which account an agent in it uses.
    profile: Option<String>,
    /// Current size, for remote clients (see remote.rs).
    cols: u16,
    rows: u16,
    /// A `wsl` tab, with its distro (`None` = the default one) and the value
    /// of `PTY_ID_ENV` its processes carry: killing `wsl.exe` doesn't end
    /// what runs inside the distro, so `reap` sweeps it by that tag.
    wsl: Option<WslTag>,
    /// Windows: a job of this tab's own holding everything its shell starts.
    /// Dropped with the session, it kills what `taskkill /T` can't reach -
    /// agents' background daemons (Cline's hub, Codex's app-server) orphaned
    /// by a parent that already exited. Left alive past the tab, they lose
    /// its pseudo console and every console program they start afterwards
    /// pops up a visible terminal window.
    #[allow(dead_code)]
    job: Option<crate::process_job::TreeJob>,
    /// The tab's Flowcode MCP server; dropping the session revokes its token.
    mcp: Option<crate::terminal_mcp::TerminalMcp>,
    /// Headless sessions only: the screen a remote client's snapshot is read from.
    screen: Option<Arc<Mutex<crate::headless::screen::Screen>>>,
    /// The input gate of a tab whose agent is hibernated (see `hibernate.rs`).
    hibernation: hibernate::Hibernation,
    /// When an Enter or Ctrl+D last reached the shell (see `exit_asked`).
    last_submit: Option<Instant>,
}

/// How long after an Enter the shell's end still counts as its doing.
const ASKED_EXIT_WINDOW: Duration = Duration::from_secs(5);

/// Input that can end a shell: a submitted line, or Ctrl+D.
fn submits(data: &str) -> bool {
    data.contains(['\r', '\n', '\u{4}'])
}

/// Whether a shell that ended at `now` did so because the user typed `exit`
/// (its tab then closes) rather than on its own, e.g. a failed start or
/// `wsl --shutdown` elsewhere (its tab stays, with what it printed). The exit
/// code can't tell: a plain `exit` returns the last command's.
fn exit_asked(last_submit: Option<Instant>, now: Instant) -> bool {
    last_submit.is_some_and(|at| now.saturating_duration_since(at) <= ASKED_EXIT_WINDOW)
}

struct WslTag {
    distro: Option<String>,
    tag: String,
}

/// What the writer thread of a session does, in order.
enum PtyOp {
    Write(String),
    Resize(u16, u16),
}

/// Cap on input queued for a session's writer thread: a program that stopped
/// reading stdin plus a big paste or phone stream would otherwise grow the
/// queue without limit. Past it, `write` fails instead.
const MAX_QUEUED_WRITE: usize = 4 * 1024 * 1024;

fn queue_write(ops: &std::sync::mpsc::Sender<PtyOp>, queued: &AtomicUsize, data: &str) -> Result<(), String> {
    // Reserve before sending: the writer can consume the message at once.
    // A checked sum also rejects one oversized paste into an empty queue.
    queued
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |bytes| {
            bytes.checked_add(data.len()).filter(|&total| total <= MAX_QUEUED_WRITE)
        })
        .map_err(|_| "pty busy".to_string())?;
    ops.send(PtyOp::Write(data.to_owned())).map_err(|_| {
        queued.fetch_sub(data.len(), Ordering::Relaxed);
        "pty session ended".to_string()
    })
}

/// How long a session may stay between windows before it is considered
/// abandoned - a move takes milliseconds.
const DETACHED_GRACE: Duration = Duration::from_secs(30);

/// Environment variable carrying a tab's pty session id into everything it
/// runs - see `pty_spawn` and agents.rs's WSL scan.
pub const PTY_ID_ENV: &str = "FLOWCODE_PTY_ID";

/// How a WSL tab with shell integration starts: Flowcode's `shell.sh` (its path
/// in `$1`) when readable, else the user's login shell as without it.
const WSL_SHELL_START: &str = r#"[ -r "$1" ] && . "$1"; s=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7); [ -n "$s" ] && [ -x "$s" ] || s=${SHELL:-/bin/sh}; exec "$s" -l"#;

/// Cap on output held for a detached session - a tab is only ever detached
/// for the moment it takes to move it, so this is just a backstop against a
/// chatty program filling memory if the move never completes.
const MAX_BUFFERED_BYTES: usize = 8 * 1024 * 1024;

/// Latest output kept per session for a page that is rebuilt after a crash:
/// what its saved screen snapshot doesn't have yet.
const MAX_RECENT_BYTES: usize = 256 * 1024;

/// The output side of a session: the channel of the terminal currently
/// showing it, or - between `pty_detach` (or `hold_owned_by`) and `pty_attach`
/// - a buffer that holds everything the program prints meanwhile, handed over
/// on attach.
struct Sink {
    channel: Option<Channel<PtyEvent>>,
    buffered: VecDeque<PtyEvent>,
    buffered_bytes: usize,
    /// The last output chunks as `(seq, data)`, up to `MAX_RECENT_BYTES`: a
    /// dead page's channel may swallow output, and its snapshot is older still.
    recent: VecDeque<(u64, String)>,
    recent_bytes: usize,
    /// Sequence number of the last `Output` event produced.
    seq: u64,
    /// Remote-access clients watching this session (see remote.rs). Fed
    /// before the local channel in `push`, and independent of it: they see
    /// the same stream whether the tab is attached or in transit.
    remote: Vec<RemoteSub>,
    /// Headless: no terminal will ever take over, so output nobody receives is dropped instead of buffered.
    discard: bool,
}

/// Events a remote subscriber may have queued before output starts being
/// dropped (events are pty reads, at most 8 KiB each: ~4 MiB per phone).
const REMOTE_QUEUE: usize = 128;
const OUTPUT_BATCH_BYTES: usize = 32 * 1024;
const OUTPUT_BATCH_DELAY: Duration = Duration::from_millis(4);

/// Bound both latency and memory while preserving the order of decoded chunks.
fn batch_output(rx: std::sync::mpsc::Receiver<String>, mut emit: impl FnMut(String)) {
    while let Ok(mut batch) = rx.recv() {
        let deadline = Instant::now() + OUTPUT_BATCH_DELAY;
        while batch.len() < OUTPUT_BATCH_BYTES {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else { break };
            match rx.recv_timeout(remaining) {
                Ok(chunk) => batch.push_str(&chunk),
                Err(_) => break,
            }
        }
        emit(batch);
    }
}

/// One remote client's feed. The queue is bounded so a phone that stopped
/// reading can't grow the PC's memory; when it is full the output is dropped
/// and the consumer is told (`RemoteFeed::is_lagged`) to resync from a snapshot.
struct RemoteSub {
    tx: mpsc::Sender<RemoteOut>,
    lag: Arc<RemoteLag>,
}

/// Shared between a `RemoteSub` and the `RemoteFeed` reading it.
#[derive(Default)]
struct RemoteLag {
    /// Output was dropped since the consumer last resynced.
    lagged: AtomicBool,
    /// Highest `seq` that was dropped: a resync snapshot must cover it.
    dropped_seq: AtomicU64,
}

/// Receiving end of a remote subscription (see `PtyState::remote_subscribe`).
pub struct RemoteFeed {
    pub rx: mpsc::Receiver<RemoteOut>,
    lag: Arc<RemoteLag>,
}

impl RemoteFeed {
    /// Whether output was dropped because the queue was full. The consumer
    /// should discard what is queued and send a fresh snapshot instead.
    pub fn is_lagged(&self) -> bool {
        self.lag.lagged.load(Ordering::Acquire)
    }

    /// Highest output `seq` dropped so far; a snapshot at or past it has
    /// lost nothing.
    pub fn dropped_seq(&self) -> u64 {
        self.lag.dropped_seq.load(Ordering::Acquire)
    }

    /// Clears the lag flag; call *before* asking for the snapshot, so drops
    /// that happen meanwhile re-arm it.
    pub fn clear_lag(&self) {
        self.lag.lagged.store(false, Ordering::Release);
    }
}

/// What a remote subscriber receives - the `PtyEvent`s, minus the serde tag.
pub enum RemoteOut {
    Output { data: String, seq: u64 },
    Exit,
    /// An app event of the tab (see `remote_ext`). Best effort: dropped when the queue is full, never flags lag.
    Ext { method: String, params: serde_json::Value },
}

/// The `Ext` methods phones are told about: what the tab's agent does through Flowcode's MCP tools.
pub fn remote_ext(method: &str) -> bool {
    matches!(
        method,
        "_flowcode/open" | "_flowcode/call" | "_flowcode/delegate" | "_flowcode/delegate_request" | "_flowcode/delegate_request_resolved" | "_flowcode/peer_in" | "_flowcode/peer_out" | "_flowcode/browser_consent"
    )
}

/// What the terminal of a rebuilt page is sent when its snapshot ends at
/// `after`: the `recent` output it lacks from before the hold, then what was
/// held, minus what the snapshot has. Order kept, nothing twice.
fn replay_after(recent: &VecDeque<(u64, String)>, held: VecDeque<PtyEvent>, after: u64) -> Vec<PtyEvent> {
    let first_held = held.iter().find_map(|event| match event {
        PtyEvent::Output { seq, .. } => Some(*seq),
        _ => None,
    });
    let mut events: Vec<PtyEvent> = recent
        .iter()
        .filter(|(seq, _)| *seq > after && first_held.is_none_or(|first| *seq < first))
        .map(|(seq, data)| PtyEvent::Output { data: data.clone(), seq: *seq })
        .collect();
    events.extend(held.into_iter().filter(|event| !matches!(event, PtyEvent::Output { seq, .. } if *seq <= after)));
    events
}

impl Sink {
    fn remember(&mut self, seq: u64, data: &str) {
        self.recent_bytes += data.len();
        self.recent.push_back((seq, data.to_string()));
        while self.recent_bytes > MAX_RECENT_BYTES && self.recent.len() > 1 {
            if let Some((_, old)) = self.recent.pop_front() {
                self.recent_bytes -= old.len();
            }
        }
    }

    fn push(&mut self, event: PtyEvent) {
        // Headless sessions never have a page to rebuild.
        if let PtyEvent::Output { data, seq } = &event {
            if !self.discard {
                self.remember(*seq, data);
            }
        }
        if !self.remote.is_empty() {
            // Closed receivers (a phone that went away) are dropped here. Never
            // block: a full queue drops the output and flags the subscriber.
            self.remote.retain(|sub| {
                let out = match &event {
                    PtyEvent::Output { data, seq } => RemoteOut::Output { data: data.clone(), seq: *seq },
                    PtyEvent::Exit { .. } => RemoteOut::Exit,
                    // Phones get only the events about the tab's agent tools.
                    PtyEvent::Ext { method, params } if remote_ext(method) => RemoteOut::Ext { method: method.clone(), params: params.clone() },
                    PtyEvent::Ext { .. } => return true,
                };
                match sub.tx.try_send(out) {
                    Ok(()) => true,
                    Err(mpsc::error::TrySendError::Closed(_)) => false,
                    Err(mpsc::error::TrySendError::Full(RemoteOut::Output { seq, .. })) => {
                        sub.lag.dropped_seq.fetch_max(seq, Ordering::AcqRel);
                        sub.lag.lagged.store(true, Ordering::Release);
                        true
                    }
                    // The exit can't be queued: dropping the sender ends the
                    // stream once the queue drains, and that reports the exit.
                    Err(mpsc::error::TrySendError::Full(RemoteOut::Exit)) => false,
                    // Lost on a full queue: the phone is already behind, and a resync can't bring it back.
                    Err(mpsc::error::TrySendError::Full(RemoteOut::Ext { .. })) => true,
                }
            });
        }
        if let Some(channel) = &self.channel {
            if channel.send(event.clone()).is_ok() {
                return;
            }
            // Its webview is gone (window closed mid-flight): keep the
            // output instead of dropping it, like a detached session.
            self.channel = None;
        }
        if self.discard {
            return;
        }
        if let PtyEvent::Output { data, .. } = &event {
            self.buffered_bytes += data.len();
        }
        self.buffered.push_back(event);
        while self.buffered_bytes > MAX_BUFFERED_BYTES && self.buffered.len() > 1 {
            if let Some(PtyEvent::Output { data, .. }) = self.buffered.pop_front() {
                self.buffered_bytes -= data.len();
            }
        }
    }
}

#[derive(Default)]
pub struct PtyState(Mutex<HashMap<String, PtySession>>);

/// Account profile the pty session `pty_id` was launched under. Sessions are
/// dropped from the map when they end, so this needs no separate cleanup.
pub fn profile_of(state: &PtyState, pty_id: &str) -> Option<String> {
    lock(&state.0).get(pty_id)?.profile.clone()
}

/// The tools, starting folder and WSL distro of the tab's MCP server (`None`: no such tab, or it has none).
pub(crate) fn mcp_of(state: &PtyState, id: &str) -> Option<crate::terminal_mcp::Info> {
    let sessions = lock(&state.0);
    Some(sessions.get(id)?.mcp.as_ref()?.info())
}

/// The window showing the tab and the account profile it runs under, for a delegation asked from it.
pub(crate) fn window_and_profile(state: &PtyState, id: &str) -> Result<(String, Option<String>), String> {
    let sessions = lock(&state.0);
    let session = sessions.get(id).ok_or("this terminal tab is closed")?;
    let window = session.owner.clone().ok_or("this terminal tab is moving between windows")?;
    Ok((window, session.profile.clone()))
}

/// Whether tab `id` still exists.
pub(crate) fn exists(state: &PtyState, id: &str) -> bool {
    lock(&state.0).contains_key(id)
}

/// Sends an `Ext` event to the tab showing session `id`. The sink is pushed to
/// outside the map lock, which `push` and the channel have no business under.
pub(crate) fn emit_ext(state: &PtyState, id: &str, method: &str, params: serde_json::Value) -> Result<(), String> {
    let sink = Arc::clone(&lock(&state.0).get(id).ok_or("this terminal tab is closed")?.sink);
    lock(&sink).push(PtyEvent::Ext { method: method.to_string(), params });
    Ok(())
}

impl PtyState {
    pub(crate) fn shutdown(&self) {
        let sessions = std::mem::take(&mut *lock(&self.0));
        // WSL sweeps and tree kills in parallel: each is a `wsl.exe` /
        // `taskkill` round trip, and the app is quitting.
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let mut sweeps = 0;
        for mut session in sessions.into_values() {
            let wsl = session.wsl.take();
            let pid = session.pid;
            if wsl.is_some() || pid.is_some() {
                let done = done_tx.clone();
                sweeps += 1;
                std::thread::spawn(move || {
                    if let Some(w) = wsl { crate::system::kill_wsl_tagged(w.distro.as_deref(), PTY_ID_ENV, &w.tag); }
                    if let Some(pid) = pid { crate::chat::kill_tree(pid); }
                    let _ = done.send(());
                });
            }
            let _ = session.killer.kill();
        }
        // The app is quitting: wait for the sweeps for ~1.5 s in total at most.
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1500);
        for _ in 0..sweeps {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if done_rx.recv_timeout(left).is_err() { break; }
        }
    }
    /// Queues a write to a session's pty - what `pty_write` and remote
    /// clients' input both go through. Never blocks: the session's writer
    /// thread does the actual write (which can block while the program isn't
    /// reading its input), in the order calls were made.
    ///
    /// Every client's input comes through here (the local terminal, a phone,
    /// the headless host), so this is where a tab with a hibernated agent
    /// keeps it from reaching the shell: see `hibernate.rs`.
    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let mut sessions = lock(&self.0);
        let session = sessions.get_mut(id).ok_or("unknown pty session")?;
        match session.hibernation.on_input(data) {
            hibernate::Input::Pass => {
                if submits(data) {
                    session.last_submit = Some(Instant::now());
                }
                queue_write(&session.ops, &session.queued, data)
            }
            hibernate::Input::Ignored => Ok(()),
            hibernate::Input::Held { wake } => {
                drop(sessions);
                if wake {
                    crate::agents::hibernate::request_wake(id);
                }
                Ok(())
            }
            hibernate::Input::Overflow => Err("the agent is waking up: input buffer full".to_string()),
        }
    }

    /// Queues a resize of a session's pty - the desktop terminal's fit and a
    /// phone sizing a tab for its screen (remote.rs) both end up here. The
    /// size is recorded right away; the writer thread applies it to the pty.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let mut sessions = lock(&self.0);
        let session = sessions.get_mut(id).ok_or("unknown pty session")?;
        session.ops.send(PtyOp::Resize(cols, rows)).map_err(|_| "pty session ended".to_string())?;
        let changed = (session.cols, session.rows) != (cols, rows);
        session.cols = cols;
        session.rows = rows;
        if let Some(screen) = &session.screen {
            lock(screen).resize(cols, rows);
        }
        if changed {
            // Remote clients following this pty learn about it (`Resized`).
            let _ = size_events_tx().send((id.to_string(), cols, rows));
        }
        Ok(())
    }

    /// The screen model of a headless session (`None`: not headless, or gone).
    pub(crate) fn screen_of(&self, id: &str) -> Option<Arc<Mutex<crate::headless::screen::Screen>>> {
        lock(&self.0).get(id)?.screen.clone()
    }

    /// Label of the window showing a session (`None`: unknown, or in transit).
    pub fn owner_of(&self, id: &str) -> Option<String> {
        lock(&self.0).get(id)?.owner.clone()
    }

    /// Current (cols, rows) of every live session.
    pub fn sizes(&self) -> HashMap<String, (u16, u16)> {
        lock(&self.0).iter().map(|(id, s)| (id.clone(), (s.cols, s.rows))).collect()
    }

    /// Subscribes to a session's output for a remote client. Returns the
    /// receiver, the session's size and the window showing it (`None` while
    /// in transit). `None` overall if the session doesn't exist (any more).
    pub fn remote_subscribe(&self, id: &str) -> Option<(RemoteFeed, u16, u16, Option<String>)> {
        let sessions = lock(&self.0);
        let session = sessions.get(id)?;
        let (tx, rx) = mpsc::channel(REMOTE_QUEUE);
        let lag = Arc::new(RemoteLag::default());
        {
            let mut sink = lock(&session.sink);
            // Subscribers whose phone went away are dropped here too, not only on output.
            sink.remote.retain(|sub| !sub.tx.is_closed());
            sink.remote.push(RemoteSub { tx, lag: Arc::clone(&lag) });
        }
        Some((RemoteFeed { rx, lag }, session.cols, session.rows, session.owner.clone()))
    }

    /// Whether a session with this id is alive.
    pub fn exists(&self, id: &str) -> bool {
        lock(&self.0).contains_key(id)
    }

    /// (pty session id, shell PID) for every live session - just enough for
    /// external process-tree inspection (see agents.rs) without exposing the
    /// rest of PtySession's internals.
    pub fn shell_pids(&self) -> Vec<(String, u32)> {
        lock(&self.0)
            .iter()
            .filter_map(|(id, session)| session.pid.map(|pid| (id.clone(), pid)))
            .collect()
    }
}

/// Streamed to the frontend over the per-session `Channel` handed to
/// `pty_spawn`. A channel rather than a global `pty://output` event: the
/// frontend attaches its handler *before* the spawn call (so nothing the
/// shell prints first - notably ConPTY's initial `ESC[6n` cursor query,
/// which blocks the session until answered - can be missed), and each
/// terminal only ever receives its own session's bytes instead of every
/// tab filtering every other tab's output.
///
/// `seq` numbers every `Output` in order, per session - what lets a tab being
/// moved to another window know it has received everything sent to it before
/// `pty_detach` (see that command).
#[derive(Serialize, Clone)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum PtyEvent {
    Output { data: String, seq: u64 },
    /// The shell ended; `asked`: by the user's own `exit` (see `exit_asked`).
    Exit { asked: bool },
    /// A message from Flowcode's own side to the tab (an agent's MCP tool call,
    /// see terminal_mcp.rs), shaped like a chat's `ext` event.
    Ext { method: String, params: serde_json::Value },
}

/// How much of `pending` can be decoded and emitted now. A multi-byte UTF-8
/// character can straddle two reads - decoding each chunk in isolation would
/// turn both halves into U+FFFD - so a *truncated* trailing sequence (a lead
/// byte whose continuation bytes haven't arrived yet) is held back for the
/// next read. Anything else, invalid bytes included, is emitted right away
/// (lossily), so the held-back tail is never more than 3 bytes.
fn emittable_len(pending: &[u8]) -> usize {
    let len = pending.len();
    for back in 1..=len.min(3) {
        let byte = pending[len - back];
        if byte & 0xC0 == 0x80 {
            continue; // continuation byte - keep looking for the lead byte
        }
        let needed = match byte {
            0xF0..=0xFF => 4,
            0xE0..=0xEF => 3,
            0xC0..=0xDF => 2,
            _ => 1,
        };
        return if needed > back { len - back } else { len };
    }
    len
}

/// The markers a Claude Code session sets for its children. The user's own
/// `CLAUDE_CODE_*` settings (Bedrock, Git Bash path...) must pass through.
const CLAUDE_SESSION_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_CHILD_SESSION",
];
const CLAUDE_SESSION_PREFIXES: &[&str] = &["CLAUDE_CODE_SESSION_", "CLAUDE_CODE_MESSAGING_"];

/// A `BROWSER` value that opens nothing: `true` on unix and inside WSL, `cmd /c exit 0` natively on Windows.
fn no_browser_opener(in_wsl: bool) -> &'static str {
    if cfg!(windows) && !in_wsl { "cmd /c exit 0" } else { "true" }
}

// An `async fn` running `spawn` in `crate::blocking`: a plain sync command runs
// on the event-loop thread, and `#[tauri::command(async)]` on a sync fn runs
// inline on a tokio worker; either way the warmup wait below (and
// openpty/spawn_command's own blocking syscalls) would pin that thread.
// Tauri hands every argument to a command separately, so there is no struct to
// group these into without changing the frontend call: the command only
// repackages them for `spawn`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn pty_spawn(
    app: AppHandle,
    window: tauri::Window,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    shell: Option<String>,
    on_event: Channel<PtyEvent>,
    profile: Option<String>,
    tools: Option<crate::chat_mcp::ToolsConfig>,
    no_browser: Option<bool>,
) -> Result<String, String> {
    let opts = SpawnOpts { cwd, cols, rows, shell, profile, tools, no_browser, run_as: None };
    let label = window.label().to_string();
    // Blocking pool, not a tokio worker: openpty / ConPTY spawn / the warmup wait can stall for a long time.
    crate::blocking(move || spawn(app, label, opts, Some(on_event))).await
}

/// What a new pty session is started with (the arguments of `pty_spawn`).
pub(crate) struct SpawnOpts {
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub shell: Option<String>,
    pub profile: Option<String>,
    pub tools: Option<crate::chat_mcp::ToolsConfig>,
    pub no_browser: Option<bool>,
    /// The account a shell of the headless host runs as (`None`: as the host itself).
    pub run_as: Option<crate::headless::RunAs>,
}

/// Starts a shell for the window `owner`. `on_event` is that window's terminal;
/// without one (the headless host) nobody shows the session locally: its
/// output goes to remote clients only, and a screen model answers their
/// snapshots (see headless/screen.rs).
pub(crate) fn spawn(app: AppHandle, owner: String, opts: SpawnOpts, on_event: Option<Channel<PtyEvent>>) -> Result<String, String> {
    let SpawnOpts { cwd, cols, rows, shell, profile, tools, no_browser, run_as } = opts;
    let state = app.state::<PtyState>();
    let headless = owner == crate::headless::OWNER;
    // No-op once the warmup has run (the common case, since setup() starts it
    // at launch); blocks only if this spawn really did beat it - see
    // CONPTY_WARMUP above.
    #[cfg(target_os = "windows")]
    warmup_conpty();

    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;

    let shell_program = resolve_shell(shell.as_deref());
    // Only cmd.exe understands the `/k prompt ...` trick below - picked via
    // the resolved program's filename, not "are we on Windows", since a tab's
    // shell can be something else (PowerShell, pwsh, wsl).
    let shell_stem = std::path::Path::new(&shell_program)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    let mut cmd = match &run_as {
        Some(run_as) => crate::headless::confine::pty_command(run_as, &shell_program),
        None => CommandBuilder::new(&shell_program),
    };
    let cwd = cwd.filter(|d| !d.is_empty());
    let cwd_for_mcp = cwd.clone();
    // Tags everything started in this tab, and names its MCP token's owner.
    let id = uuid::Uuid::new_v4().to_string();
    // `wsl:<distro>` pins the distro a tab was opened from (a favorite saved
    // in a WSL session, "Apri in un altro terminale" from one) - plain `wsl`
    // keeps using the machine's default distro. A `\\wsl.localhost\<distro>`
    // cwd names its distro on its own and wins over both.
    let wsl_unc = if shell_stem == "wsl" { cwd.as_deref().and_then(split_wsl_unc) } else { None };
    let wsl_distro = match &wsl_unc {
        Some((distro, _)) => Some(distro.clone()),
        // A `wsl:<distro>` pick that fell back to another shell (WSL gone) takes no `-d`.
        None if shell_stem != "wsl" => None,
        None => shell
            .as_deref()
            .and_then(|id| id.strip_prefix("wsl:"))
            .filter(|d| !d.is_empty())
            .map(str::to_string),
    };
    if let Some(distro) = &wsl_distro {
        cmd.args(["-d", distro]);
    }
    if let Some((_, posix)) = &wsl_unc {
        cmd.args(["--cd", posix]);
    } else if let Some(dir) = cwd {
        // An empty cwd must never reach CommandBuilder: on Windows it becomes
        // an empty lpCurrentDirectory, which CreateProcessW treats as invalid
        // rather than "inherit" - the shell silently never starts. A plain
        // `C:\...` one is fine for wsl.exe too: it maps it to `/mnt/c/...`.
        cmd.cwd(dir);
    }
    // How CLIs decide whether to emit color: with none of these, Rust TUIs
    // like Codex (and plenty of Node/Python tools) fall back to plain
    // monochrome output. Windows Terminal is recognized via WT_SESSION;
    // Flowcode advertises itself the way VS Code's terminal does.
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Flowcode");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    // A headless host has no window following `cd`: bash reports its folder itself (see `CwdScanner`).
    if headless && shell_stem == "bash" {
        let ours = crate::headless::screen::CWD_PROMPT_COMMAND;
        let value = match cmd.get_env("PROMPT_COMMAND").and_then(|v| v.to_str()).filter(|v| !v.trim().is_empty()) {
            Some(theirs) => format!("{ours}\n{theirs}"),
            None => ours.to_string(),
        };
        cmd.env("PROMPT_COMMAND", value);
    }
    // Flowcode started from inside a Claude Code session (or from a shell
    // that inherited one) carries its markers, and a Claude started in our
    // tabs would then take itself for that session's child: it skips its
    // `sessions/<pid>.json` registry, so the tab never learns it is working
    // (see agents/claude.rs). Every tab starts as a top-level terminal.
    for (key, _) in std::env::vars_os() {
        let Some(key) = key.to_str() else { continue };
        if CLAUDE_SESSION_VARS.contains(&key) || CLAUDE_SESSION_PREFIXES.iter().any(|p| key.starts_with(p)) {
            cmd.env_remove(key);
        }
    }
    // Account profile: point the agent CLIs at the profile's own folders. Not
    // for WSL - these are Windows paths, meaningless inside the distro.
    let mut mcp = None;
    // Names WSLENV must carry into the distro, besides the tab's id.
    let mut wsl_names: Vec<String> = Vec::new();
    if wsl_distro.is_none() && shell_stem != "wsl" {
        for (k, v) in crate::profiles::env_for(&app, profile.as_deref()) {
            cmd.env(k, v);
        }
        let mut base_path = None;
        if let Some(path) = crate::provider_launcher::install(&app, profile.as_deref())? {
            cmd.env("PATH", &path);
            base_path = Some(path);
        }
        // The shims above turn these into the agent CLIs' flags.
        mcp = tools.as_ref().and_then(|cfg| crate::terminal_mcp::TerminalMcp::new(&app, &id, cfg, cwd_for_mcp.as_deref()));
        for (k, v) in mcp.iter().flat_map(|m| m.env()) {
            cmd.env(k, v);
        }
        // Pages the tab's processes open go to Flowcode's browser settings: BROWSER and openers on PATH.
        if mcp.as_ref().is_some_and(|m| m.opens()) {
            for (k, v) in crate::browser_open::native_env(&app, base_path) {
                cmd.env(k, v);
            }
        }
    } else if let Some(cfg) = tools.as_ref() {
        let posix_cwd = match &wsl_unc {
            Some((_, posix)) => Some(posix.clone()),
            None => cwd_for_mcp.as_deref().and_then(crate::chat::to_wsl_path),
        };
        mcp = crate::terminal_mcp::TerminalMcp::new_wsl(&app, &id, cfg, posix_cwd.as_deref(), wsl_distro.as_deref());
        for (k, v) in mcp.iter().flat_map(|m| m.env()) {
            cmd.env(k, v);
            wsl_names.push(k.clone());
        }
        // bash then reads Flowcode's startup file, which puts the agent shims first on PATH.
        if cfg.shell_integration && mcp.is_some() {
            if let Some((shell_sh, shim_dir)) = crate::terminal_mcp::wsl_shell(&app) {
                cmd.env("FLOWCODE_SHIM_DIR", shim_dir);
                wsl_names.push("FLOWCODE_SHIM_DIR".to_string());
                // The file lives on /mnt/c: when the distro can't read it, the
                // tab must still get its login shell rather than die.
                cmd.args(["-e", "/bin/sh", "-c", WSL_SHELL_START, "sh", &shell_sh]);
            }
        }
    }
    // A hidden background probe must never open a page: BROWSER names a no-op opener (what the `webbrowser`
    // crate, `open`, xdg-utils... read first). Windows' ShellExecute ignores it, but cmd/PowerShell children
    // that honour it get a command that does nothing.
    if no_browser == Some(true) {
        let in_wsl = wsl_distro.is_some() || shell_stem == "wsl";
        cmd.env("BROWSER", no_browser_opener(in_wsl));
        if in_wsl {
            wsl_names.push("BROWSER".to_string());
        }
    }
    // Tags everything started in this tab with the tab's session id, WSL
    // included (WSLENV carries it across into the distro) - the only way to
    // tell which tab an agent running *inside* WSL belongs to, since Linux
    // processes don't show up in the Windows process tree (see agents.rs).
    cmd.env(PTY_ID_ENV, &id);
    wsl_names.insert(0, PTY_ID_ENV.to_string());
    let mut wslenv = std::env::var("WSLENV").unwrap_or_default();
    let mut changed = false;
    for name in wsl_names {
        if !wslenv.split(':').any(|v| v.split('/').next() == Some(name.as_str())) {
            if !wslenv.is_empty() {
                wslenv.push(':');
            }
            wslenv.push_str(&format!("{name}/u"));
            changed = true;
        }
    }
    if changed {
        cmd.env("WSLENV", wslenv);
    }
    match shell_stem.as_str() {
        // cmd.exe never retitles on its own - not even after a `cd` typed by
        // hand - so the frontend's "follow the real cwd" logic would have
        // nothing to listen to. `$E` is ESC and `$P` expands to the *current*
        // cwd each time the prompt is drawn, so every prompt emits an OSC 0
        // title with the live cwd on top of the normal "$P$G" prompt text.
        // Set via `/k` at spawn (not typed into the running shell) so there's
        // no echo to erase afterwards.
        "cmd" => {
            cmd.args(["/k", "prompt", "$E]0;$P$E\\$P$G"]);
        }
        // Same problem as cmd.exe, in PowerShell's dialect (both editions).
        // `-NoExit -Command` runs after the user's profile, so this wraps
        // whatever `prompt` the profile defined (oh-my-posh included) rather
        // than replacing it - only the OSC 0 title is prefixed. Written with
        // single quotes and `[char]` escapes so it survives CreateProcess as
        // one argument without quote juggling.
        //
        // It also keeps the commands the app types on its own (an explorer
        // `cd`, a CLI launched from a shortcut - sent with a leading space,
        // see Terminal.tsx) out of PSReadLine's history, the way bash's
        // `ignorespace` does: a line starting with a space is skipped, any
        // other goes through the handler that was there before (the
        // profile's, or PSReadLine's own sensitive-data filter).
        "powershell" | "pwsh" => {
            cmd.args([
                "-NoExit",
                "-Command",
                // Global name shared with the explorer's `cd` for a nested
                // PowerShell (src/terminal/shellDialect.ts), which installs
                // this same wrapper only when it isn't there yet.
                concat!(
                    "$global:__flowcodePrompt = $function:prompt; function global:prompt { ([char]27 + ']0;' + (Get-Location).Path + [char]7) + ((& $global:__flowcodePrompt) -join '') }; ",
                    "try { $global:__flowcodeHistory = (Get-PSReadLineOption).AddToHistoryHandler; ",
                    "Set-PSReadLineOption -AddToHistoryHandler { param($line) ",
                    "if ($line.StartsWith([string][char]32)) { return $false }; ",
                    "$h = $global:__flowcodeHistory; if ($h -is [scriptblock]) { return & $h $line }; ",
                    "if ($h) { return $h.Invoke($line) }; return $true } } catch { }",
                ),
            ]);
        }
        _ => {}
    }

    let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    if let Some(pid) = child.process_id() { crate::process_job::assign(pid); }
    let job = child.process_id().and_then(crate::process_job::TreeJob::new);
    drop(pair.slave);

    // The shell is already running: a failure past this point must not leave
    // it orphaned with nothing holding its handle.
    let mut reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(e) => {
            let _ = child.kill();
            // Reap it too, or it lingers as a zombie on Unix.
            let _ = child.wait();
            return Err(e.to_string());
        }
    };
    let writer = match pair.master.take_writer() {
        Ok(writer) => writer,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e.to_string());
        }
    };

    let screen = headless.then(|| Arc::new(Mutex::new(crate::headless::screen::Screen::new(cols, rows))));
    let sink = Arc::new(Mutex::new(Sink {
        channel: on_event,
        discard: headless,
        buffered: VecDeque::new(),
        buffered_bytes: 0,
        recent: VecDeque::new(),
        recent_bytes: 0,
        seq: 0,
        remote: Vec::new(),
    }));
    let master = Arc::new(Mutex::new(pair.master));
    let (ops, ops_rx) = std::sync::mpsc::channel();
    let queued = Arc::new(AtomicUsize::new(0));
    lock(&state.0).insert(
        id.clone(),
        PtySession {
            master: Arc::clone(&master),
            ops,
            queued: Arc::clone(&queued),
            killer: child.clone_killer(),
            pid: child.process_id(),
            sink: Arc::clone(&sink),
            owner: Some(owner.clone()),
            detached_at: None,
            screen: screen.clone(),
            profile: profile.clone(),
            cols,
            rows,
            wsl: (shell_stem == "wsl").then(|| WslTag { distro: wsl_distro.clone(), tag: id.clone() }),
            job,
            mcp,
            hibernation: Default::default(),
            last_submit: None,
        },
    );

    // A window can disappear during warmup or spawn, before its Destroyed
    // handler has any session to remove. Insert first, then check Tauri's
    // window map, as chat_start does: either this check or kill_owned_by
    // catches a closed owner. No I/O threads have started yet on this path.
    // The headless host has no windows at all: its owner is not one.
    if !headless && !crate::webview_health::window_open_or_reviving(&app, &owner) {
        let orphan = lock(&state.0).remove(&id);
        let _ = child.kill();
        drop(reader);
        drop(writer);
        drop(orphan);
        drop(master);
        let _ = child.wait();
        return Err("window_closed".into());
    }
    spawn_writer(writer, master, ops_rx, queued);

    // ConPTY keeps the output open for as long as we hold the console, even
    // with the shell gone: the reader below would never hear of the end. So
    // wait for the shell itself and let the console go; what it printed last
    // still reaches the reader. On Unix the output ends with the shell.
    let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    #[cfg(windows)]
    {
        let (app, id, asked) = (app.clone(), id.clone(), Arc::clone(&asked));
        std::thread::spawn(move || {
            let _ = child.wait();
            let gone = lock(&app.state::<PtyState>().0).remove(&id);
            if let Some(session) = &gone {
                asked.store(exit_asked(session.last_submit, Instant::now()), Ordering::Release);
            }
            drop(gone);
        });
    }

    let session_id = id.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut pending: Vec<u8> = Vec::new();
        let (output_tx, output_rx) = std::sync::mpsc::sync_channel(16);
        let output_sink = Arc::clone(&sink);
        let (cwd_app, cwd_id) = (app.clone(), session_id.clone());
        let mut scanner = crate::headless::screen::CwdScanner::default();
        // The last folder the tab list was told about: checking one reads the filesystem.
        let mut seen_cwd: Option<String> = None;
        let output = std::thread::spawn(move || batch_output(output_rx, |data| {
            let cwd = screen.as_ref().and_then(|_| scanner.feed(&data));
            {
                let mut sink = lock(&output_sink);
                sink.seq += 1;
                let seq = sink.seq;
                if let Some(screen) = &screen {
                    lock(screen).feed(&data, seq);
                }
                sink.push(PtyEvent::Output { data, seq });
            }
            // With no lock held: a new folder republishes the tabs.
            if let Some(cwd) = cwd.filter(|c| seen_cwd.as_ref() != Some(c)) {
                if crate::headless::cwd_changed(&cwd_app, &cwd_id, cwd.clone()) {
                    seen_cwd = Some(cwd);
                }
            }
        }));
        let emit = |data: String| { let _ = output_tx.send(data); };
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if pending.is_empty() {
                        // Common case: nothing held back, so decode straight
                        // from the read buffer and keep only the tail.
                        let emit_len = emittable_len(&buf[..n]);
                        if emit_len > 0 {
                            emit(String::from_utf8_lossy(&buf[..emit_len]).into_owned());
                        }
                        pending.extend_from_slice(&buf[emit_len..n]);
                    } else {
                        pending.extend_from_slice(&buf[..n]);
                        let emit_len = emittable_len(&pending);
                        if emit_len > 0 {
                            let data = String::from_utf8_lossy(&pending[..emit_len]).into_owned();
                            pending.drain(..emit_len);
                            emit(data);
                        }
                    }
                }
            }
        }
        if !pending.is_empty() {
            emit(String::from_utf8_lossy(&pending).into_owned());
        }
        drop(output_tx);
        let _ = output.join();
        // Still in the map: ended by itself, not by its tab closing.
        if let Some(session) = lock(&app.state::<PtyState>().0).get(&session_id) {
            asked.store(exit_asked(session.last_submit, Instant::now()), Ordering::Release);
        }
        lock(&sink).push(PtyEvent::Exit { asked: asked.load(Ordering::Acquire) });
        // The session is over either way (shell exited, or the tab killed it):
        // drop it from the map so its handles are released now rather than
        // whenever the tab happens to close, and reap the child so it doesn't
        // linger as a zombie on Unix.
        // Taken out under the global lock but dropped after it is released:
        // dropping the session closes the pseudo console, which can be slow.
        let gone = lock(&app.state::<PtyState>().0).remove(&session_id);
        drop(gone);
        #[cfg(unix)]
        let _ = child.wait();
        // No window will see the exit and drop the tab: the headless host's own list must.
        if headless {
            crate::headless::pty_exited(&app, &session_id);
        }
    });

    Ok(id)
}

// Plain commands: both only enqueue (see `PtyState::write`), which is cheap
// enough for the event-loop thread.
#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: String, data: String) -> Result<(), String> {
    state.write(&id, &data)
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    state.resize(&id, cols, rows)
}

#[tauri::command]
pub async fn pty_kill(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking(move || {
        app.state::<PtyState>().kill(&id);
        Ok(())
    })
    .await
}

/// One thread per session performs its writes and resizes in order. A write
/// can block while the program isn't reading its input, a ConPTY resize can
/// stall; either only delays this session's own queue. Ends when the session
/// is dropped (the queue's sender with it).
fn spawn_writer(
    mut writer: Box<dyn Write + Send>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    ops: std::sync::mpsc::Receiver<PtyOp>,
    queued: Arc<AtomicUsize>,
) {
    std::thread::spawn(move || {
        for op in ops {
            match op {
                PtyOp::Write(data) => {
                    let _ = writer.write_all(data.as_bytes()).and_then(|()| writer.flush());
                    queued.fetch_sub(data.len(), Ordering::Relaxed);
                }
                PtyOp::Resize(cols, rows) => {
                    let _ = lock(&master).resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
                }
            }
        }
    });
}

/// Kills (with their process trees) and drops sessions already taken out of
/// the map, off the calling thread: the kill and the pseudo console's
/// teardown can both be slow.
fn reap(sessions: Vec<PtySession>) {
    if sessions.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        for mut session in sessions {
            // The whole tree, not just the shell: what it started (a dev
            // server, a hidden `codex` probe) would otherwise outlive the
            // tab, held in Flowcode's job until the app quits. The shell is
            // still alive here, so its pid can't have been reused.
            // WSL first: the Linux processes aren't in the Windows tree.
            if let Some(w) = &session.wsl {
                crate::system::kill_wsl_tagged(w.distro.as_deref(), PTY_ID_ENV, &w.tag);
            }
            if let Some(pid) = session.pid { crate::chat::kill_tree(pid); }
            let _ = session.killer.kill();
            // Dropping closes the pseudo console, which can take a while.
            drop(session);
        }
    });
}

/// Removes the sessions that stayed detached past `DETACHED_GRACE` - their
/// tab never got attached to a window (the move failed midway).
fn take_stale(sessions: &mut HashMap<String, PtySession>) -> Vec<PtySession> {
    let ids: Vec<String> = sessions
        .iter()
        .filter(|(_, s)| s.detached_at.is_some_and(|at| at.elapsed() > DETACHED_GRACE))
        .map(|(id, _)| id.clone())
        .collect();
    ids.iter().filter_map(|id| sessions.remove(id)).collect()
}

/// First half of moving a tab to another window: the session stops sending
/// to its current terminal and holds its output until `pty_attach`. The
/// program itself never notices. Returns the `seq` of the last output already
/// sent - the old terminal waits until it has processed that one before
/// snapshotting its screen, so nothing sent before the detach is lost.
#[tauri::command]
pub async fn pty_detach(app: AppHandle, id: String) -> Result<u64, String> {
    crate::blocking(move || detach_blocking(&app.state::<PtyState>(), id)).await
}

fn detach_blocking(state: &PtyState, id: String) -> Result<u64, String> {
    let mut sessions = lock(&state.0);
    let session = sessions.get_mut(&id).ok_or("unknown pty session")?;
    session.owner = None;
    session.detached_at = Some(Instant::now());
    let seq = {
        let mut sink = lock(&session.sink);
        sink.channel = None;
        sink.seq
    };
    let stale = take_stale(&mut sessions);
    drop(sessions);
    reap(stale);
    Ok(seq)
}

/// Second half of the move: the session's new terminal (in `window`) takes
/// over its output, starting with whatever was held since `pty_detach`.
/// `after_seq`: a rebuilt page's terminal, restored from a snapshot ending at
/// that output (see `replay_after`).
#[tauri::command]
pub async fn pty_attach(window: tauri::Window, id: String, on_event: Channel<PtyEvent>, after_seq: Option<u64>) -> Result<(), String> {
    crate::blocking(move || {
        let state = window.state::<PtyState>();
        attach_blocking(&window, &state, id, on_event, after_seq)
    })
    .await
}

fn attach_blocking(window: &tauri::Window, state: &PtyState, id: String, on_event: Channel<PtyEvent>, after_seq: Option<u64>) -> Result<(), String> {
    // Only the sink's Arc is taken under the global sessions lock: draining
    // and sending up to MBs of buffered output must not block every other
    // session. The sink lock alone keeps drain + channel swap atomic against
    // the reader thread, so no event is lost or duplicated.
    let sink = {
        let mut sessions = lock(&state.0);
        let session = sessions.get_mut(&id).ok_or("unknown pty session")?;
        session.owner = Some(window.label().to_string());
        session.detached_at = None;
        Arc::clone(&session.sink)
    };
    let mut sink = lock(&sink);
    let held = std::mem::take(&mut sink.buffered);
    let events = match after_seq {
        Some(after) => replay_after(&sink.recent, held, after),
        None => held.into_iter().collect(),
    };
    for event in events {
        let _ = on_event.send(event);
    }
    sink.buffered_bytes = 0;
    sink.channel = Some(on_event);
    Ok(())
}

impl PtyState {
    /// Ends a session. Removed from the map right away; the reader thread
    /// notices EOF once the process is gone and does the rest of the cleanup
    /// (see `spawn`).
    pub(crate) fn kill(&self, id: &str) {
        let session = lock(&self.0).remove(id);
        if let Some(session) = session {
            reap(vec![session]);
        }
    }

    /// The sessions of the window `label`.
    pub(crate) fn owned_by(&self, label: &str) -> Vec<String> {
        lock(&self.0).iter().filter(|(_, s)| s.owner.as_deref() == Some(label)).map(|(id, _)| id.clone()).collect()
    }

    /// The page of window `label` is gone but a new one is coming: its
    /// sessions hold their output, as in a move, until it attaches. They keep
    /// their owner, so they are never taken for abandoned.
    pub(crate) fn hold_owned_by(&self, label: &str) {
        // The sinks are locked outside the map lock, as in `attach_blocking`.
        let sinks: Vec<Arc<Mutex<Sink>>> =
            lock(&self.0).values().filter(|s| s.owner.as_deref() == Some(label)).map(|s| Arc::clone(&s.sink)).collect();
        for sink in sinks {
            lock(&sink).channel = None;
        }
    }

    /// Ends those of `ids` that the window `label` owns.
    pub(crate) fn kill_owned(&self, label: &str, ids: &[String]) {
        let doomed: Vec<PtySession> = {
            let mut sessions = lock(&self.0);
            ids.iter()
                .filter_map(|id| {
                    if sessions.get(id).is_some_and(|s| s.owner.as_deref() == Some(label)) {
                        sessions.remove(id)
                    } else {
                        None
                    }
                })
                .collect()
        };
        reap(doomed);
    }

    /// Kills every session shown in the window `label` - called when that
    /// window is destroyed, since its terminals (and the tabs to reach them)
    /// are gone with it. Sessions in transit belong to no window and are left
    /// alone - except those abandoned for good (see `take_stale`), reaped
    /// here too. The kills happen off this thread, after the lock is released.
    pub fn kill_owned_by(&self, label: &str) {
        let doomed = {
            let mut sessions = lock(&self.0);
            let ids: Vec<String> = sessions
                .iter()
                .filter(|(_, s)| s.owner.as_deref() == Some(label))
                .map(|(id, _)| id.clone())
                .collect();
            let mut doomed: Vec<PtySession> = ids.iter().filter_map(|id| sessions.remove(id)).collect();
            doomed.extend(take_stale(&mut sessions));
            doomed
        };
        reap(doomed);
    }
}

fn process_stem(process: &sysinfo::Process) -> String {
    let raw = process.name().to_string_lossy().to_lowercase();
    let raw = raw.trim_start_matches('-'); // login shells: "-zsh"
    std::path::Path::new(raw)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| raw.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn no_browser_opener_is_a_noop_per_platform() {
        assert_eq!(super::no_browser_opener(true), "true");
        assert_eq!(super::no_browser_opener(false), if cfg!(windows) { "cmd /c exit 0" } else { "true" });
    }

    use super::*;

    #[test]
    fn batching_preserves_order_utf8_and_flushes_before_disconnect() {
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send("first ".to_string()).unwrap();
        tx.send("日本語 ".to_string()).unwrap();
        tx.send("last".to_string()).unwrap();
        drop(tx);
        let mut events = Vec::new();
        batch_output(rx, |batch| events.push(batch));
        assert_eq!(events, ["first 日本語 last"]);
    }

    #[test]
    fn batching_caps_continuous_output() {
        let (tx, rx) = std::sync::mpsc::channel();
        for _ in 0..10 { tx.send("x".repeat(8192)).unwrap(); }
        drop(tx);
        let mut events = Vec::new();
        batch_output(rx, |batch| events.push(batch));
        assert!(events.iter().all(|event| event.len() <= OUTPUT_BATCH_BYTES));
        assert_eq!(events.concat().len(), 81920);
    }

    #[test]
    fn input_queue_caps_the_sum_and_rejects_oversized_pastes() {
        let (ops, received) = std::sync::mpsc::channel();
        let queued = AtomicUsize::new(0);
        assert_eq!(queue_write(&ops, &queued, &"x".repeat(MAX_QUEUED_WRITE + 1)), Err("pty busy".into()));
        assert_eq!(queued.load(Ordering::Relaxed), 0);
        assert!(received.try_recv().is_err());

        queued.store(MAX_QUEUED_WRITE - 1, Ordering::Relaxed);
        assert_eq!(queue_write(&ops, &queued, "xx"), Err("pty busy".into()));
        assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_WRITE - 1);
        queue_write(&ops, &queued, "x").unwrap();
        assert_eq!(queued.load(Ordering::Relaxed), MAX_QUEUED_WRITE);
        assert!(matches!(received.try_recv(), Ok(PtyOp::Write(data)) if data == "x"));

        queued.store(usize::MAX, Ordering::Relaxed);
        assert_eq!(queue_write(&ops, &queued, "x"), Err("pty busy".into()));
        assert_eq!(queued.load(Ordering::Relaxed), usize::MAX);
    }

    #[test]
    fn input_queue_rolls_back_reservation_when_writer_is_gone() {
        let (ops, received) = std::sync::mpsc::channel();
        drop(received);
        let queued = AtomicUsize::new(7);
        assert_eq!(queue_write(&ops, &queued, "hello"), Err("pty session ended".into()));
        assert_eq!(queued.load(Ordering::Relaxed), 7);
    }

    fn bare_sink() -> Sink {
        Sink { channel: None, buffered: VecDeque::new(), buffered_bytes: 0, recent: VecDeque::new(), recent_bytes: 0, seq: 0, remote: Vec::new(), discard: false }
    }

    fn out(seq: u64) -> PtyEvent {
        PtyEvent::Output { data: seq.to_string(), seq }
    }

    /// Output as its `seq`, the exit as 0.
    fn seqs(events: &[PtyEvent]) -> Vec<u64> {
        events.iter().map(|e| if let PtyEvent::Output { seq, .. } = e { *seq } else { 0 }).collect()
    }

    #[test]
    fn recent_output_is_capped_but_never_emptied() {
        let mut sink = bare_sink();
        let chunk = "x".repeat(MAX_RECENT_BYTES / 2);
        for seq in 1..=3 {
            sink.push(PtyEvent::Output { data: chunk.clone(), seq });
        }
        assert_eq!(sink.recent.iter().map(|r| r.0).collect::<Vec<_>>(), vec![2, 3]);
        sink.push(PtyEvent::Output { data: "y".repeat(MAX_RECENT_BYTES + 1), seq: 4 });
        assert_eq!(sink.recent.iter().map(|r| r.0).collect::<Vec<_>>(), vec![4]);
        assert_eq!(sink.recent_bytes, MAX_RECENT_BYTES + 1);
        let mut headless = bare_sink();
        headless.discard = true;
        headless.push(out(1));
        assert!(headless.recent.is_empty());
    }

    #[test]
    fn a_replay_sends_nothing_twice_and_keeps_the_order() {
        let mut sink = bare_sink();
        // 1..=3 went to the page that died, the rest was held.
        let recent_only: VecDeque<(u64, String)> = (1..=3).map(|seq| (seq, seq.to_string())).collect();
        sink.recent = recent_only;
        sink.push(out(4));
        sink.push(PtyEvent::Exit { asked: true });
        assert_eq!(seqs(&replay_after(&sink.recent, sink.buffered.clone(), 1)), vec![2, 3, 4, 0]);
        // A snapshot newer than the hold: held output it has is left out.
        assert_eq!(seqs(&replay_after(&sink.recent, sink.buffered.clone(), 4)), vec![0]);
        assert_eq!(seqs(&replay_after(&sink.recent, VecDeque::new(), 0)), vec![1, 2, 3, 4]);
    }

    #[derive(Debug)]
    struct NoKiller;

    impl ChildKiller for NoKiller {
        fn kill(&mut self) -> std::io::Result<()> {
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(NoKiller)
        }
    }

    #[test]
    fn holding_a_window_keeps_it_as_owner() {
        let size = portable_pty::PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 };
        let pair = portable_pty::native_pty_system().openpty(size).unwrap();
        let sink = Arc::new(Mutex::new(bare_sink()));
        lock(&sink).channel = Some(Channel::new(|_| Ok(())));
        let (ops, _ops_rx) = std::sync::mpsc::channel();
        let state = PtyState::default();
        lock(&state.0).insert(
            "a".into(),
            PtySession {
                master: Arc::new(Mutex::new(pair.master)),
                ops,
                queued: Default::default(),
                killer: Box::new(NoKiller),
                pid: None,
                sink: Arc::clone(&sink),
                owner: Some("main".into()),
                detached_at: None,
                profile: None,
                cols: 120,
                rows: 30,
                wsl: None,
                job: None,
                mcp: None,
                screen: None,
                hibernation: Default::default(),
                last_submit: None,
            },
        );
        state.hold_owned_by("main");
        assert!(lock(&sink).channel.is_none());
        assert_eq!(state.owned_by("main"), vec!["a".to_string()]);
        assert!(lock(&state.0)["a"].detached_at.is_none());
        lock(&sink).push(out(1));
        assert_eq!(seqs(&Vec::from_iter(lock(&sink).buffered.clone())), vec![1]);
    }

    #[test]
    fn a_remote_subscriber_that_stops_reading_is_flagged_not_buffered() {
        let mut sink = bare_sink();
        let (tx, rx) = mpsc::channel(REMOTE_QUEUE);
        let lag = Arc::new(RemoteLag::default());
        sink.remote.push(RemoteSub { tx, lag: Arc::clone(&lag) });
        let mut feed = RemoteFeed { rx, lag };
        for seq in 1..=REMOTE_QUEUE as u64 {
            sink.push(PtyEvent::Output { data: "x".into(), seq });
        }
        assert!(!feed.is_lagged());
        sink.push(PtyEvent::Output { data: "y".into(), seq: 1000 });
        sink.push(PtyEvent::Output { data: "z".into(), seq: 1001 });
        assert!(feed.is_lagged());
        assert_eq!(feed.dropped_seq(), 1001);
        // Only the queued part is there; the subscriber stays attached.
        let mut queued = 0;
        while feed.rx.try_recv().is_ok() {
            queued += 1;
        }
        assert_eq!(queued, REMOTE_QUEUE);
        assert_eq!(sink.remote.len(), 1);
        feed.clear_lag();
        assert!(!feed.is_lagged());
        // A closed receiver is dropped on the next push.
        drop(feed);
        sink.push(PtyEvent::Output { data: "w".into(), seq: 1002 });
        assert!(sink.remote.is_empty());
    }

    #[test]
    fn app_events_reach_remote_subscribers_without_flagging_lag() {
        let mut sink = bare_sink();
        let (tx, rx) = mpsc::channel(2);
        let lag = Arc::new(RemoteLag::default());
        sink.remote.push(RemoteSub { tx, lag: Arc::clone(&lag) });
        let mut feed = RemoteFeed { rx, lag };
        let ext = |method: &str| PtyEvent::Ext { method: method.into(), params: serde_json::json!({ "n": 1 }) };
        sink.push(ext("_flowcode/delegate"));
        // Not about the agent's tools: phones don't get it.
        sink.push(ext("_flowcode/something_else"));
        assert!(matches!(feed.rx.try_recv(), Ok(RemoteOut::Ext { method, params }) if method == "_flowcode/delegate" && params["n"] == 1));
        assert!(feed.rx.try_recv().is_err());
        // A full queue drops the event: no lag flag, subscriber stays.
        sink.push(PtyEvent::Output { data: "a".into(), seq: 1 });
        sink.push(PtyEvent::Output { data: "b".into(), seq: 2 });
        sink.push(ext("_flowcode/call"));
        assert!(!feed.is_lagged());
        assert_eq!(sink.remote.len(), 1);
        assert!(matches!(feed.rx.try_recv(), Ok(RemoteOut::Output { seq: 1, .. })));
    }

    #[test]
    fn holds_back_only_truncated_utf8_tail() {
        let euro = "€".as_bytes(); // 3 bytes
        assert_eq!(emittable_len(b"abc"), 3);
        assert_eq!(emittable_len(euro), 3);
        assert_eq!(emittable_len(&[b'a', euro[0]]), 1);
        assert_eq!(emittable_len(&[b'a', euro[0], euro[1]]), 1);
        // A stray continuation byte / invalid lead is flushed, not held.
        assert_eq!(emittable_len(&[b'a', 0x80, 0x80, 0x80]), 4);
        assert_eq!(emittable_len(&[]), 0);
    }

    #[test]
    fn splits_wsl_unc_paths() {
        assert_eq!(
            split_wsl_unc(r"\\wsl.localhost\Ubuntu\home\me\"),
            Some(("Ubuntu".into(), "/home/me".into()))
        );
        assert_eq!(split_wsl_unc(r"\\WSL$\Debian"), Some(("Debian".into(), "/".into())));
        assert_eq!(split_wsl_unc(r"C:\Users\me"), None);
        assert_eq!(split_wsl_unc(r"\\server\share"), None);
    }

    /// Real processes through a real ConPTY - slow (several seconds) and
    /// Windows-only, hence ignored by default:
    /// `cargo test --lib foreground_follows -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn foreground_follows_nested_shells_and_programs() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::{Read, Write};
        use std::time::Duration;

        let pair = native_pty_system()
            .openpty(PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let child = pair.slave.spawn_command(CommandBuilder::new("cmd.exe")).unwrap();
        let root = sysinfo::Pid::from_u32(child.process_id().unwrap());
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
        });
        // ConPTY opens with a cursor-position query that blocks until answered.
        writer.write_all(b"\x1b[1;1R").unwrap();
        let kind = || crate::system::with_processes(|sys| super::foreground_by_tree(sys, root)).unwrap().kind;
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(kind(), "cmd");
        writer.write_all(b"powershell -NoLogo\r").unwrap();
        std::thread::sleep(Duration::from_secs(4));
        assert_eq!(kind(), "powershell");
        writer.write_all(b"ping -n 6 127.0.0.1\r").unwrap();
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(kind(), "program");
        std::thread::sleep(Duration::from_secs(5));
        assert_eq!(kind(), "powershell");
        writer.write_all(b"exit\r").unwrap();
        std::thread::sleep(Duration::from_secs(2));
        assert_eq!(kind(), "cmd");
        // A WSL session: the Linux side isn't visible from here, the
        // wsl.exe client (and the distro on its command line) is.
        if std::process::Command::new("wsl.exe").args(["-l", "-q"]).output().is_ok_and(|o| o.status.success()) {
            writer.write_all(b"wsl.exe -d Ubuntu\r").unwrap();
            std::thread::sleep(Duration::from_secs(5));
            let fg = crate::system::with_processes(|sys| super::foreground_by_tree(sys, root)).unwrap();
            assert_eq!((fg.kind, fg.wsl_distro.as_deref()), ("wsl", Some("Ubuntu")));
            writer.write_all(b"exit\n").unwrap();
            std::thread::sleep(Duration::from_secs(2));
            assert_eq!(kind(), "cmd");
        }
        writer.write_all(b"exit\r").unwrap();
    }
    /// Same idea on Unix, through the pty's foreground process group (the
    /// path `pty_foreground` takes there):
    /// `cargo test --lib foreground_follows -- --ignored --nocapture`
    #[cfg(unix)]
    #[test]
    #[ignore]
    fn foreground_follows_nested_shells_and_programs_unix() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        use std::io::{Read, Write};
        use std::time::Duration;

        let pair = native_pty_system()
            .openpty(PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = CommandBuilder::new("bash");
        cmd.args(["--norc", "--noprofile", "-i"]);
        let child = pair.slave.spawn_command(cmd).unwrap();
        let root = child.process_id().unwrap();
        let master = pair.master;
        let mut reader = master.try_clone_reader().unwrap();
        let mut writer = master.take_writer().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
        });
        let kind = || {
            let leader = master.process_group_leader().map(|pid| pid as u32);
            let fg = super::foreground(leader, root).unwrap();
            (fg.kind, fg.program)
        };
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(kind().0, "posix");
        writer.write_all(b"sh\n").unwrap();
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(kind(), ("posix", "sh".to_string()));
        writer.write_all(b"sleep 3\n").unwrap();
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(kind(), ("program", "sleep".to_string()));
        std::thread::sleep(Duration::from_secs(3));
        assert_eq!(kind(), ("posix", "sh".to_string()));
        writer.write_all(b"exit\n").unwrap();
        std::thread::sleep(Duration::from_secs(1));
        assert_eq!(kind(), ("posix", "bash".to_string()));
        writer.write_all(b"exit\n").unwrap();
    }

    #[test]
    fn only_an_exit_right_after_an_enter_was_asked_for() {
        assert!(submits("exit\r") && submits("\u{4}") && submits("a\nb"));
        assert!(!submits("exit") && !submits("\u{1b}[1;1R"));
        let now = Instant::now();
        assert!(exit_asked(Some(now), now + Duration::from_secs(1)));
        assert!(!exit_asked(Some(now), now + ASKED_EXIT_WINDOW + Duration::from_secs(1)));
        assert!(!exit_asked(None, now));
    }

    /// ConPTY keeps the output open after the shell is gone: closing the
    /// console is what ends it, and must not lose what was printed last.
    #[test]
    fn the_output_ends_with_the_shell() {
        use portable_pty::{native_pty_system, CommandBuilder, PtySize};
        let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 120, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut child = pair.slave.spawn_command(CommandBuilder::new(if cfg!(windows) { "cmd.exe" } else { "sh" })).unwrap();
        drop(pair.slave);
        let mut killer = child.clone_killer();
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let master = pair.master;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut out = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                out.extend_from_slice(&buf[..n]);
            }
            let _ = tx.send(String::from_utf8_lossy(&out).into_owned());
        });
        // ConPTY opens with a cursor-position query that blocks until answered.
        if cfg!(windows) {
            writer.write_all(b"\x1b[1;1R").unwrap();
        }
        std::thread::sleep(Duration::from_secs(1));
        assert!(rx.try_recv().is_err());
        let line: &[u8] = if cfg!(windows) { b"set /a 41000+234 & exit\r" } else { b"echo $((41000+234)); exit\r" };
        writer.write_all(line).unwrap();
        std::thread::spawn(move || {
            let _ = child.wait();
            drop(master);
        });
        let out = rx.recv_timeout(Duration::from_secs(8));
        let _ = killer.kill();
        assert!(out.expect("no end of output after the shell ended").contains("41234"));
    }
}
