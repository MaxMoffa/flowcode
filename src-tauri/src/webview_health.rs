//! The app windows' own page dying while the backend lives (WebView2 ProcessFailed,
//! WebKitGTK `web-process-terminated`, WKWebView's content process termination),
//! and a React render crash reported by the frontend. The window is left blank
//! or frozen; here a crash report is recorded and the window gets a new page.
//!
//! A bare reload would run the global session restore again (new shells and
//! chats beside the live ones, extra windows reopened twice). So first the
//! window is made ready (`prepare_revival`): its terminals hold their output,
//! its chats go on, both still owned by its label; what only the old page could
//! use is released, and the window is handed its own part of the saved session
//! with the list of what is still running, for the new page to take back.
//! Other windows are left alone.
//!
//! When WebView2's browser process is gone, every webview went with it: once
//! there is memory for them, all app windows are destroyed and built again with
//! the same labels (`revive_all`). While a label is in `REVIVING`, its window
//! going away releases nothing and the app doesn't exit.
//!
//! When that fails, or pages keep dying (`MAX_DEATHS` in `DEATH_WINDOW_MS`), a
//! native box offers a restart.
//! Browser panel children (`fcb-*`) have their own handlers in browser_view.rs.
//! The /proc helpers also let the stall watch say whether the web processes are
//! still there.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use flowcode_shared::i18n::tr;
use tauri::{AppHandle, Emitter, Manager};

const MAX_DEATHS: usize = 3;
const DEATH_WINDOW_MS: u64 = 60_000;

/// The last termination, for the stall watch's note.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
static LAST: Mutex<Option<String>> = Mutex::new(None);

/// Window label -> when its page recently died.
static DEATHS: std::sync::LazyLock<Mutex<HashMap<String, Vec<u64>>>> = std::sync::LazyLock::new(Default::default);
/// Set once the app is on its way out: processes ending then are not crashes.
static EXITING: AtomicBool = AtomicBool::new(false);
/// One restart box at a time (every window reports the same dead browser process).
static ASKING: AtomicBool = AtomicBool::new(false);
/// Windows being built again: what their labels own waits for the new page.
static REVIVING: std::sync::LazyLock<Mutex<HashSet<String>>> = std::sync::LazyLock::new(Default::default);

/// Whether any window is being built again.
pub(crate) fn reviving() -> bool {
    !crate::util::lock(&REVIVING).is_empty()
}

/// Whether window `label` is being built again (`Destroyed` must not release it).
pub(crate) fn is_reviving(label: &str) -> bool {
    crate::util::lock(&REVIVING).contains(label)
}

/// Whether `label` still has, or is about to get again, a window.
pub(crate) fn window_open_or_reviving(app: &AppHandle, label: &str) -> bool {
    // In this order: a label leaves `REVIVING` only once its new window exists.
    is_reviving(label) || app.get_window(label).is_some()
}

pub(crate) fn set_exiting() {
    EXITING.store(true, Ordering::SeqCst);
}

/// Records a death; false once there were too many to keep reloading.
fn should_reload(times: &mut Vec<u64>, now: u64) -> bool {
    times.retain(|&t| now.saturating_sub(t) < DEATH_WINDOW_MS);
    times.push(now);
    times.len() < MAX_DEATHS
}

/// The webviews watched here: the app windows and their menu popups.
#[cfg_attr(not(any(windows, target_os = "linux", target_os = "macos")), allow(dead_code))]
fn watched(label: &str) -> bool {
    crate::menu_popup::is_app_window(label) || label.starts_with("menu-popup-")
}

fn shutting_down(app: &AppHandle) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SHUTTINGDOWN};
        // SAFETY: a plain getter.
        if unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) } != 0 {
            return true;
        }
    }
    EXITING.load(Ordering::SeqCst) || app.state::<crate::session::SessionStore>().is_quitting()
}

fn log(app: &AppHandle, text: &str) {
    crate::stall_watch::append(app, text);
}

