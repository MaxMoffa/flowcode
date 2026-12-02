//! Hibernating the agent CLI of a terminal tab: its process tree is ended to
//! free the memory (the CLI and its MCP servers cost a few hundred MB), the
//! shell stays, and the CLI is resumed when the tab is used again.
//!
//! This file is the session side: the input gate every write to the pty goes
//! through (see `PtyState::write`), and the pure helpers that build the resume
//! command. Deciding *whether* a tab may be hibernated, and the kill/wake
//! orchestration, live in `agents/hibernate.rs`.
//!
//! The gate is a state machine per session:
//!
//! ```text
//! Awake --begin_hibernate--> Hibernating --finish_hibernate--> Asleep
//!   ^                            | abort                          | first real input / "Wake agent"
//!   |<---------------------------+                                v
//!   +<------ finish_wake / fail_wake ---------------------------- Waking
//! ```
//!
//! While not `Awake`, nothing a client sends reaches the shell: it is the
//! (ended) agent's input, and typed into a bare prompt it would run as shell
//! commands. Terminal protocol traffic (focus reports, cursor-position and
//! device-attribute replies, mouse, bare cursor keys) is dropped without
//! waking: xterm produces it on its own, and it must not wake a tab by itself.
//! Real input (anything left once escape sequences are stripped) wakes the
//! agent and is held in a bounded buffer; it is delivered only once the CLI is
//! confirmed back, and dropped (with a notice) if that never happens - a
//! shell prompt would otherwise execute it.

use super::*;

/// Cap on the input held while the agent wakes: a paste is the most it should have to hold.
pub(crate) const MAX_PENDING_INPUT: usize = 64 * 1024;

/// What a hibernated session needs to wake.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Sleeper {
    pub(crate) cli: String,
    pub(crate) session_id: String,
    /// The command typed into the shell to resume the agent (no line ending).
    pub(crate) resume: String,
    /// The pid the agent had: a session found under another pid is the resumed one.
    pub(crate) agent_pid: u32,
}

#[derive(Debug, PartialEq)]
enum Phase {
    Awake,
    Hibernating,
    Asleep(Sleeper),
    /// `typed`: the resume command has been written to the shell.
    Waking { typed: bool },
}

/// What `write` does with some input.
#[derive(Debug, PartialEq)]
pub(crate) enum Input {
    /// Reaches the pty as usual.
    Pass,
    /// Held back; `wake` when this input is what starts the wake-up.
    Held { wake: bool },
    /// Dropped without a trace (terminal protocol traffic while not awake).
    Ignored,
    /// Held back but over the cap: dropped, and the sender can be told.
    Overflow,
}

#[derive(Debug)]
pub(crate) struct Hibernation {
    phase: Phase,
    pending: String,
    /// Input was dropped because the buffer was full (reported once, at wake).
    overflowed: bool,
}

impl Default for Hibernation {
    fn default() -> Self {
        Self { phase: Phase::Awake, pending: String::new(), overflowed: false }
    }
}

/// How a wake-up ended, for the notice the user gets.
#[derive(Debug, PartialEq)]
pub(crate) struct Woken {
    /// Input held meanwhile: to be written to the pty (empty after a failed wake).
    pub(crate) pending: String,
    pub(crate) overflowed: bool,
}

impl Hibernation {
    pub(crate) fn is_awake(&self) -> bool {
        self.phase == Phase::Awake
    }

    pub(crate) fn is_asleep(&self) -> bool {
        matches!(self.phase, Phase::Asleep(_))
    }

    /// Hibernated, or on its way in or out: what the tab shows as paused.
    pub(crate) fn is_paused(&self) -> bool {
        !self.is_awake()
    }

    /// Decides what happens to `data` a client wrote.
    pub(crate) fn on_input(&mut self, data: &str) -> Input {
        if self.phase == Phase::Awake {
            return Input::Pass;
        }
        // After the resume command went in, the new CLI is the reader: its terminal queries need their answers.
        let reply_ok = matches!(self.phase, Phase::Waking { typed: true, .. });
        if is_protocol_only(data) {
            return if reply_ok { Input::Pass } else { Input::Ignored };
        }
        if self.pending.len() + data.len() > MAX_PENDING_INPUT {
            self.overflowed = true;
            return Input::Overflow;
        }
        self.pending.push_str(data);
        Input::Held { wake: self.is_asleep() }
    }

