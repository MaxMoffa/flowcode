//! Linux: the app windows' WebKit web process dying. WebKitGTK keeps the
//! window but leaves it frozen and deaf to input, so the only trace used to be
//! stall.log's "invoke from the windows stalled" (2026-12-02, Omarchy: no core
//! dump, no OOM killer - an exit or a SIGKILL, maybe WebKit's own memory
//! limit). This logs why it died to stall.log and restarts the app.
//!
//! Not a page reload: chats and PTYs outlive the web process, and a reloaded
//! page runs the global session restore again (new shells and chats beside
//! the live ones, secondary windows reopened twice). A restart goes through
//! the normal exit (chats and PTYs shut down) and the normal restore. At most
//! `MAX_RESTARTS` in `RESTART_WINDOW_MS` - the times are kept in a file, since
//! the counter has to outlive the restart - then an error page instead of a
//! loop. Browser panel children (`fcb-*`) have their own handler in
//! browser_view.rs. The /proc helpers also let the stall watch say whether the
//! web processes are still there.

use std::sync::Mutex;

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const MAX_RESTARTS: usize = 3;
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const RESTART_WINDOW_MS: u64 = 120_000;

/// The last termination, for the stall watch's note.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
static LAST: Mutex<Option<String>> = Mutex::new(None);

/// Whether one more restart fits the budget; records it when it does.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn allow_restart(times: &mut Vec<u64>, now: u64) -> bool {
    times.retain(|&t| now.saturating_sub(t) < RESTART_WINDOW_MS);
    if times.len() >= MAX_RESTARTS {
        return false;
    }
    times.push(now);
    true
}

/// `allow_restart` over the times kept in `path` (a JSON array of ms).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn allow_restart_in(path: &std::path::Path, now: u64) -> bool {
    let mut times: Vec<u64> =
        std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let allowed = allow_restart(&mut times, now);
    if let Ok(json) = serde_json::to_string(&times) {
        let _ = std::fs::write(path, json);
    }
    allowed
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

/// Hooks the WebKit view behind an app window. Called on every page load
/// (lib.rs `on_page_load`), connected once per view.
#[cfg(target_os = "linux")]
pub(crate) fn attach(webview: &tauri::Webview) {
    use tauri::Manager;
    let label = webview.label().to_string();
    if label.starts_with("fcb-") {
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
        view.connect_web_process_terminated(move |view, reason| on_terminated(&app, &label, view, reason));
    });
}

#[cfg(target_os = "linux")]
fn on_terminated(
    app: &tauri::AppHandle,
    label: &str,
    view: &webkit2gtk::WebView,
    reason: webkit2gtk::WebProcessTerminationReason,
) {
    use tauri::Manager;
    use webkit2gtk::glib::object::ObjectExt;
    use webkit2gtk::WebViewExt;
    const ERROR_SHOWN: &str = "flowcode-web-process-error-page";
    let now = crate::util::now_ms();
    let rss = self_rss_mib().map_or(String::new(), |m| format!(", app RSS {m} MiB"));
    if let Ok(mut last) = LAST.lock() {
        *last = Some(format!("{reason:?} in {label} at {}", crate::remote::connlog::format_utc(now)));
    }
    // SAFETY: the key is only ever set to a `bool`, here.
    if unsafe { view.data::<bool>(ERROR_SHOWN).is_some() } {
        crate::stall_watch::append(app, &format!("web process of window {label} terminated again on the error page: {reason:?}{rss}"));
        return;
    }
    let allowed = app.path().app_data_dir().is_ok_and(|d| allow_restart_in(&d.join("webview-restarts.json"), now));
    let action = if allowed { "restarting the app" } else { "restarted too often, showing the error page" };
    crate::stall_watch::append(app, &format!("web process of window {label} terminated: {reason:?}{rss}; {action}"));
    if allowed {
        // Not `restart()`: from the main thread it skips RunEvent::Exit, where chats and PTYs shut down.
        app.request_restart();
    } else {
        // SAFETY: as above.
        unsafe { view.set_data(ERROR_SHOWN, true) };
        view.load_html(&error_page(&format!("{reason:?}")), None);
    }
}

/// Shown when restarting keeps killing the page. No retry link: the page
/// would boot again inside the same backend (see the module docs).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn error_page(reason: &str) -> String {
    use flowcode_shared::i18n::tr;
    let esc = |s: &str| s.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;");
    format!(
        "<!doctype html><meta charset=utf-8><body style=\"font:14px system-ui;background:#16161a;color:#ddd;display:grid;place-items:center;height:100vh;margin:0\"><div style=\"max-width:420px;text-align:center\"><h2>{}</h2><p>{}</p><p style=\"opacity:.6\">{}</p></div>",
        tr("La finestra si è interrotta", "The window stopped working"),
        tr(
            "Il processo della pagina è terminato più volte di seguito. Chiudi e riapri Flowcode. Il motivo è scritto in stall.log.",
            "The page's process ended several times in a row. Close and reopen Flowcode. The reason is in stall.log."
        ),
        esc(reason),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restarts_are_capped() {
        let mut t = Vec::new();
        assert!(allow_restart(&mut t, 0));
        assert!(allow_restart(&mut t, 1_000));
        assert!(allow_restart(&mut t, 2_000));
        assert!(!allow_restart(&mut t, 3_000));
        // The first one leaves the window: one more fits.
        assert!(allow_restart(&mut t, RESTART_WINDOW_MS + 500));
        assert!(!allow_restart(&mut t, RESTART_WINDOW_MS + 600));
    }

    #[test]
    fn restart_budget_survives_in_the_file() {
        let p = std::env::temp_dir().join(format!("fc-restarts-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&p);
        assert!(allow_restart_in(&p, 0));
        assert!(allow_restart_in(&p, 1));
        assert!(allow_restart_in(&p, 2));
        assert!(!allow_restart_in(&p, 3));
        std::fs::write(&p, "garbage").unwrap();
        assert!(allow_restart_in(&p, 4));
        let _ = std::fs::remove_file(&p);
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

    #[test]
    fn error_page_escapes() {
        let html = error_page("<Crashed>");
        assert!(html.contains("&lt;Crashed&gt;"));
    }
}