/// The page's process of the webview `label` is gone. Returns at once: callers
/// are engine callbacks, which must not be blocked or re-entered.
#[cfg_attr(not(any(windows, target_os = "linux", target_os = "macos")), allow(dead_code))]
fn page_died(app: &AppHandle, label: &str, reason: String, exit_code: Option<i32>) {
    let (app, label) = (app.clone(), label.to_string());
    std::thread::spawn(move || {
        // A window being rebuilt is getting a new page anyway.
        if shutting_down(&app) || is_reviving(&label) {
            return;
        }
        let now = crate::util::now_ms();
        if let Ok(mut last) = LAST.lock() {
            *last = Some(format!("{reason} in {label} at {}", crate::remote::connlog::format_utc(now)));
        }
        let reload = DEATHS.lock().map(|mut d| should_reload(d.entry(label.clone()).or_default(), now)).unwrap_or(false);
        let action = if reload { "reloading" } else { "died too often, not reloading" };
        log(&app, &format!("web process of {label} terminated: {reason}, exit code {exit_code:?}; {action}"));
        // A menu popup is a hidden helper with nothing to lose: no report, no box.
        if !crate::menu_popup::is_app_window(&label) {
            if reload {
                if let Some(wv) = app.get_webview(&label) {
                    let _ = wv.reload();
                }
            }
            return;
        }
        let unsaved = app.state::<crate::session::SessionStore>().has_dirty_editors(Some(&label));
        // Written before the reload: the new page looks for it as it mounts.
        crate::crash::record_webview(&app, &reason, exit_code, None, unsaved);
        let _ = app.emit("crash-recorded", ());
        if reload {
            reload_window(&app, &label);
        } else {
            ask_restart(&app, Some(label));
        }
    });
}

/// How long a revival waits for memory before offering a restart.
#[cfg(windows)]
const MEMORY_WAIT: std::time::Duration = std::time::Duration::from_secs(120);

/// One revival at a time: every webview reports the same dead browser process.
#[cfg(windows)]
static REVIVE_RUNNING: AtomicBool = AtomicBool::new(false);

/// The old windows are gone and new ones are being built: a browser process dying now is a new one.
#[cfg(windows)]
static REBUILDING: AtomicBool = AtomicBool::new(false);
/// That happened: the revival under way has to start over.
#[cfg(windows)]
static DIED_AGAIN: AtomicBool = AtomicBool::new(false);

/// The browser process's deaths are counted under this, apart from any window's.
#[cfg(windows)]
const BROWSER_DEATHS: &str = "browser-process";

/// WebView2's browser process is gone, and every webview with it: the windows are built again.
#[cfg(windows)]
fn browser_died(app: &AppHandle, reason: String, exit_code: Option<i32>) {
    if REBUILDING.load(Ordering::SeqCst) {
        DIED_AGAIN.store(true, Ordering::SeqCst);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // A moment for an exit or a logoff that took the browser first to show itself.
        std::thread::sleep(std::time::Duration::from_millis(500));
        if shutting_down(&app) || ASKING.load(Ordering::SeqCst) || REVIVE_RUNNING.swap(true, Ordering::SeqCst) {
            return;
        }
        loop {
            DIED_AGAIN.store(false, Ordering::SeqCst);
            log(&app, &format!("webview browser process terminated: {reason}, exit code {exit_code:?}"));
            // At once, not after the wait for memory: what the terminals print meanwhile would go to dead pages.
            for label in app.windows().into_keys().filter(|l| crate::menu_popup::is_app_window(l)) {
                app.state::<crate::pty::PtyState>().hold_owned_by(&label);
            }
            let now = crate::util::now_ms();
            let again = DEATHS.lock().map(|mut d| should_reload(d.entry(BROWSER_DEATHS.to_string()).or_default(), now)).unwrap_or(false);
            let unsaved = app.state::<crate::session::SessionStore>().has_dirty_editors(None);
            crate::crash::record_webview(&app, &reason, exit_code, None, unsaved);
            if !again {
                ask_restart(&app, None);
                break;
            }
            revive_all(&app);
            REBUILDING.store(false, Ordering::SeqCst);
            if !DIED_AGAIN.load(Ordering::SeqCst) || shutting_down(&app) || ASKING.load(Ordering::SeqCst) {
                break;
            }
        }
        REVIVE_RUNNING.store(false, Ordering::SeqCst);
    });
}

