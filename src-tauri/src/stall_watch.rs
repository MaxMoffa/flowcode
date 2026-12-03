//! Logs when the main thread or the async runtime stops answering.
//!
//! A hang where the window still streams events but no `invoke` returns can't
//! be told apart from outside (2026-11-30, browser control). Every `PROBE` this
//! thread posts a tick to the main thread (`run_on_main_thread`) and one to the
//! async runtime (`async_runtime::spawn`); a tick older than `STALL` is written
//! to `stall.log` once, and again when it comes back, with how long it took.
//! The app windows also `invoke("diag_ping")` every 10 s: no ping for
//! `IPC_STALL_MS` while both executors tick means the invoke path itself is
//! dead (or every window is hidden and its timers throttled - read it so).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

const PROBE: Duration = Duration::from_secs(2);
const STALL_MS: u64 = 5_000;
/// Hidden windows' timers are throttled to about once a minute.
const IPC_STALL_MS: u64 = 90_000;
const LOG_CAP_BYTES: u64 = 128 * 1024;
/// A main-thread or runtime stall this long gets a minidump (Windows).
#[cfg(windows)]
const HANG_DUMP_AFTER_MS: u64 = 60_000;

/// When a window last pinged (shared with the watcher's probe).
fn ipc_last() -> &'static Arc<AtomicU64> {
    static LAST: OnceLock<Arc<AtomicU64>> = OnceLock::new();
    LAST.get_or_init(|| Arc::new(AtomicU64::new(crate::util::now_ms())))
}

/// The app windows' heartbeat (src/diagPing.ts). Sync on purpose: it needs
/// nothing but the invoke path, not the async runtime.
#[tauri::command]
pub fn diag_ping() {
    ipc_last().store(crate::util::now_ms(), Ordering::Relaxed);
}

pub(crate) fn start(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else { return };
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("stall-watch".into())
        .spawn(move || run(app, dir.join("stall.log")));
}

/// One probed executor: when it last ran a tick, and whether its stall is logged.
struct Probe {
    name: &'static str,
    last: Arc<AtomicU64>,
    stall_ms: u64,
    stalled_since: Option<u64>,
    /// A hang dump was already taken for the current stall.
    #[cfg_attr(not(windows), allow(dead_code))]
    dumped: bool,
}

impl Probe {
    fn new(name: &'static str, now: u64) -> Self {
        Self { name, last: Arc::new(AtomicU64::new(now)), stall_ms: STALL_MS, stalled_since: None, dumped: false }
    }

    /// Compares the last tick with `now`; the line to log on a change of state.
    fn check(&mut self, now: u64) -> Option<String> {
        let last = self.last.load(Ordering::Relaxed);
        let late = now.saturating_sub(last);
        match self.stalled_since {
            None if late > self.stall_ms => {
                self.stalled_since = Some(last);
                Some(format!("{} stalled: no tick for {} s", self.name, late / 1000))
            }
            Some(since) if late <= self.stall_ms => {
                self.stalled_since = None;
                Some(format!("{} back after {} s", self.name, last.saturating_sub(since) / 1000))
            }
            _ => None,
        }
    }
}

fn run(app: tauri::AppHandle, log: std::path::PathBuf) {
    let now = crate::util::now_ms;
    let mut main = Probe::new("main thread", now());
    let mut runtime = Probe::new("async runtime", now());
    let mut ipc = Probe { last: ipc_last().clone(), stall_ms: IPC_STALL_MS, ..Probe::new("invoke from the windows", now()) };
    let mut round = now();
    loop {
        std::thread::sleep(PROBE);
        // This thread itself was frozen (PC asleep): every tick is old, none is a stall.
        let woke = now();
        if woke.saturating_sub(round) > STALL_MS {
            for probe in [&main, &runtime, &ipc] {
                probe.last.store(woke, Ordering::Relaxed);
            }
        }
        round = woke;
        let last = main.last.clone();
        if app.run_on_main_thread(move || last.store(crate::util::now_ms(), Ordering::Relaxed)).is_err() {
            return; // the event loop is gone: the app is quitting
        }
        let last = runtime.last.clone();
        drop(tauri::async_runtime::spawn(async move { last.store(crate::util::now_ms(), Ordering::Relaxed) }));
        // Ticks posted now land by the next round; judge the previous ones.
        let t = now();
        for probe in [&mut main, &mut runtime, &mut ipc] {
            if let Some(mut line) = probe.check(t) {
                // A dead web process freezes the window too: say whether it is still there (Linux).
                if probe.stalled_since.is_some() {
                    line.push_str(&crate::webview_health::web_processes_note());
                }
                write(&log, &format!("{} {line}", crate::remote::connlog::format_utc(t)));
            }
            hang_dump_if_due(probe, t, &log);
        }
    }
}

/// One minidump per stall of the main thread or the async runtime (Windows),
/// once it has lasted `HANG_DUMP_AFTER_MS`; re-armed when the probe comes back.
/// The PC-asleep reset in `run` clears the stall first, so sleep never dumps.
#[cfg(windows)]
fn hang_dump_if_due(probe: &mut Probe, now: u64, log: &std::path::Path) {
    if probe.name == "invoke from the windows" {
        return;
    }
    let Some(since) = probe.stalled_since else {
        probe.dumped = false;
        return;
    };
    if probe.dumped || now.saturating_sub(since) < HANG_DUMP_AFTER_MS {
        return;
    }
    probe.dumped = true;
    let dir = log.parent().unwrap_or(std::path::Path::new(".")).join("diagnostics").join("dumps");
    let line = match crate::hang_dump::write_hang_dump(&dir, probe.name) {
        Ok(path) => format!("{} hang dump: {}", probe.name, path.display()),
        Err(e) => format!("hang dump failed: {e}"),
    };
    write(log, &format!("{} {line}", crate::remote::connlog::format_utc(crate::util::now_ms())));
}

#[cfg(not(windows))]
fn hang_dump_if_due(_probe: &mut Probe, _now: u64, _log: &std::path::Path) {}

/// The watch thread and webview_health's GTK callback both write: one at a
/// time, so two rotations can't race and drop lines.
fn write(log: &std::path::Path, line: &str) {
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    eprintln!("stall: {line}");
    let _guard = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    crate::remote::connlog::append_capped(log, line, LOG_CAP_BYTES);
}

/// A line in stall.log from elsewhere (webview_health.rs), timestamped like the watch's own.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn append(app: &tauri::AppHandle, text: &str) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else { return };
    write(&dir.join("stall.log"), &format!("{} {text}", crate::remote::connlog::format_utc(crate::util::now_ms())));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stall_is_logged_once_and_its_end_once() {
        let mut p = Probe::new("main thread", 0);
        assert_eq!(p.check(4_000), None);
        assert_eq!(p.check(6_000).as_deref(), Some("main thread stalled: no tick for 6 s"));
        assert_eq!(p.check(30_000), None);
        p.last.store(31_000, Ordering::Relaxed);
        assert_eq!(p.check(32_000).as_deref(), Some("main thread back after 31 s"));
        assert_eq!(p.check(33_000), None);
    }
}
