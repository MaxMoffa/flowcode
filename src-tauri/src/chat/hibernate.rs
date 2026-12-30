//! Hibernation of idle chats: after `HIBERNATE_AFTER_MS` with no chat event the agent's process tree is
//! killed (a chat keeps an agent plus its MCP servers alive, ~300-500 MB), and the chat wakes - the same
//! `Chat`, id, log, feed, MCP token and peer routing - when anything needs the agent again.
//!
//! The pieces: `eligibility` / `classify_tree` (pure rules), `Lifecycle` (the awake / hibernated / waking
//! state machine every entry point goes through, `ChatState::prompt_with` first of all), `Chat::try_hibernate`
//! and `Chat::wake` (the actions), `start_sweeper` (the periodic check).

use super::*;

/// Switch for the whole feature.
pub(super) const HIBERNATE_ENABLED: bool = true;
/// Default idle time before a chat may be put to sleep (Settings can change it, see `after_minutes`).
pub(super) const HIBERNATE_AFTER_MS: u64 = 30 * 60 * 1000;
/// Settings › Agents: minutes of idleness before a chat sleeps (0 = never). `u64::MAX` = not read from disk yet.
static AFTER_MINUTES: AtomicU64 = AtomicU64::new(u64::MAX);
/// Longest idle time accepted (a day).
const MAX_AFTER_MINUTES: u64 = 24 * 60;

fn after_minutes_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("chat-hibernation.json"))
}

/// The idle time chosen in Settings (minutes, 0 = never), read from disk the first time.
pub(super) fn after_minutes(app: &AppHandle) -> u64 {
    let current = AFTER_MINUTES.load(Ordering::Relaxed);
    if current != u64::MAX {
        return current;
    }
    let read = after_minutes_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("minutes").and_then(Value::as_u64))
        .map(|m| m.min(MAX_AFTER_MINUTES))
        .unwrap_or(HIBERNATE_AFTER_MS / 60_000);
    // A `set_after_minutes` that ran meanwhile wins over the file.
    let _ = AFTER_MINUTES.compare_exchange(u64::MAX, read, Ordering::Relaxed, Ordering::Relaxed);
    AFTER_MINUTES.load(Ordering::Relaxed)
}

/// Saves the idle time chosen in Settings; the sweeper uses it from its next pass.
pub(super) fn set_after_minutes(app: &AppHandle, minutes: u64) -> Result<(), String> {
    let minutes = minutes.min(MAX_AFTER_MINUTES);
    let path = after_minutes_file(app).ok_or_else(|| "config folder unavailable".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&path, json!({ "minutes": minutes }).to_string()).map_err(|e| e.to_string())?;
    AFTER_MINUTES.store(minutes, Ordering::Relaxed);
    Ok(())
}

/// How often the sweeper looks at the chats.
const SWEEP_EVERY: Duration = Duration::from_secs(60);
/// A chat kept awake by what its agent runs (not by recent activity) is looked at again after this.
const TREE_RETRY_MS: u64 = 5 * 60 * 1000;
/// Flowcode's own event: `{ state: "hibernated" | "waking" | "awake" }`.
pub(super) const HIBERNATION_EXT_METHOD: &str = "_flowcode/hibernation";
/// After a v1 `session/load` answered, the replayed history may still be on the pipe: wait for this much silence...
const REPLAY_QUIET_MS: u64 = 400;
/// ...but at most this long.
const REPLAY_QUIET_MAX: Duration = Duration::from_secs(3);

// ---------------------------------------------------------------------------------------------------------------
// Eligibility (pure)
// ---------------------------------------------------------------------------------------------------------------

/// What the agent's process tree holds besides the agent and its MCP servers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Tree {
    Clear,
    /// A process that is neither: something the agent started (a dev server...). Names it.
    Blocked(String),
    /// The tree could not be read: when unsure, the chat stays awake.
    Unknown,
}

/// Everything `eligibility` decides on, read at one moment.
#[derive(Clone, Debug)]
pub(super) struct Facts {
    pub now: u64,
    /// The later of the last chat event and the end of the handshake (ms).
    pub last_activity: u64,
    pub status: ChatStatus,
    pub autonomous: bool,
    pub is_child: bool,
    pub headless: bool,
    pub closed: bool,
    pub exited: bool,
    pub asleep: bool,
    pub has_session: bool,
    /// The agent announced it can load/resume a session.
    pub can_load: bool,
    /// The session has a conversation on disk to resume.
    pub prompted: bool,
    pub permissions: usize,
    /// Requests sent to the agent and not answered yet.
    pub pending_requests: usize,
    pub resume_scheduled: bool,
    /// Messages in the composer's queue (the frontend's hint).
    pub user_queued: usize,
    /// Messages of other agents waiting for this chat.
    pub peer_waiting: bool,
    /// Tasks this chat delegated that still run.
    pub delegations: usize,
    pub goal_live: bool,
    /// ACP v2: the agent says its work is running.
    pub v2_running: bool,
}

/// Why a chat stays awake.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Blocker {
    Disabled,
    Child,
    Headless,
    Gone,
    Asleep,
    NotIdle,
    Recent,
    NoSession,
    CannotResume,
    NoHistory,
    Permission,
    Pending,
    Resume,
    Queued,
    Delegations,
    Goal,
    Tree(Tree),
}

/// Whether a chat may be put to sleep now. The process tree - the costly part - is only read (`tree`) once
/// everything else says yes.
pub(super) fn eligibility(f: &Facts, after_ms: u64, tree: impl FnOnce() -> Tree) -> Result<(), Blocker> {
    if !HIBERNATE_ENABLED {
        return Err(Blocker::Disabled);
    }
    if f.is_child {
        return Err(Blocker::Child);
    }
    if f.headless {
        return Err(Blocker::Headless);
    }
    if f.closed || f.exited || f.status == ChatStatus::Exited {
        return Err(Blocker::Gone);
    }
    if f.asleep {
        return Err(Blocker::Asleep);
    }
    if f.status != ChatStatus::Idle || f.autonomous || f.v2_running {
        return Err(Blocker::NotIdle);
    }
    if f.now.saturating_sub(f.last_activity) < after_ms {
        return Err(Blocker::Recent);
    }
    if !f.has_session {
        return Err(Blocker::NoSession);
    }
    if !f.can_load {
        return Err(Blocker::CannotResume);
    }
    if !f.prompted {
        return Err(Blocker::NoHistory);
    }
    if f.permissions > 0 {
        return Err(Blocker::Permission);
    }
    if f.pending_requests > 0 {
        return Err(Blocker::Pending);
    }
    if f.resume_scheduled {
        return Err(Blocker::Resume);
    }
    if f.user_queued > 0 || f.peer_waiting {
        return Err(Blocker::Queued);
    }
    if f.delegations > 0 {
        return Err(Blocker::Delegations);
    }
    if f.goal_live {
        return Err(Blocker::Goal);
    }
    match tree() {
        Tree::Clear => Ok(()),
        other => Err(Blocker::Tree(other)),
    }
}

/// One process of a tree, names and command lines lowercased.
#[derive(Clone, Debug)]
pub(super) struct Proc {
    pub pid: u32,
    pub ppid: u32,
    /// The executable's file name without extension.
    pub name: String,
    pub args: Vec<String>,
}

