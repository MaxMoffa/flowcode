//! The headless host's start: remote access forced on, the pairing ticket printed for whoever reads the
//! container's log, and what remote clients expect from a desktop published (see `publish`).

use std::io::BufRead;

use tauri::{AppHandle, Manager};

use crate::remote::RemoteState;
use crate::util::now_ms;

/// Starts everything a headless host does after setup. Needs `RemoteState` to be managed already.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let remote = app.state::<RemoteState>();
        let status = remote.force_enabled().await;
        let Some(node) = status.node_id else {
            eprintln!("Flowcode headless: remote access did not start: {}", status.error.unwrap_or_default());
            return;
        };
        println!("Flowcode headless host ready - node {node}");
        super::publish::start(&app);
        // A first run has nobody to ask, so it prints a ticket; later ones only when asked (`FLOWCODE_PAIR=1`).
        if remote.device_count() == 0 || std::env::var("FLOWCODE_PAIR").is_ok_and(|v| v == "1") {
            announce(&app, false).await;
        }
        tauri::async_runtime::spawn(super::mcp::serve(app.clone()));
        listen_stdin(&app);
    });
}

/// Prints a pairing: the ticket (what the QR code of the desktop's remote settings holds, and what the
/// "connect to PC" field takes), its code and how long it lasts.
async fn announce(app: &AppHandle, force: bool) {
    match app.state::<RemoteState>().pair_start(force).await {
        Ok(pair) => {
            let secs = pair.expires_at.saturating_sub(now_ms()) / 1000;
            println!("Pairing ticket: {}", pair.ticket);
            println!("Pairing code: {} (valid for {} min {} s, single use)", pair.code, secs / 60, secs % 60);
        }
        Err(e) => eprintln!("Flowcode headless: pairing not started: {e}"),
    }
}

/// A line `pair` on stdin prints a new pairing. A closed stdin (a container without `-i`) ends the thread.
fn listen_stdin(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new().name("headless-stdin".into()).spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { return };
            if line.trim().eq_ignore_ascii_case("pair") {
                let app = app.clone();
                tauri::async_runtime::spawn(async move { announce(&app, true).await });
            }
        }
    });
}
