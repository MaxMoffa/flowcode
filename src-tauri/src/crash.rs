//! Crash detection. A release build is stripped and some crashes (native
//! faults, a panic on the main thread, which the hook turns into an abort)
//! kill the process, so nothing in-process can report them after the fact. Instead
//! each real app session leaves a small marker file on disk and removes it on a
//! clean exit; whatever markers a later launch finds belonging to dead
//! processes are sessions that ended badly.
//!
//! Layout, all under `<app_data_dir>/crash/`:
//! - `session-<pid>.json`  written at startup, removed on a clean exit
//! - `panic-<pid>.json`    written by the panic hook for a main-thread panic, just before the abort
//! - `panic-nonfatal-<pid>-<n>.json` a panic on another thread (the app survives):
//!   never a crash report; kept (max 5) for the diagnostics package only
//! - `signal-<pid>.json`   Unix: written by the fatal-signal handler (SIGSEGV, SIGBUS, ...)
//! - `stderr-<pid>.log`    Unix release builds without a terminal: the process's stderr (GTK prints why it
//!   exits there); renamed to `stderr-prev.log` once its session is settled
//! - `exit-<pid>.json`     Unix: written by an atexit hook when the process exits without `end_session`
//! - `pending-<id>.json`   a finished report waiting for the frontend to show
//! - `diagnosis-<id>.json` what an agent concluded about that report (see `attach_diagnosis`)
//! - `muted.json`          signatures the user asked never to be told about
//!
//! The page dying while the backend lives (webview_health.rs) is reported at once,
//! for the running session (`record_webview`).
//!
//! Evidence of a crash, in order: a panic file, a Windows "Application Error"
//! event, a signal file, a systemd-coredump entry (Linux, `coredumpctl`), a fatal
//! GTK/GLib line in the captured stderr or an exit marker (a library calling `_exit`).
//! A marker with none of these is dropped without a report: the user shutting
//! down the OS or killing the process looks exactly like that, and must not
//! pop a crash dialog.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use crate::util::now_ms;
use sysinfo::{Pid, ProcessesToUpdate, System};
use tauri::{Emitter, Manager};

/// Where crash files live. Set once in `init`; the panic hook reads it, so a
/// panic before `init` simply leaves no trace.
static CRASH_DIR: OnceLock<PathBuf> = OnceLock::new();
/// Pids of the earlier sessions whose `session-<pid>.json` was still there when this one started: they ended
/// without a clean exit. Taken before `detect` clears them, so later questions about them still get an answer.
static UNCLEAN_PIDS: OnceLock<Vec<u32>> = OnceLock::new();

/// Whether the process `pid` (an earlier run of the app) ended badly: killed, crashed or powered off, as opposed
/// to a clean exit. False for a pid this module has not seen, and before `init`.
pub(crate) fn ended_badly(pid: u32) -> bool {
    UNCLEAN_PIDS.get().is_some_and(|p| p.contains(&pid))
}

/// Set by `end_session`: the atexit hook only writes its marker for an exit that skipped it.
static ENDED: AtomicBool = AtomicBool::new(false);

/// The thread that called `install_panic_hook` (the process's main thread).
static MAIN_THREAD: OnceLock<std::thread::ThreadId> = OnceLock::new();
/// Non-fatal panics seen by this process (caps the files written).
static NONFATAL_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
const NONFATAL_MAX_PER_PROCESS: u32 = 20;
const NONFATAL_KEEP_FILES: usize = 5;

const ISSUE_URL: &str = "https://github.com/MaxMoffa/flowcode/issues/new";
/// Browsers and GitHub choke on very long URLs; stay well under common limits.
const MAX_URL_LEN: usize = 7500;
const PENDING_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(14 * 24 * 3600);
const TITLE_MAX: usize = 120;
/// Closed reports kept so the diagnosis chat can still open them.
const CLOSED_KEEP: usize = 5;

// ---------------------------------------------------------------- files

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Marker {
    pid: u32,
    started_at: u64,
    version: String,
    /// The desktop session it ran in (see `desktop_session`); a GTK "lost the compositor" exit from an
    /// earlier session is a logout or shutdown, not a crash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PanicInfo {
    pub message: String,
    pub location: String,
    pub thread: String,
}

#[derive(Serialize, Deserialize)]
struct PanicFile {
    message: String,
    location: String,
    thread: String,
    at: u64,
}

/// What the fatal-signal handler wrote (see `fatal`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct SignalFile {
    signal: i32,
    code: i32,
    addr: String,
    thread: String,
    #[serde(default)]
    at: u64,
}

/// A systemd-coredump entry of the dead process (Linux).
#[derive(Clone, Debug, Default, PartialEq)]
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
struct CoreInfo {
    pid: Option<u32>,
    time_ms: Option<u64>,
    /// "SIGSEGV".
    signal: String,
    /// Library or binary of the top frame, e.g. "libwebkit2gtk-4.1.so.0".
    module: String,
    exe: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NativeInfo {
    pub exception_code: String,
    pub exception_name: String,
    pub module: String,
    pub module_version: String,
    pub offset: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CrashReport {
    pub id: String,
    pub version: String,
    pub os: Option<String>,
    pub arch: String,
    pub cpu: String,
    pub cores: usize,
    pub ram_gb: f64,
    pub avx2: Option<bool>,
    pub avx512: Option<bool>,
    pub started_at: u64,
    pub crashed_at: Option<u64>,
    /// "panic", "native" or "webview".
    pub kind: String,
    /// "webview" only: open files had unsaved changes, which the reload dropped.
    #[serde(default)]
    pub unsaved_editors: bool,
    pub panic: Option<PanicInfo>,
    pub native: Option<NativeInfo>,
    pub signature: String,
    pub title: String,
    pub body: String,
}

/// What an agent concluded about a crash, attached to its report by the
/// `attach_crash_diagnosis` tool. Every text is already scrubbed and clamped.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Diagnosis {
    /// "machine", "flowcode" or "unknown".
    pub verdict: String,
    /// 0..1.
    pub confidence: f64,
    pub title: String,
    pub summary: String,
    pub evidence: Vec<String>,
    pub local_fix: Vec<String>,
    pub repro_steps: Vec<String>,
    /// An open issue with the same crash, when the agent found one.
    pub existing_issue: Option<u32>,
    /// The agent that investigated (its id, for the badge).
    pub agent: String,
    pub at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingCrash {
    pub report: CrashReport,
    pub other_count: usize,
    /// The agent's diagnosis of `report`, once it attached one; its section is in `report.body`.
    pub diagnosis: Option<Diagnosis>,
    /// The crash folder, where a diagnosis chat works.
    pub dir: String,
    /// The memory watch's log, when there is one.
    pub memory_log: Option<String>,
}

fn marker_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("session-{pid}.json"))
}

fn panic_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("panic-{pid}.json"))
}

fn signal_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("signal-{pid}.json"))
}

fn exit_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("exit-{pid}.json"))
}

fn stderr_path(dir: &Path, pid: u32) -> PathBuf {
    dir.join(format!("stderr-{pid}.log"))
}

/// The session is settled: keep its stderr as `stderr-prev.log` (for the diagnostics package) and drop its exit marker.
fn archive_session_files(dir: &Path, pid: u32) {
    let _ = std::fs::rename(stderr_path(dir, pid), dir.join("stderr-prev.log"));
    let _ = std::fs::remove_file(exit_path(dir, pid));
}

/// The atexit marker (see `on_exit`).
#[cfg_attr(not(unix), allow(dead_code))]
#[derive(Serialize, Deserialize)]
struct ExitFile {
    at: u64,
}

/// What a clean-looking exit left behind: GTK/GLib's fatal stderr lines and/or the atexit marker.
struct ExitInfo {
    module: String,
    lines: String,
    at: Option<u64>,
}

/// Writes through a temp file so a crash mid-write never leaves half a JSON.
fn write_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(value).map_err(std::io::Error::other)?)?;
    std::fs::rename(&tmp, path)
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn pending_files(dir: &Path) -> Vec<PathBuf> {
    report_files(dir, "pending-")
}

/// Reports the user has acted on: no longer shown by themselves, only when asked for.
fn closed_files(dir: &Path) -> Vec<PathBuf> {
    report_files(dir, "closed-")
}

fn report_files(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    rd.flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(prefix) && n.ends_with(".json"))
        })
        .collect()
}

fn diagnosis_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("diagnosis-{id}.json"))
}

fn read_muted(dir: &Path) -> Vec<String> {
    read_json(&dir.join("muted.json")).unwrap_or_default()
}

// ---------------------------------------------------------------- session

/// Called from `setup`: records this session and, in the background, looks for
/// sessions that ended without cleaning up.
pub fn init(app: &tauri::AppHandle) {
    let Ok(base) = app.path().app_data_dir() else { return };
    let dir = base.join("crash");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let _ = CRASH_DIR.set(dir.clone());
    let pid = std::process::id();
    let unclean: Vec<u32> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name();
            name.to_str()?.strip_prefix("session-")?.strip_suffix(".json")?.parse::<u32>().ok()
        })
        .filter(|p| *p != pid)
        .collect();
    let _ = UNCLEAN_PIDS.set(unclean);
    let marker = Marker { pid, started_at: now_ms(), version: env!("CARGO_PKG_VERSION").to_string(), desktop: desktop_session() };
    let _ = write_json(&marker_path(&dir, pid), &marker);
    #[cfg(unix)]
    {
        fatal::install(&dir, pid);
        capture_stderr(&dir, pid);
        // SAFETY: registers a plain extern "C" fn; `on_exit` never panics.
        unsafe { libc::atexit(on_exit) };
    }
    // remote/lifecycle.rs writes remote.log under app_config_dir, not app_data_dir.
    let log_dir = app.path().app_config_dir().unwrap_or(base);
    std::thread::spawn(move || detect(&dir, &log_dir, pid));
}

/// Identifies the running desktop session: boot id plus the login session / compositor instance. Changes on
/// logout and reboot, which end the compositor and make GTK exit on its own.
fn desktop_session() -> Option<String> {
    if !cfg!(unix) {
        return None;
    }
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map(|s| s.trim().to_string()).unwrap_or_default();
    let vars = ["XDG_SESSION_ID", "HYPRLAND_INSTANCE_SIGNATURE", "WAYLAND_DISPLAY", "DISPLAY"];
    let env: Vec<String> = vars.iter().map(|v| std::env::var(v).unwrap_or_default()).collect();
    let id = format!("{boot}|{}", env.join("|"));
    (id.len() > vars.len()).then_some(id)
}

/// Points fd 2 at `stderr-<pid>.log`. GTK reports a fatal Wayland/X11 error on stderr and then calls
/// `_exit`, so only a direct synchronous dup2 (no pipe, no thread) keeps the line. Skipped in debug
/// builds and when stderr is a terminal, so `tauri dev` keeps its console.
#[cfg(unix)]
fn capture_stderr(dir: &Path, pid: u32) {
    use std::os::unix::ffi::OsStrExt;
    if cfg!(debug_assertions) {
        return;
    }
    // SAFETY: plain libc calls on a locally owned fd and the process's own fd 2.
    unsafe {
        if libc::isatty(2) != 0 {
            return;
        }
        let Ok(path) = std::ffi::CString::new(stderr_path(dir, pid).as_os_str().as_bytes()) else { return };
        let fd = libc::open(
            path.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_APPEND | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        );
        if fd < 0 {
            return;
        }
        let ok = libc::dup2(fd, 2) >= 0;
        if fd != 2 {
            libc::close(fd);
        }
        if !ok {
            return;
        }
    }
    // O_APPEND keeps writes correct after a truncate.
    let _ = std::thread::Builder::new().name("stderr-cap".into()).spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
        // SAFETY: fstat/ftruncate on fd 2, which this module pointed at the log.
        unsafe {
            let mut st: libc::stat = std::mem::zeroed();
            if libc::fstat(2, &mut st) == 0 && st.st_size as u64 > STDERR_CAP_BYTES {
                libc::ftruncate(2, 0);
            }
        }
    });
}