impl Proc {
    /// The whole command line, lowercase (for the markers); `args` keep their case for exact matching.
    fn cmd(&self) -> String {
        self.args.join(" ").to_lowercase()
    }

    /// The first argument that isn't a flag, after the program: the script a `node` runs.
    fn script(&self) -> String {
        self.args.iter().skip(1).find(|a| !a.starts_with('-')).map_or_else(String::new, |a| a.to_lowercase())
    }
}

/// Markers of the processes Flowcode's own adapter launch is made of (the managed adapter folder, the pinned
/// packages the `npx` fallback fetches, what they bundle).
const ADAPTER_MARKERS: [&str; 4] = ["acp-adapters", "agentclientprotocol", "claude-agent-sdk", "codex-acp"];
/// What a launcher or console leaves around any process.
const HELPER_NAMES: [&str; 2] = ["conhost", "openconsole"];

/// The executables an agent's adapter runs as part of itself.
fn agent_programs(agent: &str) -> &'static [&'static str] {
    match agent {
        "claude" => &["claude"],
        "codex" => &["codex", "codex-acp", "codex-app-server"],
        "gemini" => &["gemini"],
        "opencode" => &["opencode"],
        "cline" => &["cline"],
        "vibe" => &["vibe", "vibe-acp"],
        _ => &[],
    }
}

/// What a `node` script path names when it is the agent's own CLI.
fn agent_script_marker(agent: &str) -> Option<&'static str> {
    match agent {
        "gemini" => Some("gemini-cli"),
        "opencode" => Some("opencode"),
        "cline" => Some("cline"),
        "vibe" => Some("vibe"),
        _ => None,
    }
}

fn is_agent_part(p: &Proc, agent: &str) -> bool {
    if HELPER_NAMES.contains(&p.name.as_str()) || agent_programs(agent).contains(&p.name.as_str()) {
        return true;
    }
    let cmd = p.cmd();
    if ADAPTER_MARKERS.iter().any(|m| cmd.contains(m)) {
        return true;
    }
    p.name == "node" && agent_script_marker(agent).is_some_and(|marker| p.script().contains(marker))
}

/// Walks the tree under `root`: MCP servers (and everything they run) and the agent's own parts are fine,
/// anything else blocks. `Unknown` when `root` isn't in `procs`.
pub(super) fn classify_tree(root: u32, procs: &[Proc], agent: &str, mcp: &[Vec<String>]) -> Tree {
    if !procs.iter().any(|p| p.pid == root) {
        return Tree::Unknown;
    }
    let mut stack: Vec<u32> = vec![root];
    let mut seen = std::collections::HashSet::new();
    while let Some(parent) = stack.pop() {
        if !seen.insert(parent) {
            continue;
        }
        for child in procs.iter().filter(|p| p.ppid == parent && p.pid != parent) {
            if crate::mcp_match::is_mcp_server(&child.args, mcp) {
                continue;
            }
            if is_agent_part(child, agent) {
                stack.push(child.pid);
            } else {
                return Tree::Blocked(format!("{} ({})", child.name, child.pid));
            }
        }
    }
    Tree::Clear
}

// ---------------------------------------------------------------------------------------------------------------
// The lifecycle state machine
// ---------------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Life {
    Awake,
    Hibernated,
    Waking,
}

/// Longest `ensure_awake` waits for a wake another call is running.
const WAKE_WAIT_CAP: Duration = Duration::from_secs(120);

/// The chat's awake / hibernated / waking state. Its lock is the outermost one a chat has (before the log's):
/// hibernating holds it while the process dies, so a prompt that arrives meanwhile waits and then wakes the
/// chat - it can't land half-way.
pub(super) struct Lifecycle {
    state: Mutex<Life>,
    changed: std::sync::Condvar,
}

impl Default for Lifecycle {
    fn default() -> Self {
        Lifecycle { state: Mutex::new(Life::Awake), changed: std::sync::Condvar::new() }
    }
}

impl Lifecycle {
    pub(super) fn current(&self) -> Life {
        *lock(&self.state)
    }

    /// Awake -> hibernated, if `may` still agrees (it runs under the lock, after any prompt that got in first
    /// has marked the chat busy); `freeze` then puts the process down, still under the lock.
    pub(super) fn hibernate_with(&self, may: impl FnOnce() -> bool, freeze: impl FnOnce()) -> bool {
        let mut state = lock(&self.state);
        if *state != Life::Awake || !may() {
            return false;
        }
        freeze();
        *state = Life::Hibernated;
        self.changed.notify_all();
        true
    }

    /// Makes sure the agent is up: awake already (`touch` runs under the lock, so no hibernation can follow
    /// right behind it), or woken by `wake` - by this call, or by the one that got there first (this one waits
    /// for it). `Ok(true)`: this call woke it. A failed wake leaves the chat hibernated.
    pub(super) fn ensure_awake(&self, touch: impl FnOnce(), wake: impl FnOnce() -> Result<(), String>) -> Result<bool, String> {
        let mut state = lock(&self.state);
        let deadline = std::time::Instant::now() + WAKE_WAIT_CAP;
        loop {
            match *state {
                Life::Awake => {
                    touch();
                    return Ok(false);
                }
                Life::Waking => {
                    let left = deadline.saturating_duration_since(std::time::Instant::now());
                    if left.is_zero() {
                        return Err("wake_failed: the agent is still waking up".to_string());
                    }
                    state = self.changed.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
                }
                Life::Hibernated => break,
            }
        }
        *state = Life::Waking;
        drop(state);
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(wake)).unwrap_or_else(|_| Err("the wake panicked".to_string()));
        let mut state = lock(&self.state);
        *state = if result.is_ok() { Life::Awake } else { Life::Hibernated };
        self.changed.notify_all();
        result.map(|()| true)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Resume rules (pure)
// ---------------------------------------------------------------------------------------------------------------

/// `/clear` on a chat that is not awake can't reuse its process: it restarts as a fresh chat, whatever the
/// resume would have said.
pub(super) fn renew_needs_restart(life: Life) -> bool {
    life != Life::Awake
}

/// What `handshake` does about a session to resume: `Ok(true)` load it, `Ok(false)` start a new one,
/// `Err` refuse. `strict` (a wake always is) never starts a new session in place of the one asked for.
pub(super) fn resume_gate(strict: bool, can_load: bool, resume: Option<&str>) -> Result<bool, String> {
    let wanted = resume.is_some_and(|id| !id.is_empty());
    if strict && wanted && !can_load {
        return Err("resume_unsupported: the agent can't resume a session".into());
    }
    Ok(wanted && can_load)
}

/// Whether setting the mode `asked` again is confirmed: `reported` is the mode the agent's answer names,
/// `heard` one it announced meanwhile (`current_mode_update`). Either naming another mode fails. v1's
/// `session/set_mode` answers with nothing but success, which means it was applied; v2 must name the value.
pub(super) fn mode_confirmation(asked: &str, reported: Option<&str>, heard: Option<&str>, v2: bool) -> Result<(), String> {
    if let Some(other) = reported.filter(|r| *r != asked).or(heard.filter(|h| *h != asked)) {
        return Err(format!("the agent reports the mode `{other}`, not `{asked}`"));
    }
    if reported.is_none() && v2 {
        return Err(format!("the agent did not confirm the mode `{asked}`"));
    }
    Ok(())
}

/// While a wake loads the session, whatever the agent streams is history already in the log: notifications
/// are dropped before they reach the log, the feed, the status or the activity timestamps. Responses and the
/// agent's requests still go through.
pub(super) fn drops_while_replaying(discarding: bool, passing_mode: bool, incoming: &Incoming) -> bool {
    if !discarding {
        return false;
    }
    match incoming {
        Incoming::Notification { method, params } => {
            let mode_update = method == "session/update" && params.pointer("/update/sessionUpdate").and_then(Value::as_str) == Some("current_mode_update");
            !(passing_mode && mode_update)
        }
        _ => false,
    }
}

/// Whether the pipe has been quiet for `quiet_ms` (`last_line_at` 0: nothing was ever read).
pub(super) fn pipe_quiet(now: u64, last_line_at: u64, quiet_ms: u64) -> bool {
    now.saturating_sub(last_line_at) >= quiet_ms
}

/// The settings a chat keeps across a hibernation, re-applied after the resume.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Snapshot {
    pub mode: Option<String>,
    pub model: Option<String>,
    pub thought: Option<String>,
}