    /// Awake -> Hibernating. `false` when the session is not awake.
    pub(crate) fn begin_hibernate(&mut self) -> bool {
        if self.phase != Phase::Awake {
            return false;
        }
        self.phase = Phase::Hibernating;
        true
    }

    /// Hibernating -> Awake: the agent could not be ended. Input held meanwhile is returned for delivery.
    pub(crate) fn abort_hibernate(&mut self) -> String {
        if self.phase == Phase::Hibernating {
            self.phase = Phase::Awake;
            self.overflowed = false;
            return std::mem::take(&mut self.pending);
        }
        String::new()
    }

    /// Whether input is being held back right now.
    pub(crate) fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Hibernating -> Awake, dropping input held meanwhile: for when the agent it was meant for is no
    /// longer known to be there, so it must not reach the shell. `true` when something was dropped.
    pub(crate) fn discard_hibernate(&mut self) -> bool {
        if self.phase != Phase::Hibernating {
            return false;
        }
        self.phase = Phase::Awake;
        self.overflowed = false;
        !std::mem::take(&mut self.pending).is_empty()
    }

    /// Hibernating -> Asleep. `true` when input arrived meanwhile, so the wake-up starts at once.
    pub(crate) fn finish_hibernate(&mut self, sleeper: Sleeper) -> bool {
        if self.phase != Phase::Hibernating {
            return false;
        }
        self.phase = Phase::Asleep(sleeper);
        !self.pending.is_empty()
    }

    /// Asleep -> Waking. `None` when already waking (or not asleep): one wake-up at a time.
    pub(crate) fn begin_wake(&mut self) -> Option<Sleeper> {
        let Phase::Asleep(sleeper) = &self.phase else { return None };
        let sleeper = sleeper.clone();
        self.phase = Phase::Waking { typed: false };
        Some(sleeper)
    }

    /// The resume command has been written to the shell.
    pub(crate) fn mark_typed(&mut self) {
        if let Phase::Waking { typed, .. } = &mut self.phase {
            *typed = true;
        }
    }

    /// Waking -> Awake with the CLI back: the held input is handed over to be delivered.
    pub(crate) fn finish_wake(&mut self) -> Woken {
        self.settle(true)
    }

    /// Waking -> Awake without the CLI (the shell was busy, the CLI never came back): held input is dropped.
    pub(crate) fn fail_wake(&mut self) -> Woken {
        self.settle(false)
    }

    fn settle(&mut self, deliver: bool) -> Woken {
        let was_waking = matches!(self.phase, Phase::Waking { .. });
        self.phase = Phase::Awake;
        let pending = std::mem::take(&mut self.pending);
        let overflowed = std::mem::take(&mut self.overflowed);
        Woken { pending: if deliver && was_waking { pending } else { String::new() }, overflowed }
    }
}

/// Whether `data` is only terminal protocol traffic or navigation keys: escape
/// sequences (CSI, OSC, DCS, SS3) and nothing typed. A tab must not wake - nor
/// buffer anything - for what xterm sends by itself (focus in/out, cursor
/// position and device attribute replies, mouse reports) or for a cursor key.
pub(crate) fn is_protocol_only(data: &str) -> bool {
    let bytes = data.as_bytes();
    if bytes.is_empty() {
        return true;
    }
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != 0x1b {
            return false;
        }
        i += 1;
        match bytes.get(i) {
            // CSI: parameters/intermediates up to a final byte 0x40..=0x7e.
            Some(b'[') => {
                i += 1;
                // Bracketed paste markers (`ESC [ 200 ~`) wrap *typed* text: not protocol.
                let start = i;
                while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                if i >= bytes.len() {
                    return false;
                }
                if matches!(&bytes[start..=i], b"200~" | b"201~") {
                    return false;
                }
                i += 1;
            }
            // SS3 (application cursor keys): one byte.
            Some(b'O') => {
                i += 2;
                if i > bytes.len() {
                    return false;
                }
            }
            // OSC / DCS / APC / PM / SOS: up to BEL or ST (`ESC \`).
            Some(b']') | Some(b'P') | Some(b'_') | Some(b'^') | Some(b'X') => {
                i += 1;
                loop {
                    match bytes.get(i) {
                        None => return false,
                        Some(0x07) => {
                            i += 1;
                            break;
                        }
                        Some(0x1b) if bytes.get(i + 1) == Some(&b'\\') => {
                            i += 2;
                            break;
                        }
                        Some(_) => i += 1,
                    }
                }
            }
            // A lone ESC or Alt+key: typed.
            _ => return false,
        }
    }
    true
}