#[cfg(unix)]
const STDERR_CAP_BYTES: u64 = 8 * 1024 * 1024;

/// atexit hook: leaves `exit-<pid>.json` when the process exits without `end_session` (a library calling
/// `exit()`). Must never panic.
#[cfg(unix)]
extern "C" fn on_exit() {
    if ENDED.load(Ordering::SeqCst) {
        return;
    }
    if let Some(dir) = CRASH_DIR.get() {
        let _ = write_json(&exit_path(dir, std::process::id()), &ExitFile { at: now_ms() });
    }
}

/// Clean exit: nothing to report. Also drops a fatal panic file a caught panic (e.g. in tests
/// or a hook that did not abort) may have left, which would otherwise sit around forever.
pub fn end_session() {
    ENDED.store(true, Ordering::SeqCst);
    let Some(dir) = CRASH_DIR.get() else { return };
    let pid = std::process::id();
    #[cfg(unix)]
    archive_session_files(dir, pid);
    let _ = std::fs::remove_file(marker_path(dir, pid));
    let _ = std::fs::remove_file(panic_path(dir, pid));
    // A handled fault (a library recovering from its own SIGSEGV) may have left one.
    let _ = std::fs::remove_file(signal_path(dir, pid));
}

/// Chains the previous hook (so the usual stderr message still appears) after
/// recording the panic. Release builds unwind, so a panic on a background
/// thread or task is survivable and only logged (non-fatal file); a panic on
/// the main thread may leave state corrupt (and cannot unwind out of window
/// procedures), so it is recorded as a crash and the process aborts.
/// Must never panic itself. Call it from the main thread.
pub fn install_panic_hook() {
    let _ = MAIN_THREAD.set(std::thread::current().id());
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "Box<dyn Any>".to_string()
        };
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let thread = std::thread::current().name().unwrap_or("<unnamed>").to_string();
        let fatal = MAIN_THREAD.get().is_none_or(|id| *id == std::thread::current().id());
        write_panic_file(&message, &location, &thread, fatal);
        previous(info);
        if fatal {
            std::process::abort();
        }
    }));
}

fn write_panic_file(message: &str, location: &str, thread: &str, fatal: bool) {
    let Some(dir) = CRASH_DIR.get() else { return };
    let file = PanicFile {
        message: message.to_string(),
        location: location.to_string(),
        thread: thread.to_string(),
        at: now_ms(),
    };
    let pid = std::process::id();
    if fatal {
        let _ = write_json(&panic_path(dir, pid), &file);
        return;
    }
    let n = NONFATAL_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if n >= NONFATAL_MAX_PER_PROCESS {
        return;
    }
    let _ = write_json(&dir.join(format!("panic-nonfatal-{pid}-{n}.json")), &file);
    prune_nonfatal(dir);
}

/// Keeps only the newest `NONFATAL_KEEP_FILES` non-fatal panic files.
fn prune_nonfatal(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|e| e.file_name().to_str().is_some_and(|n| n.starts_with("panic-nonfatal-") && n.ends_with(".json")))
        .map(|e| (e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), e.path()))
        .collect();
    if files.len() <= NONFATAL_KEEP_FILES {
        return;
    }
    files.sort();
    let extra = files.len() - NONFATAL_KEEP_FILES;
    for (_, path) in files.into_iter().take(extra) {
        let _ = std::fs::remove_file(path);
    }
}

// ---------------------------------------------------------------- fatal signals

/// Fixed-size byte buffer for the signal handler: no allocation, no `format!`.
#[cfg(any(unix, test))]
struct Buf {
    b: [u8; 256],
    n: usize,
}

#[cfg(any(unix, test))]
impl Buf {
    const fn new() -> Self {
        Buf { b: [0; 256], n: 0 }
    }
    fn push(&mut self, s: &[u8]) {
        for &c in s {
            if self.n < self.b.len() {
                self.b[self.n] = c;
                self.n += 1;
            }
        }
    }
    fn push_u(&mut self, mut v: u64) {
        let mut t = [0u8; 20];
        let mut i = t.len();
        loop {
            i -= 1;
            t[i] = b'0' + (v % 10) as u8;
            v /= 10;
            if v == 0 {
                break;
            }
        }
        self.push(&t[i..]);
    }
    fn push_i(&mut self, v: i64) {
        if v < 0 {
            self.push(b"-");
        }
        self.push_u(v.unsigned_abs());
    }
    fn push_hex(&mut self, mut v: u64) {
        let mut t = [0u8; 16];
        let mut i = t.len();
        loop {
            i -= 1;
            t[i] = b"0123456789abcdef"[(v & 15) as usize];
            v >>= 4;
            if v == 0 {
                break;
            }
        }
        self.push(b"0x");
        self.push(&t[i..]);
    }
    fn bytes(&self) -> &[u8] {
        &self.b[..self.n]
    }
}

/// "SIGSEGV" for a signal number (Linux numbering; SIGBUS differs on macOS).
fn signal_name(n: i32) -> String {
    match n {
        4 => "SIGILL".to_string(),
        5 => "SIGTRAP".to_string(),
        6 => "SIGABRT".to_string(),
        8 => "SIGFPE".to_string(),
        11 => "SIGSEGV".to_string(),
        7 if !cfg!(target_os = "macos") => "SIGBUS".to_string(),
        10 if cfg!(target_os = "macos") => "SIGBUS".to_string(),
        _ => format!("signal {n}"),
    }
}

fn signal_description(name: &str) -> &'static str {
    match name {
        "SIGSEGV" => "Segmentation fault (invalid memory access)",
        "SIGBUS" => "Bus error (invalid memory access)",
        "SIGILL" => "Illegal instruction (CPU feature not supported)",
        "SIGFPE" => "Arithmetic exception",
        "SIGTRAP" => "Trace/breakpoint trap (fatal error in a library, e.g. GLib g_error)",
        "SIGABRT" => "Abort (failed assertion, allocation failure or fatal error in a library)",
        _ => "Fatal signal",
    }
}

/// Records fatal signals (`signal-<pid>.json`): a native segfault is no Rust
/// panic, so without this a crash on Linux/macOS leaves no evidence at all.
#[cfg(unix)]
mod fatal {
    use super::Buf;
    use std::os::raw::{c_int, c_void};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::OnceLock;

    const SIGNALS: [c_int; 6] = [libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGABRT, libc::SIGTRAP];
    type Action = extern "C" fn(c_int, *mut libc::siginfo_t, *mut c_void);

    /// NUL-terminated target path, built at install so the handler never allocates.
    static PATH: OnceLock<Vec<u8>> = OnceLock::new();
    /// Actions that were installed before ours, to chain to.
    static PREV: OnceLock<[libc::sigaction; 6]> = OnceLock::new();
    static MAIN_THREAD: AtomicUsize = AtomicUsize::new(0);
    static BUSY: AtomicBool = AtomicBool::new(false);

    pub fn install(dir: &Path, pid: u32) {
        use std::os::unix::ffi::OsStrExt;
        let mut path = super::signal_path(dir, pid).as_os_str().as_bytes().to_vec();
        if path.contains(&0) {
            return;
        }
        path.push(0);
        if PATH.set(path).is_err() {
            return; // already installed
        }
        // SAFETY: plain libc calls on locally owned data; the handler only
        // uses async-signal-safe functions (see `on_fatal`).
        unsafe {
            MAIN_THREAD.store(libc::pthread_self() as usize, Ordering::Relaxed);
            // So a stack overflow on this thread can still be recorded. Keep
            // an existing alternate stack (Rust's std sets one on the main thread).
            let mut cur: libc::stack_t = std::mem::zeroed();
            if libc::sigaltstack(std::ptr::null(), &mut cur) == 0 && cur.ss_flags & libc::SS_DISABLE != 0 {
                let size = 64 * 1024;
                let stack = Box::leak(vec![0u8; size].into_boxed_slice());
                let ss = libc::stack_t { ss_sp: stack.as_mut_ptr().cast(), ss_flags: 0, ss_size: size };
                libc::sigaltstack(&ss, std::ptr::null_mut());
            }
            let mut prev: [libc::sigaction; 6] = std::mem::zeroed();
            for (i, &sig) in SIGNALS.iter().enumerate() {
                let mut act: libc::sigaction = std::mem::zeroed();
                act.sa_sigaction = on_fatal as Action as usize;
                act.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
                libc::sigemptyset(&mut act.sa_mask);
                libc::sigaction(sig, &act, &mut prev[i]);
            }
            let _ = PREV.set(prev);
        }
    }

    extern "C" fn on_fatal(sig: c_int, info: *mut libc::siginfo_t, ctx: *mut c_void) {
        // Async-signal-safe only: atomics, OnceLock::get (an atomic load), raw libc calls.
        if !BUSY.swap(true, Ordering::SeqCst) {
            unsafe { record(sig, info) };
        }
        let prev = SIGNALS.iter().position(|&s| s == sig).and_then(|i| PREV.get().map(|p| p[i]));
        unsafe {
            if let Some(p) = prev {
                let h = p.sa_sigaction;
                if h != libc::SIG_DFL && h != libc::SIG_IGN {
                    // A previous handler (WebKit's, Rust's stack-overflow one) may
                    // return; let a later fault be recorded again.
                    BUSY.store(false, Ordering::SeqCst);
                    if p.sa_flags & libc::SA_SIGINFO != 0 {
                        let f: Action = std::mem::transmute(h);
                        f(sig, info, ctx);
                    } else {
                        let f: extern "C" fn(c_int) = std::mem::transmute(h);
                        f(sig);
                    }
                    return;
                }
            }
            // Default action (core dump / crash report) must still happen.
            libc::signal(sig, libc::SIG_DFL);
            libc::raise(sig);
        }
    }

    /// Writes `signal-<pid>.json` with open/write/close only.
    unsafe fn record(sig: c_int, info: *mut libc::siginfo_t) {
        let Some(path) = PATH.get() else { return };
        let (code, addr) = if info.is_null() {
            (0, 0)
        } else {
            #[cfg(any(target_os = "linux", target_os = "android"))]
            let addr = (*info).si_addr() as usize;
            #[cfg(not(any(target_os = "linux", target_os = "android")))]
            let addr = (*info).si_addr as usize;
            ((*info).si_code, addr)
        };
        let mut ts: libc::timespec = std::mem::zeroed();
        libc::clock_gettime(libc::CLOCK_REALTIME, &mut ts);
        let at = (ts.tv_sec as i64).max(0) as u64 * 1000 + (ts.tv_nsec as u64) / 1_000_000;
        let main = libc::pthread_self() as usize == MAIN_THREAD.load(Ordering::Relaxed);

        let mut b = Buf::new();
        b.push(b"{\"signal\":");
        b.push_i(sig as i64);
        b.push(b",\"code\":");
        b.push_i(code as i64);
        b.push(b",\"addr\":\"");
        b.push_hex(addr as u64);
        b.push(b"\",\"thread\":\"");
        b.push(if main { b"main" } else { b"other" });
        b.push(b"\",\"at\":");
        b.push_u(at);
        b.push(b"}");

        let fd = libc::open(
            path.as_ptr().cast(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        );
        if fd >= 0 {
            let bytes = b.bytes();
            libc::write(fd, bytes.as_ptr().cast(), bytes.len());
            libc::close(fd);
        }
    }
}

// ---------------------------------------------------------------- coredumpctl

/// Runs a program with a deadline and capped stdout; `None` on failure, non-zero exit or timeout.
#[cfg(target_os = "linux")]
fn run_bounded(program: &str, args: &[&str], timeout: std::time::Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(256 * 1024).read_to_end(&mut buf);
        buf
    });
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(std::time::Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let out = reader.join().ok()?;
    status.filter(|s| s.success())?;
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// Whether `coredumpctl` is on PATH (so evidence may still show up a few seconds late).
#[cfg(target_os = "linux")]
fn coredump_available() -> bool {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).chain([PathBuf::from("/usr/bin")]).any(|d| d.join("coredumpctl").is_file())
}