/// Waits until a new browser process can be given its memory, freeing some
/// meanwhile. `false`: the revival is off.
#[cfg(windows)]
fn wait_for_memory(app: &AppHandle) -> bool {
    if crate::mem_watch::has_room() {
        return true;
    }
    log(app, "waiting for memory to reopen the interface");
    let label = app.windows().into_keys().filter(|l| crate::menu_popup::is_app_window(l)).min().unwrap_or_default();
    let title = tr("Interfaccia interrotta", "Interface stopped").to_string();
    let body = tr(
        "La memoria è quasi esaurita. Gli agenti e i terminali continuano a lavorare: l'interfaccia si riapre appena c'è memoria.",
        "Memory is almost exhausted. Agents and terminals keep working: the interface reopens as soon as there is memory.",
    )
    .to_string();
    crate::notify::show(app.clone(), label, String::new(), title, body);
    let started = std::time::Instant::now();
    let mut polls = 0u32;
    while !crate::mem_watch::has_room() {
        if shutting_down(app) {
            return false;
        }
        if started.elapsed() >= MEMORY_WAIT {
            ask_restart(app, None);
            return false;
        }
        if polls % 10 == 0 {
            crate::mem_relief::emergency(app);
        }
        polls += 1;
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    true
}

/// Destroys every window and builds the app windows again under their labels,
/// so they find their terminals and chats. Not for the main thread.
#[cfg(windows)]
fn revive_all(app: &AppHandle) {
    if !wait_for_memory(app) || shutting_down(app) {
        return;
    }
    // Only those still open: the user may have closed some while we waited.
    let mut labels: Vec<String> = app.windows().into_keys().filter(|l| crate::menu_popup::is_app_window(l)).collect();
    // "main" sorts before "win-...": it comes back first.
    labels.sort();
    let mut windows = Vec::new();
    for label in labels {
        let Some(window) = app.get_window(&label) else { continue };
        let placed = crate::windows::placed_of(&window);
        crate::util::lock(&REVIVING).insert(label.clone());
        prepare_revival(app, &label);
        windows.push((label, placed));
    }
    // None left: the app is exiting.
    if windows.is_empty() {
        return;
    }
    let mut doomed: Vec<tauri::Window> = app.windows().into_values().collect();
    // Popups first.
    doomed.sort_by_key(|w| crate::menu_popup::is_app_window(w.label()));
    let gone: Vec<String> = doomed.iter().map(|w| w.label().to_string()).collect();
    for window in doomed {
        let _ = window.destroy();
    }
    let started = std::time::Instant::now();
    while started.elapsed() < std::time::Duration::from_secs(10) && app.windows().keys().any(|l| gone.contains(l)) {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    REBUILDING.store(true, Ordering::SeqCst);
    for (label, placed) in &windows {
        if shutting_down(app) {
            break;
        }
        if !rebuild(app, label, placed) {
            ask_restart(app, None);
            break;
        }
        // Rebuilt: closing it from here on releases what it owns, as usual.
        crate::util::lock(&REVIVING).remove(label);
    }
    crate::util::lock(&REVIVING).clear();
}

#[cfg(windows)]
fn rebuild(app: &AppHandle, label: &str, placed: &crate::windows::Placed) -> bool {
    for attempt in 1..=3 {
        if attempt > 1 {
            // What a failed build may have left under the label.
            if let Some(window) = app.get_window(label) {
                let _ = window.destroy();
            }
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
        match crate::windows::build_app_window(app, label) {
            Ok(window) => {
                crate::windows::show_at(app, &window, placed);
                log(app, &format!("window {label} built again"));
                return true;
            }
            Err(e) => log(app, &format!("building {label} again failed ({attempt}/3): {e}")),
        }
    }
    false
}

/// Makes window `label` ready for a new page: its terminals hold their output
/// and its chats go on, the rest of what the old page owned is released, and
/// the next page is told to restore its tabs and take back what runs.
fn prepare_revival(app: &AppHandle, label: &str) {
    let snapshot = app.state::<crate::session::SessionStore>().take_for_reload(label);
    let inits = app.state::<crate::windows::WindowInits>();
    let tabs = app.state::<crate::windows::WindowTabs>().terminals_of(label);
    // A page that died before reporting its tabs leaves those of the previous revival.
    let tabs = match inits.pending_tabs(label) {
        Some(pending) if tabs.is_empty() => pending,
        _ => serde_json::json!(tabs),
    };
    app.state::<crate::pty::PtyState>().hold_owned_by(label);
    crate::release_page(app, label);
    if let Some(window) = app.get_window(label) {
        // Linux/macOS: a page stacked under the app webview leaves an input hole behind.
        let _ = tauri::async_runtime::block_on(crate::browser_underlay::browser_view_set_underlay(window, false));
    }
    crate::browser_view::close_window(app, label);
    if let Some(popup) = app.get_window(&format!("menu-popup-{label}")) {
        let _ = popup.hide();
    }
    app.state::<crate::windows::WindowTabs>().forget(label);
    // With nothing reported yet, a main window would restore every saved window
    // again while the others are still open: give it an empty part instead.
    let part = snapshot.unwrap_or_else(|| serde_json::json!({ "activeIndex": 0, "tabs": [] }));
    inits.set(label, serde_json::json!({ "kind": "restore", "window": part, "revive": true, "tabs": tabs }));
}

/// Gets window `label` a new page on its saved tabs and what is still running.
fn reload_window(app: &AppHandle, label: &str) {
    let Some(webview) = app.get_webview(label) else { return };
    prepare_revival(app, label);
    if let Err(e) = webview.reload() {
        log(app, &format!("reloading {label} failed: {e}"));
    }
}

/// The native box. `window`: the one that keeps dying; `None` when every webview is gone.
fn ask_restart(app: &AppHandle, window: Option<String>) {
    if ASKING.swap(true, Ordering::SeqCst) {
        return;
    }
    let text = match window {
        Some(_) => tr(
            "L'interfaccia di questa finestra si è interrotta più volte di seguito.\n\nRiavviare Flowcode? I programmi e gli agenti in esecuzione verranno fermati.\n\nNo chiude solo questa finestra.",
            "This window's interface stopped several times in a row.\n\nRestart Flowcode? Running programs and agents will be stopped.\n\nNo closes this window only.",
        ),
        None if crate::mem_watch::exhausted().is_some() => tr(
            "Windows ha esaurito la memoria e ha interrotto l'interfaccia di Flowcode.\n\nPrima di riavviare chiudi i programmi che ne usano di più. Riavviare Flowcode ora? I programmi e gli agenti in esecuzione verranno fermati.\n\nNo chiude l'app.",
            "Windows ran out of memory and Flowcode's interface stopped.\n\nClose the programs using the most before restarting. Restart Flowcode now? Running programs and agents will be stopped.\n\nNo closes the app.",
        ),
        None => tr(
            "L'interfaccia di Flowcode si è interrotta e non può essere ricaricata.\n\nRiavviare Flowcode ora? I programmi e gli agenti in esecuzione verranno fermati.\n\nNo chiude l'app.",
            "Flowcode's interface stopped and can't be reloaded.\n\nRestart Flowcode now? Running programs and agents will be stopped.\n\nNo closes the app.",
        ),
    };
    let handle = app.clone();
    confirm(app, text, move |restart| {
        ASKING.store(false, Ordering::SeqCst);
        let store = handle.state::<crate::session::SessionStore>();
        if restart {
            // Keeps every window's part of the session through the teardown.
            store.set_quitting();
            // Not `restart()`: from the main thread it skips RunEvent::Exit, where chats and PTYs shut down.
            handle.request_restart();
        } else if let Some(label) = window {
            if let Some(w) = handle.get_window(&label) {
                let _ = w.destroy();
            }
        } else {
            store.set_quitting();
            handle.exit(0);
        }
    });
}

/// A yes/no error box that works with every webview dead.
#[cfg(windows)]
fn confirm(_app: &AppHandle, text: &str, answer: impl FnOnce(bool) + Send + 'static) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONERROR, MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (text, title) = (wide(text), wide("Flowcode"));
    std::thread::spawn(move || {
        // SAFETY: both strings are NUL-terminated and outlive the call.
        let pressed = unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_YESNO | MB_ICONERROR | MB_SETFOREGROUND | MB_TOPMOST) };
        answer(pressed == IDYES);
    });
}

/// Not compiled on the Windows dev machine: typed against gtk 0.18.
#[cfg(target_os = "linux")]
fn confirm(app: &AppHandle, text: &'static str, answer: impl FnOnce(bool) + Send + 'static) {
    let _ = app.run_on_main_thread(move || {
        use gtk::prelude::*;
        let dialog = gtk::MessageDialog::new(
            None::<&gtk::Window>,
            gtk::DialogFlags::empty(),
            gtk::MessageType::Error,
            gtk::ButtonsType::YesNo,
            text,
        );
        dialog.set_title("Flowcode");
        let answer = std::cell::Cell::new(Some(answer));
        dialog.connect_response(move |dialog, response| {
            if let Some(answer) = answer.take() {
                answer(response == gtk::ResponseType::Yes);
            }
            dialog.close();
        });
        dialog.show_all();
    });
}

/// Not compiled on the Windows dev machine: NSAlert through objc2 0.6.
#[cfg(target_os = "macos")]
fn confirm(app: &AppHandle, text: &'static str, answer: impl FnOnce(bool) + Send + 'static) {
    let _ = app.run_on_main_thread(move || {
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_foundation::NSString;
        // SAFETY: NSAlert's documented methods, on the main thread.
        let yes = unsafe {
            let alert: Retained<AnyObject> = msg_send![class!(NSAlert), new];
            let _: () = msg_send![&*alert, setMessageText: &*NSString::from_str(text)];
            for title in [tr("Sì", "Yes"), "No"] {
                let _: *mut AnyObject = msg_send![&*alert, addButtonWithTitle: &*NSString::from_str(title)];
            }
            let pressed: isize = msg_send![&*alert, runModal];
            // NSAlertFirstButtonReturn
            pressed == 1000
        };
        answer(yes);
    });
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn confirm(_app: &AppHandle, _text: &str, answer: impl FnOnce(bool) + Send + 'static) {
    answer(false);
}

/// The frontend's error boundary caught a render crash.
#[tauri::command]
pub async fn ui_crash_record(app: AppHandle, window: tauri::Window, message: String) -> Result<(), String> {
    crate::blocking(move || {
        let unsaved = app.state::<crate::session::SessionStore>().has_dirty_editors(Some(window.label()));
        crate::crash::record_webview(&app, "UI_RENDER_ERROR", None, Some(&message), unsaved);
        Ok(())
    })
    .await
}

/// The error boundary's Reload button: a bare `location.reload()` would duplicate what the window owns.
#[tauri::command]
pub async fn ui_reload(app: AppHandle, window: tauri::Window) -> Result<(), String> {
    // Not `crate::blocking`: `reload_window` itself blocks on the runtime.
    std::thread::spawn(move || reload_window(&app, window.label()));
    Ok(())
}

/// Debug-only: ends the calling webview's page process, as a real crash would.
#[cfg(debug_assertions)]
pub(crate) fn kill_renderer(webview: &tauri::Webview) -> Result<(), String> {
    webview
        .with_webview(|pw| {
            #[cfg(windows)]
            // SAFETY: COM calls on the live controller, on the main thread.
            unsafe {
                use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
                use windows::core::HSTRING;
                let Ok(core) = pw.controller().CoreWebView2() else { return };
                let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
                let _ = core.CallDevToolsProtocolMethod(&HSTRING::from("Page.crash"), &HSTRING::from("{}"), &handler);
            }
            #[cfg(target_os = "linux")]
            {
                use webkit2gtk::WebViewExt;
                pw.inner().terminate_web_process();
            }
            #[cfg(target_os = "macos")]
            // SAFETY: `inner()` is the live WKWebView, on the main thread; a private WebKit method, debug builds only.
            unsafe {
                let view = pw.inner() as *mut objc2::runtime::AnyObject;
                let _: () = objc2::msg_send![view, _killWebContentProcess];
            }
        })
        .map_err(|e| e.to_string())
}

/// macOS (tauri's `on_web_content_process_terminate`; its default is a bare reload).
#[cfg(target_os = "macos")]
pub(crate) fn content_process_terminated(webview: &tauri::Webview) {
    if watched(webview.label()) {
        page_died(webview.app_handle(), webview.label(), "WEB_CONTENT_PROCESS_TERMINATED".to_string(), None);
    } else {
        let _ = webview.reload();
    }
}

/// Hooks the engine view behind a watched webview. Called on every page load
/// (lib.rs `on_page_load`), connected once per view.
#[cfg(target_os = "linux")]
pub(crate) fn attach(webview: &tauri::Webview) {
    let label = webview.label().to_string();
    if !watched(&label) {
        return;
    }
    let app = webview.app_handle().clone();
    let _ = webview.with_webview(move |pw| {
        use webkit2gtk::glib::object::ObjectExt;
        use webkit2gtk::WebViewExt;
        const HOOKED: &str = "flowcode-web-process-hooked";
        let view = pw.inner();
        // SAFETY: the key is only ever set to a `bool`, here.
        unsafe {
            if view.data::<bool>(HOOKED).is_some() {
                return;
            }
            view.set_data(HOOKED, true);
        }
        view.connect_web_process_terminated(move |_, reason| {
            let rss = self_rss_mib().map_or(String::new(), |m| format!(", app RSS {m} MiB"));
            page_died(&app, &label, format!("{reason:?}{rss}"), None);
        });
    });
}

/// Webviews already hooked (labels are not reused while their window lives).
#[cfg(windows)]
static HOOKED: std::sync::LazyLock<Mutex<std::collections::HashSet<String>>> = std::sync::LazyLock::new(Default::default);

/// A destroyed window's label may be built again (a menu popup): hook it anew.
pub(crate) fn forget(label: &str) {
    #[cfg(windows)]
    if let Ok(mut hooked) = HOOKED.lock() {
        hooked.remove(label);
    }
    if let Ok(mut deaths) = DEATHS.lock() {
        deaths.remove(label);
    }
}

#[cfg(windows)]
pub(crate) fn attach(webview: &tauri::Webview) {
    let label = webview.label().to_string();
    if !watched(&label) || !HOOKED.lock().is_ok_and(|mut h| h.insert(label.clone())) {
        return;
    }
    let (app, webview) = (webview.app_handle().clone(), webview.clone());
    // Queued from another thread: run inline, it would re-enter the runtime from its own page-load callback.
    std::thread::spawn(move || {
        // SAFETY: COM calls on the live controller, on the main thread.
        let _ = webview.with_webview(move |pw| unsafe { attach_webview2(pw, app, label) });
    });
}

#[cfg(windows)]
unsafe fn attach_webview2(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::ProcessFailedEventHandler;
    use windows::core::Interface;

    let Ok(core) = pw.controller().CoreWebView2() else { return };
    // A hang repeats the event every few seconds: logged once a minute.
    let hung_at = std::sync::atomic::AtomicU64::new(0);
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
        if args.ProcessFailedKind(&mut kind).is_err() {
            return Ok(());
        }
        let (mut why, mut exit_code) = (String::new(), None);
        if let Ok(args) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
            let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON(0);
            if args.Reason(&mut reason).is_ok() {
                why = format!(" ({})", reason_name(reason.0));
            }
            let mut code = 0i32;
            if args.ExitCode(&mut code).is_ok() {
                exit_code = Some(code);
            }
        }
        match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => {
                browser_died(&app, format!("BROWSER_PROCESS_EXITED{why}"), exit_code)
            }
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => {
                page_died(&app, &label, format!("RENDER_PROCESS_EXITED{why}"), exit_code)
            }
            // A frame's process only takes an iframe with it.
            COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => {}
            // Not reloaded: that would destroy work over a hang that may pass.
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => {
                let now = crate::util::now_ms();
                if now.saturating_sub(hung_at.load(Ordering::Relaxed)) >= 60_000 {
                    hung_at.store(now, Ordering::Relaxed);
                    log(&app, &format!("web process of {label} unresponsive"));
                }
            }
            // GPU, utility and the other helpers: WebView2 restarts them itself.
            _ => log(&app, &format!("webview helper process failed: kind {}{why}, exit code {exit_code:?}", kind.0)),
        }
        Ok(())
    }));
    // The token is dropped on purpose: the handler lives as long as the view.
    let mut token = Default::default();
    let _ = core.add_ProcessFailed(&handler, &mut token);
}

