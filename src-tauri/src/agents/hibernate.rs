//! Manual "Hibernate agent": ends the agent CLI of a terminal tab (with its MCP
//! servers) to free their memory, keeps the shell, and resumes the session when
//! the tab is used again. Nothing here runs on its own - only a menu action
//! starts it. The input gate and the resume command are in `pty/hibernate.rs`.
//!
//! A tab may be hibernated only when every one of these holds (`verdict`):
//! - it is a plain local shell tab: not WSL (those pids are Linux pids), not
//!   headless, and not a remote (PC to PC) tab - those have no pty here at all;
//! - the agent is **Claude Code** and its session is *verified*: Claude Code's
//!   own registry file for that exact pid names the session (`claude_registry_entry`),
//!   and the transcript exists on disk, so `claude --resume <id>` can open it.
//!   Codex is refused: nothing ties a Codex thread to a process (two Codex in
//!   one folder are paired with threads by start order only, see
//!   `assign_codex_threads`), and resuming the wrong thread would be worse than
//!   not hibernating. Other agents have no verified session link either;
//! - the agent is idle: not working, not waiting on the user (a permission prompt);
//! - nothing runs under the CLI except its MCP servers (see `analyse_tree`).
//!
//! MCP servers are recognised by `mcp_match` (one strict matcher shared with the chats): a direct child of
//! the CLI whose argv is exactly a configured server's command line (the user's, the
//! project's `.mcp.json`, installed plugins' - see `mcp_config::claude_local_server_argvs`),
//! or Flowcode's own `node flowcode-mcp.cjs`, is a server, and so is everything it
//! started (`npx` -> `node` -> the server). Console hosts are ignored. Any
//! other descendant - a shell running a dev server or a build - blocks the
//! action, as does a server the configuration does not list (the safe side).

use super::*;
use std::sync::OnceLock;
use tauri::Emitter;

/// The app, kept so that input arriving at a hibernated tab (see `PtyState::write`) can start its wake-up.
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// How long a resumed agent has to show up again before the wake-up is given up.
const WAKE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

// ---------------------------------------------------------------------------
// Eligibility (pure)
// ---------------------------------------------------------------------------

/// Why a tab's agent can not be hibernated; `code` is what the frontend words.
#[derive(Debug, PartialEq, Clone)]
pub(crate) enum Reason {
    /// Not a plain local tab (WSL, headless, unknown).
    NotLocal,
    /// No agent is running in the tab.
    NoAgent,
    /// Codex: the tab-to-thread link is a guess.
    CodexUnverified,
    /// Another agent CLI: no verified link to a session.
    Unsupported,
    /// The registry does not tie this process to a session.
    Unverified,
    Busy,
    Waiting,
    /// The session has no transcript yet (nothing to resume).
    NoTranscript,
    /// Something other than MCP servers runs under the CLI (its name).
    Children(String),
    /// The CLI was not started by the shell directly or through the provider shim.
    Wrapper(String),
}

impl Reason {
    pub(crate) fn code(&self) -> &'static str {
        match self {
            Reason::NotLocal => "notLocal",
            Reason::NoAgent => "noAgent",
            Reason::CodexUnverified => "codexUnverified",
            Reason::Unsupported => "unsupported",
            Reason::Unverified => "unverified",
            Reason::Busy => "busy",
            Reason::Waiting => "waiting",
            Reason::NoTranscript => "noTranscript",
            Reason::Children(_) => "children",
            Reason::Wrapper(_) => "wrapper",
        }
    }

    fn detail(&self) -> Option<String> {
        match self {
            Reason::Children(name) | Reason::Wrapper(name) => Some(name.clone()),
            _ => None,
        }
    }
}

/// What is known of a tab when deciding.
pub(crate) struct Facts {
    pub(crate) local_shell: bool,
    pub(crate) agent: Option<AgentFacts>,
}

pub(crate) struct AgentFacts {
    pub(crate) cli: String,
    pub(crate) in_wsl: bool,
    pub(crate) session_id: Option<String>,
    pub(crate) status: Option<String>,
    pub(crate) transcript_saved: bool,
    pub(crate) tree: Tree,
}