/// What of `saved` the resumed session doesn't have: `(mode, model, thought)` to set again.
pub(super) fn settings_to_reapply(saved: &Snapshot, resumed: &Snapshot) -> Snapshot {
    let differs = |saved: &Option<String>, resumed: &Option<String>| saved.is_some() && saved != resumed;
    Snapshot {
        mode: differs(&saved.mode, &resumed.mode).then(|| saved.mode.clone()).flatten(),
        model: differs(&saved.model, &resumed.model).then(|| saved.model.clone()).flatten(),
        thought: differs(&saved.thought, &resumed.thought).then(|| saved.thought.clone()).flatten(),
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------------------------------------------

impl Chat {
    pub(super) fn announce_life(&self, state: &str) {
        self.emit(ChatBody::Ext { method: HIBERNATION_EXT_METHOD.to_string(), params: json!({ "state": state }) });
        self.changed();
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            mode: lock(&self.current_mode).clone(),
            model: lock(&self.models).as_ref().map(|m| m.current.clone()),
            thought: lock(&self.thought).as_ref().map(|t| t.current.clone()),
        }
    }

    /// Reads what `eligibility` decides on. Call it with the log lock held (as `emit_when`'s first lock) for a
    /// reading no event can slip into.
    fn facts(&self, now: u64) -> Facts {
        let status = *lock(&self.status);
        let owner = Owner::Chat(self.id.clone());
        let (user_queued, peer_waiting, delegations) = match self.app.try_state::<ChatState>() {
            Some(state) => (state.messages.user_queued(&self.id), state.messages.has_waiting(&owner), state.delegations.running(&owner)),
            // No state to ask: count the unknown as busy.
            None => (1, true, 1),
        };
        Facts {
            now,
            last_activity: self.last_event_at.load(Ordering::Relaxed).max(self.ready_at.load(Ordering::Relaxed)),
            status,
            autonomous: self.autonomous.load(Ordering::Acquire),
            is_child: self.link.is_some(),
            headless: self.owner == crate::headless::OWNER,
            closed: self.closed.load(Ordering::Relaxed),
            exited: self.exited.load(Ordering::Acquire),
            asleep: self.asleep.load(Ordering::Acquire),
            has_session: lock(&self.session_id).as_ref().is_some_and(|id| !id.is_empty()),
            can_load: self.can_load.load(Ordering::Acquire),
            prompted: self.prompted.load(Ordering::Acquire),
            permissions: lock(&self.permissions).len() + lock(&self.asks).len(),
            pending_requests: lock(&self.pending).len(),
            resume_scheduled: lock(&self.resume).is_some(),
            user_queued,
            peer_waiting,
            delegations,
            goal_live: lock(&self.goal).wants_poll(),
            v2_running: lock(&self.v2).running,
        }
    }

    /// The processes under the agent, classified. Reads the OS process table (or the distro's): slow-ish, only
    /// called once everything cheaper allowed hibernating.
    fn scan_tree(&self) -> Tree {
        let wsl_distro = if self.wsl { self.wsl_distro.as_deref() } else { None };
        let mcp = match crate::mcp_config::chat_server_argvs(&self.app, &self.agent, &self.cwd, self.profile.as_deref(), wsl_distro) {
            Ok(argvs) => argvs,
            Err(_) => return Tree::Unknown,
        };
        let (root, procs) = if self.wsl && cfg!(windows) {
            let group = self.wsl_group.load(Ordering::Acquire);
            let (Some(tag), true) = (self.wsl_tag.as_deref(), group > 1) else { return Tree::Unknown };
            match wsl_procs(wsl_distro, tag) {
                Some(procs) => (group, procs),
                None => return Tree::Unknown,
            }
        } else {
            let pid = lock(&self.child).id();
            (pid, native_procs())
        };
        classify_tree(root, &procs, &self.agent, &mcp)
    }

    /// `try_hibernate_after` the idle time of Settings (0 = never).
    pub(super) fn try_hibernate(&self) -> bool {
        match after_minutes(&self.app) {
            0 => false,
            minutes => self.try_hibernate_after(minutes * 60_000),
        }
    }

    /// Puts the chat to sleep if it has been idle for `after_ms` and nothing about it asks for the agent - checked
    /// again under the lifecycle lock. Returns whether it did.
    fn try_hibernate_after(&self, after_ms: u64) -> bool {
        let now = now_ms();
        if self.hib_retry_at.load(Ordering::Relaxed) > now {
            return false;
        }
        let mut tree = Tree::Unknown;
        let first = eligibility(&self.facts(now), after_ms, || {
            tree = self.scan_tree();
            tree.clone()
        });
        match first {
            Ok(()) => {}
            Err(Blocker::Tree(why)) => {
                eprintln!("chat {}: stays awake, its agent runs more than MCP servers ({why:?})", self.id);
                self.hib_retry_at.store(now + TREE_RETRY_MS, Ordering::Relaxed);
                return false;
            }
            Err(_) => return false,
        }
        let done = self.life.hibernate_with(
            || {
                // The log lock first, as `emit_when` takes it: no event or prompt turn slips in during the reading.
                let _log = lock(&self.log);
                eligibility(&self.facts(now_ms()), after_ms, || tree.clone()).is_ok()
            },
            || self.freeze(),
        );
        if done {
            eprintln!("chat {}: hibernated", self.id);
        }
        done
    }

    /// Kills the agent and everything it started, without any of the exit's teardown: no `Exit` event, the
    /// token and the agents' message routing stay, nothing pending is failed. Its reader threads are retired
    /// (`proc_gen`) so the end of its pipes means nothing.
    pub(super) fn retire_process(&self) {
        // Flags and generation first, under `proc_swap`: a stdout EOF caused by the kill below must already see the
        // process as retired. The `wsl.exe` kill (it can take 10 s) then runs outside the lock, but still before the
        // caller starts a new process (the tag is the chat's, not the process's), so it is waited for here.
        let wsl_kill = {
            let _swap = lock(&self.proc_swap);
            self.asleep.store(true, Ordering::Release);
            self.proc_gen.fetch_add(1, Ordering::AcqRel);
            *lock(&self.replies) = None;
            self.wsl_kill_plan()
        };
        if let Some(plan) = wsl_kill {
            plan.run();
        }
        let _swap = lock(&self.proc_swap);
        let mut child = lock(&self.child);
        kill_if_running(&mut child);
        for _ in 0..80 {
            if !matches!(child.try_wait(), Ok(None)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        drop(child);
        drop(lock(&self.job).take());
        // Anything still waiting on the dead process hears it is gone (a handshake that was in flight).
        let drained = std::mem::take(&mut *lock(&self.pending));
        for pending in drained.into_values() {
            if let Pending::Waiter(tx) = pending {
                let _ = tx.send(Err("the agent was put to sleep".to_string()));
            }
        }
    }

    /// `hibernate_with`'s action: remember the settings, kill the process, forget what belonged to it.
    fn freeze(&self) {
        *lock(&self.hib_snapshot) = Some(self.snapshot());
        self.retire_process();
        self.waits_commands_ended();
        lock(&self.v2).reset();
        // Asleep for a while: shrink every old tool output (no recent window) and free spare capacity.
        lock(&self.log).compact_all();
        lock(&self.stderr).clear();
        lock(&self.children).clear();
        lock(&self.launches).clear();
        self.announce_life("hibernated");
    }

    /// The agent is up before this returns (or an error says why not): wakes a hibernated chat, waits for a
    /// wake in progress, and counts as activity otherwise. A no-op for a chat that is gone.
    pub(super) fn ensure_awake(self: &Arc<Self>) -> Result<(), String> {
        if self.closed.load(Ordering::Relaxed) || self.exited.load(Ordering::Acquire) {
            return Ok(());
        }
        self.life.ensure_awake(|| self.last_event_at.store(now_ms(), Ordering::Relaxed), || self.wake()).map(|_| ())
    }

    /// Respawns the agent with the chat's own settings and resumes the SAME session, strictly. On failure the
    /// chat stays hibernated, with the error in its log.
    fn wake(self: &Arc<Self>) -> Result<(), String> {
        let started = std::time::Instant::now();
        self.announce_life("waking");
        match self.respawn() {
            Ok(()) => {
                eprintln!("chat {}: woke in {} ms", self.id, started.elapsed().as_millis());
                self.announce_life("awake");
                Ok(())
            }
            Err(e) => {
                self.waking.store(false, Ordering::Release);
                self.retire_process();
                self.replay_discard.store(false, Ordering::Release);
                let message = format!("could not wake the agent: {e}");
                eprintln!("chat {}: {message}", self.id);
                self.emit(ChatBody::Error { message: message.clone(), limit: false });
                self.announce_life("hibernated");
                Err(format!("wake_failed: {message}"))
            }
        }
    }

    fn respawn(self: &Arc<Self>) -> Result<(), String> {
        let session_id = self.session_id()?;
        if session_id.is_empty() {
            return Err("the chat has no session to resume".into());
        }
        let saved = lock(&self.hib_snapshot).clone().unwrap_or_default();
        let wsl = wsl_target(&self.cwd, self.shell.as_deref());
        let tools_given = crate::chat_mcp::enabled_tools(&self.tools, self.depth());
        let open_token = self.token.as_deref().filter(|_| tools_given.contains(&crate::chat_mcp::OPEN));
        let mut attempt = 0;
        loop {
            let mut gate = start_gate(&self.agent);
            match self.respawn_once(&session_id, wsl.as_ref(), open_token, &mut gate) {
                Err(e) if attempt < START_RETRIES && transient_start_failure(&self.agent, &e) => {
                    attempt += 1;
                    self.retire_process();
                    std::thread::sleep(Duration::from_millis(700 * u64::from(attempt)));
                }
                Err(e) => return Err(e),
                Ok(result) => {
                    self.finish_wake(&result, &saved)?;
                    break;
                }
            }
        }
        if self.closed.load(Ordering::Relaxed) {
            return Err("the chat was closed".into());
        }
        // The agent died between the handshake and now: nothing would tell anyone.
        if !matches!(lock(&self.child).try_wait(), Ok(None)) {
            return Err(self.with_tail("the agent exited right after waking"));
        }
        Ok(())
    }

    /// One spawn + handshake; the resumed session's setup answer.
    fn respawn_once(self: &Arc<Self>, session_id: &str, wsl: Option<&WslTarget>, open_token: Option<&str>, gate: &mut Option<StartGate>) -> Result<Value, String> {
        let (mut child, line) = spawn_agent(&self.app, &self.agent, &self.cwd, self.profile.as_deref(), wsl, self.wsl_tag.as_deref(), open_token)?;
        let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            kill_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("could not open the pipes of `{line}`"));
        };
        let job = crate::process_job::TreeJob::new(child.id());
        let (replies, queued) = mpsc::sync_channel(REPLY_QUEUE);
        let generation = {
            // The process and its generation change together, under the swap lock no teardown holds.
            let _swap = lock(&self.proc_swap);
            let mut slot = lock(&self.child);
            *slot = child;
            *lock(&self.writer) = stdin;
            *lock(&self.job) = job;
            lock(&self.stderr).clear();
            self.stderr_done.store(false, Ordering::Release);
            self.write_failed.store(false, Ordering::Release);
            self.wsl_group.store(0, Ordering::Release);
            self.wsl_group_seen.store(false, Ordering::Release);
            self.last_line_at.store(now_ms(), Ordering::Relaxed);
            self.replay_discard.store(true, Ordering::Release);
            self.waking.store(true, Ordering::Release);
            *lock(&self.replies) = Some(replies);
            let generation = self.proc_gen.fetch_add(1, Ordering::AcqRel) + 1;
            self.asleep.store(false, Ordering::Release);
            drop(slot);
            generation
        };
        // `kill` set `closed` before looking at the child: either it saw this process, or this sees `closed`.
        if self.closed.load(Ordering::Relaxed) {
            return Err("the chat was closed".into());
        }
        {
            let chat = Arc::downgrade(self);
            std::thread::spawn(move || read_stdout(chat, stdout, generation));
        }
        {
            let chat = Arc::downgrade(self);
            std::thread::spawn(move || read_stderr(chat, stderr));
        }
        {
            let chat = Arc::downgrade(self);
            std::thread::spawn(move || write_replies(chat, queued, generation));
        }
        let cwd = wsl.map_or(self.cwd.as_str(), |w| w.cwd.as_str());
        let (result, resumed_id, _) = handshake(self, cwd, Some(session_id.to_string()), true, gate, true)?;
        if resumed_id != session_id {
            return Err(format!("the agent resumed session {resumed_id}, not {session_id}"));
        }
        Ok(result)
    }

    /// The handshake worked: put back the settings, let the replayed history pass unseen, and start counting
    /// activity again.
    /// Fails the wake when a saved setting can't be confirmed (a `plan` mode that didn't come back must not
    /// let the prompt run in another one): the chat then stays hibernated with the error shown.
    fn finish_wake(&self, result: &Value, saved: &Snapshot) -> Result<(), String> {
        let resumed_models = normalize_models(result);
        let resumed_thought = result.get("configOptions").and_then(thought_from_config_options);
        let resumed = Snapshot {
            mode: result.pointer("/modes/currentModeId").and_then(Value::as_str).map(str::to_string),
            model: resumed_models.as_ref().map(|m| m.current.clone()),
            thought: resumed_thought.as_ref().map(|t| t.current.clone()),
        };
        // What the agent reports now is the truth, until a setting is set again below.
        if let Some(mode) = &resumed.mode {
            *lock(&self.current_mode) = Some(mode.clone());
        }
        if let Some(models) = resumed_models {
            let changed = lock(&self.models).as_ref() != Some(&models);
            *lock(&self.models) = Some(models.clone());
            if changed {
                self.models_changed(Some(&models));
            }
        }
        if let Some(thought) = resumed_thought {
            let changed = lock(&self.thought).as_ref() != Some(&thought);
            *lock(&self.thought) = Some(thought.clone());
            if changed {
                self.thought_changed(Some(&thought));
            }
        }
        // `confirmed` is only what the agent itself reported: its answer to the resume, then its answers to
        // each setting set again. A setting it did not report is unknown, whatever this chat remembers.
        let mut confirmed = resumed.clone();
        *lock(&self.current_mode) = resumed.mode.clone();
        // In order: the thinking levels depend on the model, so they are unknown again once it is set.
        if let Some(mode) = saved.mode.as_ref().filter(|m| confirmed.mode.as_ref() != Some(*m)) {
            // Any mode update the agent sends meanwhile is let through, only to catch one that contradicts the request.
            self.replay_pass_mode.store(true, Ordering::Release);
            *lock(&self.current_mode) = None;
            let asked = self.request_mode(mode);
            self.replay_pass_mode.store(false, Ordering::Release);
            let reported = asked.map_err(|e| format!("could not restore the mode `{mode}`: {e}"))?;
            let heard = lock(&self.current_mode).clone();
            mode_confirmation(mode, reported.as_deref(), heard.as_deref(), self.protocol == AcpProtocol::V2)?;
            *lock(&self.current_mode) = Some(mode.clone());
            confirmed.mode = Some(mode.clone());
        }
        if let Some(model) = saved.model.as_ref().filter(|m| confirmed.model.as_ref() != Some(*m)) {
            let reported = self.set_model(model).map_err(|e| format!("could not restore the model `{model}`: {e}"))?;
            if reported.as_ref().is_some_and(|r| r != model) {
                return Err(format!("the agent reports the model {reported:?}, not `{model}`"));
            }
            confirmed.model = Some(model.clone());
            confirmed.thought = None;
        }
        if let Some(thought) = saved.thought.as_ref().filter(|t| confirmed.thought.as_ref() != Some(*t)) {
            let reported = self.set_thought(thought).map_err(|e| format!("could not restore the thinking level `{thought}`: {e}"))?;
            if reported.as_ref().is_some_and(|r| r != thought) {
                return Err(format!("the agent reports the thinking level {reported:?}, not `{thought}`"));
            }
            confirmed.thought = Some(thought.clone());
        }
        let left = settings_to_reapply(saved, &confirmed);
        if left != Snapshot::default() {
            return Err(format!("the settings after waking could not be confirmed ({left:?})"));
        }
        // A v1 `session/load` may still be streaming the history after its answer.
        let deadline = std::time::Instant::now() + REPLAY_QUIET_MAX;
        while !pipe_quiet(now_ms(), self.last_line_at.load(Ordering::Relaxed), REPLAY_QUIET_MS) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        self.replay_discard.store(false, Ordering::Release);
        self.waking.store(false, Ordering::Release);
        self.ready_at.store(now_ms(), Ordering::Relaxed);
        self.last_event_at.store(now_ms(), Ordering::Relaxed);
        Ok(())
    }

    /// The reader of a process that ends while the chat wakes: only what waits on it hears so (the wake
    /// reports it), without the exit's teardown.
    pub(super) fn finish_waking(&self, generation: u64) {
        let _swap = lock(&self.proc_swap);
        if self.proc_gen.load(Ordering::Acquire) != generation {
            return;
        }
        if self.reap(generation).is_none() {
            return;
        }
        let message = self.with_tail("the agent exited while waking");
        let drained = std::mem::take(&mut *lock(&self.pending));
        for pending in drained.into_values() {
            if let Pending::Waiter(tx) = pending {
                let _ = tx.send(Err(message.clone()));
            }
        }
    }
}

/// Every process of this machine, as `Proc`s (live parent links only).
fn native_procs() -> Vec<Proc> {
    crate::system::with_processes(|sys| {
        sys.processes()
            .iter()
            .map(|(pid, p)| Proc {
                pid: pid.as_u32(),
                ppid: crate::system::live_parent(sys, p).map_or(0, |parent| parent.as_u32()),
                name: {
                    let name = p.name().to_string_lossy().to_lowercase();
                    name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
                },
                args: p.cmd().iter().map(|a| a.to_string_lossy().into_owned()).collect(),
            })
            .collect()
    })
}

/// The processes of a WSL chat's agent (tagged with `FLOWCODE_CHAT_TAG`), read inside the distro: they are
/// not in the Windows process table. `None` when WSL can't be asked.
#[cfg(target_os = "windows")]
fn wsl_procs(distro: Option<&str>, tag: &str) -> Option<Vec<Proc>> {
    const SCRIPT: &str = r#"tag=$1
for d in /proc/[0-9]*; do
  p=${d#/proc/}
  [ -r "$d/environ" ] || continue
  tr '\0' '\n' < "$d/environ" 2>/dev/null | grep -qxF "FLOWCODE_CHAT_TAG=$tag" || continue
  pp=$(sed 's/.*) //' "$d/stat" 2>/dev/null | cut -d' ' -f2)
  c=$(cat "$d/comm" 2>/dev/null)
  a=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null)
  printf '%s\t%s\t%s\t%s\n' "$p" "$pp" "$c" "$a"
done"#;
    if tag.is_empty() || !tag.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') || !crate::util::wsl_running() {
        return None;
    }
    let mut cmd = Command::new("wsl.exe");
    if let Some(distro) = distro {
        cmd.args(["-d", distro]);
    }
    cmd.args(["--exec", "sh", "-c", SCRIPT, "sh", tag]);
    let out = crate::system::run_wsl(cmd)?;
    if !out.status.success() {
        return None;
    }
    let procs = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(4, '\t');
            let (pid, ppid, name, args) = (parts.next()?.parse().ok()?, parts.next()?.parse().ok()?, parts.next()?, parts.next().unwrap_or(""));
            Some(Proc { pid, ppid, name: name.to_lowercase(), args: args.split_whitespace().map(str::to_string).collect() })
        })
        .collect();
    Some(procs)
}

