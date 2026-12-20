use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use sysinfo::{Pid, System};
use tauri::{Manager, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
use flowcode_shared::CREATE_NO_WINDOW;

use flowcode_shared::i18n::tr;

use crate::pty::PtyState;
use crate::util::{has_bytes, insert_bounded, lock, now_ms, same_dir, wsl_unc};
use crate::windows::WindowTabs;

pub(crate) mod registry;
mod claude;
pub use self::claude::*;
pub(crate) mod claude_history;
pub use self::claude_history::*;
mod codex;
pub use self::codex::*;
mod history_delete;
pub(crate) mod history_move;
pub use self::history_delete::*;
mod history_titles;
pub use self::history_titles::*;
pub(crate) use self::codex::find_codex_rollout;
use self::codex::{host_live_threads, rollout_meta, rollout_turn_open, thread_names_in};
mod tracker;
pub(crate) mod hibernate;
mod diagnostics;
pub use self::diagnostics::*;
mod wsl;
use self::wsl::{find_wsl_client, wsl_agents, wsl_codex_sessions_root, wsl_live_threads, WSL_SCAN_TTL};

/// Pids of this app's own throwaway `claude -p "/usage"` probes (see
/// `run_claude_usage_probe`), live only for the second or two the probe
/// itself is running. `list_claude_agents` excludes them - Claude Code's own
/// registry has no notion of "interactive session" vs. "one-shot -p query",
/// so without this a usage-popover poll would flash a phantom "agent"
/// session into the sidebar for as long as the probe takes to answer.
#[derive(Default)]
pub struct ProbePids(Mutex<HashSet<u32>>);

impl ProbePids {
    /// Registers the pid of another throwaway one-shot agent run (e.g. dictation cleanup).
    pub fn track(&self, pid: u32) {
        lock(&self.0).insert(pid);
    }
    pub fn untrack(&self, pid: u32) {
        lock(&self.0).remove(&pid);
    }
}

/// Binary names this recognizes as "an AI coding agent" - matched against a
/// process's own name, so a plain shell with no agent running in it just
/// doesn't show up. Only what's honestly knowable
/// from the outside: which CLI is running, where, since when - no notion of
/// "orchestrator vs sub-agent" (that's internal to the CLI itself and isn't
/// exposed by any process-tree signal).
/// Mistral Vibe's `vibe` is a Python console script: on Windows a `vibe.exe`
/// launcher (uv/pip) starting Python, elsewhere a script whose process takes
/// its name - and `vibe-rs` when it runs its Rust TUI.
const AGENT_BINARIES: &[(&str, &str)] =
    &[("claude", "Claude Code"), ("codex", "Codex CLI"), ("vibe", "Mistral Vibe"), ("gemini", "Gemini CLI"), ("opencode", "OpenCode"), ("cline", "Cline")];

/// Matches a normalised process name (see `norm_name`) against `AGENT_BINARIES`
/// - the binary itself, a `<bin>-...` variant of it (`codex-aarch64-apple-darwin`)
/// or `<bin> ...` (a `setproctitle` such as `Vibe CLI`), except for what isn't a
/// session in a terminal: Vibe's editor/desktop servers (`vibe-acp`,
/// `vibe-app-server`) and `codex-acp`, the adapter Flowcode's own chat runs.
fn agent_binary(name: &str) -> Option<(&'static str, &'static str)> {
    if ["vibe-acp", "vibe-app", "codex-acp", "codex-command-runner", "codex-code-mode", "codex-windows-sandbox"]
        .iter()
        .any(|p| name.starts_with(p))
    {
        return None;
    }
    AGENT_BINARIES
        .iter()
        .find(|(bin, _)| name.strip_prefix(bin).is_some_and(|rest| rest.is_empty() || rest.starts_with(['-', ' '])))
        .copied()
}

/// A process name or path reduced to what is compared: last path segment
/// (either slash), lowercase, no extension, no leading dot (`.cline`).
fn norm_name(raw: &str) -> String {
    let lower = raw.trim().trim_matches(['"', '\'']).to_lowercase().replace('\\', "/");
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    let stem = Path::new(base).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| base.to_string());
    stem.trim_start_matches('.').to_string()
}