#[cfg(not(target_os = "linux"))]
fn coredump_available() -> bool {
    false
}

/// `coredumpctl --json=short list <pid>`: an array of `{time (us), pid, sig, exe, ...}`.
#[cfg(any(target_os = "linux", test))]
fn parse_coredump_json(text: &str) -> Vec<CoreInfo> {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(text) else {
        return Vec::new();
    };
    items
        .iter()
        .map(|v| CoreInfo {
            pid: v.get("pid").and_then(|x| x.as_u64()).and_then(|p| u32::try_from(p).ok()),
            time_ms: v.get("time").and_then(|x| x.as_u64()).map(|us| us / 1000),
            signal: v.get("sig").and_then(|x| x.as_i64()).map(|s| signal_name(s as i32)).unwrap_or_default(),
            module: String::new(),
            exe: v.get("exe").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
        })
        .collect()
}

/// Library or binary named by one stack frame line: `#0  0x... fn (libfoo.so.0 + 0x1a2b)`.
#[cfg(any(target_os = "linux", test))]
fn frame_module(line: &str) -> Option<String> {
    let inner = line.rsplit_once('(')?.1.split(')').next()?;
    let name = inner.split(" + ").next()?.trim();
    if name.is_empty() || name == "n/a" {
        return None;
    }
    Some(name.rsplit('/').next().unwrap_or(name).to_string())
}

/// `coredumpctl info <pid>`: the last entry's pid, signal, executable and top frame's module.
#[cfg(any(target_os = "linux", test))]
fn parse_coredump_info(text: &str) -> Option<CoreInfo> {
    let mut cur: Option<CoreInfo> = None;
    let mut done: Option<CoreInfo> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if let Some(v) = line.strip_prefix("PID:") {
            if cur.is_some() {
                done = cur.take();
            }
            cur = Some(CoreInfo { pid: v.split_whitespace().next().and_then(|p| p.parse().ok()), ..Default::default() });
        } else if let Some(c) = cur.as_mut() {
            if let Some(v) = line.strip_prefix("Signal:") {
                c.signal = v.split_whitespace().next().and_then(|n| n.parse::<i32>().ok()).map(signal_name).unwrap_or_default();
            } else if let Some(v) = line.strip_prefix("Executable:") {
                c.exe = v.trim().to_string();
            } else if c.module.is_empty() && line.starts_with("#0") {
                c.module = frame_module(line).unwrap_or_default();
            }
        }
    }
    cur.or(done)
}

/// A systemd-coredump entry of this pid younger than the session (Linux).
#[cfg(target_os = "linux")]
fn query_coredump(pid: u32, started_at: u64) -> Option<CoreInfo> {
    let timeout = std::time::Duration::from_secs(3);
    let p = pid.to_string();
    let is_ours = |c: &CoreInfo| c.exe.is_empty() || c.exe.to_ascii_lowercase().contains("flowcode");
    let listed = run_bounded("coredumpctl", &["--no-pager", "--json=short", "list", &p], timeout).map(|t| parse_coredump_json(&t));
    let info = run_bounded("coredumpctl", &["--no-pager", "info", &p], timeout).and_then(|t| parse_coredump_info(&t));
    let info = info.filter(|i| i.pid == Some(pid));
    let mut core = match listed {
        // An entry older than the session belongs to an earlier process with the same pid.
        Some(list) if !list.is_empty() => list
            .into_iter()
            .rfind(|c| c.pid == Some(pid) && c.time_ms.is_none_or(|t| t + 5000 >= started_at))?,
        // Old systemd without --json: the info text alone (no timestamp check).
        _ => info.clone()?,
    };
    if !is_ours(&core) {
        return None;
    }
    if let Some(i) = info {
        if core.signal.is_empty() {
            core.signal = i.signal;
        }
        core.module = i.module;
        if core.exe.is_empty() {
            core.exe = i.exe;
        }
    }
    Some(core)
}

#[cfg(not(target_os = "linux"))]
fn query_coredump(_pid: u32, _started_at: u64) -> Option<CoreInfo> {
    None
}

// ---------------------------------------------------------------- detection

fn detect(dir: &Path, app_data: &Path, own_pid: u32) {
    // Old reports nobody acted on are stale; drop them.
    for p in pending_files(dir).into_iter().chain(closed_files(dir)) {
        let old = std::fs::metadata(&p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > PENDING_MAX_AGE);
        if old {
            let _ = std::fs::remove_file(p);
        }
    }
    drop_orphan_diagnoses(dir);

    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let markers: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("session-") && n.ends_with(".json"))
        })
        .collect();
    if markers.is_empty() {
        return;
    }
    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let muted = read_muted(dir);
    // The Event Log query spawns a process; do it at most once, and only if needed.
    let mut events: Option<Vec<AppErrorEvent>> = None;

    // Dead sessions with no evidence yet. Windows Error Reporting writes the
    // Event Log entry (and systemd-coredump its entry) a few seconds after the
    // crash, so a relaunch right away can get here first: look once more
    // before giving up on them.
    let mut undecided: Vec<(PathBuf, Marker)> = Vec::new();

    for path in markers {
        let Some(marker) = read_json::<Marker>(&path) else {
            let _ = std::fs::remove_file(&path);
            continue;
        };
        if marker.pid == own_pid {
            continue;
        }
        // Several Flowcode windows/processes can run at once: a marker whose
        // process is still alive (same name, same start time, so not a reused
        // pid) belongs to a healthy instance.
        // The marker is written after the process started (webview/setup
        // delay), so the OS start time lies shortly BEFORE `started_at`.
        let alive = sys.process(Pid::from_u32(marker.pid)).is_some_and(|p| {
            let delta = p.start_time() as i64 - (marker.started_at / 1000) as i64;
            p.name().to_string_lossy().to_ascii_lowercase().contains("flowcode")
                && (-120..=2).contains(&delta)
        });
        if alive {
            continue;
        }

        let events = events.get_or_insert_with(query_app_error_events);
        if !settle(dir, app_data, &marker, events, &muted) && (cfg!(windows) || coredump_available()) {
            undecided.push((path, marker));
        } else {
            let _ = std::fs::remove_file(&path);
            archive_session_files(dir, marker.pid);
        }
    }

    if undecided.is_empty() {
        return;
    }
    std::thread::sleep(std::time::Duration::from_secs(20));
    let events = query_app_error_events();
    for (path, marker) in undecided {
        settle(dir, app_data, &marker, &events, &muted);
        let _ = std::fs::remove_file(&path);
        archive_session_files(dir, marker.pid);
    }
}

/// Lines of `text` that show a system library ending the process on purpose, and the module to blame
/// ("gtk" or "glib"): the last five such lines. `Gdk-CRITICAL` alone is not evidence (a warning).
#[cfg(any(unix, test))]
fn fatal_exit_lines(text: &str) -> Option<(String, String)> {
    const GTK: [&str; 7] = [
        "dispatching to Wayland display",
        "Lost connection to Wayland compositor",
        "Gdk-ERROR",
        "Gtk-ERROR",
        "Fatal IO error",
        "X Window System error",
        "Error reading events from display",
    ];
    let hits: Vec<&str> = text.lines().filter(|l| GTK.iter().any(|p| l.contains(p)) || l.contains("GLib-ERROR")).collect();
    let last = hits.last()?;
    let module = if GTK.iter().any(|p| last.contains(p)) { "gtk" } else { "glib" };
    Some((module.to_string(), hits[hits.len().saturating_sub(5)..].join("\n")))
}

/// The last `n` lines of the file's final 256 KiB, whatever its encoding.
#[cfg(unix)]
fn tail_text(path: &Path, n: usize) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(256 * 1024))).ok()?;
    let mut buf = Vec::new();
    f.take(256 * 1024).read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let lines: Vec<&str> = text.lines().collect();
    let tail = lines[lines.len().saturating_sub(n)..].join("\n");
    (!tail.trim().is_empty()).then_some(tail)
}

/// Exit evidence of a dead session plus the tail of its captured stderr (unix only).
#[cfg(unix)]
fn exit_evidence(dir: &Path, pid: u32) -> (Option<ExitInfo>, Option<String>) {
    let tail = tail_text(&stderr_path(dir, pid), 40);
    let found = tail.as_deref().and_then(fatal_exit_lines);
    let marker = read_json::<ExitFile>(&exit_path(dir, pid));
    let stderr_tail = tail.map(|t| {
        let lines: Vec<&str> = t.lines().collect();
        lines[lines.len().saturating_sub(30)..].join("\n")
    });
    if found.is_none() && marker.is_none() {
        return (None, stderr_tail);
    }
    let (module, lines) = found.unwrap_or_default();
    (Some(ExitInfo { module, lines, at: marker.map(|m| m.at) }), stderr_tail)
}

#[cfg(not(unix))]
fn exit_evidence(_dir: &Path, _pid: u32) -> (Option<ExitInfo>, Option<String>) {
    (None, None)
}

/// Writes a pending report for a dead session if there is evidence of a crash
/// (a panic file, a matching Event Log entry, a signal file or a coredump
/// entry). Returns whether there was. The marker itself is left to the caller.
fn settle(dir: &Path, app_data: &Path, marker: &Marker, events: &[AppErrorEvent], muted: &[String]) -> bool {
    let panic_file = panic_path(dir, marker.pid);
    let panic = read_json::<PanicFile>(&panic_file);
    let signal_file = signal_path(dir, marker.pid);
    let signal = read_json::<SignalFile>(&signal_file);
    // An event older than the session belongs to an earlier process that
    // had the same pid.
    let native = events
        .iter()
        .find(|e| e.process_id == Some(marker.pid) && e.time_ms.is_none_or(|t| t + 5000 >= marker.started_at))
        .cloned();
    // Unix: a signal file or coredump entry stands in for the Event Log. The
    // coredump also names the faulting library, which the handler cannot.
    let core = if panic.is_none() && native.is_none() { query_coredump(marker.pid, marker.started_at) } else { None };
    // A library that exits on its own (GTK on a lost Wayland connection) leaves no signal: its stderr
    // line and/or the atexit marker are the evidence.
    let (mut exit, stderr_tail) = exit_evidence(dir, marker.pid);
    // GTK leaving because the compositor went away in another desktop session = logout/shutdown.
    if exit.as_ref().is_some_and(|x| x.module == "gtk") && marker.desktop.is_some() && marker.desktop != desktop_session() {
        exit = None;
    }
    if panic.is_none() && native.is_none() && signal.is_none() && core.is_none() && exit.is_none() {
        return false;
    }
    let memory_log = dir.parent().map(|p| p.join("memory.log")).unwrap_or_default();
    let report = build_report(marker, panic, native, signal, core, exit, stderr_tail, &app_data.join("remote.log"), &memory_log);
    if !muted.contains(&report.signature) {
        let _ = write_json(&dir.join(format!("pending-{}.json", report.id)), &report);
    }
    let _ = std::fs::remove_file(&panic_file);
    let _ = std::fs::remove_file(&signal_file);
    true
}

// ---------------------------------------------------------------- Event Log

#[derive(Clone, Debug, Default, PartialEq)]
struct AppErrorEvent {
    time_ms: Option<u64>,
    app_name: String,
    app_version: String,
    module_name: String,
    module_version: String,
    exception_code: String,
    fault_offset: String,
    process_id: Option<u32>,
}

#[cfg(windows)]
fn query_app_error_events() -> Vec<AppErrorEvent> {
    use std::os::windows::process::CommandExt;
    let query = "*[System[Provider[@Name='Application Error'] and (EventID=1000) and TimeCreated[timediff(@SystemTime) <= 1209600000]]]";
    let mut cmd = std::process::Command::new("wevtutil");
    cmd.args(["qe", "Application"])
        .arg(format!("/q:{query}"))
        .args(["/f:xml", "/rd:true", "/c:100"])
        .creation_flags(flowcode_shared::CREATE_NO_WINDOW);
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    // Bounded: a stuck event log service must not hang the crash scan.
    let Ok(child) = cmd.spawn() else { return Vec::new() };
    let Ok(out) = flowcode_shared::wait_with_timeout(child, std::time::Duration::from_secs(10)) else { return Vec::new() };
    let xml = String::from_utf8_lossy(&out.stdout);
    parse_app_error_events(&xml)
        .into_iter()
        .filter(|e| e.app_name.eq_ignore_ascii_case("flowcode.exe"))
        .collect()
}