/// COREWEBVIEW2_PROCESS_FAILED_REASON, in its declaration order.
#[cfg_attr(not(windows), allow(dead_code))]
fn reason_name(reason: i32) -> &'static str {
    const NAMES: [&str; 7] = ["unexpected", "unresponsive", "terminated", "crashed", "launch failed", "out of memory", "profile deleted"];
    usize::try_from(reason).ok().and_then(|i| NAMES.get(i)).copied().unwrap_or("unknown")
}

/// `(pid, ppid, comm)` from a `/proc/<pid>/stat` line. `comm` sits in
/// parentheses and may itself hold spaces or parentheses: split at the last ')'.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_stat(line: &str) -> Option<(u32, u32, String)> {
    let open = line.find('(')?;
    let close = line.rfind(')')?;
    let pid = line[..open].trim().parse().ok()?;
    let comm = line.get(open + 1..close)?.to_string();
    let mut rest = line.get(close + 1..)?.split_whitespace();
    let _state = rest.next()?;
    let ppid = rest.next()?.parse().ok()?;
    Some((pid, ppid, comm))
}

/// Pids of the WebKit web processes among `root`'s descendants (with the
/// bubblewrap sandbox they are grandchildren, not children). The kernel cuts
/// `comm` to 15 bytes: "WebKitWebProces".
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn web_process_pids(procs: &[(u32, u32, String)], root: u32) -> Vec<u32> {
    let mut family = vec![root];
    let mut i = 0;
    while i < family.len() {
        let parent = family[i];
        family.extend(procs.iter().filter(|p| p.1 == parent && !family.contains(&p.0)).map(|p| p.0).collect::<Vec<_>>());
        i += 1;
    }
    let mut pids: Vec<u32> = procs
        .iter()
        .filter(|p| p.0 != root && family.contains(&p.0) && p.2.starts_with("WebKitWebProces"))
        .map(|p| p.0)
        .collect();
    pids.sort_unstable();
    pids
}