#[cfg(not(target_os = "windows"))]
fn wsl_procs(_distro: Option<&str>, _tag: &str) -> Option<Vec<Proc>> {
    None
}

/// The idle time under memory pressure: the setting (minutes), capped at `cap_ms`; `None` when it says never.
fn relief_after_ms(minutes: u64, cap_ms: u64) -> Option<u64> {
    (HIBERNATE_ENABLED && minutes > 0).then(|| (minutes * 60_000).min(cap_ms))
}

/// Memory relief: puts to sleep now the chats idle for `after_ms` (never later than the setting; none when it is
/// "never"). Returns how many did. Blocking: ending a process takes a while.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn hibernate_idle(app: &AppHandle, after_ms: u64) -> usize {
    let Some(after_ms) = relief_after_ms(after_minutes(app), after_ms) else { return 0 };
    let Some(state) = app.try_state::<ChatState>() else { return 0 };
    let chats: Vec<Arc<Chat>> = lock(&state.sessions).values().map(|s| Arc::clone(&s.chat)).collect();
    chats.iter().filter(|chat| chat.try_hibernate_after(after_ms)).count()
}

/// Starts (once) the thread that puts idle chats to sleep.
pub(super) fn start_sweeper(app: &AppHandle) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    if !HIBERNATE_ENABLED {
        return;
    }
    STARTED.call_once(|| {
        let app = app.clone();
        let _ = std::thread::Builder::new().name("chat-hibernation".into()).spawn(move || loop {
            std::thread::sleep(SWEEP_EVERY);
            let Some(state) = app.try_state::<ChatState>() else { continue };
            let chats: Vec<Arc<Chat>> = lock(&state.sessions).values().map(|s| Arc::clone(&s.chat)).collect();
            for chat in chats {
                chat.try_hibernate();
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn idle_facts() -> Facts {
        Facts {
            now: 10 * HIBERNATE_AFTER_MS,
            last_activity: 0,
            status: ChatStatus::Idle,
            autonomous: false,
            is_child: false,
            headless: false,
            closed: false,
            exited: false,
            asleep: false,
            has_session: true,
            can_load: true,
            prompted: true,
            permissions: 0,
            pending_requests: 0,
            resume_scheduled: false,
            user_queued: 0,
            peer_waiting: false,
            delegations: 0,
            goal_live: false,
            v2_running: false,
        }
    }

    fn verdict(f: &Facts) -> Result<(), Blocker> {
        eligibility(f, HIBERNATE_AFTER_MS, || Tree::Clear)
    }

    #[test]
    fn memory_pressure_shortens_the_idle_time_but_keeps_never() {
        assert_eq!(relief_after_ms(30, 60_000), Some(60_000));
        assert_eq!(relief_after_ms(2, 5 * 60_000), Some(2 * 60_000));
        assert_eq!(relief_after_ms(0, 60_000), None);
    }

    #[test]
    fn a_quiet_idle_chat_may_hibernate() {
        assert_eq!(verdict(&idle_facts()), Ok(()));
    }

    #[test]
    fn every_other_reason_keeps_a_chat_awake() {
        type Case = (Blocker, Box<dyn Fn(&mut Facts)>);
        let cases: Vec<Case> = vec![
            (Blocker::Child, Box::new(|f| f.is_child = true)),
            (Blocker::Headless, Box::new(|f| f.headless = true)),
            (Blocker::Gone, Box::new(|f| f.closed = true)),
            (Blocker::Gone, Box::new(|f| f.exited = true)),
            (Blocker::Asleep, Box::new(|f| f.asleep = true)),
            (Blocker::NotIdle, Box::new(|f| f.status = ChatStatus::Busy)),
            (Blocker::NotIdle, Box::new(|f| f.status = ChatStatus::Waiting)),
            (Blocker::NotIdle, Box::new(|f| f.status = ChatStatus::Starting)),
            (Blocker::NotIdle, Box::new(|f| f.autonomous = true)),
            (Blocker::NotIdle, Box::new(|f| f.v2_running = true)),
            (Blocker::Recent, Box::new(|f| f.last_activity = f.now - HIBERNATE_AFTER_MS + 1)),
            (Blocker::NoSession, Box::new(|f| f.has_session = false)),
            (Blocker::CannotResume, Box::new(|f| f.can_load = false)),
            (Blocker::NoHistory, Box::new(|f| f.prompted = false)),
            (Blocker::Permission, Box::new(|f| f.permissions = 1)),
            (Blocker::Pending, Box::new(|f| f.pending_requests = 1)),
            (Blocker::Resume, Box::new(|f| f.resume_scheduled = true)),
            (Blocker::Queued, Box::new(|f| f.user_queued = 2)),
            (Blocker::Queued, Box::new(|f| f.peer_waiting = true)),
            (Blocker::Delegations, Box::new(|f| f.delegations = 1)),
            (Blocker::Goal, Box::new(|f| f.goal_live = true)),
        ];
        for (expected, change) in cases {
            let mut f = idle_facts();
            change(&mut f);
            assert_eq!(verdict(&f), Err(expected.clone()), "{expected:?}");
        }
        // Exactly at the threshold it is quiet enough.
        let mut f = idle_facts();
        f.last_activity = f.now - HIBERNATE_AFTER_MS;
        assert_eq!(verdict(&f), Ok(()));
    }

    #[test]
    fn the_process_tree_is_only_read_when_nothing_else_objects() {
        let mut f = idle_facts();
        f.goal_live = true;
        let read = AtomicUsize::new(0);
        let _ = eligibility(&f, HIBERNATE_AFTER_MS, || {
            read.fetch_add(1, Ordering::Relaxed);
            Tree::Clear
        });
        assert_eq!(read.load(Ordering::Relaxed), 0);
        let _ = eligibility(&idle_facts(), HIBERNATE_AFTER_MS, || {
            read.fetch_add(1, Ordering::Relaxed);
            Tree::Clear
        });
        assert_eq!(read.load(Ordering::Relaxed), 1);
        // A tree that is not clear, or unreadable, keeps the chat awake.
        assert_eq!(eligibility(&idle_facts(), HIBERNATE_AFTER_MS, || Tree::Unknown), Err(Blocker::Tree(Tree::Unknown)));
        assert_eq!(eligibility(&idle_facts(), HIBERNATE_AFTER_MS, || Tree::Blocked("node (9)".into())), Err(Blocker::Tree(Tree::Blocked("node (9)".into()))));
    }

    fn proc(pid: u32, ppid: u32, name: &str, args: &[&str]) -> Proc {
        Proc { pid, ppid, name: name.into(), args: args.iter().map(|a| a.to_string()).collect() }
    }

    #[test]
    fn mcp_servers_and_the_agents_own_parts_do_not_block() {
        let procs = vec![
            proc(1, 0, "node", &["node", r"c:\data\acp-adapters\claude\index.js"]),
            proc(2, 1, "claude", &["claude"]),
            proc(3, 2, "conhost", &["conhost"]),
            // Flowcode's own MCP server, and a user's one that runs a browser of its own.
            proc(4, 2, "node", &["node", r"c:\x\flowcode-mcp.cjs"]),
            proc(5, 2, "cmd", &["cmd", "/c", "npx", "-y", "@playwright/mcp@latest"]),
            proc(6, 5, "node", &["node", "playwright-mcp"]),
            proc(7, 6, "chrome", &["chrome", "--headless"]),
        ];
        let mcp = vec![argv(&["npx", "-y", "@playwright/mcp@latest"])];
        assert_eq!(classify_tree(1, &procs, "claude", &mcp), Tree::Clear);
    }

    #[test]
    fn something_the_agent_started_blocks_hibernation() {
        let mut procs = vec![proc(1, 0, "node", &["node", "acp-adapters/codex/index.js"]), proc(2, 1, "codex", &["codex", "app-server"])];
        assert_eq!(classify_tree(1, &procs, "codex", &[]), Tree::Clear);
        // A dev server under the agent's shell tool.
        procs.push(proc(3, 2, "pwsh", &["pwsh", "-command", "npm run dev"]));
        procs.push(proc(4, 3, "node", &["node", "vite"]));
        assert_eq!(classify_tree(1, &procs, "codex", &[]), Tree::Blocked("pwsh (3)".into()));
        // An exactly configured server is skipped, a stranger next to it is not.
        let procs = vec![
            proc(1, 0, "node", &["node", "acp-adapters/x"]),
            proc(2, 1, "node", &["node", "some-mcp-server/cli.js"]),
            proc(3, 1, "python", &["python", "-m", "http.server"]),
        ];
        let mcp = vec![argv(&["node", "some-mcp-server/cli.js"])];
        assert_eq!(classify_tree(1, &procs, "claude", &mcp), Tree::Blocked("python (3)".into()));
        // The adapter's node script of an agent without a native binary.
        let gemini = vec![proc(1, 0, "cmd", &["cmd", "/c", "gemini"]), proc(2, 1, "node", &["node", r"c:\npm\node_modules\@google\gemini-cli\index.js", "--experimental-acp"])];
        assert_eq!(classify_tree(1, &gemini, "gemini", &[]), Tree::Clear);
        // An unrelated node script does not pass as the agent.
        let other = vec![proc(1, 0, "cmd", &["cmd"]), proc(2, 1, "node", &["node", "server.js"])];
        assert_eq!(classify_tree(1, &other, "gemini", &[]), Tree::Blocked("node (2)".into()));
        // An unreadable tree is unknown, not clear.
        assert_eq!(classify_tree(99, &procs, "claude", &[]), Tree::Unknown);
    }

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|i| i.to_string()).collect()
    }

    #[test]
    fn a_path_with_spaces_stays_one_argument() {
        // Configured as one argument: the same path split at its space is another program with another argument.
        let mcp = vec![argv(&["node", r"C:\tools\mcp server.cjs"])];
        let split = vec![proc(1, 0, "node", &["node", "acp-adapters/x"]), proc(2, 1, r"C:\tools\mcp", &[r"C:\tools\mcp", "server.cjs"])];
        assert!(matches!(classify_tree(1, &split, "claude", &mcp), Tree::Blocked(_)));
        let whole = vec![proc(1, 0, "node", &["node", "acp-adapters/x"]), proc(2, 1, "node", &["node", r"C:\tools\mcp server.cjs"])];
        assert_eq!(classify_tree(1, &whole, "claude", &mcp), Tree::Clear);
    }

    #[test]
    fn processes_that_only_resemble_a_server_block() {
        let mcp = vec![argv(&["npx", "-y", "@scope/server-x", "--port", "3000"]), argv(&["tool", "--root", r"C:\repo"]), argv(&["node", "./mcp.mjs"]), argv(&["node", r"C:\tools\mcp server.cjs"])];
        for argv in [
            vec!["pwsh", "-command", "npm run dev -- --port 3000"],
            vec!["node", "dev.js", "--port", "3000"],
            vec!["vite", "--root", r"C:\repo"],
            vec!["node", "--loader", "./loader.mjs", "./mcp.mjs"],
            vec!["node", "dev.js", "--note", "flowcode-mcp.cjs"],
            vec!["npx", "-y", "@scope/server-x", "--port", "3000", "--extra"],
        ] {
            let procs = vec![proc(1, 0, "node", &["node", "acp-adapters/x"]), proc(2, 1, argv[0], &argv)];
            assert!(matches!(classify_tree(1, &procs, "claude", &mcp), Tree::Blocked(_)), "{argv:?}");
        }
        for argv in [vec!["cmd", "/c", "npx", "-y", "@scope/server-x", "--port", "3000"], vec!["node", "./mcp.mjs"], vec!["tool", "--root", r"C:\repo"]] {
            let procs = vec![proc(1, 0, "node", &["node", "acp-adapters/x"]), proc(2, 1, argv[0], &argv)];
            assert_eq!(classify_tree(1, &procs, "claude", &mcp), Tree::Clear, "{argv:?}");
        }
    }

    #[test]
    fn a_setting_the_agent_did_not_report_is_not_confirmed() {
        let saved = Snapshot { mode: Some("plan".into()), model: Some("opus".into()), thought: Some("high".into()) };
        // The resume answer said nothing about thinking: unknown, so it must be set again and confirmed.
        let confirmed = Snapshot { mode: Some("plan".into()), model: Some("opus".into()), thought: None };
        assert_eq!(settings_to_reapply(&saved, &confirmed), Snapshot { thought: Some("high".into()), ..Snapshot::default() });
        assert_eq!(settings_to_reapply(&saved, &Snapshot::default()), saved);
    }

    #[test]
    fn a_v1_success_confirms_the_mode_unless_the_agent_says_another() {
        // v1: the plain success of `session/set_mode` is the confirmation, with or without an update.
        assert_eq!(mode_confirmation("plan", None, None, false), Ok(()));
        assert_eq!(mode_confirmation("plan", None, Some("plan"), false), Ok(()));
        // A different mode, in the answer or announced meanwhile, fails.
        assert!(mode_confirmation("plan", Some("default"), None, false).is_err());
        assert!(mode_confirmation("plan", None, Some("default"), false).is_err());
        // v2 must name the value.
        assert_eq!(mode_confirmation("plan", Some("plan"), None, true), Ok(()));
        assert!(mode_confirmation("plan", None, None, true).is_err());
    }

    #[test]
    fn clearing_a_chat_that_is_not_awake_restarts_it() {
        assert!(!renew_needs_restart(Life::Awake));
        assert!(renew_needs_restart(Life::Hibernated));
        assert!(renew_needs_restart(Life::Waking));
    }

    #[test]
    fn a_session_never_prompted_is_never_hibernated() {
        let mut f = idle_facts();
        f.prompted = false;
        assert_eq!(verdict(&f), Err(Blocker::NoHistory));
    }

    fn woken_by(life: &Lifecycle, counter: &AtomicUsize, ok: bool) -> Result<bool, String> {
        life.ensure_awake(
            || {},
            || {
                counter.fetch_add(1, Ordering::SeqCst);
                if ok { Ok(()) } else { Err("boom".into()) }
            },
        )
    }

    #[test]
    fn idle_to_hibernated_to_waking_to_idle() {
        let life = Lifecycle::default();
        let wakes = AtomicUsize::new(0);
        assert_eq!(life.current(), Life::Awake);
        // A prompt while awake just counts as activity.
        assert_eq!(woken_by(&life, &wakes, true), Ok(false));
        assert_eq!(wakes.load(Ordering::SeqCst), 0);
        // Hibernating needs `may` to agree, and only freezes when it does.
        let frozen = AtomicUsize::new(0);
        assert!(!life.hibernate_with(|| false, || { frozen.fetch_add(1, Ordering::SeqCst); }));
        assert_eq!((life.current(), frozen.load(Ordering::SeqCst)), (Life::Awake, 0));
        assert!(life.hibernate_with(|| true, || { frozen.fetch_add(1, Ordering::SeqCst); }));
        assert_eq!((life.current(), frozen.load(Ordering::SeqCst)), (Life::Hibernated, 1));
        // Already asleep: nothing to do.
        assert!(!life.hibernate_with(|| true, || { frozen.fetch_add(1, Ordering::SeqCst); }));
        assert_eq!(frozen.load(Ordering::SeqCst), 1);
        // A prompt while hibernated wakes the chat, which then is awake for the next one.
        assert_eq!(woken_by(&life, &wakes, true), Ok(true));
        assert_eq!((life.current(), wakes.load(Ordering::SeqCst)), (Life::Awake, 1));
        assert_eq!(woken_by(&life, &wakes, true), Ok(false));
        assert_eq!(wakes.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_prompt_during_a_wake_waits_for_it_and_does_not_wake_twice() {
        let life = Arc::new(Lifecycle::default());
        assert!(life.hibernate_with(|| true, || {}));
        let wakes = Arc::new(AtomicUsize::new(0));
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let first = {
            let (life, wakes) = (Arc::clone(&life), Arc::clone(&wakes));
            std::thread::spawn(move || {
                life.ensure_awake(|| {}, || {
                    wakes.fetch_add(1, Ordering::SeqCst);
                    started_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    Ok(())
                })
            })
        };
        started_rx.recv().unwrap();
        assert_eq!(life.current(), Life::Waking);
        let second = {
            let (life, wakes) = (Arc::clone(&life), Arc::clone(&wakes));
            std::thread::spawn(move || life.ensure_awake(|| {}, || { wakes.fetch_add(1, Ordering::SeqCst); Ok(()) }))
        };
        std::thread::sleep(Duration::from_millis(100));
        assert!(!second.is_finished(), "waits while the chat wakes");
        // Nothing can hibernate a chat that is waking.
        assert!(!life.hibernate_with(|| true, || {}));
        release_tx.send(()).unwrap();
        assert_eq!(first.join().unwrap(), Ok(true));
        assert_eq!(second.join().unwrap(), Ok(false));
        assert_eq!((life.current(), wakes.load(Ordering::SeqCst)), (Life::Awake, 1));
    }

    #[test]
    fn a_failed_wake_leaves_the_chat_hibernated_and_the_next_prompt_tries_again() {
        let life = Lifecycle::default();
        assert!(life.hibernate_with(|| true, || {}));
        let wakes = AtomicUsize::new(0);
        assert_eq!(woken_by(&life, &wakes, false), Err("boom".into()));
        assert_eq!(life.current(), Life::Hibernated);
        assert_eq!(woken_by(&life, &wakes, true), Ok(true));
        assert_eq!((life.current(), wakes.load(Ordering::SeqCst)), (Life::Awake, 2));
        // A wake that panics is a failure too, not a chat stuck waking.
        assert!(life.hibernate_with(|| true, || {}));
        assert!(life.ensure_awake(|| {}, || panic!("no")).is_err());
        assert_eq!(life.current(), Life::Hibernated);
    }

    #[test]
    fn a_prompt_that_wins_the_race_keeps_the_chat_from_hibernating() {
        let life = Lifecycle::default();
        let activity = AtomicUsize::new(0);
        // The prompt's touch runs under the lifecycle lock, and the hibernation re-reads after it.
        let _ = life.ensure_awake(|| { activity.store(1, Ordering::SeqCst); }, || Ok(()));
        assert!(!life.hibernate_with(|| activity.load(Ordering::SeqCst) == 0, || {}));
        assert_eq!(life.current(), Life::Awake);
    }

    #[test]
    fn a_wake_never_starts_a_new_session_in_place_of_the_one_asked_for() {
        // The agent can't load sessions: refused, not replaced by `session/new`.
        assert!(resume_gate(true, false, Some("s1")).unwrap_err().starts_with("resume_unsupported"));
        // It can: the session is loaded.
        assert_eq!(resume_gate(true, true, Some("s1")), Ok(true));
        // Only a start with nothing to resume (or a lenient one that may fall back) reaches a new session.
        assert_eq!(resume_gate(true, true, None), Ok(false));
        assert_eq!(resume_gate(true, true, Some("")), Ok(false));
        assert_eq!(resume_gate(false, false, Some("s1")), Ok(false));
        // A failed load is an error when strict: no fallback, whatever the message.
        assert!(!falls_back(true, "Session not found"));
        assert!(!falls_back(true, "session/load timed out after 180s"));
    }

    #[test]
    fn a_wake_discards_the_replayed_history_but_not_the_answers() {
        let note = Incoming::Notification { method: "session/update".into(), params: json!({}) };
        let ext = Incoming::Notification { method: "_x".into(), params: Value::Null };
        let response = Incoming::Response { id: 1, result: Ok(json!({})) };
        let request = Incoming::Request { id: json!(1), method: "session/request_permission".into(), params: json!({}) };
        for incoming in [&note, &ext] {
            assert!(drops_while_replaying(true, false, incoming));
            assert!(!drops_while_replaying(false, false, incoming));
        }
        // The load's own answer ends the wait; a request is still the agent's to ask.
        assert!(!drops_while_replaying(true, false, &response));
        assert!(!drops_while_replaying(true, false, &request));
        // While the mode is set again, the agent's mode update is the confirmation - and only that.
        let mode = Incoming::Notification { method: "session/update".into(), params: json!({ "update": { "sessionUpdate": "current_mode_update", "currentModeId": "plan" } }) };
        assert!(drops_while_replaying(true, false, &mode));
        assert!(!drops_while_replaying(true, true, &mode));
        assert!(drops_while_replaying(true, true, &note));
        assert!(pipe_quiet(1000, 500, 400));
        assert!(!pipe_quiet(1000, 700, 400));
    }

    #[test]
    fn only_settings_the_resume_lost_are_set_again() {
        let saved = Snapshot { mode: Some("plan".into()), model: Some("opus".into()), thought: Some("high".into()) };
        let same = settings_to_reapply(&saved, &saved);
        assert_eq!(same, Snapshot::default());
        let lost = Snapshot { mode: Some("default".into()), model: Some("opus".into()), thought: None };
        let again = settings_to_reapply(&saved, &lost);
        assert_eq!(again, Snapshot { mode: Some("plan".into()), model: None, thought: Some("high".into()) });
        // Nothing saved, nothing to set.
        assert_eq!(settings_to_reapply(&Snapshot::default(), &lost), Snapshot::default());
    }

    #[test]
    fn hibernation_events_are_plain_extensions() {
        let event = ChatEvent { seq: 1, at: 2, body: ChatBody::Ext { method: HIBERNATION_EXT_METHOD.into(), params: json!({ "state": "waking" }) } };
        assert_eq!(serde_json::to_value(&event).unwrap(), json!({ "seq": 1, "at": 2, "kind": "ext", "method": "_flowcode/hibernation", "params": { "state": "waking" } }));
        // An extension never moves the status, so a view that doesn't know it just keeps its state.
        let ext = ChatBody::Ext { method: HIBERNATION_EXT_METHOD.into(), params: Value::Null };
        for before in [ChatStatus::Idle, ChatStatus::Busy, ChatStatus::Waiting] {
            assert_eq!(next_status(before, &ext, false, AcpProtocol::V1), before);
        }
    }
}