#[cfg(not(windows))]
fn query_app_error_events() -> Vec<AppErrorEvent> {
    Vec::new()
}

fn decode_xml(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// Value of `name='...'` / `name="..."` inside one tag's text.
fn xml_attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let at = tag.find(&format!("{name}="))? + name.len() + 1;
    let rest = &tag[at..];
    let quote = rest.chars().next().filter(|c| *c == '\'' || *c == '"')?;
    let rest = &rest[1..];
    Some(&rest[..rest.find(quote)?])
}

/// Hand-rolled parse of `wevtutil ... /f:xml` output (one `<Event>` per entry).
/// `<Data>` values are read by position, since the `Name` attribute is absent
/// on some Windows builds: 0 AppName, 1 AppVersion, 3 ModuleName,
/// 4 ModuleVersion, 6 ExceptionCode, 7 FaultingOffset, 8 ProcessId.
fn parse_app_error_events(xml: &str) -> Vec<AppErrorEvent> {
    let mut out = Vec::new();
    for segment in xml.split("</Event>") {
        // `<Event` also prefixes `<EventData>`, `<EventID>`...: the real opening
        // tag is the one followed by whitespace or '>'.
        let Some(chunk) = segment
            .match_indices("<Event")
            .map(|(i, _)| &segment[i + 6..])
            .find(|r| r.starts_with([' ', '>', '\n', '\r', '\t']))
        else {
            continue;
        };
        let time_ms = chunk.find("<TimeCreated").and_then(|i| {
            let tag = &chunk[i..];
            let tag = &tag[..tag.find('>')?];
            parse_iso_ms(xml_attr(tag, "SystemTime")?)
        });
        let mut data: Vec<String> = Vec::new();
        let mut rest = chunk;
        while let Some(i) = rest.find("<Data") {
            rest = &rest[i + 5..];
            if !rest.starts_with([' ', '>', '/']) {
                continue;
            }
            let Some(end) = rest.find('>') else { break };
            if rest[..end].ends_with('/') {
                data.push(String::new());
                rest = &rest[end + 1..];
            } else {
                let body = &rest[end + 1..];
                let close = body.find("</Data>").unwrap_or(body.len());
                data.push(decode_xml(&body[..close]));
                rest = &body[close..];
            }
        }
        if data.len() < 9 {
            continue;
        }
        let get = |i: usize| data.get(i).cloned().unwrap_or_default();
        let pid = get(8);
        let process_id = pid
            .strip_prefix("0x")
            .or_else(|| pid.strip_prefix("0X"))
            .map(|h| u32::from_str_radix(h, 16).ok())
            .unwrap_or_else(|| pid.parse().ok());
        out.push(AppErrorEvent {
            time_ms,
            app_name: get(0),
            app_version: get(1),
            module_name: get(3),
            module_version: get(4),
            exception_code: get(6),
            fault_offset: get(7),
            process_id,
        });
    }
    out
}