#[cfg(target_os = "linux")]
fn read_procs() -> Vec<(u32, u32, String)> {
    let Ok(dir) = std::fs::read_dir("/proc") else { return Vec::new() };
    dir.filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().bytes().all(|b| b.is_ascii_digit()))
        .filter_map(|e| std::fs::read_to_string(e.path().join("stat")).ok())
        .filter_map(|s| parse_stat(&s))
        .collect()
}

/// This process's resident memory, from /proc/self/status.
#[cfg(target_os = "linux")]
fn self_rss_mib() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
    let kib: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kib / 1024)
}

/// Appended to a stall line: whether the web processes are alive, and the
/// last termination seen. Empty off Linux.
pub(crate) fn web_processes_note() -> String {
    #[cfg(target_os = "linux")]
    {
        let pids = web_process_pids(&read_procs(), std::process::id());
        let alive = if pids.is_empty() {
            "none".to_string()
        } else {
            pids.iter().map(u32::to_string).collect::<Vec<_>>().join(", ")
        };
        let last = LAST.lock().map(|l| l.clone()).unwrap_or_default();
        format!(
            " | web processes alive: {alive} | last termination: {}",
            last.as_deref().unwrap_or("none since start")
        )
    }
    #[cfg(not(target_os = "linux"))]
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reloads_are_capped() {
        let mut t = Vec::new();
        assert!(should_reload(&mut t, 0));
        assert!(should_reload(&mut t, 1_000));
        assert!(!should_reload(&mut t, 2_000));
        assert!(!should_reload(&mut t, 3_000));
        // All of them out of the window: reloading again.
        assert!(should_reload(&mut t, DEATH_WINDOW_MS + 3_000));
    }

    #[test]
    fn parses_stat_lines() {
        assert_eq!(parse_stat("42 (flowcode) S 1 42 42 0"), Some((42, 1, "flowcode".into())));
        assert_eq!(parse_stat("7 (a (b) c) R 42 7"), Some((7, 42, "a (b) c".into())));
        assert_eq!(parse_stat("garbage"), None);
    }

    #[test]
    fn finds_web_processes_through_the_sandbox() {
        let procs = vec![
            (10, 1, "flowcode".to_string()),
            (11, 10, "bwrap".to_string()),
            (12, 11, "bwrap".to_string()),
            (13, 12, "WebKitWebProces".to_string()),
            (14, 10, "WebKitNetworkPr".to_string()),
            (20, 1, "WebKitWebProces".to_string()), // another app's
        ];
        assert_eq!(web_process_pids(&procs, 10), vec![13]);
        assert!(web_process_pids(&procs, 99).is_empty());
    }
}