pub(crate) fn verdict(facts: &Facts) -> Result<(), Reason> {
    if !facts.local_shell {
        return Err(Reason::NotLocal);
    }
    let agent = facts.agent.as_ref().ok_or(Reason::NoAgent)?;
    if agent.in_wsl {
        return Err(Reason::NotLocal);
    }
    match agent.cli.as_str() {
        "claude" => {}
        "codex" => return Err(Reason::CodexUnverified),
        _ => return Err(Reason::Unsupported),
    }
    if agent.session_id.is_none() || agent.tree.launcher.is_none() {
        return Err(Reason::Unverified);
    }
    match agent.status.as_deref() {
        Some("idle") => {}
        Some("waiting") => return Err(Reason::Waiting),
        Some(_) => return Err(Reason::Busy),
        None => return Err(Reason::Unverified),
    }
    if !agent.transcript_saved {
        return Err(Reason::NoTranscript);
    }
    if let Some(name) = &agent.tree.wrapper {
        return Err(Reason::Wrapper(name.clone()));
    }
    if let Some(name) = agent.tree.blockers.first() {
        return Err(Reason::Children(name.clone()));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The process tree (pure)
// ---------------------------------------------------------------------------

/// One process of the tab's tree.
#[derive(Clone, Debug)]
pub(crate) struct Proc {
    pub(crate) pid: u32,
    pub(crate) parent: u32,
    /// Normalised name (`norm_name`).
    pub(crate) stem: String,
    pub(crate) argv: Vec<String>,
    pub(crate) start_time: u64,
    /// The provider-launch shim Flowcode starts agents through.
    pub(crate) is_shim: bool,
    /// Recognised as an agent CLI by `classify`.
    pub(crate) is_agent: bool,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct Tree {
    /// The child of the shell the agent runs under (the agent itself, or the shim / launcher above it):
    /// the root of what hibernation ends. `None` when the agent is not under the shell.
    pub(crate) launcher: Option<u32>,
    /// A process between the shell and the CLI that is neither the CLI, the shim nor an interpreter.
    pub(crate) wrapper: Option<String>,
    /// Names of the processes under the CLI that are not MCP servers.
    pub(crate) blockers: Vec<String>,
}

fn ignorable(stem: &str) -> bool {
    matches!(stem, "conhost" | "openconsole")
}

/// Splits the processes under `shell` into the agent's launcher chain and what runs under the CLI.
/// `procs`: the shell's descendants.
pub(crate) fn analyse_tree(procs: &[Proc], shell: u32, cli: u32, servers: &[Vec<String>]) -> Tree {
    let by_pid: HashMap<u32, &Proc> = procs.iter().map(|p| (p.pid, p)).collect();
    // Up from the CLI to the shell.
    let mut chain: Vec<u32> = Vec::new();
    let mut current = cli;
    let mut reached = false;
    for _ in 0..64 {
        let Some(p) = by_pid.get(&current) else { break };
        chain.push(p.pid);
        if p.parent == shell {
            reached = true;
            break;
        }
        current = p.parent;
    }
    if !reached {
        return Tree::default();
    }
    let launcher = *chain.last().unwrap();
    let mut tree = Tree { launcher: Some(launcher), ..Tree::default() };
    // Between the shell and the CLI only the shim, an agent process or the interpreter it runs under may stand.
    for pid in chain.iter().filter(|&&p| p != cli) {
        let p = by_pid[pid];
        if !(p.is_shim || p.is_agent || is_interpreter(&p.stem)) {
            tree.wrapper = Some(p.stem.clone());
        }
    }
    let chain_set: HashSet<u32> = chain.iter().copied().collect();
    let mut children: HashMap<u32, Vec<&Proc>> = HashMap::new();
    for p in procs {
        children.entry(p.parent).or_default().push(p);
    }
    // The first level under the chain: each is an MCP server (with all it started) or a blocker.
    // The launcher chain's own other children (a shim's helper) count too: they are not the CLI's servers.
    let mut seen: HashSet<u32> = HashSet::new();
    for &link in &chain {
        for child in children.get(&link).into_iter().flatten() {
            if chain_set.contains(&child.pid) || !seen.insert(child.pid) || ignorable(&child.stem) {
                continue;
            }
            if crate::mcp_match::is_mcp_server(&child.argv, servers) {
                continue;
            }
            tree.blockers.push(child.stem.clone());
        }
    }
    tree
}

// ---------------------------------------------------------------------------
// Gathering the facts
// ---------------------------------------------------------------------------

/// What `gather` found out about a tab.
struct Gathered {
    facts: Facts,
    session: Option<AgentSession>,
    /// The CLI's own command line.
    argv: Vec<String>,
    launcher: Option<(u32, u64)>,
    shell_pid: u32,
    cli_pid: u32,
    servers: Vec<Vec<String>>,
}

/// The shell's descendants as `Proc`s, and the CLI's own command line.
fn collect_procs(shell: u32) -> Vec<Proc> {
    // Always a fresh table: what this reads decides whether a tree is killed.
    crate::system::with_processes_fresh(|sys| {
        let mut children_of: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (pid, process) in sys.processes() {
            if let Some(parent) = crate::system::live_parent(sys, process) {
                children_of.entry(parent).or_default().push(*pid);
            }
        }
        let mut out = Vec::new();
        let mut queue: VecDeque<Pid> = VecDeque::from([Pid::from_u32(shell)]);
        let mut visited: HashSet<Pid> = HashSet::new();
        while let Some(pid) = queue.pop_front() {
            if !visited.insert(pid) {
                continue;
            }
            for &child in children_of.get(&pid).into_iter().flatten() {
                if let Some(p) = sys.process(child) {
                    out.push(Proc {
                        pid: child.as_u32(),
                        parent: pid.as_u32(),
                        stem: norm_name(&p.name().to_string_lossy()),
                        argv: p.cmd().iter().map(|a| a.to_string_lossy().into_owned()).collect(),
                        start_time: p.start_time(),
                        is_shim: is_shim(p),
                        is_agent: matches!(probe_process(p, None), Probe::Hit(..)),
                    });
                }
                queue.push_back(child);
            }
        }
        out
    })
}

/// `gather_in` with the home of the terminal's account (see `homectx`).
async fn gather(app: &tauri::AppHandle, pty_id: &str) -> Result<Gathered, String> {
    crate::homectx::scope(crate::headless::pty_home(pty_id), gather_in(app, pty_id)).await
}

async fn gather_in(app: &tauri::AppHandle, pty_id: &str) -> Result<Gathered, String> {
    let pty_state = app.state::<PtyState>();
    let local_shell = pty_state.is_local_shell(pty_id);
    let shell_pid = pty_state.shell_pids().into_iter().find(|(id, _)| id == pty_id).map(|(_, pid)| pid);
    let (Some(shell_pid), true) = (shell_pid, local_shell) else {
        return Ok(Gathered { facts: Facts { local_shell: false, agent: None }, session: None, argv: Vec::new(), launcher: None, shell_pid: 0, cli_pid: 0, servers: Vec::new() });
    };
    let session = collect_agent_sessions(app).await?.into_iter().find(|s| s.pty_id == pty_id);
    let Some(session) = session else {
        return Ok(Gathered { facts: Facts { local_shell: true, agent: None }, session: None, argv: Vec::new(), launcher: None, shell_pid, cli_pid: 0, servers: Vec::new() });
    };
    let transcript_saved = match (&session.session_id, session.cli.as_str()) {
        (Some(id), "claude") => agent_session_saved(app.clone(), "claude".into(), id.clone(), session.profile.clone()).await.unwrap_or(false),
        _ => false,
    };
    let dirs = crate::profiles::dirs(app, session.profile.as_deref());
    let (cwd, profile, cli_pid, in_wsl) = (session.cwd.clone(), session.profile.clone(), session.pid, session.wsl_distro.is_some());
    let (procs, servers) = crate::blocking(move || {
        let procs = collect_procs(shell_pid);
        let servers = match (&dirs, &cwd) {
            (Some(dirs), Some(cwd)) if !in_wsl => {
                let json = crate::agent_insight::claude_global_json(&dirs.claude, profile.as_deref());
                crate::mcp_config::claude_local_server_argvs(&json, &dirs.claude, cwd)
            }
            _ => Vec::new(),
        };
        Ok((procs, servers))
    })
    .await?;
    let tree = analyse_tree(&procs, shell_pid, cli_pid, &servers);
    let launcher = tree.launcher.and_then(|pid| procs.iter().find(|p| p.pid == pid)).map(|p| (p.pid, p.start_time));
    let argv = procs.iter().find(|p| p.pid == cli_pid).map(|p| p.argv.clone()).unwrap_or_default();
    let facts = Facts {
        local_shell: true,
        agent: Some(AgentFacts {
            cli: session.cli.clone(),
            in_wsl,
            session_id: session.session_id.clone(),
            status: session.status.clone(),
            transcript_saved,
            tree,
        }),
    };
    Ok(Gathered { facts, session: Some(session), argv, launcher, shell_pid, cli_pid, servers })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HibernateCheck {
    /// The agent can be hibernated now.
    pub ok: bool,
    /// The tab's agent is hibernated (or waking): the menu offers to wake it.
    pub hibernated: bool,
    /// Why not (see `Reason::code`), when neither.
    pub reason: Option<&'static str>,
    /// The process that stands in the way, for `children` / `wrapper`.
    pub detail: Option<String>,
    pub cli: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HibernationEvent<'a> {
    pty_id: &'a str,
    /// "asleep" | "waking" | "awake"
    state: &'static str,
    /// Why it ended up awake without the agent, or what was lost: "shellBusy", "noComeback", "inputDropped".
    notice: Option<&'static str>,
}

fn emit_state(app: &tauri::AppHandle, pty_id: &str, state: &'static str, notice: Option<&'static str>) {
    let _ = app.emit("agent-hibernation", HibernationEvent { pty_id, state, notice });
}

/// Whether the tab's agent can be hibernated, for its menu.
#[tauri::command]
pub async fn agent_hibernate_check(app: tauri::AppHandle, pty_id: String) -> Result<HibernateCheck, String> {
    if app.state::<PtyState>().is_paused(&pty_id) {
        return Ok(HibernateCheck { ok: false, hibernated: true, reason: None, detail: None, cli: None, session_id: None });
    }
    let g = gather(&app, &pty_id).await?;
    let (cli, session_id) = g.session.as_ref().map(|s| (Some(s.cli.clone()), s.session_id.clone())).unwrap_or((None, None));
    Ok(match verdict(&g.facts) {
        Ok(()) => HibernateCheck { ok: true, hibernated: false, reason: None, detail: None, cli, session_id },
        Err(reason) => HibernateCheck { ok: false, hibernated: false, reason: Some(reason.code()), detail: reason.detail(), cli, session_id },
    })
}

/// Ends the tab's agent (the whole tree under the shell's child) and keeps the
/// shell. `resume_base`: the resume command as the frontend's `resumeCommand`
/// builds it; it is verified against the session found here before it is kept.
#[tauri::command]
pub async fn agent_hibernate(app: tauri::AppHandle, pty_id: String, resume_base: String) -> Result<(), String> {
    let _ = APP.set(app.clone());
    let pty_state = app.state::<PtyState>();
    // The gate closes first: from here nothing a client types reaches the agent, so the status read
    // below can not go stale because of new input. Input held meanwhile is delivered if we back out
    // with the agent verified alive, and dropped (with a notice) if it is not.
    if pty_state.with_gate(&pty_id, |gate, _| gate.begin_hibernate()) != Some(true) {
        return Err("busy".into());
    }
    let prepared = match prepare(&app, &pty_id, &resume_base).await {
        Ok(p) => p,
        Err((code, agent_alive)) => {
            back_out(&app, &pty_id, agent_alive);
            return Err(code);
        }
    };
    let (launcher, started, shell, cli_pid) = (prepared.launcher, prepared.started, prepared.shell, prepared.cli_pid);
    let servers = prepared.servers.clone();
    let outcome = crate::blocking(move || Ok(end_tree(launcher, started, shell, cli_pid, &servers))).await.unwrap_or(EndOutcome::Uncertain);
    if outcome == EndOutcome::Refused {
        // The last fresh look found the agent alive but no longer hibernatable (a new child): nothing was ended.
        back_out(&app, &pty_id, true);
        return Err("children".into());
    }
    if outcome != EndOutcome::Ended {
        // The agent was gone already, or the kill did not finish: what was typed for the agent
        // must not become shell input.
        back_out(&app, &pty_id, false);
        return Err("endFailed".into());
    }
    let wake_now = pty_state.with_gate(&pty_id, |gate, _| gate.finish_hibernate(prepared.sleeper)).ok_or("this terminal tab is closed")?;
    emit_state(&app, &pty_id, "asleep", None);
    if wake_now {
        request_wake(&pty_id);
    }
    Ok(())
}

/// What `prepare` found, once the gate is closed.
struct Prepared {
    launcher: u32,
    started: u64,
    shell: u32,
    cli_pid: u32,
    servers: Vec<Vec<String>>,
    sleeper: crate::pty::hibernate::Sleeper,
}

/// How long the agent is given, after the gate closed, to show input it already received as work.
const SETTLE: std::time::Duration = std::time::Duration::from_millis(400);

/// With the gate closed: waits for the writes already queued to reach the pty, lets the agent react to
/// them, then reads the facts twice (a `SETTLE` apart) and requires both reads to agree and to allow
/// hibernation, with no input typed meanwhile. `Err`: a code, and whether the agent was seen alive by
/// the last read (so held input may still go to it).
async fn prepare(app: &tauri::AppHandle, pty_id: &str, resume_base: &str) -> Result<Prepared, (String, bool)> {
    let pty_state = app.state::<PtyState>();
    // Writes queued before the gate closed may still be on their way to the agent.
    let flush_deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while pty_state.queued_bytes(pty_id).is_some_and(|n| n > 0) {
        if std::time::Instant::now() >= flush_deadline {
            // The agent stopped reading, or is gone: input is held for it only if it is seen alive now.
            let alive = gather(app, pty_id).await.is_ok_and(|g| g.session.is_some() && g.launcher.is_some());
            return Err(("busy".into(), alive));
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    tokio::time::sleep(SETTLE).await;
    let mut reads: Vec<Gathered> = Vec::new();
    for round in 0..2 {
        if round > 0 {
            tokio::time::sleep(SETTLE).await;
        }
        let g = gather(app, pty_id).await.map_err(|e| (e, false))?;
        let alive = g.session.is_some() && g.launcher.is_some();
        verdict(&g.facts).map_err(|r| (r.code().to_string(), alive))?;
        if pty_state.with_gate(pty_id, |gate, _| gate.has_pending()) == Some(true) {
            // Someone typed while the gate was closing: they meant the agent, which then isn't idle.
            return Err(("busy".into(), true));
        }
        reads.push(g);
    }
    let (first, second) = (&reads[0], &reads[1]);
    let id_of = |g: &Gathered| g.session.as_ref().and_then(|s| s.session_id.clone());
    if first.launcher != second.launcher || id_of(first) != id_of(second) {
        return Err(("unverified".into(), true));
    }
    let session = second.session.as_ref().ok_or(("noAgent".to_string(), false))?;
    let session_id = session.session_id.clone().ok_or(("unverified".to_string(), false))?;
    let (launcher, started) = second.launcher.ok_or(("unverified".to_string(), false))?;
    let flags = crate::pty::hibernate::claude_carry_flags(&second.argv);
    let resume = crate::pty::hibernate::resume_command(resume_base, &session.cli, &session_id, &flags).map_err(|e| (e, true))?;
    let sleeper = crate::pty::hibernate::Sleeper { cli: session.cli.clone(), session_id, resume, agent_pid: session.pid };
    Ok(Prepared { launcher, started, shell: second.shell_pid, cli_pid: second.cli_pid, servers: second.servers.clone(), sleeper })
}

/// Reopens the gate of a hibernation that did not happen. With the agent verified alive the input held
/// meanwhile goes to it; otherwise it is dropped (never typed into a shell) and the user is told.
fn back_out(app: &tauri::AppHandle, pty_id: &str, agent_alive: bool) {
    let dropped = app.state::<PtyState>().with_gate(pty_id, |gate, write| {
        if agent_alive {
            let held = gate.abort_hibernate();
            if !held.is_empty() {
                let _ = write(&held);
            }
            false
        } else {
            gate.discard_hibernate()
        }
    });
    if dropped == Some(true) {
        emit_state(app, pty_id, "awake", Some("dropped"));
    }
}

#[derive(Debug, PartialEq)]
enum EndOutcome {
    /// The verified process was ended and is gone.
    Ended,
    /// A fresh look right before the kill found the agent alive but no longer eligible: nothing was ended.
    Refused,
    /// Nothing is known to be alive (already gone, or not the verified process), or the kill did not
    /// finish: the agent's state is uncertain.
    Uncertain,
}

/// Whether `procs` (a fresh table of the shell's descendants) still shows the agent as hibernatable:
/// `launcher` is still the shell's child with the same start time, and nothing but MCP servers runs under the CLI.
fn still_hibernatable(procs: &[Proc], shell: u32, cli_pid: u32, launcher: u32, started: u64, servers: &[Vec<String>]) -> Option<bool> {
    procs.iter().find(|p| p.pid == launcher && p.start_time == started && p.parent == shell)?;
    // Only a CLI positively seen alive in this fresh table can make the answer "refused": with it missing
    // (exited, its shim still there) nothing is known, so the caller discards what was held.
    procs.iter().find(|p| p.pid == cli_pid && p.is_agent)?;
    let tree = analyse_tree(procs, shell, cli_pid, servers);
    Some(tree.launcher == Some(launcher) && tree.wrapper.is_none() && tree.blockers.is_empty())
}

/// Ends `launcher`'s tree if it is still the process it was (same start time, still the shell's child)
/// and a fresh process table (not the cached one) still shows nothing but MCP servers under the CLI,
/// then waits for it to go.
fn end_tree(launcher: u32, started: u64, shell: u32, cli_pid: u32, servers: &[Vec<String>]) -> EndOutcome {
    match still_hibernatable(&collect_procs(shell), shell, cli_pid, launcher, started, servers) {
        None => return EndOutcome::Uncertain,
        Some(false) => return EndOutcome::Refused,
        Some(true) => {}
    }
    crate::chat::kill_tree(launcher);
    let target = Pid::from_u32(launcher);
    let mut sys = System::new();
    for _ in 0..50 {
        sys.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[target]), true);
        if sys.process(target).is_none() {
            return EndOutcome::Ended;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    EndOutcome::Uncertain
}

/// Wakes a hibernated agent (the menu item, a tab click).
#[tauri::command]
pub async fn agent_wake(app: tauri::AppHandle, pty_id: String) -> Result<(), String> {
    let _ = APP.set(app.clone());
    request_wake(&pty_id);
    Ok(())
}

/// Starts the wake-up of session `pty_id` in the background (a no-op unless it is hibernated).
pub(crate) fn request_wake(pty_id: &str) {
    let Some(app) = APP.get().cloned() else { return };
    let id = pty_id.to_string();
    tauri::async_runtime::spawn(async move { wake(app, id).await });
}

async fn wake(app: tauri::AppHandle, pty_id: String) {
    let pty_state = app.state::<PtyState>();
    let Some(Some(sleeper)) = pty_state.with_gate(&pty_id, |gate, _| gate.begin_wake()) else { return };
    emit_state(&app, &pty_id, "waking", None);
    // The CLI is gone: the shell has to be back at its prompt before anything is typed into it.
    let mut at_prompt = false;
    for _ in 0..20 {
        let (app2, id2) = (app.clone(), pty_id.clone());
        at_prompt = crate::blocking(move || Ok(app2.state::<PtyState>().shell_at_prompt(&id2))).await.unwrap_or(false);
        if at_prompt || !pty_state.exists(&pty_id) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    if !at_prompt {
        settle(&app, &pty_id, false, Some("shellBusy"));
        return;
    }
    let typed = pty_state.write_raw(&pty_id, &format!("{}\r", sleeper.resume)).is_ok();
    if !typed {
        settle(&app, &pty_id, false, None);
        return;
    }
    pty_state.with_gate(&pty_id, |gate, _| gate.mark_typed());
    let deadline = std::time::Instant::now() + WAKE_TIMEOUT;
    while std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
        if !pty_state.exists(&pty_id) {
            return;
        }
        let back = collect_agent_sessions(&app)
            .await
            .ok()
            .and_then(|all| all.into_iter().find(|s| s.pty_id == pty_id))
            .is_some_and(|s| s.cli == sleeper.cli && s.pid != sleeper.agent_pid && s.session_id.is_some());
        if back {
            settle(&app, &pty_id, true, None);
            return;
        }
    }
    settle(&app, &pty_id, false, Some("noComeback"));
}

/// Ends a wake-up: with the agent back (`delivered`) the held input is written to it, otherwise it is dropped.
fn settle(app: &tauri::AppHandle, pty_id: &str, delivered: bool, notice: Option<&'static str>) {
    let woken = app.state::<PtyState>().with_gate(pty_id, |gate, write| {
        let woken = if delivered { gate.finish_wake() } else { gate.fail_wake() };
        if !woken.pending.is_empty() {
            let _ = write(&woken.pending);
        }
        woken
    });
    let Some(woken) = woken else { return };
    let notice = notice.or(woken.overflowed.then_some("inputDropped"));
    emit_state(app, pty_id, "awake", notice);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|x| x.to_string()).collect()
    }

    fn proc(pid: u32, parent: u32, stem: &str, argv: &[&str]) -> Proc {
        Proc { pid, parent, stem: stem.into(), argv: s(argv), start_time: 1, is_shim: false, is_agent: false }
    }

    fn agent(pid: u32, parent: u32) -> Proc {
        Proc { is_agent: true, ..proc(pid, parent, "claude", &["claude"]) }
    }

    #[test]
    fn a_new_child_found_right_before_the_kill_refuses_it() {
        let mut procs = vec![agent(10, 1), proc(11, 10, "node", &["node", "flowcode-mcp.cjs"])];
        assert_eq!(still_hibernatable(&procs, 1, 10, 10, 1, &[]), Some(true));
        procs.push(proc(12, 10, "bash", &["bash"]));
        assert_eq!(still_hibernatable(&procs, 1, 10, 10, 1, &[]), Some(false));
        // The launcher is gone, or is another process (other start time / parent): nothing is known to be alive.
        assert_eq!(still_hibernatable(&[], 1, 10, 10, 1, &[]), None);
        assert_eq!(still_hibernatable(&procs, 1, 10, 10, 99, &[]), None);
        assert_eq!(still_hibernatable(&procs, 2, 10, 10, 1, &[]), None);
    }

    #[test]
    fn a_cli_that_exited_leaves_the_outcome_uncertain_not_refused() {
        // The shim (the launcher) is alive, the CLI is gone: nothing is known to be alive, so held input is discarded.
        let shim = Proc { is_shim: true, is_agent: true, ..proc(5, 1, "flowcode", &["flowcode"]) };
        let procs = vec![shim, proc(6, 5, "bash", &["bash"])];
        assert_eq!(still_hibernatable(&procs, 1, 10, 5, 1, &[]), None);
    }

    #[test]
    fn a_process_merely_naming_the_flowcode_script_is_a_blocker() {
        let procs = vec![agent(10, 1), proc(11, 10, "node", &["node", "dev.js", "--note", "flowcode-mcp.cjs"])];
        assert_eq!(analyse_tree(&procs, 1, 10, &[]).blockers, vec!["node"]);
        let procs = vec![agent(10, 1), proc(11, 10, "node", &["node", "dev.js", "--port", "3000"])];
        assert_eq!(analyse_tree(&procs, 1, 10, &[s(&["npx", "-y", "pkg", "--port", "3000"])]).blockers, vec!["node"]);
    }

    #[test]
    fn mcp_servers_and_their_children_do_not_block() {
        let procs = vec![
            agent(10, 1),
            proc(11, 10, "cmd", &["cmd", "/c", "npx", "-y", "pkg"]),
            proc(12, 11, "node", &["node", "npx-cli.js", "-y", "pkg"]),
            proc(13, 12, "node", &["node", "server.js"]),
            proc(14, 10, "conhost", &["conhost"]),
            proc(15, 10, "node", &["node", "C:\\app\\flowcode-mcp.cjs"]),
        ];
        let tree = analyse_tree(&procs, 1, 10, &[s(&["npx", "-y", "pkg"])]);
        assert_eq!(tree, Tree { launcher: Some(10), wrapper: None, blockers: vec![] });
    }

    #[test]
    fn a_dev_server_under_the_cli_blocks() {
        let procs = vec![
            agent(10, 1),
            proc(11, 10, "node", &["node", "server.js"]),
            proc(12, 10, "bash", &["bash", "-c", "npm run dev"]),
            proc(13, 12, "node", &["node", "vite"]),
        ];
        let tree = analyse_tree(&procs, 1, 10, &[s(&["node", "server.js"])]);
        assert_eq!(tree.blockers, vec!["bash"]);
    }

    #[test]
    fn an_unlisted_server_is_a_blocker_the_safe_side() {
        let procs = vec![agent(10, 1), proc(11, 10, "node", &["node", "mystery.js"])];
        assert_eq!(analyse_tree(&procs, 1, 10, &[]).blockers, vec!["node"]);
    }

    #[test]
    fn the_shim_above_the_cli_is_part_of_the_launcher() {
        let shim = Proc { is_shim: true, is_agent: true, ..proc(5, 1, "flowcode", &["flowcode", "--flowcode-provider", "claude"]) };
        let procs = vec![shim, agent(10, 5), proc(11, 10, "node", &["node", "flowcode-mcp.cjs"])];
        let tree = analyse_tree(&procs, 1, 10, &[]);
        assert_eq!(tree.launcher, Some(5));
        assert_eq!(tree.wrapper, None);
        assert!(tree.blockers.is_empty());
    }

    #[test]
    fn an_unknown_wrapper_between_the_shell_and_the_cli_is_reported() {
        let procs = vec![proc(5, 1, "tmux", &["tmux"]), agent(10, 5)];
        assert_eq!(analyse_tree(&procs, 1, 10, &[]).wrapper.as_deref(), Some("tmux"));
    }

    #[test]
    fn a_cli_outside_the_shells_tree_has_no_launcher() {
        let procs = vec![agent(10, 99)];
        assert_eq!(analyse_tree(&procs, 1, 10, &[]).launcher, None);
    }

    fn facts(cli: &str, status: &str) -> Facts {
        Facts {
            local_shell: true,
            agent: Some(AgentFacts {
                cli: cli.into(),
                in_wsl: false,
                session_id: Some("abc".into()),
                status: Some(status.into()),
                transcript_saved: true,
                tree: Tree { launcher: Some(10), wrapper: None, blockers: vec![] },
            }),
        }
    }

    #[test]
    fn an_idle_verified_claude_can_be_hibernated() {
        assert_eq!(verdict(&facts("claude", "idle")), Ok(()));
    }

    #[test]
    fn busy_and_waiting_agents_are_refused() {
        assert_eq!(verdict(&facts("claude", "busy")), Err(Reason::Busy));
        assert_eq!(verdict(&facts("claude", "waiting")), Err(Reason::Waiting));
    }

    #[test]
    fn codex_and_other_agents_are_refused() {
        assert_eq!(verdict(&facts("codex", "idle")), Err(Reason::CodexUnverified));
        assert_eq!(verdict(&facts("cline", "idle")), Err(Reason::Unsupported));
    }

    #[test]
    fn wsl_and_non_local_tabs_are_refused() {
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().in_wsl = true;
        assert_eq!(verdict(&f), Err(Reason::NotLocal));
        let mut f = facts("claude", "idle");
        f.local_shell = false;
        assert_eq!(verdict(&f), Err(Reason::NotLocal));
    }

    #[test]
    fn an_unverified_session_is_refused() {
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().session_id = None;
        assert_eq!(verdict(&f), Err(Reason::Unverified));
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().transcript_saved = false;
        assert_eq!(verdict(&f), Err(Reason::NoTranscript));
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().tree.launcher = None;
        assert_eq!(verdict(&f), Err(Reason::Unverified));
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().status = None;
        assert_eq!(verdict(&f), Err(Reason::Unverified));
    }

    #[test]
    fn running_children_and_wrappers_are_refused() {
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().tree.blockers = vec!["bash".into()];
        assert_eq!(verdict(&f), Err(Reason::Children("bash".into())));
        let mut f = facts("claude", "idle");
        f.agent.as_mut().unwrap().tree.wrapper = Some("tmux".into());
        assert_eq!(verdict(&f), Err(Reason::Wrapper("tmux".into())));
        assert_eq!(verdict(&Facts { local_shell: true, agent: None }), Err(Reason::NoAgent));
    }
}
