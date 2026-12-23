//! Extra QUIC streams of a host's link, for what the phone does on its own
//! streams: the in-app browser's tunnel to the other PC's loopback ports, and
//! chat attachment uploads. The phone serves a webview scheme; here a native
//! webview needs a real address, so a port is exposed as a loopback listener
//! of this PC whose connections are tunnelled (`port N` stream) to that port.

use super::RemoteClients;
use flowcode_remote_proto::tunnel::{bind_first, pipe, refuse, serve_until_idle};
use flowcode_remote_proto::{parse_preview_header, preview_header, probe_verdict, PreviewTarget, UploadMeta, UploadReply, UPLOAD_MAX_BYTES};
use std::sync::Arc;
use std::time::Duration;
use tauri::State;
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;

/// A listener of this PC tunnelling to a port of a host; closed when dropped.
pub(super) struct Tunnel {
    local_port: u16,
    /// Restarts the idle clock (a repeated `remote_host_tunnel` is a keepalive).
    touch: Arc<Notify>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl RemoteClients {
    /// Stops the host's loopback listeners and the streams in flight through them: the user disconnected from it or forgot it, or its loop gave up. A link that merely dropped keeps them (`link_for_stream` waits for the next one), so open pages keep their address.
    pub(super) fn close_tunnels(&self, id: &str) {
        let dropped: Vec<Tunnel> = {
            let mut map = self.tunnels.lock().unwrap_or_else(|e| e.into_inner());
            let keys: Vec<_> = map.keys().filter(|(h, _)| h == id).cloned().collect();
            keys.iter().filter_map(|k| map.remove(k)).collect()
        };
        drop(dropped);
    }
}

impl RemoteClients {
    /// Forgets the remembered local ports of a host (the PC was forgotten).
    pub(super) fn forget_tunnel_ports(&self, id: &str) {
        let mut ports = self.tunnel_ports.lock().unwrap_or_else(|e| e.into_inner());
        ports.retain(|(host, _), _| host != id);
    }
}

/// How long a tunnel's listener may go without a connection (and with none open) before it is closed.
const TUNNEL_IDLE: Duration = Duration::from_secs(10 * 60);
/// How long a new connection waits for a link that is being redialled.
const LINK_WAIT: Duration = Duration::from_secs(10);
/// How long a probe waits for the host's verdict (it tries the port for up to 3 s).
const PROBE_WAIT: Duration = Duration::from_secs(5);

/// The host's current QUIC connection, if its link is up.
fn connection_of(clients: &RemoteClients, id: &str) -> Option<iroh::endpoint::Connection> {
    clients.lock().get(id).and_then(|c| c.quic.clone())
}

/// The host's connection for one more tunnelled stream, waiting a moment for a link that is being redialled: a page reloaded in that gap loads late instead of failing.
async fn link_for_stream(clients: &RemoteClients, id: &str) -> Option<iroh::endpoint::Connection> {
    let deadline = tokio::time::Instant::now() + LINK_WAIT;
    loop {
        if let Some(conn) = connection_of(clients, id) {
            return Some(conn);
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Whether the server behind this PC's `local_port` answers, when that port is a tunnel to a port of a host (`None` when it is not). Connecting to the local port would only prove that our own listener is up.
pub(crate) async fn probe_tunnelled(clients: &RemoteClients, local_port: u16) -> Option<bool> {
    let (host, port) = {
        let map = clients.tunnels.lock().unwrap_or_else(|e| e.into_inner());
        map.iter().find(|(_, t)| t.local_port == local_port).and_then(|((host, header), _)| match parse_preview_header(header) {
            Some(PreviewTarget::Port(port)) => Some((host.clone(), port)),
            _ => None,
        })?
    };
    let Some(conn) = connection_of(clients, &host) else { return Some(false) };
    let ask = async {
        let (mut send, mut recv) = conn.open_bi().await.ok()?;
        send.write_all(preview_header(&PreviewTarget::PortProbe(port)).as_bytes()).await.ok()?;
        let _ = send.finish();
        // A host too old for `portprobe` resets the stream: "not up", so nothing reloads by itself.
        probe_verdict(recv.read_u8().await.ok())
    };
    Some(tokio::time::timeout(PROBE_WAIT, ask).await.ok().flatten().unwrap_or(false))
}

/// Makes `port` of the other PC's loopback reachable at `localhost:<returned>` of this one (idempotent): the same port number when it is free here, so the address the other PC prints is the one that opens.
#[tauri::command]
pub async fn remote_host_tunnel(clients: State<'_, Arc<RemoteClients>>, id: String, port: Option<u16>, chat_id: Option<String>, page_id: Option<String>) -> Result<u16, String> {
    let target = match (port, chat_id, page_id) {
        (Some(0), _, _) => return Err("invalid port".into()),
        (Some(port), _, _) => PreviewTarget::Port(port),
        // The files of a chat's working folder, served over HTTP by the other PC (needs its `chatPreview`).
        (None, Some(chat), _) if !chat.is_empty() && !chat.contains(char::is_whitespace) => PreviewTarget::ChatFiles(chat),
        // The folder of a file page of the other PC's browser (needs its `browserTabs`).
        (None, None, Some(page)) if !page.is_empty() && !page.contains(char::is_whitespace) => PreviewTarget::BrowserPage(page),
        _ => return Err("no target".into()),
    };
    let header = preview_header(&target);
    if let Some(t) = clients.tunnels.lock().unwrap_or_else(|e| e.into_inner()).get(&(id.clone(), header.clone())) {
        t.touch.notify_one();
        return Ok(t.local_port);
    }
    if connection_of(&clients, &id).is_none() {
        return Err("not connected".into());
    }
    // The other PC's own port number first: the address in its chat is then the one that opens, and logins, CORS rules
    // and redirects that name `localhost:<port>` hold. Else the port it had last time, else any.
    let preferred = clients.tunnel_ports.lock().unwrap_or_else(|e| e.into_inner()).get(&(id.clone(), header.clone())).copied();
    let own = if let PreviewTarget::Port(port) = target { Some(port) } else { None };
    let candidates: Vec<u16> = [own, preferred].into_iter().flatten().collect();
    let listener = bind_first(&candidates).await.map_err(|e| e.to_string())?;
    let local_port = listener.port().map_err(|e| e.to_string())?;
    let touch = Arc::new(Notify::new());
    let touch_for_task = Arc::clone(&touch);
    let clients_for_task = Arc::clone(&clients);
    let clients_for_exit = Arc::clone(&clients);
    let host = id.clone();
    let header_key = header.clone();
    let key = (id.clone(), header_key.clone());
    let task = tauri::async_runtime::spawn(async move {
        serve_until_idle(listener, TUNNEL_IDLE, touch_for_task, move |tcp| {
            let clients = Arc::clone(&clients_for_task);
            let host = host.clone();
            let header = header.clone();
            async move {
                // Read at each connection: a redialed link has a new one.
                let Some(conn) = link_for_stream(&clients, &host).await else { return refuse(tcp) };
                let Ok((send, recv)) = conn.open_bi().await else { return refuse(tcp) };
                let (mut send, clean) = pipe(tcp, &header, recv, send).await;
                let _ = if clean { send.finish() } else { send.reset(0u32.into()) };
            }
        })
        .await;
        // Unused for a while (or the listener failed): forget it, `remote_host_tunnel` makes a new one on demand.
        let mut map = clients_for_exit.tunnels.lock().unwrap_or_else(|e| e.into_inner());
        if map.get(&key).is_some_and(|t| t.local_port == local_port) {
            map.remove(&key);
        }
    });
    let mut tunnels = clients.tunnels.lock().unwrap_or_else(|e| e.into_inner());
    // Two first requests at once: the later listener (and its task) just drops.
    let entry = tunnels.entry((id.clone(), header_key.clone())).or_insert(Tunnel { local_port, touch, task });
    let winner = entry.local_port;
    drop(tunnels);
    // Remembered only for the listener that won, so a lost race keeps the first port.
    clients.tunnel_ports.lock().unwrap_or_else(|e| e.into_inner()).insert((id, header_key), winner);
    Ok(winner)
}

/// Sends a file the composer staged (`chat_stage_attachment`) to the other PC's chat on a new stream of its link; returns the id it stored it under.
#[tauri::command]
pub async fn remote_host_upload(clients: State<'_, Arc<RemoteClients>>, id: String, chat_id: String, upload: String, name: String, mime: String) -> Result<String, String> {
    let staged = crate::chat::uploaded_attachment(&upload, &name, &mime)?;
    let path = staged.path.ok_or("attachment not found")?;
    // Before reading: a huge file is refused without loading it.
    let size = tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?.len();
    if size > UPLOAD_MAX_BYTES {
        return Err(format!("File exceeds {} MiB", UPLOAD_MAX_BYTES / (1024 * 1024)));
    }
    let bytes = tokio::fs::read(&path).await.map_err(|e| e.to_string())?;
    if bytes.len() as u64 > UPLOAD_MAX_BYTES {
        return Err(format!("File exceeds {} MiB", UPLOAD_MAX_BYTES / (1024 * 1024)));
    }
    let conn = connection_of(&clients, &id).ok_or_else(|| "not connected".to_string())?;
    let meta = serde_json::to_string(&UploadMeta { name, mime, size: bytes.len() as u64 }).map_err(|e| e.to_string())?;
    let exchange = async move {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        // Behind the control stream: typing stays quick during a big upload.
        let _ = send.set_priority(-1);
        // A host that refuses the upload answers and stops reading: the write
        // then fails, but its reply says why, so read it before giving up.
        let write: Result<(), String> = async {
            send.write_all(preview_header(&PreviewTarget::ChatUpload(chat_id)).as_bytes()).await.map_err(|e| e.to_string())?;
            send.write_all(meta.as_bytes()).await.map_err(|e| e.to_string())?;
            send.write_all(b"\n").await.map_err(|e| e.to_string())?;
            send.write_all(&bytes).await.map_err(|e| e.to_string())?;
            send.finish().map_err(|e| e.to_string())
        }
        .await;
        let mut line = Vec::with_capacity(128);
        loop {
            match recv.read_u8().await {
                Ok(byte) if byte != b'\n' => line.push(byte),
                _ => break,
            }
            if line.len() >= 4096 {
                break;
            }
        }
        let reply: UploadReply = match serde_json::from_slice(&line) {
            Ok(reply) => reply,
            Err(_) => return Err(write.err().unwrap_or_else(|| "no answer from the other PC".to_string())),
        };
        match (reply.id, reply.error) {
            (Some(id), _) => Ok(id),
            (None, error) => Err(error.unwrap_or_else(|| "upload failed".into())),
        }
    };
    tokio::time::timeout(Duration::from_secs(150), exchange).await.map_err(|_| "upload timed out".to_string())?
}
