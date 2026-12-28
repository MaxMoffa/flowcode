//! Memory relief (Windows): near the commit limit Flowcode gives memory back before WebView2 is refused an
//! allocation and takes every window with it. `mem_watch` feeds `observe` with each reading of its poll; the
//! level (with hysteresis) is applied when it rises and every `REPEAT` while it stays up, on a thread of its own:
//!
//! * hidden browser pages (not driven by an agent, not playing audio) get a low memory target and are suspended;
//! * app windows while minimized, and hidden menu popups, only get the low target;
//! * idle chats hibernate sooner.
//!
//! Nothing the user is looking at or running is touched. Off Windows nothing happens.

#[cfg(any(windows, test))]
use std::time::Duration;

#[cfg(any(windows, test))]
const HIGH_PCT: u64 = 90;
/// Below this the pressure is over.
#[cfg(any(windows, test))]
const NORMAL_PCT: u64 = 85;
/// While not `Normal`, relief is applied again this often: pages get hidden and chats go idle meanwhile.
#[cfg(any(windows, test))]
const REPEAT: Duration = Duration::from_secs(30);

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
enum Level {
    #[default]
    Normal,
    High,
    Critical,
}

/// The level after a reading of `pct`: it goes up at once and comes down only well under where it rose.
#[cfg(any(windows, test))]
fn next_level(level: Level, pct: u64) -> Level {
    if pct >= crate::mem_watch::CRITICAL_SYSTEM_PCT {
        return Level::Critical;
    }
    match level {
        Level::Critical if pct >= HIGH_PCT => Level::Critical,
        _ if pct >= HIGH_PCT => Level::High,
        Level::Normal => Level::Normal,
        _ if pct < NORMAL_PCT => Level::Normal,
        _ => Level::High,
    }
}

/// Whether relief is due; `since` is the time since it was last applied, `None` when the level rose since.
#[cfg(any(windows, test))]
fn due(level: Level, since: Option<Duration>) -> bool {
    level != Level::Normal && since.is_none_or(|s| s >= REPEAT)
}

/// A reading of the system commit share. Returns at once.
#[cfg(windows)]
pub(crate) fn observe(app: &tauri::AppHandle, pct: u64) {
    win::observe(app, pct);
}

/// Applies the Critical relief now and returns within a few seconds. For when WebView2 is already dead: only
/// chats are hibernated, since a call into a webview could hang.
pub(crate) fn emergency(app: &tauri::AppHandle) {
    #[cfg(windows)]
    win::emergency(app);
    #[cfg(not(windows))]
    let _ = app;
}

/// A browser page is shown again: it gets its normal memory target back.
pub(crate) fn shown(app: &tauri::AppHandle, label: &str) {
    #[cfg(windows)]
    win::shown(app, label);
    #[cfg(not(windows))]
    let _ = (app, label);
}

/// An agent is about to act on a page: resumes it if it was suspended while hidden.
pub(crate) fn wake(app: &tauri::AppHandle, label: &str) {
    #[cfg(windows)]
    win::wake(app, label);
    #[cfg(not(windows))]
    let _ = (app, label);
}

