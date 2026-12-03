//! Live folder watching for the file explorer: each window watches the one
//! folder its explorer is showing, and is told (`fs-changed`) when entries
//! are created, removed or renamed in it, so the listing follows the disk
//! without the user hitting refresh.

use fs_watch::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, Window};

/// How a window's folder is being followed. Dropping it stops the watching.
enum Watch {
    /// The OS's own change notifications.
    Native(#[allow(dead_code)] RecommendedWatcher),
    /// A thread reading the folder's modified time (see `poll`); the flag
    /// tells it to stop.
    Poll(Arc<AtomicBool>),
}

impl Drop for Watch {
    fn drop(&mut self) {
        if let Watch::Poll(stop) = self {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

/// One watch per window label.
#[derive(Default)]
pub struct DirWatchers(Mutex<HashMap<String, Watch>>);

impl DirWatchers {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Watch>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A closed window's watcher goes with it.
    pub fn forget(&self, label: &str) {
        self.lock().remove(label);
    }

    fn adopt(&self, label: String, watcher: Watch, owner_live: impl FnOnce() -> bool) -> Result<(), String> {
        self.lock().insert(label.clone(), watcher);
        // Destroyed may have run while the watcher was starting, before it had anything to remove.
        if !owner_live() {
            self.forget(&label);
            return Err("window_closed".into());
        }
        Ok(())
    }
}

/// Only changes that alter the *listing* matter - content writes and
/// access/metadata events would just make the explorer reload for nothing.
fn changes_listing(kind: &EventKind) -> bool {
    use fs_watch::event::ModifyKind;
    matches!(kind, EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)))
}

/// A WSL distro's files (`\\wsl$\Ubuntu\...`, `\\wsl.localhost\...`) are served
/// to Windows over a 9P share, which doesn't deliver change notifications
/// for what happens on the Linux side. The folder's modified time does move
/// on every create/delete/rename in it though, and reading it is a single
/// cheap call - so it is checked every few seconds instead.
fn is_network_path(path: &str) -> bool {
    path.starts_with("\\\\") || path.starts_with("//")
}

fn poll(app: AppHandle, label: String, path: String) -> Result<Watch, String> {
    let modified = |p: &str| std::fs::metadata(p).and_then(|m| m.modified());
    let last = modified(&path).map_err(|e| e.to_string())?;
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    std::thread::spawn(move || {
        // The metadata call can block for long on a stalled 9P share (WSL stopped): it
        // runs on its own thread, and a tick is skipped while the previous one is
        // still out, so a stall can't stack up threads.
        let in_flight = Arc::new(AtomicBool::new(false));
        let last = Arc::new(std::sync::Mutex::new(last));
        while !flag.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_secs(5));
            if in_flight.swap(true, Ordering::AcqRel) {
                continue;
            }
            let (busy, shared, app, label, path, stop) =
                (in_flight.clone(), last.clone(), app.clone(), label.clone(), path.clone(), flag.clone());
            let spawned = std::thread::Builder::new().name("watch-poll".into()).spawn(move || {
                if let Ok(now) = std::fs::metadata(&path).and_then(|m| m.modified()) {
                    let mut last = shared.lock().unwrap_or_else(|e| e.into_inner());
                    if *last != now && !stop.load(Ordering::Relaxed) {
                        *last = now;
                        let _ = app.emit_to(label.as_str(), "fs-changed", path.as_str());
                    }
                }
                busy.store(false, Ordering::Release);
            });
            if spawned.is_err() {
                in_flight.store(false, Ordering::Release);
            }
        }
    });
    Ok(Watch::Poll(stop))
}

/// How long a burst of raw change events is gathered into one `fs-changed`.
const DEBOUNCE: Duration = Duration::from_millis(100);

fn start(app: AppHandle, label: String, path: &str) -> Result<Watch, String> {
    if is_network_path(path) {
        return poll(app, label, path.to_string());
    }
    let watched = path.to_string();
    // A burst (npm install, git checkout) raises thousands of raw events:
    // the first arms a short timer and the rest ride on it, so the window
    // hears of the burst once per DEBOUNCE.
    let pending = Arc::new(AtomicBool::new(false));
    let mut watcher = fs_watch::recommended_watcher(move |res: fs_watch::Result<fs_watch::Event>| {
        if let Ok(event) = res {
            if changes_listing(&event.kind) && !pending.swap(true, Ordering::AcqRel) {
                let (app, label, watched, pending) = (app.clone(), label.clone(), watched.clone(), pending.clone());
                std::thread::spawn(move || {
                    std::thread::sleep(DEBOUNCE);
                    pending.store(false, Ordering::Release);
                    let _ = app.emit_to(label.as_str(), "fs-changed", watched.as_str());
                });
            }
        }
    })
    .map_err(|e| e.to_string())?;
    watcher.watch(Path::new(path), RecursiveMode::NonRecursive).map_err(|e| e.to_string())?;
    Ok(Watch::Native(watcher))
}

/// Starts watching `path` for this window, replacing whatever it watched
/// before. Errors when the folder can't be watched (a network/WSL share, a
/// path that's gone) - the explorer then falls back to polling.
// Runs in `crate::blocking` (not on the event-loop thread nor a tokio worker):
// a UNC / WSL path makes the metadata check inside `start` a slow network round-trip.
#[tauri::command]
pub async fn watch_dir(app: AppHandle, window: Window, path: String) -> Result<(), String> {
    crate::blocking(move || {
        let state = app.state::<DirWatchers>();
        watch_dir_blocking(&app, &window, &state, path)
    })
    .await
}

fn watch_dir_blocking(app: &AppHandle, window: &Window, state: &DirWatchers, path: String) -> Result<(), String> {
    let label = window.label().to_string();
    state.forget(&label);
    let watcher = start(app.clone(), label.clone(), &path)?;
    state.adopt(label.clone(), watcher, || app.get_window(&label).is_some())
}

#[tauri::command]
pub fn unwatch_dir(window: Window, state: State<'_, DirWatchers>) {
    state.forget(window.label());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_destroyed_before_insert_does_not_leave_a_watcher() {
        let state = DirWatchers::default();
        state.forget("main");
        let stopped = Arc::new(AtomicBool::new(false));
        assert_eq!(state.adopt("main".into(), Watch::Poll(stopped.clone()), || false), Err("window_closed".into()));
        assert!(stopped.load(Ordering::Relaxed));
        assert!(state.lock().is_empty());
    }

    #[test]
    fn destruction_after_insert_and_a_live_owner_are_both_handled() {
        let state = DirWatchers::default();
        let stopped = Arc::new(AtomicBool::new(false));
        assert!(state.adopt("main".into(), Watch::Poll(stopped.clone()), || {
            state.forget("main");
            false
        }).is_err());
        assert!(stopped.load(Ordering::Relaxed));
        let live = Arc::new(AtomicBool::new(false));
        assert!(state.adopt("other".into(), Watch::Poll(live.clone()), || true).is_ok());
        assert!(!live.load(Ordering::Relaxed));
        state.forget("other");
        assert!(live.load(Ordering::Relaxed));
    }
}