/// Whether `value` is fit to be typed into a shell as a flag's value.
fn is_safe_flag_value(value: &str) -> bool {
    (1..=64).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// The flags of a running Claude Code process worth carrying over to its
/// resume: the model and the permission settings the user started it with.
/// A whitelist, never the original argv: that also holds what Flowcode's own
/// `claude` shim added (`--mcp-config=...`, `--allowedTools=...`), which the
/// shim adds again when the resume command is typed, a prompt, and flags
/// whose values could be anything.
pub(crate) fn claude_carry_flags(argv: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let arg = argv[i].as_str();
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) => (f, Some(v)),
            None => (arg, None),
        };
        match flag {
            "--dangerously-skip-permissions" if inline.is_none() => {
                if !out.contains(&"--dangerously-skip-permissions".to_string()) {
                    out.push("--dangerously-skip-permissions".into());
                }
            }
            "--model" | "--permission-mode" => {
                let value = match inline {
                    Some(v) => Some(v),
                    None => {
                        i += 1;
                        argv.get(i).map(String::as_str)
                    }
                };
                if let Some(v) = value.filter(|v| is_safe_flag_value(v)) {
                    let name = flag.to_string();
                    if !out.iter().any(|o: &String| o.starts_with(&format!("{name} "))) {
                        out.push(format!("{name} {v}"));
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
    out
}

/// The command that resumes the agent. `base` is what the frontend's own
/// builder (`resumeCommand`, with the Codex launch flags) made for `cli` and
/// `session_id`; it is checked token by token against the shapes that builder
/// can produce - nothing else is ever typed into a shell - and `flags` (see
/// `claude_carry_flags`) are appended.
pub(crate) fn resume_command(base: &str, cli: &str, session_id: &str, flags: &[String]) -> Result<String, String> {
    if !crate::agents::is_safe_session_id(session_id) {
        return Err("unsafe session id".into());
    }
    let tokens: Vec<&str> = base.split_whitespace().collect();
    let (head, rest): (&[&str], &[&str]) = match cli {
        "claude" => (&["claude", "--resume"], &[]),
        "codex" => (&["codex", "resume"], &["--no-daemon"]),
        _ => return Err(format!("{cli} cannot be hibernated")),
    };
    let ok = tokens.len() >= 3
        && tokens[..2] == *head
        && tokens[2] == session_id
        && tokens[3..].iter().all(|t| rest.contains(t))
        && tokens[3..].len() <= rest.len();
    if !ok {
        return Err("unexpected resume command".into());
    }
    let mut command = tokens.join(" ");
    for flag in flags {
        command.push(' ');
        command.push_str(flag);
    }
    Ok(command)
}

impl PtyState {
    /// Whether the agent of session `id` is hibernated, waking or going to sleep.
    pub(crate) fn is_paused(&self, id: &str) -> bool {
        lock(&self.0).get(id).is_some_and(|s| s.hibernation.is_paused())
    }

    /// Writes to the pty without the hibernation gate: Flowcode's own typing (the resume command, the held input).
    pub(crate) fn write_raw(&self, id: &str, data: &str) -> Result<(), String> {
        let sessions = lock(&self.0);
        let session = sessions.get(id).ok_or("unknown pty session")?;
        queue_write(&session.ops, &session.queued, data)
    }

    /// Runs `f` on the session's gate under the map lock, with a raw writer for what it must deliver at once.
    pub(crate) fn with_gate<T>(&self, id: &str, f: impl FnOnce(&mut Hibernation, &dyn Fn(&str) -> Result<(), String>) -> T) -> Option<T> {
        let mut sessions = lock(&self.0);
        let session = sessions.get_mut(id)?;
        let ops = session.ops.clone();
        let queued = Arc::clone(&session.queued);
        let writer = move |data: &str| queue_write(&ops, &queued, data);
        Some(f(&mut session.hibernation, &writer))
    }

    /// Bytes written by clients and not yet written to the pty by the session's writer thread.
    pub(crate) fn queued_bytes(&self, id: &str) -> Option<usize> {
        lock(&self.0).get(id).map(|s| s.queued.load(Ordering::Relaxed))
    }

    /// Whether a shell is waiting at its prompt in the session (nothing but the shell and console hosts runs in it).
    pub(crate) fn shell_at_prompt(&self, id: &str) -> bool {
        let Some(root) = lock(&self.0).get(id).and_then(|s| s.pid) else { return false };
        foreground(None, root).is_some_and(|fg| matches!(fg.kind, "cmd" | "powershell" | "posix" | "fish" | "nu"))
    }

    /// Whether the session is a plain local shell tab an agent can be hibernated in: not WSL, not headless.
    pub(crate) fn is_local_shell(&self, id: &str) -> bool {
        lock(&self.0).get(id).is_some_and(|s| s.wsl.is_none() && s.screen.is_none())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sleeper() -> Sleeper {
        Sleeper { cli: "claude".into(), session_id: "abc-123".into(), resume: "claude --resume abc-123".into(), agent_pid: 7 }
    }

    fn asleep() -> Hibernation {
        let mut h = Hibernation::default();
        assert!(h.begin_hibernate());
        assert!(!h.finish_hibernate(sleeper()));
        h
    }

    #[test]
    fn an_awake_session_passes_everything() {
        let mut h = Hibernation::default();
        assert_eq!(h.on_input("ls\r"), Input::Pass);
        assert_eq!(h.on_input("\x1b[I"), Input::Pass);
    }

    #[test]
    fn the_first_real_input_wakes_and_is_held() {
        let mut h = asleep();
        assert_eq!(h.on_input("h"), Input::Held { wake: true });
        let sleeper = h.begin_wake().unwrap();
        assert_eq!(sleeper.session_id, "abc-123");
        // More input while waking is held, without a second wake-up.
        assert_eq!(h.on_input("i\r"), Input::Held { wake: false });
        assert!(h.begin_wake().is_none());
        h.mark_typed();
        let woken = h.finish_wake();
        assert_eq!(woken.pending, "hi\r");
        assert!(h.is_awake());
        assert_eq!(h.on_input("x"), Input::Pass);
    }

    #[test]
    fn protocol_traffic_neither_wakes_nor_is_held() {
        let mut h = asleep();
        for data in ["\x1b[I", "\x1b[O", "\x1b[12;40R", "\x1b[?1;2c", "\x1b[<0;10;5M", "\x1b[A", "\x1bOA", "\x1b]11;rgb:0000/0000/0000\x07", "\x1b[I\x1b[O"] {
            assert_eq!(h.on_input(data), Input::Ignored, "{data:?}");
        }
        assert!(h.is_asleep());
        assert_eq!(h.on_input("a"), Input::Held { wake: true });
        // The held text is exactly what was typed.
        h.begin_wake();
        assert_eq!(h.fail_wake().pending, "");
    }

    #[test]
    fn replies_reach_the_new_cli_once_the_command_is_typed() {
        let mut h = asleep();
        h.on_input("x");
        h.begin_wake();
        assert_eq!(h.on_input("\x1b[?62c"), Input::Ignored);
        h.mark_typed();
        assert_eq!(h.on_input("\x1b[?62c"), Input::Pass);
    }

    #[test]
    fn a_failed_wake_drops_the_held_input() {
        let mut h = asleep();
        h.on_input("rm -rf x\r");
        h.begin_wake();
        let woken = h.fail_wake();
        assert_eq!(woken.pending, "");
        assert!(h.is_awake());
        // Nothing of it is left to leak into a later wake.
        assert_eq!(h.on_input("ls"), Input::Pass);
    }

    #[test]
    fn the_buffer_is_capped_and_reports_the_overflow() {
        let mut h = asleep();
        assert_eq!(h.on_input("a"), Input::Held { wake: true });
        h.begin_wake();
        let big = "b".repeat(MAX_PENDING_INPUT);
        assert_eq!(h.on_input(&big), Input::Overflow);
        let woken = h.finish_wake();
        assert!(woken.overflowed);
        assert_eq!(woken.pending, "a");
    }

    #[test]
    fn input_while_hibernating_is_held_and_wakes_right_after() {
        let mut h = Hibernation::default();
        assert!(h.begin_hibernate());
        assert!(!h.begin_hibernate());
        assert_eq!(h.on_input("q"), Input::Held { wake: false });
        assert!(h.finish_hibernate(sleeper()));
        assert!(h.begin_wake().is_some());
    }

    #[test]
    fn an_aborted_hibernation_returns_the_held_input() {
        let mut h = Hibernation::default();
        h.begin_hibernate();
        h.on_input("q");
        assert_eq!(h.abort_hibernate(), "q");
        assert!(h.is_awake());
    }

    #[test]
    fn a_discarded_hibernation_drops_what_was_held() {
        let mut h = Hibernation::default();
        h.begin_hibernate();
        assert!(!h.has_pending());
        h.on_input("rm x\r");
        assert!(h.has_pending());
        assert!(h.discard_hibernate());
        assert!(h.is_awake());
        // Nothing is left to be delivered later.
        assert_eq!(h.abort_hibernate(), "");
        assert!(!h.discard_hibernate());
    }

    #[test]
    fn only_an_asleep_session_can_begin_waking() {
        let mut h = Hibernation::default();
        assert!(h.begin_wake().is_none());
        assert!(h.is_awake());
        h.begin_hibernate();
        assert!(h.begin_wake().is_none());
        assert!(h.is_paused());
    }

    #[test]
    fn typed_text_is_not_protocol() {
        assert!(!is_protocol_only("a"));
        assert!(!is_protocol_only("\r"));
        assert!(!is_protocol_only("\x1b"));
        assert!(!is_protocol_only("\x1bb"));
        assert!(!is_protocol_only("\x1b[200~pasted\x1b[201~"));
        assert!(!is_protocol_only("\x1b[Ia"));
        assert!(!is_protocol_only("\x1b[1;5"));
        assert!(is_protocol_only(""));
    }

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn only_the_model_and_permissions_are_carried_over() {
        let flags = claude_carry_flags(&argv(
            "claude --mcp-config=C:\\t\\term.json --allowedTools=mcp__flowcode__open --model opus --permission-mode acceptEdits --dangerously-skip-permissions hello",
        ));
        assert_eq!(flags, ["--model opus", "--permission-mode acceptEdits", "--dangerously-skip-permissions"]);
    }

    #[test]
    fn flag_values_are_checked_and_inline_values_work() {
        assert_eq!(claude_carry_flags(&argv("claude --model=sonnet")), ["--model sonnet"]);
        assert!(claude_carry_flags(&argv("claude --model $(calc)")).is_empty());
        assert!(claude_carry_flags(&argv("claude --model a;b")).is_empty());
        assert!(claude_carry_flags(&argv("claude --model opus[1m]")).is_empty());
        assert!(claude_carry_flags(&argv("claude --model")).is_empty());
        assert_eq!(claude_carry_flags(&argv("claude --model a --model b")), ["--model a"]);
    }

    #[test]
    fn the_resume_command_keeps_the_builders_flags() {
        assert_eq!(resume_command("claude --resume abc-123", "claude", "abc-123", &[]).unwrap(), "claude --resume abc-123");
        assert_eq!(
            resume_command("claude --resume abc-123", "claude", "abc-123", &["--model opus".into()]).unwrap(),
            "claude --resume abc-123 --model opus"
        );
        assert_eq!(resume_command("codex resume abc-123 --no-daemon", "codex", "abc-123", &[]).unwrap(), "codex resume abc-123 --no-daemon");
        assert_eq!(resume_command("codex resume abc-123", "codex", "abc-123", &[]).unwrap(), "codex resume abc-123");
    }

    #[test]
    fn a_resume_command_of_another_shape_is_refused() {
        assert!(resume_command("claude --resume other", "claude", "abc-123", &[]).is_err());
        assert!(resume_command("claude --resume abc-123; calc", "claude", "abc-123", &[]).is_err());
        assert!(resume_command("claude --resume abc-123 --dangerously-skip-permissions", "claude", "abc-123", &[]).is_err());
        assert!(resume_command("codex resume abc-123 --no-daemon --x", "codex", "abc-123", &[]).is_err());
        assert!(resume_command("vibe --resume abc-123", "vibe", "abc-123", &[]).is_err());
        assert!(resume_command("claude --resume a;b", "claude", "a;b", &[]).is_err());
    }
}