/// Interpreters a CLI written in JS or Python runs under (a normalised name).
fn is_interpreter(name: &str) -> bool {
    matches!(name, "node" | "bun" | "deno" | "pythonw" | "python")
        || name.strip_prefix("python").is_some_and(|v| v.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
}

/// The npm/pip package (a `node_modules/<pkg>` or `@scope/<pkg>` folder name) of an agent CLI.
fn package_agent(pkg: &str) -> Option<(&'static str, &'static str)> {
    let bin = match pkg {
        "codex" => "codex",
        "gemini-cli" | "gemini" => "gemini",
        "claude-code" | "claude" => "claude",
        "cline" => "cline",
        "opencode-ai" | "opencode" => "opencode",
        "mistral-vibe" | "vibe" => "vibe",
        _ => return None,
    };
    AGENT_BINARIES.iter().find(|(b, _)| *b == bin).copied()
}

/// Which agent the script an interpreter runs belongs to: the script itself, or
/// the package it lives in - never a folder on the way
/// (`/home/u/codex-project/server.js` is no Codex).
fn script_agent(script: &str) -> Option<(&'static str, &'static str)> {
    let script = script.trim_matches(['"', '\'']).to_lowercase().replace('\\', "/");
    let parts: Vec<&str> = script.split('/').collect();
    let stem = |p: &str| p.trim_end_matches(".exe").trim_end_matches(".mjs").trim_end_matches(".cjs").trim_end_matches(".js").trim_end_matches(".py").to_string();
    parts.last().and_then(|p| agent_binary(&stem(p))).or_else(|| {
        parts.windows(2).find_map(|w| if w[0] == "node_modules" || w[0].starts_with('@') { package_agent(w[1]) } else { None })
    })
}

/// Which agent CLI a process is, from what is known of it (`name`: its
/// process name; `exe`: its executable; `argv`: its command line, program first).
/// - the provider-launch shim (`flowcode --flowcode-provider <cli> ...`) is that CLI;
/// - the name, the exe's file name or `argv[0]` (a `process.title` rewrite) is the binary;
/// - an interpreter (`node`, `bun`, `deno`, `python*`) is judged by the first
///   argument that isn't a flag: its script or npm package;
/// - Claude Code's native build lives at `.../claude/versions/<n>`.
fn classify(name: &str, exe: Option<&Path>, argv: &[String]) -> Option<(&'static str, &'static str)> {
    if let Some(cli) = argv.iter().position(|a| a == crate::provider_launcher::ARGUMENT).and_then(|i| argv.get(i + 1)) {
        if let Some(found) = AGENT_BINARIES.iter().find(|(bin, _)| *bin == cli.as_str()) {
            return Some(*found);
        }
    }
    // Background servers a CLI starts (and may leave behind, orphaned, still
    // carrying the tab's FLOWCODE_PTY_ID): not a session in a terminal.
    if argv.iter().skip(1).any(|a| matches!(a.as_str(), "app-server" | "mcp-server" | "--cline-hub-daemon")) {
        return None;
    }
    let argv0 = argv.first().map(|a| a.trim().trim_matches(['"', '\'']).to_lowercase().replace('\\', "/"));
    let names = [
        Some(norm_name(name)),
        exe.and_then(|p| p.file_name()).map(|n| norm_name(&n.to_string_lossy())),
        argv0.as_deref().map(norm_name),
    ];
    if let Some(found) = names.iter().flatten().find_map(|n| agent_binary(n)) {
        return Some(found);
    }
    // `setproctitle` can put the whole title ("Vibe CLI", "claude --resume") in argv[0].
    if let Some(found) = argv0.as_deref().and_then(agent_binary) {
        return Some(found);
    }
    if names.iter().flatten().any(|n| is_interpreter(n)) {
        let script = argv.iter().skip(1).map(String::as_str).find(|a| !a.trim_matches(['"', '\'']).starts_with('-'));
        if let Some(found) = script.and_then(script_agent) {
            return Some(found);
        }
    }
    let exe_path = exe?.to_string_lossy().to_lowercase().replace('\\', "/");
    let (dir, file) = exe_path.rsplit_once('/')?;
    let version = file.trim_end_matches(".exe");
    (dir.ends_with("/claude/versions") && version.starts_with(|c: char| c.is_ascii_digit()) && version.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        .then(|| AGENT_BINARIES[0])
}

#[derive(Serialize, Clone, Default)]
pub struct AgentSession {
    /// The app's own pty session id - lets the frontend match this back to
    /// whichever terminal tab owns that pty.
    pub(crate) pty_id: String,
    /// Short id of the matched binary (`"claude"` / `"codex"` / `"vibe"`), for icon/theming.
    pub(crate) cli: String,
    cli_label: String,
    pub(crate) pid: u32,
    /// Unix milliseconds, when the OS exposes a start time - the frontend
    /// uses this to show how long the agent has been running.
    pub(crate) started_at: Option<u64>,
    /// Set when the agent runs inside WSL: the distro, and the agent's own
    /// (Linux) working directory - `pid` is then a Linux pid.
    pub(crate) wsl_distro: Option<String>,
    pub(crate) cwd: Option<String>,
    /// The window and tab showing this session, as that window last reported
    /// them (see windows.rs's `window_report_tabs`) - any window's Agents
    /// panel can list, and jump to, an agent in another window.
    window: Option<String>,
    tab_id: Option<String>,
    tab_label: Option<String>,
    pub(crate) tab_cwd: Option<String>,
    /// The agent's own session, when it can be read (Claude Code's registry
    /// entry - see `claude_registry_entry` - a Codex live thread, or the Vibe
    /// session last written in its folder - see `vibe::live_session_in`): its id,
    /// its name (the title the CLI gave it, or the one the user renamed it
    /// to) and "busy"/"idle" - plus "waiting" (on the user) for Claude Code.
    pub(crate) session_id: Option<String>,
    session_name: Option<String>,
    pub(crate) status: Option<String>,
    /// The account profile the tab runs under (`None`: the default one, and
    /// always for agents inside WSL).
    pub(crate) profile: Option<String>,
}

/// What `probe_process` made of a process.
enum Probe {
    Hit(&'static str, &'static str),
    /// Another Flowcode instance (say `tauri dev` of this very app) is its own
    /// world: the `claude` probes and sessions it spawns aren't this tab's agent.
    OtherFlowcode,
    No,
}

/// Judges one process with `classify`, on both its (possibly stale) cached name
/// and its exe. `fresh_comm`: on Linux sysinfo's name is never refreshed after an
/// `exec`/`prctl`, so the pid's `/proc/<pid>/comm` is read too (cheap; only
/// meant for the few processes in a tab's tree).
fn probe_process(process: &sysinfo::Process, fresh_comm: Option<Pid>) -> Probe {
    static OWN_NAME: LazyLock<Option<String>> = LazyLock::new(|| {
        std::env::current_exe().ok().and_then(|p| p.file_stem().map(|s| s.to_string_lossy().to_lowercase()))
    });
    let argv: Vec<String> = process.cmd().iter().map(|a| a.to_string_lossy().into_owned()).collect();
    let raw_name = process.name().to_string_lossy().into_owned();
    // The provider-launch shim is Flowcode too, but it's this tab's CLI on its
    // way in (its parent on Windows): `classify` reads the CLI off its argument.
    if !argv.iter().any(|a| a == crate::provider_launcher::ARGUMENT) {
        if let Some(own) = OWN_NAME.as_deref() {
            let exe_name = process.exe().and_then(|p| p.file_name()).map(|n| norm_name(&n.to_string_lossy()));
            if norm_name(&raw_name) == own || exe_name.as_deref() == Some(own) {
                return Probe::OtherFlowcode;
            }
        }
    }
    if let Some((bin, label)) = classify(&raw_name, process.exe(), &argv) {
        return Probe::Hit(bin, label);
    }
    #[cfg(target_os = "linux")]
    if let Some(pid) = fresh_comm {
        if let Ok(comm) = std::fs::read_to_string(format!("/proc/{}/comm", pid.as_u32())) {
            let comm = comm.trim();
            if !comm.is_empty() && comm != raw_name {
                if let Some((bin, label)) = classify(comm, process.exe(), &argv) {
                    return Probe::Hit(bin, label);
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = fresh_comm;
    Probe::No
}

/// BFS over `root_pid` and its descendants (a pty's shell may exec an agent),
/// returning the first process `classify` takes for a known agent CLI - a check
/// on the process's name, exe and command line, not a guess at what it's
/// doing, so an unrelated process that happens to also be named "claude" would
/// still show up; that's an acceptable false positive for a dev tool like this one.
fn find_agent(
    sys: &System,
    root_pid: Pid,
    children_of: &HashMap<Pid, Vec<Pid>>,
) -> Option<(&'static str, &'static str, u32, Option<u64>)> {
    let mut queue: VecDeque<Pid> = VecDeque::new();
    queue.push_back(root_pid);
    let mut visited: HashSet<Pid> = HashSet::new();
    // The provider-launch shim names the CLI, but on Windows the real CLI is
    // its child - the pid the Claude registry and Cline's store know. Keep the
    // shim only for until that child shows up.
    let mut shim: Option<AgentHit> = None;

    while let Some(pid) = queue.pop_front() {
        if !visited.insert(pid) {
            continue;
        }
        if let Some(process) = sys.process(pid) {
            match probe_process(process, Some(pid)) {
                Probe::Hit(bin, label) => {
                    let hit = (bin, label, pid.as_u32(), process.start_time().checked_mul(1000));
                    if !is_shim(process) {
                        return Some(hit);
                    }
                    shim.get_or_insert(hit);
                }
                Probe::OtherFlowcode => continue,
                Probe::No => {}
            }
        }
        if let Some(children) = children_of.get(&pid) {
            for &child in children {
                queue.push_back(child);
            }
        }
    }
    shim
}

/// Whether `process` is the provider-launch shim (`flowcode --flowcode-provider ...`).
fn is_shim(process: &sysinfo::Process) -> bool {
    process.cmd().iter().any(|a| a == crate::provider_launcher::ARGUMENT)
}

/// Whether `pid` runs under another Flowcode instance (not this process).
fn under_other_flowcode(sys: &System, pid: Pid) -> bool {
    let own_pid = std::process::id();
    let mut current = sys.process(pid).and_then(|p| crate::system::live_parent(sys, p));
    for _ in 0..64 {
        let Some(parent) = current.and_then(|c| sys.process(c)) else { return false };
        if parent.pid().as_u32() != own_pid && matches!(probe_process(parent, None), Probe::OtherFlowcode) {
            return true;
        }
        current = crate::system::live_parent(sys, parent);
    }
    false
}

/// Whether one of `set` is an ancestor of `pid`.
fn has_ancestor_in(sys: &System, pid: Pid, set: &HashSet<Pid>) -> bool {
    let mut current = sys.process(pid).and_then(|p| crate::system::live_parent(sys, p));
    for _ in 0..64 {
        let Some(parent) = current else { return false };
        if set.contains(&parent) {
            return true;
        }
        current = sys.process(parent).and_then(|p| crate::system::live_parent(sys, p));
    }
    false
}

type AgentHit = (&'static str, &'static str, u32, Option<u64>);

/// For the tabs (`unmatched`: pty ids) whose shell tree held no agent: the
/// agent processes anywhere in the table (not already `claimed` by another tab)
/// whose environment carries the tab's `FLOWCODE_PTY_ID` - the tag every pty
/// child inherits. Catches what the tree misses (Git Bash's MSYS fork leaves
/// the agent with a dead parent pid, launchers that exit). Of several in one
/// tab the oldest that isn't a descendant of another wins (the launcher).
/// Environments are read only for those few candidates.
fn env_tag_fallback(sys: &mut System, unmatched: &HashSet<String>, claimed: &HashSet<u32>) -> Vec<(String, AgentHit)> {
    let candidates: Vec<(Pid, &'static str, &'static str)> = {
        let table: &System = sys;
        table
            .processes()
            .iter()
            .filter(|(pid, _)| !claimed.contains(&pid.as_u32()))
            .filter_map(|(pid, p)| match probe_process(p, None) {
                Probe::Hit(bin, label) => Some((*pid, bin, label)),
                _ => None,
            })
            .filter(|(pid, _, _)| !under_other_flowcode(table, *pid))
            .collect()
    };
    if candidates.is_empty() {
        return Vec::new();
    }
    let pids: Vec<Pid> = candidates.iter().map(|c| c.0).collect();
    crate::system::refresh_environ(sys, &pids);
    let prefix = format!("{}=", crate::pty::PTY_ID_ENV);
    let mut by_tab: HashMap<String, Vec<(Pid, u64, &'static str, &'static str)>> = HashMap::new();
    for (pid, bin, label) in candidates {
        let Some(process) = sys.process(pid) else { continue };
        // Only this one variable is kept from the environment.
        let Some(tag) = process.environ().iter().find_map(|e| e.to_str().and_then(|e| e.strip_prefix(prefix.as_str()))) else {
            continue;
        };
        if unmatched.contains(tag) {
            by_tab.entry(tag.to_string()).or_default().push((pid, process.start_time(), bin, label));
        }
    }
    let mut found = Vec::new();
    for (pty_id, list) in by_tab {
        // The real CLI over the shim that launched it (see `find_agent`).
        let real: Vec<_> = list.iter().copied().filter(|c| sys.process(c.0).is_none_or(|p| !is_shim(p))).collect();
        let list = if real.is_empty() { list } else { real };
        let set: HashSet<Pid> = list.iter().map(|c| c.0).collect();
        let best = list
            .iter()
            .filter(|(pid, ..)| !has_ancestor_in(sys, *pid, &set))
            .min_by_key(|(pid, start, ..)| (*start, pid.as_u32()));
        if let Some(&(pid, start, bin, label)) = best {
            found.push((pty_id, (bin, label, pid.as_u32(), start.checked_mul(1000))));
        }
    }
    found
}

/// One entry per terminal tab that currently has a recognized agent CLI
/// running somewhere in its shell's process tree (the agent itself, or any
/// of its own descendants aren't included - just the first match closest to
/// the shell, since that's the process the tab is actually "running").
///
/// Async: a full process-table refresh takes tens of milliseconds (more on
/// Windows) and this is polled every few seconds - on the UI thread that
/// shows up as periodic stutter.
#[tauri::command]
pub async fn list_agent_sessions(app: tauri::AppHandle) -> Result<Vec<AgentSession>, String> {
    collect_agent_sessions(&app).await
}

/// Ends the agent running in this app's pty `pty_id` (its whole process
/// tree) and resolves once it is gone, or after a few seconds: the
/// terminal-to-chat handoff awaits it so the chat's agent never resumes a
/// session the terminal still holds. Only an agent found under one of our
/// ptys, never an arbitrary pid; not one inside WSL (`pid` is a Linux pid).
#[tauri::command]
pub async fn end_pty_agent(app: tauri::AppHandle, pty_id: String) -> Result<(), String> {
    let sessions = collect_agent_sessions(&app).await?;
    let Some(pid) = sessions.iter().find(|s| s.pty_id == pty_id && s.wsl_distro.is_none()).map(|s| s.pid) else {
        return Ok(());
    };
    crate::blocking(move || {
        crate::chat::kill_tree(pid);
        let target = Pid::from_u32(pid);
        let mut sys = System::new();
        for _ in 0..50 {
            sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), true);
            if sys.process(target).is_none() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        Ok(())
    })
    .await
}

/// Whether a session of `cli` has a transcript on disk that `claude --resume` /
/// `codex resume` / an ACP `session/load` can open. A session nobody has
/// prompted yet (a fresh chat, or a terminal agent just started) has none, and
/// resuming it fails: the terminal/chat switch starts a fresh agent instead.
/// Codex writes the rollout file as soon as the session opens, so for it the
/// file must also hold a turn. Agents other than Claude and Codex report `true` (not checked).
#[tauri::command]
pub async fn agent_session_saved(app: tauri::AppHandle, cli: String, session_id: String, profile: Option<String>) -> Result<bool, String> {
    if !is_safe_session_id(&session_id) {
        return Ok(false);
    }
    let Some(dirs) = crate::profiles::dirs(&app, profile.as_deref()) else { return Ok(true) };
    crate::blocking(move || {
        Ok(match cli.as_str() {
            "claude" => crate::homectx::read_dir(&dirs.claude.join("projects"))
                .map(|folders| folders.flatten().any(|f| f.path().join(format!("{session_id}.jsonl")).is_file()))
                .unwrap_or(false),
            "codex" => codex::find_codex_rollout(&dirs.codex.join("sessions"), &session_id).is_some_and(|path| codex::rollout_has_turn(&path)),
            "opencode" => crate::opencode_db::session_saved(&dirs.opencode_db, &session_id),
            "cline" => crate::cline_db::session_saved(&dirs.cline, &session_id),
            _ => true,
        })
    })
    .await
}

/// The body of `list_agent_sessions`, also used by the remote-access server
/// (remote.rs) to tell a phone which tab runs which agent.
pub(crate) async fn collect_agent_sessions(app: &tauri::AppHandle) -> Result<Vec<AgentSession>, String> {
    let pty_state = app.state::<PtyState>();
    let window_tabs = app.state::<WindowTabs>();
    let shell_pids = pty_state.shell_pids();
    let live_ptys: HashSet<String> = shell_pids.iter().map(|(id, _)| id.clone()).collect();
    if shell_pids.is_empty() {
        return Ok(tracker::apply(Vec::new(), &live_ptys));
    }
    let tabs = window_tabs.by_pty();
    let profiles: HashMap<String, Option<String>> = shell_pids
        .iter()
        .map(|(pty_id, _)| (pty_id.clone(), crate::pty::profile_of(&pty_state, pty_id)))
        .collect();
    // On a host with accounts each terminal's agent keeps its files in its account's home: the tabs are looked
    // through per home (one group, the process's own, anywhere else).
    let mut by_home: Vec<(Option<PathBuf>, Vec<(String, u32)>)> = Vec::new();
    for tab in shell_pids {
        let home = crate::headless::pty_home(&tab.0);
        match by_home.iter_mut().find(|(h, _)| *h == home) {
            Some((_, group)) => group.push(tab),
            None => by_home.push((home, vec![tab])),
        }
    }
    // Threads a chat owns are not a terminal tab's.
    let chat_ids = app.state::<crate::chat::ChatState>().live_session_ids();
    let app = app.clone();
    let mut sessions = crate::blocking(move || {
        let mut detected = Vec::new();
        for (home, group) in by_home {
            detected.extend(crate::homectx::run(home, || find_agent_sessions(group, &ProfileHomes::of(&app), &profiles, &chat_ids)));
        }
        Ok(tracker::apply(detected, &live_ptys))
    })
    .await?;
    for session in &mut sessions {
        if let Some((window, tab)) = tabs.get(&session.pty_id) {
            session.window = Some(window.clone());
            session.tab_id = Some(tab.tab_id.clone());
            session.tab_label = Some(tab.label.clone());
            session.tab_cwd = Some(tab.cwd.clone());
        }
    }
    Ok(sessions)
}

/// The three CLI folders of every account profile, default first - what the
/// readers below look through so a session of any profile is found.
struct ProfileHomes {
    /// (profile, Claude config dir)
    claude: Vec<(Option<String>, PathBuf)>,
    codex: Vec<(Option<String>, PathBuf)>,
    vibe: Vec<(Option<String>, PathBuf)>,
    /// (profile, `opencode.db`)
    opencode: Vec<(Option<String>, PathBuf)>,
    /// (profile, Cline home)
    cline: Vec<(Option<String>, PathBuf)>,
}

impl ProfileHomes {
    fn of(app: &tauri::AppHandle) -> Self {
        let mut homes = ProfileHomes { claude: Vec::new(), codex: Vec::new(), vibe: Vec::new(), opencode: Vec::new(), cline: Vec::new() };
        for (profile, dirs) in crate::profiles::all_dirs(app) {
            homes.claude.push((profile.clone(), dirs.claude));
            homes.codex.push((profile.clone(), dirs.codex));
            homes.vibe.push((profile.clone(), dirs.vibe));
            homes.opencode.push((profile.clone(), dirs.opencode_db));
            homes.cline.push((profile, dirs.cline));
        }
        homes
    }

    fn vibe_of(&self, profile: &Option<String>) -> Option<&Path> {
        self.vibe.iter().find(|(p, _)| p == profile).map(|(_, h)| h.as_path())
    }

    fn cline_of(&self, profile: &Option<String>) -> Option<&Path> {
        self.cline.iter().find(|(p, _)| p == profile).map(|(_, h)| h.as_path())
    }

    fn opencode_of(&self, profile: &Option<String>) -> Option<&Path> {
        self.opencode.iter().find(|(p, _)| p == profile).map(|(_, h)| h.as_path())
    }
}

fn find_agent_sessions(
    shell_pids: Vec<(String, u32)>,
    homes: &ProfileHomes,
    profiles: &HashMap<String, Option<String>>,
    chat_ids: &HashSet<String>,
) -> Vec<AgentSession> {
    let (mut sessions, codex_tabs, vibe_tabs, opencode_tabs, cline_tabs, wsl_tabs) = crate::system::with_processes_mut(|sys| {
        let mut children_of: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (pid, process) in sys.processes() {
            if let Some(parent) = crate::system::live_parent(sys, process) {
                children_of.entry(parent).or_default().push(*pid);
            }
        }

        let mut hits: Vec<(String, AgentHit)> = Vec::new();
        let mut unmatched: HashSet<String> = HashSet::new();
        // Distro -> the tabs whose agent can only be found inside it.
        let mut wsl_tabs: HashMap<Option<String>, HashSet<String>> = HashMap::new();
        for (pty_id, shell_pid) in shell_pids {
            let root = Pid::from_u32(shell_pid);
            if let Some(hit) = find_agent(sys, root, &children_of) {
                hits.push((pty_id, hit));
            } else if let Some(distro) = find_wsl_client(sys, root, &children_of) {
                wsl_tabs.entry(distro).or_default().insert(pty_id);
            } else {
                unmatched.insert(pty_id);
            }
        }
        if !unmatched.is_empty() {
            let claimed: HashSet<u32> = hits.iter().map(|(_, h)| h.2).collect();
            hits.extend(env_tag_fallback(sys, &unmatched, &claimed));
        }

        let mut sessions = Vec::new();
        let mut codex_tabs: Vec<usize> = Vec::new();
        let mut vibe_tabs: Vec<usize> = Vec::new();
        let mut opencode_tabs: Vec<usize> = Vec::new();
        let mut cline_tabs: Vec<usize> = Vec::new();
        for (pty_id, (cli, cli_label, pid, started_at)) in hits {
            let cwd = sys
                .process(Pid::from_u32(pid))
                .and_then(|p| p.cwd())
                .map(|c| c.to_string_lossy().trim_end_matches(['\\', '/']).to_string());
            let profile = profiles.get(&pty_id).cloned().flatten();
            let session = AgentSession {
                pty_id,
                cli: cli.to_string(),
                cli_label: cli_label.to_string(),
                pid,
                started_at,
                cwd: cwd.clone(),
                profile: profile.clone(),
                ..AgentSession::default()
            };
            if cli == "codex" {
                // Threads are paired with the tabs below, once all are known.
                codex_tabs.push(sessions.len());
            } else if cli == "vibe" {
                vibe_tabs.push(sessions.len());
            } else if cli == "opencode" {
                opencode_tabs.push(sessions.len());
            } else if cli == "cline" {
                cline_tabs.push(sessions.len());
            }
            sessions.push(session);
        }
        (sessions, codex_tabs, vibe_tabs, opencode_tabs, cline_tabs, wsl_tabs)
    });
    // Registry/transcript reads can be slow: no filesystem I/O under the process lock.
    // Each reader is isolated: a panic in one leaves the sessions bare, not the call failed.
    isolated("claude registry", || {
        for session in &mut sessions {
            if !matches!(session.cli.as_str(), "codex" | "vibe" | "opencode" | "cline") {
                if let Some(entry) = claude_registry_entry(session.pid, &homes.claude) {
                    session.apply_claude_entry(&entry);
                }
            }
        }
    });
    if !codex_tabs.is_empty() {
        isolated("codex threads", || {
            assign_codex_threads(&mut sessions, &codex_tabs, &host_live_threads(&homes.codex), chat_ids);
        });
    }
    // Newest process first, so it takes the newest session; each session once.
    let mut claimed = chat_ids.clone();
    isolated("vibe sessions", || {
        claim_live_sessions(&mut sessions, vibe_tabs, &mut claimed, |s, claimed| {
            let home = homes.vibe_of(&s.profile)?;
            crate::vibe::live_session_in(home, s.cwd.as_deref()?, s.started_at, claimed)
        });
    });
    isolated("opencode sessions", || {
        claim_live_sessions(&mut sessions, opencode_tabs, &mut claimed, |s, claimed| {
            let db = homes.opencode_of(&s.profile)?;
            crate::opencode_db::live_session_in(db, s.cwd.as_deref()?, s.started_at, claimed)
        });
    });
    isolated("cline sessions", || {
        claim_live_sessions(&mut sessions, cline_tabs, &mut claimed, |s, claimed| {
            let home = homes.cline_of(&s.profile)?;
            crate::cline_db::live_session_in(home, s.pid, s.cwd.as_deref()?, s.started_at, claimed)
        });
    });
    // This runs `wsl.exe`, also outside the process table's lock.
    for (distro, pty_ids) in wsl_tabs {
        isolated("wsl agents", || sessions.extend(wsl_agents(distro.as_deref(), &pty_ids, chat_ids)));
    }
    sessions
}

/// Runs one enrichment step, logging (not propagating) a panic.
fn isolated(what: &str, step: impl FnOnce()) {
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(step)).is_err() {
        eprintln!("[agent-detection] {what}: reader panicked, sessions left un-enriched");
    }
}

/// Pairs the tabs (`tabs`: indexes into `sessions`) of an agent that keeps its own session store
/// (Vibe, OpenCode, Cline) with their live sessions, as `find` looks them up. Newest process first, so
/// it takes the newest session; each session once (`claimed` grows with the ones taken).
fn claim_live_sessions(
    sessions: &mut [AgentSession],
    mut tabs: Vec<usize>,
    claimed: &mut HashSet<String>,
    find: impl Fn(&AgentSession, &HashSet<String>) -> Option<(String, Option<String>, &'static str)>,
) {
    tabs.sort_by_key(|&i| std::cmp::Reverse(sessions[i].started_at));
    for i in tabs {
        if let Some(found) = find(&sessions[i], claimed) {
            claimed.insert(found.0.clone());
            sessions[i].apply_live_session(found);
        }
    }
}

/// Gives each Codex tab (`tabs`: indexes into `sessions`) its own live thread.
/// Codex doesn't say which process holds which thread, so tabs sharing a
/// folder and profile used to all be handed the folder's latest thread - one
/// working made every one of them look busy. Within such a group the tabs are
/// paired with distinct threads in creation order (process start time against
/// thread id, which Codex generates time-ordered); a tab left without a thread
/// (just started, nothing written yet) is the newest one. Threads in `skip`
/// belong to a chat (codex-acp writes them in the same Codex home) and are left out.
/// Groups with a thread of their own profile go first; the others fall back to
/// any profile's thread in the folder, but never to one already taken.
fn assign_codex_threads(sessions: &mut [AgentSession], tabs: &[usize], threads: &[LiveThread], skip: &HashSet<String>) {
    let mut groups: HashMap<(Option<String>, String), Vec<usize>> = HashMap::new();
    for &i in tabs {
        let key = (sessions[i].profile.clone(), sessions[i].cwd.clone().unwrap_or_default());
        groups.entry(key).or_default().push(i);
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.sort_by(|a, b| a.0.cmp(&b.0));
    let mut claimed: HashSet<String> = HashSet::new();
    let mut pending = Vec::new();
    for pass in 0..2 {
        let groups = if pass == 0 { std::mem::take(&mut groups) } else { std::mem::take(&mut pending) };
        for (key, mut members) in groups {
            let (profile, cwd) = &key;
            let in_dir = |own: bool| -> Vec<&LiveThread> {
                threads
                    .iter()
                    .filter(|t| !skip.contains(&t.id) && !claimed.contains(&t.id))
                    .filter(|t| (!own || t.profile == *profile) && same_dir(&t.cwd, cwd))
                    .collect()
            };
            let mut candidates = in_dir(true);
            if candidates.is_empty() {
                if pass == 0 {
                    pending.push((key, members));
                    continue;
                }
                candidates = in_dir(false);
            }
            // More threads than tabs (Codex open elsewhere too): the busiest recent ones.
            candidates.sort_by_key(|t| std::cmp::Reverse(t.updated_at));
            candidates.truncate(members.len());
            candidates.sort_by(|a, b| a.id.cmp(&b.id));
            members.sort_by_key(|&i| sessions[i].started_at);
            let taken: Vec<String> = candidates.iter().map(|t| t.id.clone()).collect();
            for (&i, thread) in members.iter().zip(candidates) {
                sessions[i].apply_thread(thread);
            }
            claimed.extend(taken);
        }
    }
}

/// Whether a session id read from disk (a transcript's file name, a field
/// inside it, an agent's registry) is fit to be pasted into a
/// `claude --resume <id>` / `codex resume <id>` command line typed into a
/// shell: a planted `x;calc.jsonl` must not become shell syntax. Real ids are
/// UUIDs or short slugs, so anything outside `[A-Za-z0-9_-]{1,128}` is dropped.
pub(crate) fn is_safe_session_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl AgentSession {
    /// Id, name and "busy"/"waiting"/"idle" from a Claude Code registry
    /// entry (see `claude_registry_entry`).
    fn apply_claude_entry(&mut self, entry: &serde_json::Value) {
        let text = |key: &str| entry.get(key).and_then(|v| v.as_str()).map(str::to_string);
        self.session_id = text("sessionId").filter(|id| is_safe_session_id(id));
        self.session_name = text("name");
        self.status = text("status");
    }

    /// Id, name and status of a live session from an agent's own store (Vibe, OpenCode, Cline).
    fn apply_live_session(&mut self, (id, name, status): (String, Option<String>, &'static str)) {
        self.session_id = Some(id).filter(|id| is_safe_session_id(id));
        self.session_name = name;
        self.status = Some(status.to_string());
    }

    fn apply_thread(&mut self, thread: &LiveThread) {
        self.session_id = Some(thread.id.clone()).filter(|id| is_safe_session_id(id));
        self.session_name = thread.name.clone();
        self.status = Some(thread.status().to_string());
    }
}

/// A Codex thread open right now - somewhere: a tab of this window, of
/// another Flowcode, or any other terminal.
#[derive(Clone)]
struct LiveThread {
    id: String,
    cwd: String,
    name: Option<String>,
    /// When its rollout was last written (ms).
    updated_at: Option<u64>,
    /// Whether a turn is under way, from the rollout's own events (see
    /// `rollout_turn_open`) - `None` when they couldn't be read.
    turn_open: Option<bool>,
    wsl_distro: Option<String>,
    /// The Flowcode tab running it, when that tab says so (see `PTY_ID_ENV`).
    pty_id: Option<String>,
    /// The account profile whose Codex home holds it (`None`: default / WSL).
    profile: Option<String>,
}

/// How recently a thread must have written its rollout to count as working,
/// when its turn events can't be read.
const BUSY_WINDOW_MS: u64 = 8_000;

impl LiveThread {
    fn status(&self) -> &'static str {
        if let Some(open) = self.turn_open {
            return if open { "busy" } else { "idle" };
        }
        let now = now_ms();
        match self.updated_at {
            Some(at) if now.saturating_sub(at) < BUSY_WINDOW_MS => "busy",
            _ => "idle",
        }
    }
}

/// Walks a JSONL file's lines from the end, `visit` returning the first
/// `Some` to stop. Reads `chunk` bytes at a time and gives up after
/// `max_scan` bytes, since a transcript can be huge and what's wanted is
/// almost always near the end.
pub(crate) fn scan_lines_backwards<T>(
    path: &Path,
    chunk: u64,
    max_scan: u64,
    mut visit: impl FnMut(&[u8]) -> Option<T>,
) -> Option<T> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut end = len;
    // The line cut off at the start of the previous chunk(s), as the pieces it
    // was read in (nearest to the end of the file first), so a line spanning
    // many chunks is joined once instead of copied again for every chunk.
    let mut carry: Vec<Vec<u8>> = Vec::new();
    while end > 0 && len - end < max_scan {
        let start = end.saturating_sub(chunk);
        let mut buf = vec![0u8; (end - start) as usize];
        file.seek(SeekFrom::Start(start)).ok()?;
        file.read_exact(&mut buf).ok()?;
        // Unless this chunk starts the file, its first line may be partial.
        let first_newline = buf.iter().position(|&b| b == b'\n');
        if start != 0 && first_newline.is_none() {
            carry.push(buf);
            end = start;
            continue;
        }
        for piece in carry.iter().rev() {
            buf.extend_from_slice(piece);
        }
        let (head, lines) = match first_newline {
            Some(i) if start != 0 => (buf[..i].to_vec(), &buf[i + 1..]),
            _ => (Vec::new(), &buf[..]),
        };
        for line in lines.split(|&b| b == b'\n').rev() {
            if let Some(found) = visit(line) {
                return Some(found);
            }
        }
        carry = if head.is_empty() { Vec::new() } else { vec![head] };
        end = start;
    }
    None
}

/// The live thread working in `cwd` - the most recently active one, if a
/// folder has several.
fn thread_in<'a>(threads: &[&'a LiveThread], cwd: &str) -> Option<&'a LiveThread> {
    threads.iter().copied().filter(|t| same_dir(&t.cwd, cwd)).max_by_key(|t| t.updated_at)
}

/// Which agent CLI a Linux process is: by its own name, or - for a Node
/// wrapper (`node .../codex.js`, `node .../claude/cli.js`) or Python
/// (`python .../bin/vibe`) - by the script it runs. `argv` is /proc's argv
/// flattened into text; `classify` does the judging.
fn agent_of(comm: &str, argv: &str) -> Option<(&'static str, &'static str)> {
    // Preserve minimally quoted paths, including an interpreter path containing spaces.
    let mut quote = None;
    let argv: Vec<String> = argv
        .split(|c: char| match c {
            '\'' | '"' if quote == Some(c) => {
                quote = None;
                false
            }
            '\'' | '"' if quote.is_none() => {
                quote = Some(c);
                false
            }
            _ => c.is_whitespace() && quote.is_none(),
        })
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    classify(comm, None, &argv)
}

#[cfg(test)]
mod tests {
    use super::{agent_of, rollout_turn_open};
    use super::codex::read_codex_session;
    use super::is_safe_session_id;
    use super::{assign_codex_threads, AgentSession, LiveThread};
    use std::collections::HashSet;

    fn tab(started: u64, cwd: &str) -> AgentSession {
        AgentSession { cli: "codex".into(), started_at: Some(started), cwd: Some(cwd.into()), ..AgentSession::default() }
    }

    fn thread(id: &str, cwd: &str, updated: u64, busy: bool) -> LiveThread {
        LiveThread {
            id: id.into(),
            cwd: cwd.into(),
            name: None,
            updated_at: Some(updated),
            turn_open: Some(busy),
            wsl_distro: None,
            pty_id: None,
            profile: None,
        }
    }

    fn ids(sessions: &[AgentSession]) -> Vec<Option<&str>> {
        sessions.iter().map(|s| s.session_id.as_deref()).collect()
    }

    #[test]
    fn codex_tabs_in_one_folder_get_distinct_threads() {
        let mut s = vec![tab(200, "/p"), tab(100, "/p")];
        let threads = [thread("a", "/p", 5, false), thread("b", "/p", 9, true)];
        assign_codex_threads(&mut s, &[0, 1], &threads, &HashSet::new());
        // Older process, older thread.
        assert_eq!(ids(&s), vec![Some("b"), Some("a")]);
        assert_eq!(s[0].status.as_deref(), Some("busy"));
        assert_eq!(s[1].status.as_deref(), Some("idle"));
    }

    #[test]
    fn extra_threads_keep_the_most_recent() {
        let mut s = vec![tab(100, "/p")];
        let threads = [thread("a", "/p", 1, false), thread("b", "/p", 9, true), thread("c", "/other", 99, true)];
        assign_codex_threads(&mut s, &[0], &threads, &HashSet::new());
        assert_eq!(ids(&s), vec![Some("b")]);
    }

    #[test]
    fn newest_tab_without_thread_gets_none() {
        let mut s = vec![tab(100, "/p"), tab(200, "/p")];
        assign_codex_threads(&mut s, &[0, 1], &[thread("a", "/p", 1, false)], &HashSet::new());
        assert_eq!(ids(&s), vec![Some("a"), None]);
    }

    #[test]
    fn chat_threads_are_left_out() {
        let mut s = vec![tab(100, "/p")];
        let threads = [thread("a", "/p", 1, false), thread("chat", "/p", 9, true)];
        let skip = HashSet::from(["chat".to_string()]);
        assign_codex_threads(&mut s, &[0], &threads, &skip);
        assert_eq!(ids(&s), vec![Some("a")]);
        assert_eq!(s[0].status.as_deref(), Some("idle"));
    }

    #[test]
    fn fallback_never_takes_a_thread_another_group_took() {
        let mut s = vec![tab(100, "/p"), tab(200, "/p")];
        s[1].profile = Some("work".into());
        let mut own = thread("own", "/p", 1, false);
        own.profile = Some("work".into());
        let threads = [own];
        assign_codex_threads(&mut s, &[0, 1], &threads, &HashSet::new());
        assert_eq!(ids(&s), vec![None, Some("own")]);
    }

    #[test]
    fn session_ids_fit_for_a_command_line() {
        for ok in ["0b9c1f0e-8a8e-4c6e-9d1a-2f3b4c5d6e7f", "abc123", "thread_1", &"a".repeat(128)] {
            assert!(is_safe_session_id(ok), "{ok:?}");
        }
        for bad in ["", "x;calc", "a b", "$(rm -rf ~)", "a`b`", "a&b", "a|b", "..", "a/b", "a\\b", "caf\u{e9}", "x\n", &"a".repeat(129)] {
            assert!(!is_safe_session_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn codex_session_with_an_unsafe_id_is_skipped() {
        let dir = std::env::temp_dir().join(format!("flowcode-codex-unsafe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout.jsonl");
        std::fs::write(
            &path,
            r#"{"type":"session_meta","payload":{"id":"x;calc","cwd":"/home/u/p","source":"cli"}}"#,
        )
        .unwrap();
        assert!(read_codex_session(&path, None, None, None).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recognizes_agents_inside_wsl() {
        assert_eq!(agent_of("codex", "codex resume x").map(|a| a.0), Some("codex"));
        assert_eq!(agent_of("claude", "claude").map(|a| a.0), Some("claude"));
        assert_eq!(
            agent_of("node", "node /usr/lib/node_modules/@openai/codex/bin/codex.js").map(|a| a.0),
            Some("codex")
        );
        assert_eq!(
            agent_of("node", "node /home/u/.npm/node_modules/@anthropic-ai/claude-code/cli.js").map(|a| a.0),
            Some("claude")
        );
        assert_eq!(agent_of("vibe", "/home/u/.local/share/uv/tools/mistral-vibe/bin/python /home/u/.local/bin/vibe").map(|a| a.0), Some("vibe"));
        assert_eq!(agent_of("python3", "python3 /home/u/.local/bin/vibe --resume x").map(|a| a.0), Some("vibe"));
        assert_eq!(agent_of("vibe-rs", "vibe-rs").map(|a| a.0), Some("vibe"));
        assert_eq!(agent_of("vibe-app-serv", "/home/u/.local/bin/vibe-app-server"), None);
        assert_eq!(agent_of("node", "node /usr/lib/node_modules/@google/gemini-cli/dist/index.js").map(|a| a.0), Some("gemini"));
        assert_eq!(agent_of("node", "node /usr/bin/gemini").map(|a| a.0), Some("gemini"));
        assert_eq!(agent_of("gemini", "gemini --resume latest").map(|a| a.0), Some("gemini"));
        assert_eq!(super::classify("node", None, &["node".into(), r"C:\Users\u\AppData\Roaming\npm\node_modules\@google\gemini-cli\dist\index.js".into()]).map(|a| a.0), Some("gemini"));
        assert_eq!(super::classify("node", None, &["node".into(), "server.js".into()]), None);
        assert_eq!(agent_of("opencode", "opencode --standalone").map(|a| a.0), Some("opencode"));
        assert_eq!(agent_of("cline", "cline --id abc").map(|a| a.0), Some("cline"));
        assert_eq!(agent_of("node", "node /usr/lib/node_modules/opencode-ai/bin/opencode").map(|a| a.0), Some("opencode"));
        assert_eq!(super::classify("node", None, &["node".into(), r"C:\npm\node_modules\opencode-ai\bin\opencode.js".into()]).map(|a| a.0), Some("opencode"));
        assert_eq!(super::classify("node", None, &["node".into(), "/usr/bin/opencode".into()]).map(|a| a.0), Some("opencode"));
        // OpenCode 2 (npm `@opencode/cli`): a native exe named `opencode.exe` on every OS.
        assert_eq!(super::classify("opencode.exe", None, &["/usr/lib/node_modules/@opencode/cli/bin/opencode.exe".into()]).map(|a| a.0), Some("opencode"));
        assert_eq!(super::classify("node", None, &["node".into(), "/usr/lib/node_modules/@opencode/cli/bin/opencode.exe".into()]).map(|a| a.0), Some("opencode"));
        assert_eq!(super::classify("node", None, &["node".into(), "server.js".into()]), None);
        assert_eq!(agent_of("node", "node server.js"), None);
        assert_eq!(agent_of("node", "node /home/user/codex-project/server.js"), None);
        assert_eq!(agent_of("node", "node /home/u/claude-tools/index.js"), None);
        assert_eq!(agent_of("bash", "bash"), None);
    }

    fn cl(name: &str, exe: Option<&str>, argv: &[&str]) -> Option<&'static str> {
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        super::classify(name, exe.map(std::path::Path::new), &argv).map(|a| a.0)
    }

    #[test]
    fn classify_names_and_titles() {
        assert_eq!(cl("codex.exe", None, &[]), Some("codex"));
        assert_eq!(cl("Codex.EXE", None, &[]), Some("codex"));
        assert_eq!(cl("codex-aarch64-apple-darwin", None, &[]), Some("codex"));
        assert_eq!(cl(".cline", None, &[]), Some("cline"));
        assert_eq!(cl("vibe cli", None, &[]), Some("vibe"));
        assert_eq!(cl("Vibe CLI", None, &[]), Some("vibe"));
        assert_eq!(cl("python3.12", None, &["Vibe CLI"]), Some("vibe"));
        assert_eq!(cl("node", None, &["claude"]), Some("claude"));
        // Stale name, live exe.
        assert_eq!(cl("zsh", Some("/opt/homebrew/Caskroom/codex/codex-aarch64-apple-darwin"), &[]), Some("codex"));
        assert_eq!(cl("2.1.30", Some("/Users/u/.local/share/claude/versions/2.1.30"), &[]), Some("claude"));
        assert_eq!(cl("2.1.30", Some(r"C:\Users\u\AppData\Local\claude\versions\2.1.30"), &[]), Some("claude"));
        assert_eq!(cl("bash", None, &["bash"]), None);
    }

    #[test]
    fn classify_excludes_adapters_and_servers() {
        assert_eq!(cl("vibe-acp", None, &[]), None);
        assert_eq!(cl("vibe-app-server", None, &[]), None);
        assert_eq!(cl("codex-acp", None, &[]), None);
        assert_eq!(cl("codex-acp.exe", Some(r"C:\x\codex-acp.exe"), &[r"C:\x\codex-acp.exe"]), None);
        assert_eq!(cl("codex.exe", None, &["codex.exe", "app-server", "--managed-daemon"]), None);
        assert_eq!(cl("codex", None, &["codex", "mcp-server"]), None);
        assert_eq!(cl("cline.exe", None, &["cline.exe", "--cline-hub-daemon"]), None);
        assert_eq!(cl("codex-command-runner-0.166.0.exe", None, &[]), None);
        assert_eq!(cl("codex-windows-sandbox-setup.exe", None, &[]), None);
        // Only a version-named binary in Claude's versions folder.
        assert_eq!(cl("2.1.30", Some("/Users/u/.local/share/claude/versions/2.1.30"), &[]), Some("claude"));
        assert_eq!(cl("zsh", Some("/Users/u/.local/share/claude/versions/tools/zsh"), &[]), None);
    }

    #[test]
    fn classify_interpreters_look_at_the_script_only() {
        assert_eq!(cl("node", None, &["node", r"C:\nvm4w\nodejs\node_modules\@openai\codex\bin\codex.js"]), Some("codex"));
        assert_eq!(
            cl("node", None, &["node", "--max-old-space-size=8192", "--no-warnings", "/usr/lib/node_modules/@google/gemini-cli/dist/index.js"]),
            Some("gemini")
        );
        assert_eq!(cl("node", None, &["node", "/home/u/codex-project/server.js"]), None);
        assert_eq!(cl("node", None, &["node", "x.js", "gemini"]), None);
        assert_eq!(cl("python3", None, &["python3", "/home/u/.local/bin/vibe"]), Some("vibe"));
        assert_eq!(cl("python3.11", None, &["python3.11", "/home/u/.local/bin/vibe"]), Some("vibe"));
        assert_eq!(cl("bun", None, &["bun", "/x/node_modules/opencode-ai/bin/opencode"]), Some("opencode"));
        assert_eq!(cl("node.exe", None, &["node", "/a/node_modules/@anthropic-ai/claude-code/cli.js"]), Some("claude"));
        assert_eq!(cl("node", None, &["node", "/a/node_modules/mistral-vibe/x.js"]), Some("vibe"));
        assert_eq!(cl("node", None, &["node", "/a/node_modules/cline/dist/cli.js"]), Some("cline"));
        assert_eq!(cl("deno", None, &["deno", "run", "/x/codex.js"]), None);
    }

    #[test]
    fn classify_provider_shim_wins() {
        let shim = ["flowcode", "--flowcode-provider", "codex", "rec", r"C:\x\codex.cmd"];
        assert_eq!(cl("flowcode.exe", None, &shim), Some("codex"));
        assert_eq!(cl("flowcode", None, &["flowcode", "--flowcode-provider", "nope", "rec"]), None);
    }

    #[test]
    fn recognizes_codex_node_scripts() {
        for script in [
            "/usr/lib/node_modules/@openai/codex/bin/cli.js",
            r"C:\npm\node_modules\@openai\codex\bin\codex.js",
            "/usr/bin/codex",
            "codex.js",
            "codex.mjs",
            r#""C:\Program Files\codex.js""#,
        ] {
            let args = ["node", "--no-warnings", "--trace-warnings", "--enable-source-maps", script].map(str::to_string);
            assert_eq!(super::classify("node", None, &args).map(|a| a.0), Some("codex"), "{script}");
        }
        for args in [
            vec!["node"],
            vec!["node", "--no-warnings"],
            vec!["node", "server.js"],
            vec!["node", "server.js", "codex.js"],
            vec!["node", "server.js", "--title=codex"],
            vec!["node", "/npm/@openai/codex-tools/server.js"],
        ] {
            let args: Vec<String> = args.into_iter().map(str::to_string).collect();
            assert_eq!(super::classify("node", None, &args), None, "{args:?}");
        }
    }

    #[test]
    fn recognizes_wsl_agent_scripts_after_interpreter_flags() {
        for (comm, argv, expected) in [
            ("node", "node --no-warnings /usr/lib/node_modules/@openai/codex/bin/codex.js", "codex"),
            ("node", "node --no-warnings --trace-warnings /usr/bin/codex.mjs resume x", "codex"),
            ("node", r#"node --no-warnings "/home/u/my tools/codex.js""#, "codex"),
            ("node", "node --no-warnings '/home/u/my tools/codex.js'", "codex"),
            ("node", r#""/opt/node tools/node" --no-warnings "/home/u/my tools/codex.js""#, "codex"),
            ("node", "node --no-warnings /npm/@anthropic-ai/claude-code/cli.js", "claude"),
            ("node", "node --no-warnings /npm/@google/gemini-cli/dist/index.js", "gemini"),
            ("node", "node --no-warnings /npm/opencode-ai/bin/opencode", "opencode"),
            ("python3", "python3 -u /home/u/.local/bin/vibe", "vibe"),
        ] {
            assert_eq!(agent_of(comm, argv).map(|a| a.0), Some(expected), "{argv}");
        }
        for argv in ["node", "node --no-warnings", "node --no-warnings server.js codex.js", "node --title=codex server.js"] {
            assert_eq!(agent_of("node", argv), None, "{argv}");
        }
    }

    fn rollout(first_line: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "rollout-2026-09-25T20-10-11-{}.jsonl",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, format!("{first_line}\n")).unwrap();
        path
    }

    #[test]
    fn reads_the_thread_id_of_a_codex_session() {
        let path = rollout(
            r#"{"type":"session_meta","payload":{"session_id":"other","id":"thread-1","cwd":"/home/u/p","source":"cli"}}"#,
        );
        let entry = read_codex_session(&path, Some(1), Some("Ubuntu"), None).unwrap();
        assert_eq!(entry.session_id, "thread-1");
        assert_eq!(entry.cwd, "/home/u/p");
        assert_eq!(entry.wsl_distro.as_deref(), Some("Ubuntu"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn skips_codex_subagent_threads() {
        let path = rollout(
            r#"{"type":"session_meta","payload":{"id":"t","parent_thread_id":"p","cwd":"/x","source":{"subagent":{"other":"guardian"}}}}"#,
        );
        assert!(read_codex_session(&path, None, None, None).is_none());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn tells_an_open_turn_from_a_finished_one() {
        let started = r#"{"type":"event_msg","payload":{"type":"task_started","turn_id":"1"}}"#;
        let complete = r#"{"type":"event_msg","payload":{"type":"task_complete","turn_id":"1"}}"#;
        // A long tool output after the turn started, longer than a read chunk,
        // that only mentions the events inside (escaped) text.
        let filler = format!(
            r#"{{"type":"response_item","payload":{{"type":"function_call_output","output":"{} {{\"type\":\"task_complete\"}}"}}}}"#,
            "x".repeat(100 * 1024)
        );
        let path = rollout(r#"{"type":"session_meta","payload":{"id":"t","cwd":"/x"}}"#);
        let append = |line: &str| {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
            writeln!(f, "{line}").unwrap();
        };
        assert_eq!(rollout_turn_open(&path), None);
        append(started);
        append(&filler);
        assert_eq!(rollout_turn_open(&path), Some(true));
        append(complete);
        append(r#"{"type":"event_msg","payload":{"type":"token_count"}}"#);
        assert_eq!(rollout_turn_open(&path), Some(false));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn scans_backwards_across_lines_longer_than_a_chunk() {
        let path = std::env::temp_dir().join(format!("scan-{}.jsonl", uuid::Uuid::new_v4()));
        let long = "x".repeat(1000);
        std::fs::write(&path, format!("first\n{long}\nlast\n")).unwrap();
        for chunk in [7u64, 64, 4096] {
            let mut seen: Vec<Vec<u8>> = Vec::new();
            let none = super::scan_lines_backwards::<()>(&path, chunk, u64::MAX, |l| {
                seen.push(l.to_vec());
                None
            });
            assert!(none.is_none());
            let expected: Vec<&[u8]> = vec![b"", b"last", long.as_bytes(), b"first"];
            assert_eq!(seen.iter().map(Vec::as_slice).collect::<Vec<_>>(), expected, "chunk {chunk}");
        }
        let _ = std::fs::remove_file(path);
    }
}