/// A webview is gone.
pub(crate) fn forget(label: &str) {
    #[cfg(windows)]
    win::forget(label);
    #[cfg(not(windows))]
    let _ = label;
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Mutex, MutexGuard};
    use std::time::Instant;
    use tauri::{AppHandle, Manager};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, ICoreWebView2_3, ICoreWebView2_8, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows::core::Interface;

    /// Idle time after which a chat sleeps under pressure (never later than the setting).
    const HIGH_IDLE_MS: u64 = 5 * 60 * 1000;
    const CRITICAL_IDLE_MS: u64 = 60 * 1000;
    /// How long a pass waits for the webviews, and `emergency` for the chats.
    const WAIT: Duration = Duration::from_secs(5);

    struct State {
        level: Level,
        applied: Option<Instant>,
    }

    static STATE: Mutex<State> = Mutex::new(State { level: Level::Normal, applied: None });
    /// One pass at a time.
    static RUNNING: AtomicBool = AtomicBool::new(false);
    /// Labels of the webviews set to the low memory target.
    static LOW: std::sync::LazyLock<Mutex<HashSet<String>>> = std::sync::LazyLock::new(Default::default);

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Clears `RUNNING` even if a pass panics.
    struct Running;
    impl Drop for Running {
        fn drop(&mut self) {
            RUNNING.store(false, Ordering::Release);
        }
    }

    pub(super) fn observe(app: &AppHandle, pct: u64) {
        let (level, apply) = {
            let mut state = lock(&STATE);
            let level = next_level(state.level, pct);
            if level > state.level {
                state.applied = None;
            }
            state.level = level;
            (level, due(level, state.applied.map(|at| at.elapsed())))
        };
        // Between passes too: a window restored under pressure must not stay on the low target.
        if (!apply && lock(&LOW).is_empty()) || RUNNING.swap(true, Ordering::AcqRel) {
            return;
        }
        if apply {
            lock(&STATE).applied = Some(Instant::now());
        }
        let app = app.clone();
        let spawned = std::thread::Builder::new().name("mem-relief".into()).spawn(move || {
            let _running = Running;
            restore(&app, level);
            if apply {
                relieve(&app, level, pct);
            }
        });
        if spawned.is_err() {
            RUNNING.store(false, Ordering::Release);
        }
    }

    pub(super) fn emergency(app: &AppHandle) {
        let app = app.clone();
        let (tx, rx) = mpsc::channel::<()>();
        // Ending a process can take long: past `WAIT` the thread finishes on its own.
        let spawned = std::thread::Builder::new().name("mem-relief-now".into()).spawn(move || {
            let chats = crate::chat::hibernate_idle(&app, CRITICAL_IDLE_MS);
            if chats > 0 {
                crate::mem_watch::note(&app, &format!("relief now: {}", count(chats, "chat", "hibernated")));
            }
            let _ = tx.send(());
        });
        if spawned.is_ok() {
            let _ = rx.recv_timeout(WAIT);
        }
    }

    fn count(n: usize, what: &str, done: &str) -> String {
        format!("{n} {what}{} {done}", if n == 1 { "" } else { "s" })
    }

    enum Done {
        Lowered,
        Suspended,
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Kind {
        /// A hidden browser page: low target and suspended.
        Page,
        /// A minimized app window: low target.
        Window,
        /// A hidden menu popup: low target. Only its window is hidden, not its controller.
        Popup,
    }

    /// The webviews nobody sees right now.
    fn unseen(app: &AppHandle) -> Vec<(String, Kind)> {
        let mut out: Vec<(String, Kind)> = crate::browser_view::hidden_labels().into_iter().map(|l| (l, Kind::Page)).collect();
        for (label, window) in app.windows() {
            if crate::menu_popup::is_app_window(&label) {
                if window.is_minimized().unwrap_or(false) {
                    out.push((label, Kind::Window));
                }
            } else if label.starts_with("menu-popup-") && !window.is_visible().unwrap_or(true) {
                out.push((label, Kind::Popup));
            }
        }
        out
    }

    /// Gives the normal target back: to all once the pressure is over, else to what is on screen again.
    fn restore(app: &AppHandle, level: Level) {
        let low: Vec<String> = lock(&LOW).iter().cloned().collect();
        if low.is_empty() {
            return;
        }
        let keep: HashSet<String> =
            if level == Level::Normal { HashSet::new() } else { unseen(app).into_iter().map(|(l, _)| l).collect() };
        for label in low.iter().filter(|l| !keep.contains(*l)) {
            shown(app, label);
        }
    }

    fn relieve(app: &AppHandle, level: Level, pct: u64) {
        let (tx, rx) = mpsc::channel::<Done>();
        for (label, kind) in unseen(app) {
            if kind == Kind::Page && crate::browser_control::agent_held(&label) {
                continue;
            }
            lower(app, label, kind, tx.clone());
        }
        drop(tx);
        let (mut lowered, mut suspended) = (0, 0);
        let deadline = Instant::now() + WAIT;
        while let Ok(done) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            match done {
                Done::Lowered => lowered += 1,
                Done::Suspended => suspended += 1,
            }
        }
        let idle = if level == Level::Critical { CRITICAL_IDLE_MS } else { HIGH_IDLE_MS };
        let chats = crate::chat::hibernate_idle(app, idle);
        let mut parts = Vec::new();
        if suspended > 0 {
            parts.push(count(suspended, "page", "suspended"));
        }
        if lowered > 0 {
            parts.push(count(lowered, "webview", "set to low memory"));
        }
        if chats > 0 {
            parts.push(count(chats, "chat", "hibernated"));
        }
        if !parts.is_empty() {
            crate::mem_watch::note(app, &format!("relief {level:?} at {pct}%: {}", parts.join(", ")));
        }
    }

    /// Queues the low target (and, for a page, the suspension) on the main thread.
    fn lower(app: &AppHandle, label: String, kind: Kind, done: mpsc::Sender<Done>) {
        let Some(webview) = app.get_webview(&label) else { return };
        // Recorded before queuing, so a `shown` that comes right after queues its reset behind this.
        let fresh = lock(&LOW).insert(label.clone());
        if !fresh && kind != Kind::Page {
            return;
        }
        let name = label.clone();
        let queued = webview.with_webview(move |pw| unsafe {
            let untouched = || {
                if fresh {
                    lock(&LOW).remove(&name);
                }
            };
            let controller = pw.controller();
            let mut visible = Default::default();
            // Shown (or taken by an agent) since the worker looked.
            let seen = kind != Kind::Popup && (controller.IsVisible(&mut visible).is_err() || visible.as_bool());
            if seen || (kind == Kind::Page && crate::browser_control::agent_held(&name)) {
                return untouched();
            }
            let Ok(core) = controller.CoreWebView2() else { return untouched() };
            let suspendable = core.cast::<ICoreWebView2_3>().ok();
            if let Some(core) = &suspendable {
                let mut asleep = Default::default();
                // Already asleep: a call could wake it.
                if core.IsSuspended(&mut asleep).is_ok() && asleep.as_bool() {
                    return;
                }
            }
            if let Ok(core) = core.cast::<ICoreWebView2_8>() {
                let mut playing = Default::default();
                if core.IsDocumentPlayingAudio(&mut playing).is_ok() && playing.as_bool() {
                    return untouched();
                }
            }
            if fresh {
                match core.cast::<ICoreWebView2_19>() {
                    Ok(core) if core.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW).is_ok() => {
                        let _ = done.send(Done::Lowered);
                    }
                    _ => untouched(),
                }
            }
            if kind == Kind::Page {
                if let Some(core) = suspendable {
                    let handler = TrySuspendCompletedHandler::create(Box::new(move |result, ok| {
                        if result.is_ok() && ok {
                            let _ = done.send(Done::Suspended);
                        }
                        Ok(())
                    }));
                    let _ = core.TrySuspend(&handler);
                }
            }
        });
        if queued.is_err() && fresh {
            lock(&LOW).remove(&label);
        }
    }

    pub(super) fn shown(app: &AppHandle, label: &str) {
        if !lock(&LOW).remove(label) {
            return;
        }
        let Some(webview) = app.get_webview(label) else { return };
        let _ = webview.with_webview(|pw| unsafe {
            if let Ok(core) = pw.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_19>()) {
                let _ = core.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
        });
    }

    pub(super) fn wake(app: &AppHandle, label: &str) {
        if let Some(webview) = app.get_webview(label) {
            let _ = webview.with_webview(|pw| unsafe {
                if let Ok(core) = pw.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_3>()) {
                    let _ = core.Resume();
                }
            });
        }
        shown(app, label);
    }

    pub(super) fn forget(label: &str) {
        lock(&LOW).remove(label);
    }
}

#[cfg(test)]
mod tests {
    use super::{due, next_level, Level, REPEAT};

    #[test]
    fn levels_rise_at_once_and_fall_with_hysteresis() {
        use Level::{Critical, High, Normal};
        assert_eq!(next_level(Normal, 89), Normal);
        assert_eq!(next_level(Normal, 90), High);
        assert_eq!(next_level(Normal, 95), Critical);
        assert_eq!(next_level(High, 95), Critical);
        assert_eq!(next_level(High, 85), High);
        assert_eq!(next_level(High, 84), Normal);
        assert_eq!(next_level(Critical, 90), Critical);
        assert_eq!(next_level(Critical, 89), High);
        assert_eq!(next_level(Critical, 84), Normal);
    }

    #[test]
    fn applied_on_a_rise_and_then_now_and_again() {
        assert!(!due(Level::Normal, None));
        assert!(due(Level::High, None));
        assert!(!due(Level::High, Some(REPEAT / 2)));
        assert!(due(Level::Critical, Some(REPEAT)));
    }
}