/// "2026-11-17T10:20:30.1234567Z" -> unix ms.
fn parse_iso_ms(s: &str) -> Option<u64> {
    let (date, time) = s.split_once('T')?;
    let mut d = date.split('-').map(|x| x.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let time = time.trim_end_matches('Z');
    let (hms, frac) = time.split_once('.').unwrap_or((time, ""));
    let mut t = hms.split(':').map(|x| x.parse::<i64>().ok());
    let (hh, mm, ss) = (t.next()??, t.next()??, t.next()??);
    let ms: i64 = format!("{frac:0<3}").get(..3)?.parse().ok()?;
    let days = days_from_civil(y, m, day);
    let total = ((days * 24 + hh) * 60 + mm) * 60 + ss;
    u64::try_from(total * 1000 + ms).ok()
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Hinnant's algorithm).
pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

fn format_utc(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let (y, m, d) = civil_from_days(secs.div_euclid(86400));
    let rem = secs.rem_euclid(86400);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn format_uptime(ms: u64) -> String {
    let s = ms / 1000;
    format!("{}h {}m {}s", s / 3600, s % 3600 / 60, s % 60)
}

// ---------------------------------------------------------------- report

fn exception_name(code: &str) -> &'static str {
    match code.strip_prefix("0x").unwrap_or(code) {
        "c0000005" => "Access violation",
        "c000001d" => "Illegal instruction (CPU feature not supported)",
        "c0000409" => "Fail-fast / abort (Rust panic, failed allocation or stack buffer overrun)",
        "c00000fd" => "Stack overflow",
        "c0000374" => "Heap corruption",
        "80000003" => "Breakpoint",
        "c0000094" => "Integer divide by zero",
        _ => "Unknown exception",
    }
}

/// "C000001D" / "0xC000001D" -> "0xc000001d".
fn normalize_code(raw: &str) -> String {
    let t = raw.trim();
    let hex = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")).unwrap_or(t);
    match u32::from_str_radix(hex, 16) {
        Ok(n) => format!("0x{n:08x}"),
        Err(_) => format!("0x{}", hex.to_ascii_lowercase()),
    }
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
fn cpu_features() -> (Option<bool>, Option<bool>) {
    (Some(is_x86_feature_detected!("avx2")), Some(is_x86_feature_detected!("avx512f")))
}

#[cfg(not(any(target_arch = "x86", target_arch = "x86_64")))]
fn cpu_features() -> (Option<bool>, Option<bool>) {
    (None, None)
}

fn last_lines(path: &Path, n: usize) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let lines: Vec<&str> = text.lines().collect();
    let tail = lines[lines.len().saturating_sub(n)..].join("\n");
    (!tail.trim().is_empty()).then_some(tail)
}

/// The last `n` lines `mem_watch` wrote for the session with this pid: the
/// lines after its "watch started ... pid N" line, up to the next session's.
fn session_memory_lines(path: &Path, pid: u32, n: usize) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let lines: Vec<&str> = text.lines().collect();
    let suffix = format!(" pid {pid}");
    let start = lines.iter().rposition(|l| l.contains("watch started") && l.ends_with(&suffix))?;
    let session: Vec<&str> = lines[start + 1..].iter().take_while(|l| !l.contains("watch started")).copied().collect();
    let tail = session[session.len().saturating_sub(n)..].join("\n");
    (!tail.trim().is_empty()).then_some(tail)
}

struct SystemFacts {
    cpu: String,
    cores: usize,
    ram_gb: f64,
    avx2: Option<bool>,
    avx512: Option<bool>,
}

fn push_system(body: &mut String, version: &str, f: &SystemFacts) {
    let yn = |v: Option<bool>| match v {
        Some(true) => "yes",
        Some(false) => "no",
        None => "n/a",
    };
    body.push_str(&format!(
        "\n### System\n- Flowcode: {version}\n- OS: {}\n- Arch: {}\n- CPU: {}\n- Cores: {}\n- RAM: {} GB\n- AVX2: {}\n- AVX-512: {}\n",
        sys_os(),
        std::env::consts::ARCH,
        f.cpu,
        f.cores,
        f.ram_gb,
        yn(f.avx2),
        yn(f.avx512),
    ));
}

fn push_logs(body: &mut String, memory_log: &Path, pid: u32, log_path: &Path) {
    if let Some(mem) = session_memory_lines(memory_log, pid, 10) {
        body.push_str(&format!("\n### Memory log\n```\n{mem}\n```\n"));
    }
    if let Some(log) = last_lines(log_path, 20) {
        body.push_str(&format!("\n### Recent log\n```\n{log}\n```\n"));
    }
}

fn build_report(
    marker: &Marker,
    panic: Option<PanicFile>,
    native: Option<AppErrorEvent>,
    signal: Option<SignalFile>,
    core: Option<CoreInfo>,
    exit: Option<ExitInfo>,
    stderr_tail: Option<String>,
    log_path: &Path,
    memory_log: &Path,
) -> CrashReport {
    let ctx = ScrubCtx::from_env();
    let mut sys = System::new();
    sys.refresh_cpu_all();
    sys.refresh_memory();
    let cpu = sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default();
    let ram_gb = (sys.total_memory() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
    let (avx2, avx512) = cpu_features();
    let facts = SystemFacts { cpu: cpu.clone(), cores: sys.cpus().len(), ram_gb, avx2, avx512 };

    let panic_info = panic.as_ref().map(|p| PanicInfo {
        message: scrub(&p.message, &ctx),
        location: scrub(&p.location, &ctx),
        thread: scrub(&p.thread, &ctx),
    });
    // A panic outranks the signal its abort raises; a Windows event outranks both.
    let unix_native = panic.is_none() && native.is_none() && (signal.is_some() || core.is_some());
    // Last resort: the process left without a crash signal (see `fatal_exit_lines`).
    let exit = exit.filter(|_| panic.is_none() && native.is_none() && signal.is_none() && core.is_none());
    let exit_native = exit.is_some();
    let native_info = native
        .as_ref()
        .map(|e| {
            let code = normalize_code(&e.exception_code);
            NativeInfo {
                exception_name: exception_name(&code).to_string(),
                exception_code: code,
                module: e.module_name.clone(),
                module_version: e.module_version.clone(),
                offset: e.fault_offset.clone(),
            }
        })
        .or_else(|| {
            exit.as_ref().map(|x| NativeInfo {
                exception_code: "EXIT".to_string(),
                exception_name: "Closed by a system library without a crash signal (GTK/Wayland/X11)".to_string(),
                module: x.module.clone(),
                module_version: String::new(),
                offset: String::new(),
            })
        })
        .or_else(|| {
            if !unix_native {
                return None;
            }
            let name = signal
                .as_ref()
                .map(|s| signal_name(s.signal))
                .or_else(|| core.as_ref().map(|c| c.signal.clone()).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "SIGNAL".to_string());
            Some(NativeInfo {
                exception_name: signal_description(&name).to_string(),
                exception_code: name,
                module: core.as_ref().map(|c| c.module.clone()).unwrap_or_default(),
                module_version: String::new(),
                offset: signal.as_ref().map(|s| s.addr.clone()).unwrap_or_default(),
            })
        });
    let crashed_at = panic
        .as_ref()
        .map(|p| p.at)
        .or_else(|| native.as_ref().and_then(|e| e.time_ms))
        .or_else(|| signal.as_ref().map(|s| s.at).filter(|&t| t > 0))
        .or_else(|| core.as_ref().and_then(|c| c.time_ms))
        .or_else(|| exit.as_ref().and_then(|x| x.at));
    let kind = if panic_info.is_some() { "panic" } else { "native" };
    let version = marker.version.clone();

    let (signature, title) = match (&panic_info, &native_info) {
        // No "@" in signatures: `scrub` would take "a@b.c" for an email address and turn them all into one.
        (Some(p), _) => (
            format!("panic at {}", p.location),
            format!("Crash: panic at {} (v{version})", p.location),
        ),
        // The fault address and offset vary between runs: leave them out so muting works.
        (None, Some(n)) if unix_native || exit_native => {
            let module = if n.module.is_empty() { "flowcode" } else { n.module.as_str() };
            let signature = if n.module.is_empty() {
                n.exception_code.clone()
            } else {
                format!("{} in {}", n.exception_code, n.module)
            };
            (signature.to_lowercase(), format!("Crash: {} in {module} (v{version})", n.exception_code))
        }
        (None, Some(n)) => {
            let short = n.exception_name.split(" (").next().unwrap_or(&n.exception_name);
            (
                format!("{} in {}+{}", n.exception_code, n.module, n.offset).to_lowercase(),
                format!("Crash: {short} in {} (v{version})", n.module),
            )
        }
        // Unreachable: callers only build a report with some evidence.
        (None, None) => ("unknown".to_string(), format!("Crash (v{version})")),
    };

    let mut body = String::from("### What happened\n");
    body.push_str(&format!("- Kind: {kind}\n"));
    if let Some(t) = crashed_at {
        body.push_str(&format!("- Time: {}\n", format_utc(t)));
        if t >= marker.started_at {
            body.push_str(&format!("- Uptime: {}\n", format_uptime(t - marker.started_at)));
        }
    }
    let unix_native = unix_native || exit_native;
    body.push_str(if unix_native { "\n### Native crash\n" } else { "\n### Error\n" });
    if let Some(p) = &panic_info {
        body.push_str(&format!(
            "- Message: {}\n- Location: `{}`\n- Thread: {}\n",
            p.message, p.location, p.thread
        ));
    }
    if let (Some(n), false) = (&native_info, unix_native) {
        body.push_str(&format!(
            "- Exception: `{}` ({})\n- Module: {} {}\n- Offset: `{}`\n",
            n.exception_code, n.exception_name, n.module, n.module_version, n.offset
        ));
        // No panic file: the abort came from a failed allocation (it skips the
        // panic hook) or from native code calling abort().
        if panic_info.is_none() && n.exception_code == "0xc0000409" {
            body.push_str("- Likely cause: no Rust panic was recorded, so most likely a failed memory allocation (out of memory); otherwise an abort in native code\n");
        }
    }
    if let (Some(x), Some(n)) = (&exit, &native_info) {
        body.push_str("- Signal: none (process exited)\n");
        if !n.module.is_empty() {
            body.push_str(&format!("- Module: {}\n", n.module));
        }
        if !x.lines.is_empty() {
            body.push_str(&format!("- Message:\n```\n{}\n```\n", x.lines));
        }
    } else if let (Some(n), true) = (&native_info, unix_native) {
        body.push_str(&format!("- Signal: `{}` ({})\n", n.exception_code, n.exception_name));
        if let Some(s) = &signal {
            body.push_str(&format!("- Code: {}\n- Fault address: `{}`\n- Thread: {}\n", s.code, s.addr, s.thread));
        }
        if !n.module.is_empty() {
            body.push_str(&format!("- Module: {}\n", n.module));
        }
    }
    push_system(&mut body, &version, &facts);
    push_logs(&mut body, memory_log, marker.pid, log_path);
    if let Some(t) = &stderr_tail {
        body.push_str(&format!("\n### Last stderr lines\n```\n{t}\n```\n"));
    }
    body.push_str(&format!(
        "\n### Signature\n`{signature}`\n\n<!-- flowcode-crash-signature: {signature} -->"
    ));

    let mut title = scrub(&title, &ctx);
    if title.chars().count() > TITLE_MAX {
        title = title.chars().take(TITLE_MAX).collect();
    }
    CrashReport {
        id: uuid::Uuid::new_v4().to_string(),
        version,
        os: System::long_os_version(),
        arch: std::env::consts::ARCH.to_string(),
        cpu,
        cores: sys.cpus().len(),
        ram_gb,
        avx2,
        avx512,
        started_at: marker.started_at,
        crashed_at,
        kind: kind.to_string(),
        unsaved_editors: false,
        panic: panic_info,
        native: native_info,
        signature: scrub(&signature, &ctx),
        title,
        body: scrub(&body, &ctx),
    }
}

// ---------------------------------------------------------------- webview

/// A report repeating the previous one this soon is the same incident (windows sharing a process).
const WEBVIEW_BURST_MS: u64 = 5_000;
const UI_MESSAGE_MAX: usize = 3000;

/// The report of a page that died (`reason`, e.g. "RENDER_PROCESS_EXITED (crashed)") or whose
/// UI crashed (`message`, the error and component stack) while this session goes on.
fn build_webview_report(
    marker: &Marker,
    reason: &str,
    exit_code: Option<i32>,
    message: Option<&str>,
    unsaved_editors: bool,
    log_path: &Path,
    memory_log: &Path,
) -> CrashReport {
    let ctx = ScrubCtx::from_env();
    let mut sys = System::new();
    sys.refresh_cpu_all();
    sys.refresh_memory();
    let (avx2, avx512) = cpu_features();
    let facts = SystemFacts {
        cpu: sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default(),
        cores: sys.cpus().len(),
        ram_gb: (sys.total_memory() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0,
        avx2,
        avx512,
    };
    let at = now_ms();
    let version = marker.version.clone();
    let code = exit_code.map(|c| format!("0x{:08x}", c as u32)).unwrap_or_default();
    // The first line of a UI error tells crashes apart; a process death has only its reason.
    let first = message.and_then(|m| m.lines().next()).map(|l| l.chars().take(TITLE_MAX).collect::<String>());
    let signature = match &first {
        Some(line) => format!("webview {reason}: {line}"),
        None => format!("webview {reason}"),
    };
    let title = format!("Crash: interface {reason} (v{version})");

    let mut body = format!("### What happened\n- Kind: webview (the app kept running)\n- Time: {}\n", format_utc(at));
    body.push_str(&format!("- Uptime: {}\n", format_uptime(at.saturating_sub(marker.started_at))));
    body.push_str(&format!("- Unsaved editor changes lost: {}\n", if unsaved_editors { "yes" } else { "no" }));
    body.push_str(&format!("\n### Interface crash\n- Reason: `{reason}`\n"));
    if !code.is_empty() {
        body.push_str(&format!("- Exit code: `{code}`\n"));
    }
    if let Some(pct) = crate::mem_watch::exhausted() {
        body.push_str(&format!("- Likely cause: Windows ran out of memory (system commit at {pct}% of its limit within the last minute)\n"));
    }
    if let Some(m) = message {
        body.push_str(&format!("- Error:\n```\n{}\n```\n", m.chars().take(UI_MESSAGE_MAX).collect::<String>()));
    }
    push_system(&mut body, &version, &facts);
    push_logs(&mut body, memory_log, marker.pid, log_path);
    body.push_str(&format!("\n### Signature\n`{signature}`\n\n<!-- flowcode-crash-signature: {signature} -->"));

    CrashReport {
        id: uuid::Uuid::new_v4().to_string(),
        version,
        os: System::long_os_version(),
        arch: std::env::consts::ARCH.to_string(),
        cpu: facts.cpu,
        cores: facts.cores,
        ram_gb: facts.ram_gb,
        avx2,
        avx512,
        started_at: marker.started_at,
        crashed_at: Some(at),
        kind: "webview".to_string(),
        unsaved_editors,
        panic: None,
        native: Some(NativeInfo {
            exception_code: reason.to_string(),
            exception_name: "The app's interface stopped while the app kept running".to_string(),
            module: "webview".to_string(),
            module_version: String::new(),
            offset: code,
        }),
        signature: scrub(&signature, &ctx),
        title: scrub(&title, &ctx),
        body: scrub(&body, &ctx),
    }
}

/// Files a pending report for this session's dead page. The session marker stays:
/// a clean exit still counts as clean, and a later real crash is its own report.
pub(crate) fn record_webview(app: &tauri::AppHandle, reason: &str, exit_code: Option<i32>, message: Option<&str>, unsaved_editors: bool) {
    static LAST: std::sync::Mutex<Option<(String, u64)>> = std::sync::Mutex::new(None);
    let Some(dir) = CRASH_DIR.get() else { return };
    let pid = std::process::id();
    let Some(marker) = read_json::<Marker>(&marker_path(dir, pid)) else { return };
    let log_dir = app.path().app_config_dir().unwrap_or_default();
    let memory_log = dir.parent().map(|p| p.join("memory.log")).unwrap_or_default();
    let report = build_webview_report(&marker, reason, exit_code, message, unsaved_editors, &log_dir.join("remote.log"), &memory_log);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let repeat = last.as_ref().is_some_and(|(s, at)| *s == report.signature && now_ms().saturating_sub(*at) < WEBVIEW_BURST_MS);
    if (repeat && !unsaved_editors) || read_muted(dir).contains(&report.signature) {
        return;
    }
    *last = Some((report.signature.clone(), now_ms()));
    let _ = write_json(&dir.join(format!("pending-{}.json", report.id)), &report);
}

fn sys_os() -> String {
    System::long_os_version().unwrap_or_else(|| "unknown".to_string())
}

// ---------------------------------------------------------------- scrubbing

/// What identifies the user on this machine, removed from reports before they
/// are stored (and so before they can be pasted into a public issue).
struct ScrubCtx {
    home: Option<String>,
    user: Option<String>,
    host: Option<String>,
}

impl ScrubCtx {
    fn from_env() -> Self {
        let var = |names: &[&str]| {
            names.iter().find_map(|n| std::env::var(n).ok()).filter(|v| !v.trim().is_empty())
        };
        ScrubCtx {
            home: var(&["USERPROFILE", "HOME"]),
            user: var(&["USERNAME", "USER"]),
            host: var(&["COMPUTERNAME", "HOSTNAME"]).or_else(System::host_name),
        }
    }
}

/// Replaces every occurrence of `needle`. `word` additionally requires that the
/// match is not glued to letters or digits (so a user called "ann" does not
/// eat "channel"). Lowercasing ASCII keeps byte offsets, so indices found in
/// the lowered copy are valid in the original.
fn replace_all(text: &str, needle: &str, with: &str, ci: bool, word: bool) -> String {
    if needle.is_empty() {
        return text.to_string();
    }
    let (hay, nd) = if ci {
        (text.to_ascii_lowercase(), needle.to_ascii_lowercase())
    } else {
        (text.to_string(), needle.to_string())
    };
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    while let Some(i) = hay[pos..].find(&nd) {
        let start = pos + i;
        let end = start + nd.len();
        let glued = word
            && (text[..start].chars().next_back().is_some_and(|c| c.is_alphanumeric())
                || text[end..].chars().next().is_some_and(|c| c.is_alphanumeric()));
        if glued {
            let step = text[start..].chars().next().map_or(1, |c| c.len_utf8());
            out.push_str(&text[pos..start + step]);
            pos = start + step;
        } else {
            out.push_str(&text[pos..start]);
            out.push_str(with);
            pos = end;
        }
    }
    out.push_str(&text[pos..]);
    out
}

/// Masks every run of 32+ characters that looks like a hash, key or token.
/// Requires a digit so long identifiers and plain words survive.
fn redact_long_runs(token: &str) -> String {
    let is_run = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'=' | b'_' | b'-');
    let bytes = token.as_bytes();
    let mut out = String::with_capacity(token.len());
    let mut i = 0;
    let mut copied = 0;
    while i < bytes.len() {
        if is_run(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_run(bytes[i]) {
                i += 1;
            }
            if i - start >= 32 && bytes[start..i].iter().any(|b| b.is_ascii_digit()) {
                out.push_str(&token[copied..start]);
                out.push_str("<redacted>");
                copied = i;
            }
        } else {
            i += 1;
        }
    }
    out.push_str(&token[copied..]);
    out
}

/// Whether `run` (hex digits, '.' and ':' only) is an IPv4/IPv6 address,
/// optionally with an IPv4 `:port`. Addresses starting with 0 (such as the
/// four-part module version "0.36.0.0") are left alone.
fn is_ip_run(run: &str) -> bool {
    use std::net::{Ipv4Addr, Ipv6Addr};
    let v4 = |s: &str| s.parse::<Ipv4Addr>().is_ok_and(|a| a.octets()[0] != 0);
    // The digit requirement keeps Rust paths such as "bad::dec" intact.
    if v4(run) || (run.bytes().any(|b| b.is_ascii_digit()) && run.parse::<Ipv6Addr>().is_ok()) {
        return true;
    }
    run.rsplit_once(':').is_some_and(|(host, port)| {
        !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit()) && v4(host)
    })
}

/// Replaces IPv4 / IPv6 addresses (and IPv4 host:port) with `<ip>`.
fn redact_ips(token: &str) -> String {
    let is_ip_char = |b: u8| b.is_ascii_hexdigit() || b == b'.' || b == b':';
    let bytes = token.as_bytes();
    let mut out = String::with_capacity(token.len());
    let mut i = 0;
    let mut copied = 0;
    while i < bytes.len() {
        if !is_ip_char(bytes[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && is_ip_char(bytes[i]) {
            i += 1;
        }
        // Trailing sentence punctuation is not part of the address.
        // Likewise a leading separator ("addr:1.2.3.4").
        let mut s = start;
        loop {
            let mut end = i;
            let mut hit = false;
            loop {
                if is_ip_run(&token[s..end]) {
                    hit = true;
                    break;
                }
                if end > s && matches!(bytes[end - 1], b'.' | b':') {
                    end -= 1;
                } else {
                    break;
                }
            }
            if hit {
                out.push_str(&token[copied..s]);
                out.push_str("<ip>");
                copied = end;
                break;
            }
            if s < i && matches!(bytes[s], b'.' | b':') {
                s += 1;
            } else {
                break;
            }
        }
    }
    out.push_str(&token[copied..]);
    out
}

fn scrub_token(token: &str) -> String {
    if let Some(at) = token.find('@') {
        if token[at..].contains('.') {
            return "<email>".to_string();
        }
    }
    redact_long_runs(&redact_ips(token))
}

fn scrub(text: &str, ctx: &ScrubCtx) -> String {
    let ci = cfg!(windows);
    let mut s = text.to_string();
    if let Some(home) = &ctx.home {
        let home = home.trim_end_matches(['\\', '/']);
        s = replace_all(&s, home, "~", ci, false);
        s = replace_all(&s, &home.replace('\\', "/"), "~", ci, false);
    }
    if let Some(host) = &ctx.host {
        s = replace_all(&s, host, "<host>", true, true);
    }
    if let Some(user) = &ctx.user {
        s = replace_all(&s, user, "<user>", true, true);
    }
    // Token pass; whitespace is kept exactly as it was.
    let mut out = String::with_capacity(s.len());
    let mut token = String::new();
    for c in s.chars() {
        if c.is_whitespace() {
            out.push_str(&scrub_token(&token));
            token.clear();
            out.push(c);
        } else {
            token.push(c);
        }
    }
    out.push_str(&scrub_token(&token));
    out
}

// ---------------------------------------------------------------- diagnosis

const DIAGNOSIS_TITLE_MAX: usize = 80;
const DIAGNOSIS_SUMMARY_MAX: usize = 1200;
const DIAGNOSIS_ITEM_MAX: usize = 300;
const EVIDENCE_MAX: usize = 10;
const LOCAL_FIX_MAX: usize = 8;
const REPRO_MAX: usize = 10;
const ISSUE_NUMBER_MAX: u64 = 10_000_000;

fn clamp_text(text: &str, max: usize, ctx: &ScrubCtx) -> String {
    scrub(text.trim().chars().take(max).collect::<String>().trim(), ctx)
}

/// A list of short strings: the non-empty ones, at most `count`, each cut to `DIAGNOSIS_ITEM_MAX`.
fn clamp_list(value: Option<&serde_json::Value>, count: usize, ctx: &ScrubCtx) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .map(|s| clamp_text(s, DIAGNOSIS_ITEM_MAX, ctx))
        .filter(|s| !s.is_empty())
        .take(count)
        .collect()
}

/// Checks and clamps the arguments of `attach_crash_diagnosis`; the texts are scrubbed like the report's.
fn parse_diagnosis(args: &serde_json::Value, agent: &str, ctx: &ScrubCtx, at: u64) -> Result<Diagnosis, String> {
    let verdict = args.get("verdict").and_then(|v| v.as_str()).unwrap_or_default();
    if !matches!(verdict, "machine" | "flowcode" | "unknown") {
        return Err("`verdict` must be \"machine\", \"flowcode\" or \"unknown\"".to_string());
    }
    let confidence = args
        .get("confidence")
        .and_then(|v| v.as_f64())
        .filter(|c| c.is_finite())
        .ok_or("`confidence` must be a number between 0 and 1")?
        .clamp(0.0, 1.0);
    let text = |key: &str, max: usize| clamp_text(args.get(key).and_then(|v| v.as_str()).unwrap_or_default(), max, ctx);
    let title = text("title", DIAGNOSIS_TITLE_MAX);
    let summary = text("summary", DIAGNOSIS_SUMMARY_MAX);
    if title.is_empty() || summary.is_empty() {
        return Err("`title` and `summary` are required".to_string());
    }
    let existing_issue = args
        .get("existing_issue")
        .and_then(|v| v.as_u64())
        .filter(|n| (1..=ISSUE_NUMBER_MAX).contains(n))
        .map(|n| n as u32);
    Ok(Diagnosis {
        verdict: verdict.to_string(),
        confidence,
        title,
        summary,
        evidence: clamp_list(args.get("evidence"), EVIDENCE_MAX, ctx),
        local_fix: clamp_list(args.get("local_fix"), LOCAL_FIX_MAX, ctx),
        repro_steps: clamp_list(args.get("repro_steps"), REPRO_MAX, ctx),
        existing_issue,
        agent: agent.to_string(),
        at,
    })
}

/// The `### Agent diagnosis` section of the issue body.
fn diagnosis_section(d: &Diagnosis) -> String {
    let verdict = match (d.existing_issue, d.verdict.as_str()) {
        (Some(n), _) => format!("already reported (#{n})"),
        (None, "machine") => "problem with this computer".to_string(),
        (None, "flowcode") => "probable Flowcode bug".to_string(),
        _ => "undetermined".to_string(),
    };
    let mut out = format!(
        "### Agent diagnosis\n- Verdict: {verdict}\n- Confidence: {}%\n- Agent: {}\n\n**{}**\n\n{}\n",
        (d.confidence * 100.0).round() as u32,
        d.agent,
        d.title,
        d.summary
    );
    let list = |out: &mut String, heading: &str, items: &[String], numbered: bool| {
        if items.is_empty() {
            return;
        }
        out.push_str(&format!("\n{heading}\n"));
        for (i, item) in items.iter().enumerate() {
            if numbered {
                out.push_str(&format!("{}. {item}\n", i + 1));
            } else {
                out.push_str(&format!("- {item}\n"));
            }
        }
    };
    list(&mut out, "Evidence:", &d.evidence, false);
    list(&mut out, "Possible local fix:", &d.local_fix, false);
    list(&mut out, "Steps to reproduce:", &d.repro_steps, true);
    out
}

/// `body` with the diagnosis section in front of its signature (the part a duplicate search keys on).
fn insert_diagnosis(body: &str, d: &Diagnosis) -> String {
    let section = diagnosis_section(d);
    match body.find("\n### Signature") {
        Some(i) => format!("{}\n{section}{}", &body[..i], &body[i..]),
        None => format!("{body}\n\n{section}"),
    }
}

/// The file of report `id`, still waiting or already closed.
fn report_path(dir: &Path, id: &str) -> Option<PathBuf> {
    ["pending", "closed"].iter().map(|kind| dir.join(format!("{kind}-{id}.json"))).find(|p| p.is_file())
}

/// Puts report `id` aside: it is not offered again, but its diagnosis chat can still open it.
fn close_report(dir: &Path, id: &str) {
    let pending = dir.join(format!("pending-{id}.json"));
    if pending.is_file() && std::fs::rename(&pending, dir.join(format!("closed-{id}.json"))).is_err() {
        // It must not come back at every start.
        let _ = std::fs::remove_file(&pending);
    }
    let mut closed: Vec<(u64, PathBuf)> = closed_files(dir)
        .into_iter()
        .map(|p| (read_json::<CrashReport>(&p).map_or(0, |r| r.crashed_at.unwrap_or(r.started_at)), p))
        .collect();
    closed.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    // The one just closed stays, however old its crash.
    let extra = closed.into_iter().filter(|(_, p)| !p.ends_with(format!("closed-{id}.json"))).skip(CLOSED_KEEP - 1);
    for (_, p) in extra {
        let _ = std::fs::remove_file(p);
    }
    drop_orphan_diagnoses(dir);
}

/// Removes the diagnoses whose report is gone.
fn drop_orphan_diagnoses(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for path in rd.flatten().map(|e| e.path()) {
        let Some(id) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix("diagnosis-"))
            .and_then(|n| n.strip_suffix(".json"))
        else {
            continue;
        };
        if report_path(dir, id).is_none() {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Whether report `id` is still there, waiting or closed (what a diagnosis chat may be started for).
pub(crate) fn report_exists(id: &str) -> bool {
    valid_id(id) && crash_dir().is_ok_and(|dir| report_path(dir, id).is_some())
}

/// The `attach_crash_diagnosis` tool of the diagnosis chat of report `id`: stores the checked diagnosis next to
/// the report (a second call replaces the first) and tells the window (`crash-diagnosis`).
pub(crate) fn attach_diagnosis(app: &tauri::AppHandle, id: &str, agent: &str, args: &serde_json::Value) -> Result<String, String> {
    if !report_exists(id) {
        return Err("this crash report no longer exists".to_string());
    }
    let dir = crash_dir()?;
    let diagnosis = parse_diagnosis(args, agent, &ScrubCtx::from_env(), now_ms())?;
    write_json(&diagnosis_path(dir, id), &diagnosis).map_err(|e| e.to_string())?;
    let _ = app.emit("crash-diagnosis", serde_json::json!({ "reportId": id }));
    Ok("The diagnosis was attached to the crash report. Now give the user a 2-3 sentence summary.".to_string())
}

// ---------------------------------------------------------------- issue URL

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Text with usernames, paths, keys and the like masked (same rules as crash reports).
pub(crate) fn scrub_text(text: &str) -> String {
    scrub(text, &ScrubCtx::from_env())
}

fn build_issue_url(title: &str, body: &str) -> String {
    build_issue_url_with_label(title, body, "crash")
}

pub(crate) fn build_issue_url_with_label(title: &str, body: &str, label: &str) -> String {
    let url = |b: &str| {
        format!("{ISSUE_URL}?title={}&body={}&labels={}", percent_encode(title), percent_encode(b), percent_encode(label))
    };
    let full = url(body);
    if full.len() <= MAX_URL_LEN {
        return full;
    }
    let mut body = body.to_string();
    // Drop the logs first, the bulkiest and least essential parts: remote log, then memory log.
    for section in ["### Recent log", "### Memory log"] {
        if let Some(i) = body.find(section) {
            let end = body[i + 3..].find("\n### ").map_or(body.len(), |j| i + 3 + j + 1);
            body.replace_range(i..end, "");
        }
        let candidate = url(&body);
        if candidate.len() <= MAX_URL_LEN {
            return candidate;
        }
    }
    const NOTE: &str = "\n\n_(truncated)_";
    let budget = MAX_URL_LEN.saturating_sub(url(NOTE).len());
    let mut kept = String::new();
    let mut used = url("").len();
    for c in body.chars() {
        let cost = percent_encode(c.encode_utf8(&mut [0; 4])).len();
        if used + cost > budget {
            break;
        }
        used += cost;
        kept.push(c);
    }
    kept.push_str(NOTE);
    url(&kept)
}

// ---------------------------------------------------------------- commands

fn crash_dir() -> Result<&'static PathBuf, String> {
    CRASH_DIR.get().ok_or_else(|| "crash directory not initialised".to_string())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f' | '-'))
}

/// Newest unshown report plus how many more are waiting. Does not delete: the
/// frontend dismisses explicitly once the user has acted.
#[tauri::command]
pub async fn crash_pending() -> Result<Option<PendingCrash>, String> {
    crate::blocking(|| {
        let dir = crash_dir()?;
        let mut reports: Vec<CrashReport> =
            pending_files(dir).iter().filter_map(|p| read_json::<CrashReport>(p)).collect();
        reports.sort_by_key(|r| r.crashed_at.unwrap_or(r.started_at));
        let other_count = reports.len().saturating_sub(1);
        Ok(reports.pop().map(|report| with_diagnosis(dir, report, other_count)))
    })
    .await
}

/// The report `id` even if already closed, for its diagnosis chat; without an id
/// (a restored chat no longer knows it) the newest one an agent diagnosed.
#[tauri::command]
pub async fn crash_report(id: Option<String>) -> Result<Option<PendingCrash>, String> {
    crate::blocking(move || {
        let dir = crash_dir()?;
        let report = match id {
            Some(id) if !valid_id(&id) => return Err("invalid crash id".to_string()),
            Some(id) => report_path(dir, &id).and_then(|p| read_json::<CrashReport>(&p)),
            None => pending_files(dir)
                .iter()
                .chain(&closed_files(dir))
                .filter_map(|p| read_json::<CrashReport>(p))
                .filter(|r| diagnosis_path(dir, &r.id).is_file())
                .max_by_key(|r| r.crashed_at.unwrap_or(r.started_at)),
        };
        Ok(report.map(|report| with_diagnosis(dir, report, 0)))
    })
    .await
}

fn with_diagnosis(dir: &Path, mut report: CrashReport, other_count: usize) -> PendingCrash {
    let diagnosis = read_json::<Diagnosis>(&diagnosis_path(dir, &report.id));
    if let Some(d) = &diagnosis {
        report.body = insert_diagnosis(&report.body, d);
    }
    let memory_log = dir.parent().map(|p| p.join("memory.log")).filter(|p| p.is_file());
    PendingCrash {
        report,
        other_count,
        diagnosis,
        dir: dir.to_string_lossy().into_owned(),
        memory_log: memory_log.map(|p| p.to_string_lossy().into_owned()),
    }
}

#[tauri::command]
pub async fn crash_dismiss(id: String, mute: bool) -> Result<(), String> {
    crate::blocking(move || {
        if !valid_id(&id) {
            return Err("invalid crash id".to_string());
        }
        let dir = crash_dir()?;
        let path = dir.join(format!("pending-{id}.json"));
        if mute {
            if let Some(report) = read_json::<CrashReport>(&path) {
                let mut muted = read_muted(dir);
                if !muted.contains(&report.signature) {
                    muted.push(report.signature);
                    write_json(&dir.join("muted.json"), &muted).map_err(|e| e.to_string())?;
                }
            }
        }
        close_report(dir, &id);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn crash_dismiss_all() -> Result<(), String> {
    crate::blocking(|| {
        let dir = crash_dir()?;
        for p in pending_files(dir) {
            let _ = std::fs::remove_file(p);
        }
        drop_orphan_diagnoses(dir);
        Ok(())
    })
    .await
}

/// Prefilled "new issue" page for a report. Pure string work, so a plain sync
/// command is fine.
#[tauri::command]
pub fn crash_issue_url(title: String, body: String) -> String {
    build_issue_url(&title, &body)
}

/// Debug-only way to produce a crash on purpose. Debug builds unwind on panic,
/// so rather than panicking this writes what the hook would have written and
/// aborts, leaving the session marker behind just as a real release crash does.
#[cfg(debug_assertions)]
#[tauri::command]
pub fn crash_simulate(webview: tauri::Webview, kind: String) -> Result<(), String> {
    // Only the page dies: the app is expected to record it and reload.
    if kind == "renderer" {
        return crate::webview_health::kill_renderer(&webview);
    }
    if kind == "panic" {
        write_panic_file("simulated crash", "src/crash.rs:0:0", "main", true);
    }
    std::process::abort();
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_reports_can_be_found_again_and_are_capped() {
        let dir = std::env::temp_dir().join(format!("fc-closed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..CLOSED_KEEP + 2 {
            let id = format!("a{i}");
            std::fs::write(dir.join(format!("pending-{id}.json")), "{}").unwrap();
            std::fs::write(diagnosis_path(&dir, &id), "{}").unwrap();
            close_report(&dir, &id);
            assert!(report_path(&dir, &id).is_some(), "the one just closed stays");
            assert!(diagnosis_path(&dir, &id).is_file());
        }
        assert!(pending_files(&dir).is_empty());
        assert_eq!(closed_files(&dir).len(), CLOSED_KEEP);
        assert_eq!(report_files(&dir, "diagnosis-").len(), CLOSED_KEEP, "a pruned report takes its diagnosis along");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Reads this machine's real Event Log; run by hand with
    /// `cargo test crash::tests::live_event_log -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_event_log() {
        for e in query_app_error_events() {
            println!("{e:?}");
        }
    }

    const SAMPLE: &str = r#"<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='Application Error'/><EventID Qualifiers='0'>1000</EventID><TimeCreated SystemTime='2026-11-17T10:20:30.1234567Z'/></System><EventData><Data>flowcode.exe</Data><Data>0.36.0.0</Data><Data>6740b1c2</Data><Data>flowcode.exe</Data><Data>0.36.0.0</Data><Data>6740b1c2</Data><Data>c000001d</Data><Data>00000000012a4f10</Data><Data>0x30b8</Data><Data>01dbf3c2a1b2c3d4</Data><Data>C:\Users\a &amp; b\AppData\Local\Flowcode\flowcode.exe</Data><Data/></EventData></Event>
<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event"><System><TimeCreated SystemTime="2026-11-16T01:02:03Z"/></System><EventData><Data Name="AppName">other.exe</Data><Data Name="AppVersion">1</Data><Data/><Data Name="ModuleName">ntdll.dll</Data><Data>10.0</Data><Data/><Data>c0000005</Data><Data>1234</Data><Data>0x10</Data></EventData></Event>"#;

    #[test]
    fn parses_events() {
        let ev = parse_app_error_events(SAMPLE);
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0].app_name, "flowcode.exe");
        assert_eq!(ev[0].exception_code, "c000001d");
        assert_eq!(ev[0].fault_offset, "00000000012a4f10");
        assert_eq!(ev[0].process_id, Some(0x30b8));
        assert_eq!(ev[0].time_ms, Some(1_794_910_830_123));
        assert_eq!(ev[1].app_name, "other.exe");
        assert_eq!(ev[1].module_name, "ntdll.dll");
        assert_eq!(ev[1].process_id, Some(16));
        assert_eq!(decode_xml("a &amp; b &lt;&gt;&quot;&apos;"), "a & b <>\"'");
    }

    #[test]
    fn time_formatting_roundtrip() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:01Z"), Some(1000));
        assert_eq!(format_utc(1_794_910_830_123), "2026-11-17 10:20:30 UTC");
        assert_eq!(format_uptime(3_725_000), "1h 2m 5s");
    }

    #[test]
    fn code_names() {
        assert_eq!(normalize_code("C000001D"), "0xc000001d");
        assert_eq!(exception_name("0xc000001d"), "Illegal instruction (CPU feature not supported)");
        assert_eq!(exception_name("0x12345678"), "Unknown exception");
    }

    #[test]
    fn handler_buffer_formats_numbers() {
        let mut b = Buf::new();
        b.push_u(0);
        b.push(b"|");
        b.push_u(u64::MAX);
        b.push(b"|");
        b.push_i(-6);
        b.push(b"|");
        b.push_hex(0);
        b.push(b"|");
        b.push_hex(0x7f12_3456_abcd);
        assert_eq!(std::str::from_utf8(b.bytes()).unwrap(), "0|18446744073709551615|-6|0x0|0x7f123456abcd");
        let mut full = Buf::new();
        for _ in 0..40 {
            full.push_u(u64::MAX);
        }
        assert_eq!(full.bytes().len(), 256);
    }

    fn sig_file() -> SignalFile {
        SignalFile { signal: 11, code: 1, addr: "0x0".into(), thread: "main".into(), at: 1_794_910_830_000 }
    }

    fn marker() -> Marker {
        Marker { pid: 42, started_at: 1_794_910_000_000, version: "0.41.1".into(), desktop: None }
    }

    #[test]
    fn signal_file_roundtrip_and_report() {
        // Exactly what the handler writes.
        let raw = r#"{"signal":11,"code":1,"addr":"0x0","thread":"main","at":1794910830000}"#;
        assert_eq!(serde_json::from_str::<SignalFile>(raw).unwrap(), sig_file());
        assert!(serde_json::from_str::<SignalFile>(r#"{"signal":6,"code":-6,"addr":"0x0","thread":"other"}"#).is_ok());

        let r = build_report(&marker(), None, None, Some(sig_file()), None, None, None, Path::new("/nonexistent"), Path::new("/nonexistent"));
        assert_eq!(r.kind, "native");
        assert_eq!(r.signature, "sigsegv");
        assert_eq!(r.title, "Crash: SIGSEGV in flowcode (v0.41.1)");
        assert_eq!(r.crashed_at, Some(1_794_910_830_000));
        assert!(r.body.contains("### Native crash\n- Signal: `SIGSEGV` (Segmentation fault"));
        assert!(r.body.contains("- Code: 1\n- Fault address: `0x0`\n- Thread: main\n"));
        assert!(!r.body.contains("### Error"));

        // The module comes from the coredump and joins the signature; the address never does.
        let core = CoreInfo { module: "libwebkit2gtk-4.1.so.0".into(), ..Default::default() };
        let mut s2 = sig_file();
        s2.addr = "0x7ffd1234".into();
        let a = build_report(&marker(), None, None, Some(sig_file()), Some(core.clone()), None, None, Path::new("/nonexistent"), Path::new("/nonexistent"));
        let b = build_report(&marker(), None, None, Some(s2), Some(core), None, None, Path::new("/nonexistent"), Path::new("/nonexistent"));
        assert_eq!(a.signature, "sigsegv in libwebkit2gtk-4.1.so.0");
        assert_eq!(a.signature, b.signature);
        assert_eq!(a.title, "Crash: SIGSEGV in libwebkit2gtk-4.1.so.0 (v0.41.1)");
        assert!(a.body.contains("- Module: libwebkit2gtk-4.1.so.0\n"));

        // A panic outranks the SIGABRT its abort raised.
        let p = PanicFile { message: "m".into(), location: "src/a.rs:1:1".into(), thread: "t".into(), at: 5 };
        let mut abrt = sig_file();
        abrt.signal = 6;
        let r = build_report(&marker(), Some(p), None, Some(abrt), None, None, None, Path::new("/nonexistent"), Path::new("/nonexistent"));
        assert_eq!(r.kind, "panic");
    }

    #[test]
    fn webview_reports_have_their_own_kind() {
        let none = Path::new("/nonexistent");
        let r = build_webview_report(&marker(), "RENDER_PROCESS_EXITED (crashed)", Some(-1073741819), None, false, none, none);
        assert_eq!(r.kind, "webview");
        assert_eq!(r.signature, "webview RENDER_PROCESS_EXITED (crashed)");
        assert_eq!(r.native.as_ref().unwrap().offset, "0xc0000005");
        assert!(r.body.contains("- Exit code: `0xc0000005`"));
        assert!(r.body.contains("- Unsaved editor changes lost: no"));

        let r = build_webview_report(&marker(), "UI_RENDER_ERROR", None, Some("TypeError: x\n at Foo"), true, none, none);
        assert_eq!(r.signature, "webview UI_RENDER_ERROR: TypeError: x");
        assert!(r.unsaved_editors);
        assert!(r.body.contains("TypeError: x\n at Foo"));
    }

    #[test]
    fn session_memory_lines_keeps_only_that_session() {
        let p = std::env::temp_dir().join(format!("fc-memlog-{}.log", std::process::id()));
        std::fs::write(
            &p,
            "t0 watch started, Flowcode 1.0 pid 11\nt1 job A\nt2 watch started, Flowcode 1.0 pid 22\nt3 job B\nt4 job C\nt5 watch started, Flowcode 1.0 pid 33\nt6 job D\n",
        )
        .unwrap();
        assert_eq!(session_memory_lines(&p, 22, 10), Some("t3 job B\nt4 job C".to_string()));
        assert_eq!(session_memory_lines(&p, 22, 1), Some("t4 job C".to_string()));
        assert_eq!(session_memory_lines(&p, 2, 10), None);
        assert_eq!(session_memory_lines(&p, 33, 10), Some("t6 job D".to_string()));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn fail_fast_without_panic_suggests_oom() {
        let ev = AppErrorEvent {
            exception_code: "c0000409".into(),
            module_name: "flowcode.exe".into(),
            fault_offset: "0000000000ecc594".into(),
            process_id: Some(marker().pid),
            ..Default::default()
        };
        let r = build_report(&marker(), None, Some(ev), None, None, None, None, Path::new("/nonexistent"), Path::new("/nonexistent"));
        assert!(r.body.contains("Likely cause"));
    }

    #[test]
    fn fatal_exit_lines_find_library_exits() {
        let wl = "(flowcode:42): Gdk-Message: 10:00:00.000: Error 71 (Protocol error) dispatching to Wayland display.";
        let (m, l) = fatal_exit_lines(&format!("noise\n{wl}\nmore")).unwrap();
        assert_eq!((m.as_str(), l.as_str()), ("gtk", wl));
        assert_eq!(fatal_exit_lines("x\n(a): GLib-ERROR **: out of memory").unwrap().0, "glib");
        assert_eq!(fatal_exit_lines("Lost connection to Wayland compositor.").unwrap().0, "gtk");
        assert!(fatal_exit_lines("Gdk-CRITICAL **: gdk_window_get_state: assertion failed").is_none());
        assert!(fatal_exit_lines("just a normal line\nanother").is_none());
        let many: String = (0..9).map(|i| format!("Fatal IO error {i}\n")).collect();
        assert_eq!(fatal_exit_lines(&many).unwrap().1.lines().count(), 5);
    }

    #[test]
    fn exit_only_evidence_makes_a_native_report() {
        let exit = ExitInfo { module: "gtk".into(), lines: "Error 71 (Protocol error) dispatching to Wayland display.".into(), at: Some(1_794_910_830_000) };
        let r = build_report(&marker(), None, None, None, None, Some(exit), Some("a\nb".into()), Path::new("/nonexistent"), Path::new("/nonexistent"));
        assert_eq!(r.kind, "native");
        assert_eq!(r.native.as_ref().unwrap().exception_code, "EXIT");
        assert_eq!(r.signature, "exit in gtk");
        assert_eq!(r.title, "Crash: EXIT in gtk (v0.41.1)");
        assert_eq!(r.crashed_at, Some(1_794_910_830_000));
        assert!(r.body.contains("- Signal: none (process exited)"));
        assert!(r.body.contains("dispatching to Wayland display"));
        assert!(r.body.contains("### Last stderr lines\n```\na\nb\n```"));
        assert!(r.body.find("### Last stderr lines").unwrap() < r.body.find("### Signature").unwrap());
        // A signal outranks the exit evidence.
        let exit = ExitInfo { module: "gtk".into(), lines: String::new(), at: None };
        let r = build_report(&marker(), None, None, Some(sig_file()), None, Some(exit), None, Path::new("/nonexistent"), Path::new("/nonexistent"));
        assert_eq!(r.signature, "sigsegv");
        assert!(!r.body.contains("Last stderr lines"));
    }

    #[test]
    fn signal_names() {
        assert_eq!(signal_name(5), "SIGTRAP");
        assert_eq!(signal_name(11), "SIGSEGV");
        assert_eq!(signal_name(6), "SIGABRT");
        assert_eq!(signal_name(99), "signal 99");
    }

    #[test]
    fn parses_coredumpctl_json() {
        let json = r#"[{"time":1794910830123456,"pid":42,"uid":1000,"gid":1000,"sig":11,"corefile":"present","exe":"/usr/bin/flowcode","size":123},
            {"time":1794910900000000,"pid":43,"sig":6,"exe":"/usr/bin/other"}]"#;
        let v = parse_coredump_json(json);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].pid, Some(42));
        assert_eq!(v[0].time_ms, Some(1_794_910_830_123));
        assert_eq!(v[0].signal, "SIGSEGV");
        assert_eq!(v[0].exe, "/usr/bin/flowcode");
        assert_eq!(v[1].signal, "SIGABRT");
        assert!(parse_coredump_json("No coredumps found.").is_empty());
    }

    const INFO: &str = "           PID: 41 (flowcode)\n        Signal: 6 (ABRT)\n    Executable: /usr/bin/flowcode\n\n           PID: 42 (flowcode)\n           UID: 1000 (massi)\n        Signal: 11 (SEGV)\n     Timestamp: Fri 2026-11-27 10:00:30 CET (5min ago)\n  Command Line: /usr/bin/flowcode\n    Executable: /usr/bin/flowcode\n       Message: Process 42 (flowcode) of user 1000 dumped core.\n\n                Module libwebkit2gtk-4.1.so.0 with build-id abc\n                Stack trace of thread 42:\n                #0  0x00007f1 n/a (libwebkit2gtk-4.1.so.0 + 0x5a1b2c)\n                #1  0x00007f2 g_closure_invoke (libgobject-2.0.so.0 + 0x1)\n";

    #[test]
    fn parses_coredumpctl_info() {
        let c = parse_coredump_info(INFO).unwrap();
        assert_eq!(c.pid, Some(42));
        assert_eq!(c.signal, "SIGSEGV");
        assert_eq!(c.exe, "/usr/bin/flowcode");
        assert_eq!(c.module, "libwebkit2gtk-4.1.so.0");
        assert_eq!(frame_module("#0  0x1 foo (/usr/bin/flowcode + 0x20)").as_deref(), Some("flowcode"));
        assert_eq!(frame_module("#0 0x1 n/a (n/a + n/a)"), None);
        assert!(parse_coredump_info("No coredumps found.").is_none());
    }

    fn ctx() -> ScrubCtx {
        ScrubCtx {
            home: Some(r"C:\Users\massi".to_string()),
            user: Some("massi".to_string()),
            host: Some("DESKTOP-ABC".to_string()),
        }
    }

    #[test]
    fn scrubs_personal_data() {
        let c = ctx();
        // Windows paths match case-insensitively only on Windows (the home here is a Windows one).
        #[cfg(windows)]
        assert_eq!(scrub(r"open c:\users\MASSI\x.rs and C:/Users/massi/y.rs", &c), "open ~\\x.rs and ~/y.rs");
        assert_eq!(scrub("user massi on desktop-abc", &c), "user <user> on <host>");
        assert_eq!(scrub("massive massimo", &c), "massive massimo");
        assert_eq!(scrub("mail me at a.b@example.com now", &c), "mail me at <email> now");
        let hash = "0123456789abcdef0123456789abcdef0123";
        assert_eq!(scrub(&format!("key: {hash} ok"), &c), "key: <redacted> ok");
        assert_eq!(scrub("short abc123 and a_very_long_identifier_without_digits_in_it", &c),
            "short abc123 and a_very_long_identifier_without_digits_in_it");
        assert_eq!(scrub("line1\n  line2", &c), "line1\n  line2");
    }

    #[test]
    fn scrubs_ip_addresses() {
        let c = ctx();
        assert_eq!(scrub("peer 192.168.1.20:8080 down", &c), "peer <ip> down");
        assert_eq!(scrub("connect(10.0.0.5).", &c), "connect(<ip>).");
        assert_eq!(scrub("addr:1.2.3.4, x", &c), "addr:<ip>, x");
        assert_eq!(scrub("v6 2001:db8::ff00:42:8329 and ::1 and [fe80::1]:443", &c), "v6 <ip> and <ip> and [<ip>]:443");
        assert_eq!(scrub("http://203.0.113.9:80/x", &c), "http://<ip>/x");
        // Versions and source locations survive.
        assert_eq!(scrub("flowcode.exe 0.36.0.0 at src/a.rs:12:5 v10.0.26300.1", &c), "flowcode.exe 0.36.0.0 at src/a.rs:12:5 v10.0.26300.1");
    }


    fn sample_args() -> serde_json::Value {
        serde_json::json!({
            "verdict": "machine",
            "confidence": 1.7,
            "title": "Driver video NVIDIA",
            "summary": "Crash in nvoglv64.dll for massi on DESKTOP-ABC",
            "evidence": ["a", "  ", "b"],
            "local_fix": ["Aggiorna il driver"],
            "repro_steps": [],
            "existing_issue": 214,
        })
    }

    #[test]
    fn diagnosis_is_validated_clamped_and_scrubbed() {
        let c = ctx();
        let d = parse_diagnosis(&sample_args(), "claude", &c, 5).unwrap();
        assert_eq!(d.confidence, 1.0);
        assert_eq!(d.summary, "Crash in nvoglv64.dll for <user> on <host>");
        assert_eq!(d.evidence, ["a", "b"]);
        assert_eq!((d.existing_issue, d.agent.as_str(), d.at), (Some(214), "claude", 5));

        let mut bad = sample_args();
        bad["verdict"] = "duplicate".into();
        assert!(parse_diagnosis(&bad, "claude", &c, 0).is_err());
        let mut bad = sample_args();
        bad["confidence"] = "high".into();
        assert!(parse_diagnosis(&bad, "claude", &c, 0).is_err());
        let mut bad = sample_args();
        bad["summary"] = "  ".into();
        assert!(parse_diagnosis(&bad, "claude", &c, 0).is_err());

        let mut long = sample_args();
        long["title"] = "t".repeat(200).into();
        long["summary"] = "s".repeat(5000).into();
        long["evidence"] = serde_json::Value::Array((0..30).map(|_| "e".repeat(900).into()).collect());
        long["existing_issue"] = 0.into();
        let d = parse_diagnosis(&long, "codex", &c, 0).unwrap();
        assert_eq!((d.title.len(), d.summary.len(), d.evidence.len()), (DIAGNOSIS_TITLE_MAX, DIAGNOSIS_SUMMARY_MAX, EVIDENCE_MAX));
        assert!(d.evidence.iter().all(|e| e.len() == DIAGNOSIS_ITEM_MAX));
        assert_eq!(d.existing_issue, None);
    }

    #[test]
    fn diagnosis_section_goes_before_the_signature() {
        let d = parse_diagnosis(&sample_args(), "claude", &ctx(), 0).unwrap();
        let section = diagnosis_section(&d);
        assert!(section.starts_with("### Agent diagnosis\n- Verdict: already reported (#214)\n- Confidence: 100%\n- Agent: claude"));
        assert!(section.contains("Evidence:\n- a\n- b\n"));
        assert!(section.contains("Possible local fix:\n- Aggiorna il driver\n"));
        assert!(!section.contains("Steps to reproduce"));
        let body = "### What happened\nx\n\n### Signature\n`s`\n\n<!-- flowcode-crash-signature: s -->";
        let merged = insert_diagnosis(body, &d);
        assert!(merged.find("### Agent diagnosis").unwrap() < merged.find("### Signature").unwrap());
        assert!(merged.starts_with("### What happened\nx\n"));
        assert!(merged.ends_with("<!-- flowcode-crash-signature: s -->"));
        assert!(insert_diagnosis("no signature", &d).ends_with(&section));
    }

    #[test]
    fn encodes_percent() {
        assert_eq!(percent_encode("aZ09-_.~"), "aZ09-_.~");
        assert_eq!(percent_encode("a b&é"), "a%20b%26%C3%A9");
    }

    #[test]
    fn caps_url_length() {
        let short = build_issue_url("T", "body");
        assert_eq!(short, format!("{ISSUE_URL}?title=T&body=body&labels=crash"));

        let log = "x".repeat(9000);
        let body = format!("### What happened\nhi\n\n### Recent log\n```\n{log}\n```\n\n### Signature\n`s`");
        let url = build_issue_url("T", &body);
        assert!(url.len() <= MAX_URL_LEN);
        assert!(!url.contains("Recent%20log"));
        assert!(url.contains("Signature"));

        let huge = "é".repeat(20000);
        let url = build_issue_url("T", &huge);
        assert!(url.len() <= MAX_URL_LEN);
        assert!(url.contains("truncated"));
    }
}
