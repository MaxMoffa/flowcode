//! The in-app browser's dev-server pages: a loopback listener of the phone per
//! desktop port, each connection tunnelled over its own stream of the live link
//! (`port N` first line, as `preview.rs` does), so the page sees a real
//! `http://127.0.0.1:<port>` origin: root-absolute paths, WebSocket (HMR),
//! workers and SPA routes just work. Same as the desktop client's tunnel
//! (`flowcode_remote_proto::tunnel`).

use crate::state::Remote;
use flowcode_remote_proto::tunnel::{bind_first, pipe, serve_until_idle};
use flowcode_remote_proto::{preview_header, probe_verdict, PreviewTarget};
use iroh::EndpointId;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::State;
use tokio::sync::Notify;

/// How long a listener may go without a connection (and with none open) before it is closed.
const TUNNEL_IDLE: Duration = Duration::from_secs(10 * 60);
/// How long the old probe waits for the desktop to refuse the port.
const PROBE_WAIT: Duration = Duration::from_millis(1500);
/// How long a status-byte probe waits for the desktop's verdict: it covers the desktop's own connect attempts (3 s each, tried at once).
const PROBE_STATUS_WAIT: Duration = Duration::from_secs(5);

/// A listener of the phone tunnelling to a port of one desktop; closed when dropped.
struct Tunnel {
    local_port: u16,
    /// The desktop it forwards to: a listener must never forward to another one.
    host: EndpointId,
    /// Restarts the idle clock (a repeated `preview_tunnel` is a keepalive).
    touch: Arc<Notify>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[derive(Default)]
pub(crate) struct Tunnels {
    /// Desktop port -> its listener.
    live: Mutex<HashMap<u16, Tunnel>>,
    /// The local port each desktop port had last time, reused when still free so pages that kept the URL work again.
    ports: Mutex<HashMap<u16, u16>>,
}

fn host_of(remote: &Remote) -> Option<iroh::endpoint::Connection> {
    remote.lock().conn.clone()
}

/// Whether the desktop can reach `port`. A desktop that knows `portprobe` tries the port and answers one status byte at once; an older one resets the unknown stream, and then the port is asked for the old way (`reachable_by_reset`).
async fn reachable(conn: &iroh::endpoint::Connection, port: u16) -> bool {
    let Ok((mut send, mut recv)) = conn.open_bi().await else { return false };
    if send.write_all(preview_header(&PreviewTarget::PortProbe(port)).as_bytes()).await.is_err() {
        return reachable_by_reset(conn, port).await;
    }
    let mut byte = [0u8; 1];
    let answer = tokio::time::timeout(PROBE_STATUS_WAIT, recv.read(&mut byte)).await;
    let _ = send.finish();
    match answer {
        Ok(Ok(Some(1))) => probe_verdict(Some(byte[0])).unwrap_or(true),
        // The desktop is slow to answer: let the page try (its own error page shows if the port is dead).
        Err(_) => true,
        // A reset or an end without a byte: an older desktop.
        _ => reachable_by_reset(conn, port).await,
    }
}

/// The probe of desktops without `portprobe`: asks for a stream to `port` and waits briefly; a refusal (nothing listening, blocked port) resets it at once.
async fn reachable_by_reset(conn: &iroh::endpoint::Connection, port: u16) -> bool {
    let Ok((mut send, mut recv)) = conn.open_bi().await else { return false };
    if send.write_all(preview_header(&PreviewTarget::Port(port)).as_bytes()).await.is_err() {
        return false;
    }
    let refused = matches!(tokio::time::timeout(PROBE_WAIT, recv.read(&mut [0u8; 1])).await, Ok(Err(_)));
    let _ = send.finish();
    !refused
}

/// Makes `port` of the desktop's loopback reachable at `127.0.0.1:<returned>` of the phone (idempotent); fails when the desktop is not reachable or nothing listens there. `force` probes the port even when the tunnel exists (Retry of a dead page).
#[tauri::command]
pub async fn preview_tunnel(remote: State<'_, Arc<Remote>>, tunnels: State<'_, Arc<Tunnels>>, port: u16, force: Option<bool>) -> Result<u16, String> {
    open_tunnel(&remote, &tunnels, port, force.unwrap_or(false)).await
}

/// `preview_tunnel` for callers inside Rust: the native browser opens tunnels as its page asks for them (`native_browser.rs`).
pub(crate) async fn open_tunnel(remote: &Arc<Remote>, tunnels: &Arc<Tunnels>, port: u16, force: bool) -> Result<u16, String> {
    if port == 0 {
        return Err("invalid port".into());
    }
    let conn = host_of(remote).ok_or_else(|| "not connected".to_string())?;
    let host = conn.remote_id();
    let existing = {
        let mut live = tunnels.live.lock().unwrap_or_else(|e| e.into_inner());
        // Another desktop took the link over: nothing of the old one stays open.
        let stale: Vec<u16> = live.iter().filter(|(_, t)| t.host != host).map(|(p, _)| *p).collect();
        let dropped: Vec<Tunnel> = stale.iter().filter_map(|p| live.remove(p)).collect();
        drop(dropped);
        live.get(&port).map(|t| {
            t.touch.notify_one();
            t.local_port
        })
    };
    if let (Some(local), false) = (existing, force) {
        return Ok(local);
    }
    // A new tunnel (or a forced retry) is probed first: the desktop answers at once, ok or refused.
    if !reachable(&conn, port).await {
        return Err("unreachable".into());
    }
    if let Some(local) = existing {
        return Ok(local);
    }
    let preferred = tunnels.ports.lock().unwrap_or_else(|e| e.into_inner()).get(&port).copied();
    // The desktop's own port number first: a redirect to `http://localhost:<port>` (login, OAuth) then still lands in the tunnel. Else the port it had last time, else any.
    let candidates: Vec<u16> = [Some(port), preferred].into_iter().flatten().collect();
    let listener = bind_first(&candidates).await.map_err(|e| e.to_string())?;
    let local_port = listener.port().map_err(|e| e.to_string())?;
    let touch = Arc::new(Notify::new());
    let header = preview_header(&PreviewTarget::Port(port));
    let remote_for_task = Arc::clone(remote);
    let tunnels_for_exit = Arc::clone(tunnels);
    let touch_for_task = Arc::clone(&touch);
    let task = tauri::async_runtime::spawn(async move {
        serve_until_idle(listener, TUNNEL_IDLE, touch_for_task, move |tcp| {
            let remote = Arc::clone(&remote_for_task);
            let header = header.clone();
            async move {
                // Read at each connection: a redialed link has a new one, but only the same desktop may be served.
                let Some(conn) = host_of(&remote).filter(|c| c.remote_id() == host) else { return };
                let Ok((send, recv)) = conn.open_bi().await else { return };
                let (mut send, clean) = pipe(tcp, &header, recv, send).await;
                let _ = if clean { send.finish() } else { send.reset(0u32.into()) };
            }
        })
        .await;
        // Unused for a while (or the listener failed): forget it, `preview_tunnel` makes a new one on demand.
        let mut live = tunnels_for_exit.live.lock().unwrap_or_else(|e| e.into_inner());
        if live.get(&port).is_some_and(|t| t.local_port == local_port) {
            live.remove(&port);
        }
    });
    let mut live = tunnels.live.lock().unwrap_or_else(|e| e.into_inner());
    // Two first requests at once: the later listener (and its task) just drops.
    let entry = live.entry(port).or_insert(Tunnel { local_port, host, touch, task });
    let winner = entry.local_port;
    drop(live);
    // Remembered only for the listener that won, so a lost race keeps the first local port (and its origin).
    tunnels.ports.lock().unwrap_or_else(|e| e.into_inner()).insert(port, winner);
    Ok(winner)
}
