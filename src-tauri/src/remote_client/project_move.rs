//! Copying a project folder between this PC and another one (or, later, between two others): the orchestration.
//!
//! A copy is "the pack stream of the source into the unpack stream of the target". Either end is this PC (the
//! same code the host runs, called in-process: `crate::remote::project_move`) or a paired host (a control
//! `move` request and one extra QUIC stream on its link). Frames are relayed untouched, so a copy between two
//! hosts is the same pipeline with two stream ends - nothing here knows which end is which beyond `End`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use flowcode_remote_proto::{preview_header, ClientMsg, MoveOp, MoveResult, PreviewTarget, ServerMsg};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio::sync::oneshot;

use super::RemoteClients;
use crate::remote::project_move::{self as pm, Ctx};

const EVT_PROGRESS: &str = "remote-project://progress";
const EVT_DONE: &str = "remote-project://done";
const EVT_ERROR: &str = "remote-project://error";

/// An answer waits this long (a big estimate walks the whole folder).
const REPLY_TIMEOUT: Duration = Duration::from_secs(10 * 60);

// ---- answers from hosts -------------------------------------------------------------------------------------

type Waiters = HashMap<(String, String), oneshot::Sender<ServerMsg>>;
static WAITERS: LazyLock<Mutex<Waiters>> = LazyLock::new(Mutex::default);
static SEQ: AtomicU64 = AtomicU64::new(1);

fn waiters() -> std::sync::MutexGuard<'static, Waiters> {
    WAITERS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Called by the host's read loop for every message: the answers to this module's requests (ids start with
/// `pm-`) go to whoever waits for them and not to the webview. True when it was one.
pub(super) fn route(host: &str, msg: &ServerMsg) -> bool {
    let id = match msg {
        ServerMsg::Move { request_id, .. } | ServerMsg::HostInfo { request_id, .. } if request_id.starts_with("pm-") => request_id,
        // Progress of a job is also in the frames; nobody else needs it.
        ServerMsg::MoveProgress { .. } => return true,
        _ => return false,
    };
    if let Some(tx) = waiters().remove(&(host.to_string(), id.clone())) {
        let _ = tx.send(msg.clone());
    }
    true
}

/// Forgets a waiter however the request ends.
struct WaiterGuard((String, String));
impl Drop for WaiterGuard {
    fn drop(&mut self) {
        waiters().remove(&self.0);
    }
}

async fn ask(clients: &RemoteClients, host: &str, build: impl FnOnce(String) -> ClientMsg) -> Result<ServerMsg, String> {
    let request_id = format!("pm-{}", SEQ.fetch_add(1, Ordering::Relaxed));
    let out = clients.lock().get(host).and_then(|c| c.out.clone()).ok_or_else(|| "not connected".to_string())?;
    let (tx, rx) = oneshot::channel();
    let key = (host.to_string(), request_id.clone());
    waiters().insert(key.clone(), tx);
    let _guard = WaiterGuard(key);
    out.send(build(request_id)).await.map_err(|_| "not connected".to_string())?;
    match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
        Ok(Ok(msg)) => Ok(msg),
        Ok(Err(_)) => Err("not connected".into()),
        Err(_) => Err("the other computer did not answer".into()),
    }
}

// ---- the two ends -------------------------------------------------------------------------------------------

/// One end of a copy.
#[derive(Clone, Debug, PartialEq, Eq)]
enum End {
    /// This PC.
    Local,
    /// A paired host, by id.
    Host(String),
}

impl End {
    fn parse(text: &str) -> End {
        if text == "local" || text.is_empty() { End::Local } else { End::Host(text.to_string()) }
    }

    fn quic(&self, clients: &RemoteClients) -> Result<iroh::endpoint::Connection, String> {
        match self {
            End::Host(id) => clients.lock().get(id).and_then(|c| c.quic.clone()).ok_or_else(|| "not connected".to_string()),
            End::Local => Err("this PC has no link".into()),
        }
    }

    fn require_cap(&self, clients: &RemoteClients) -> Result<(), String> {
        if let End::Host(id) = self {
            let conns = clients.lock();
            let conn = conns.get(id).ok_or_else(|| "not connected".to_string())?;
            if !conn.info.caps.iter().any(|c| c == "projectMove") {
                return Err("that computer's Flowcode is too old to copy projects (update it)".into());
            }
        }
        Ok(())
    }

    /// Whether this end takes the moving operations (delete the source, chats): this PC always does.
    fn has_history_cap(&self, clients: &RemoteClients) -> bool {
        match self {
            End::Local => true,
            End::Host(id) => clients.lock().get(id).is_some_and(|c| c.info.caps.iter().any(|cap| cap == "projectMoveHistory")),
        }
    }

    /// One step of a copy on this end.
    async fn op(&self, clients: &RemoteClients, op: MoveOp) -> Result<MoveResult, String> {
        match self {
            End::Local => pm::handle(&Ctx::local(), op).await,
            End::Host(id) => match ask(clients, id, |request_id| ClientMsg::Move { request_id, op }).await? {
                ServerMsg::Move { result: Some(r), .. } => Ok(r),
                ServerMsg::Move { error, .. } => Err(error.unwrap_or_else(|| "the other computer refused".into())),
                _ => Err("unexpected answer".into()),
            },
        }
    }

    /// `windows` / `macos` / `linux`, when it can be told: what the target holds decides which names are sent.
    async fn os(&self, clients: &RemoteClients) -> Option<String> {
        match self {
            End::Local => Some(std::env::consts::OS.to_string()),
            End::Host(id) => {
                let reply = ask(clients, id, |request_id| ClientMsg::HostInfo { request_id }).await.ok()?;
                let ServerMsg::HostInfo { result: Some(info), .. } = reply else { return None };
                let name = info.get("os_name")?.as_str()?.to_ascii_lowercase();
                Some(if name.contains("windows") { "windows" } else if name.contains("mac") || name.contains("darwin") { "macos" } else { "linux" }.to_string())
            }
        }
    }
}

// ---- estimate -----------------------------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimateOut {
    files: u64,
    bytes: u64,
    has_git: bool,
    dirty: bool,
    symlink_issues: Vec<String>,
    name_issues: Vec<String>,
    excluded_files: u64,
}

/// What copying `path` of `source` to `target` would send. `source` / `target` are `"local"` or a host id.
#[tauri::command]
pub async fn remote_project_estimate(clients: State<'_, Arc<RemoteClients>>, source: String, path: String, exclude: bool, target: String) -> Result<EstimateOut, String> {
    let (src, dst) = (End::parse(&source), End::parse(&target));
    src.require_cap(&clients)?;
    dst.require_cap(&clients)?;
    let target_os = dst.os(&clients).await;
    let result = src.op(&clients, MoveOp::Estimate { path, exclude, target_os }).await?;
    let MoveResult::Estimate { token, files, bytes, has_git, dirty, symlink_issues, name_issues, excluded_files } = result else { return Err("unexpected answer".into()) };
    // The copy asks again (the folder may change meanwhile): this job is not needed.
    let _ = src.op(&clients, MoveOp::Cancel { token }).await;
    Ok(EstimateOut { files, bytes, has_git, dirty, symlink_issues, name_issues, excluded_files })
}

// ---- the copy -----------------------------------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressEvent<'a> {
    transfer_id: &'a str,
    bytes: u64,
    total_bytes: u64,
    files: u64,
    total_files: u64,
    phase: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DoneEvent<'a> {
    transfer_id: &'a str,
    dest_path: String,
    target: &'a str,
    files: u64,
    bytes: u64,
    /// A move: the token `remote_project_delete_source` / `remote_project_release_source` take.
    source_token: Option<String>,
    /// What happened to the chats, when they were asked for.
    history: Option<HistoryOut>,
}

/// How carrying the chats along went; a failure here never fails the copy.
#[derive(Serialize, Clone, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct HistoryOut {
    sessions: u64,
    imported: u64,
    skipped: u64,
    error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ErrorEvent<'a> {
    transfer_id: &'a str,
    message: String,
    cancelled: bool,
}

/// Copies in flight, by transfer id: the flag a cancel sets.
static TRANSFERS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Mutex::default);

/// The jobs a transfer opened on its ends, so a failure or a cancel can drop them.
#[derive(Default)]
struct Jobs {
    pack: Option<String>,
    unpack: Option<String>,
}

type Source = Box<dyn AsyncRead + Send + Unpin>;
type Sink = Box<dyn AsyncWrite + Send + Unpin>;

/// The source end's stream of frames, and the task that fills it when the source is this PC.
async fn open_source(src: &End, clients: &RemoteClients, token: &str) -> Result<(Source, Option<tokio::task::JoinHandle<Result<(), String>>>), String> {
    match src {
        End::Local => {
            let (reader, mut writer) = tokio::io::duplex(256 * 1024);
            let token = token.to_string();
            let task = tokio::spawn(async move { pm::pack_to(&Ctx::local(), &token, &mut writer).await });
            Ok((Box::new(reader), Some(task)))
        }
        End::Host(_) => {
            let conn = src.quic(clients)?;
            let (mut send, recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
            send.write_all(preview_header(&PreviewTarget::ProjectPack(token.to_string())).as_bytes()).await.map_err(|e| e.to_string())?;
            send.finish().map_err(|e| e.to_string())?;
            Ok((Box::new(recv), None))
        }
    }
}

type UnpackTask = tokio::task::JoinHandle<Result<pm::UnpackSummary, String>>;

/// The target end's sink of frames, and the task that ends with what it wrote.
async fn open_sink(dst: &End, clients: &RemoteClients, token: &str) -> Result<(Sink, UnpackTask), String> {
    match dst {
        End::Local => {
            let (mut reader, writer) = tokio::io::duplex(256 * 1024);
            let token = token.to_string();
            let task = tokio::spawn(async move { pm::unpack_from(&Ctx::local(), &token, &mut reader).await });
            Ok((Box::new(writer), task))
        }
        End::Host(_) => {
            let conn = dst.quic(clients)?;
            let (mut send, recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
            send.write_all(preview_header(&PreviewTarget::ProjectUnpack(token.to_string())).as_bytes()).await.map_err(|e| e.to_string())?;
            // The host answers one JSON line when it has read the trailer.
            let task = tokio::spawn(async move {
                let mut line = String::new();
                let mut reader = tokio::io::BufReader::new(recv);
                tokio::time::timeout(Duration::from_secs(120), reader.read_line(&mut line)).await.map_err(|_| "the other computer did not answer".to_string())?.map_err(|e| e.to_string())?;
                let reply: serde_json::Value = serde_json::from_str(line.trim()).map_err(|_| "the other computer ended the transfer".to_string())?;
                if let Some(error) = reply.get("error").and_then(|e| e.as_str()) {
                    return Err(error.to_string());
                }
                serde_json::from_value(reply).map_err(|e| e.to_string())
            });
            Ok((Box::new(send), task))
        }
    }
}

struct Outcome {
    dest_path: String,
    files: u64,
    bytes: u64,
    source_token: Option<String>,
    history: Option<HistoryOut>,
}

/// Raw length of a base64 text.
fn base64_len(text: &str) -> u64 {
    let pad = text.bytes().rev().take_while(|b| *b == b'=').count();
    (text.len() / 4 * 3).saturating_sub(pad) as u64
}

/// Carries the Claude and Codex chats of `path` on `src` over to `new_path` on `dst`, piece by piece (each piece
/// is one control message). Everything is reported in the result: the folder is already copied by now.
async fn move_history(clients: &RemoteClients, src: &End, path: &str, dst: &End, new_path: &str) -> HistoryOut {
    if !src.has_history_cap(clients) || !dst.has_history_cap(clients) {
        return HistoryOut { error: Some("that computer's Flowcode is too old to move chats (update it)".into()), ..HistoryOut::default() };
    }
    let run = async {
        let MoveResult::HistoryReady { token, sessions, .. } = src.op(clients, MoveOp::ExportHistory { path: path.to_string() }).await? else { return Err("unexpected answer".to_string()) };
        if sessions == 0 {
            return Ok(HistoryOut::default());
        }
        let (mut offset, mut upload) = (0u64, None::<String>);
        loop {
            let MoveResult::HistoryData { data, done } = src.op(clients, MoveOp::HistoryChunk { token: token.clone(), offset }).await? else { return Err("unexpected answer".to_string()) };
            offset += base64_len(&data);
            let MoveResult::HistoryImported { token: up, done: finished, imported, skipped } =
                dst.op(clients, MoveOp::ImportHistory { new_path: new_path.to_string(), token: upload.clone(), data, last: done }).await?
            else {
                return Err("unexpected answer".to_string());
            };
            upload = Some(up);
            if finished {
                return Ok(HistoryOut { sessions, imported, skipped, error: None });
            }
            if done {
                return Err("the other computer did not finish the chats".to_string());
            }
        }
    };
    run.await.unwrap_or_else(|error| HistoryOut { error: Some(error), ..HistoryOut::default() })
}

#[allow(clippy::too_many_arguments)]
async fn transfer(app: &AppHandle, clients: &Arc<RemoteClients>, tid: &str, src: &End, path: &str, dst: &End, dest_name: &str, exclude: bool, keep_source: bool, with_history: bool, jobs: &Mutex<Jobs>) -> Result<Outcome, String> {
    let emit = |phase: &str, bytes: u64, total_bytes: u64, files: u64, total_files: u64| {
        let _ = app.emit(EVT_PROGRESS, ProgressEvent { transfer_id: tid, bytes, total_bytes, files, total_files, phase });
    };
    src.require_cap(clients)?;
    dst.require_cap(clients)?;
    if keep_source && !src.has_history_cap(clients) {
        return Err("that computer's Flowcode is too old to move projects (update it)".into());
    }
    emit("estimate", 0, 0, 0, 0);
    let target_os = dst.os(clients).await;
    let MoveResult::Estimate { token: pack_token, files: total_files, bytes: total_bytes, .. } = src.op(clients, MoveOp::Estimate { path: path.to_string(), exclude, target_os }).await? else {
        return Err("unexpected answer".into());
    };
    jobs.lock().unwrap_or_else(|e| e.into_inner()).pack = Some(pack_token.clone());
    emit("prepare", 0, total_bytes, 0, total_files);
    let MoveResult::Prepare { token: unpack_token, dest_path, .. } = dst.op(clients, MoveOp::Prepare { dest_name: dest_name.to_string(), bytes: total_bytes, files: total_files, dest_dir: None }).await? else {
        return Err("unexpected answer".into());
    };
    jobs.lock().unwrap_or_else(|e| e.into_inner()).unpack = Some(unpack_token.clone());
    emit("copy", 0, total_bytes, 0, total_files);

    let (mut source, pack_task) = open_source(src, clients, &pack_token).await?;
    let (mut sink, unpack_task) = open_sink(dst, clients, &unpack_token).await?;
    let relayed = pm::relay_frames(&mut *source, &mut *sink, |bytes, files| emit("copy", bytes, total_bytes, files, total_files)).await;
    // End of the body: a host's stream finishes, a local pipe closes.
    let _ = sink.shutdown().await;
    drop(sink);
    drop(source);
    let pack_result = match pack_task {
        Some(task) => task.await.map_err(|e| e.to_string()).and_then(|r| r),
        None => Ok(()),
    };
    let unpack_result = match tokio::time::timeout(Duration::from_secs(120), unpack_task).await {
        Ok(joined) => joined.map_err(|e| e.to_string()).and_then(|r| r),
        Err(_) => Err("the other computer did not answer".into()),
    };
    // The most telling failure first: the target's own refusal, then the source's, then what the pipe saw.
    let (hash, summary) = match (relayed, unpack_result, pack_result) {
        (Ok(hash), Ok(summary), Ok(())) => (hash, summary),
        (Err(pm::RelayError::Source(e)), _, _) | (_, Err(e), _) | (_, _, Err(e)) | (Err(pm::RelayError::Sink(e)), _, _) => return Err(e),
    };
    emit("verify", summary.bytes, total_bytes, summary.files, total_files);
    let MoveResult::Finish { verified, dest_path: final_path, .. } = dst.op(clients, MoveOp::Finish { token: unpack_token, manifest_hash: hash }).await? else {
        return Err("unexpected answer".into());
    };
    jobs.lock().unwrap_or_else(|e| e.into_inner()).unpack = None;
    jobs.lock().unwrap_or_else(|e| e.into_inner()).pack = None;
    if !verified {
        // The copy is gone; the original is not to be deleted.
        let _ = src.op(clients, MoveOp::Cancel { token: pack_token }).await;
        return Err("the copy did not match the original and was discarded".into());
    }
    let dest_path = if final_path.is_empty() { dest_path } else { final_path };
    let history = if with_history {
        emit("history", summary.bytes, total_bytes, summary.files, total_files);
        Some(move_history(clients, src, path, dst, &dest_path).await)
    } else {
        None
    };
    // A copy lets go of what a delete would need; a move keeps it for the confirmation.
    let source_token = if keep_source {
        Some(pack_token)
    } else {
        let _ = src.op(clients, MoveOp::Cancel { token: pack_token }).await;
        None
    };
    Ok(Outcome { dest_path, files: summary.files, bytes: summary.bytes, source_token, history })
}

/// Starts copying the folder `path` of `source` to `target` as `dest_name` (made unique there); returns the
/// transfer id. Progress, the end and any failure arrive as `remote-project://progress|done|error` events.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_project_copy(
    app: AppHandle,
    clients: State<'_, Arc<RemoteClients>>,
    source: String,
    path: String,
    target: String,
    dest_name: String,
    exclude: bool,
    keep_source: Option<bool>,
    with_history: Option<bool>,
    transfer_id: Option<String>,
) -> Result<String, String> {
    if source == target {
        return Err("choose another computer".into());
    }
    // The webview may pick the id, so it listens for the events before the copy starts.
    let tid = transfer_id.filter(|t| !t.is_empty() && t.len() <= 64 && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    if TRANSFERS.lock().unwrap_or_else(|e| e.into_inner()).contains_key(&tid) {
        return Err("transfer already running".into());
    }
    let cancel = Arc::new(AtomicBool::new(false));
    TRANSFERS.lock().unwrap_or_else(|e| e.into_inner()).insert(tid.clone(), Arc::clone(&cancel));
    let clients = Arc::clone(&clients);
    let id = tid.clone();
    tauri::async_runtime::spawn(async move {
        let (src, dst) = (End::parse(&source), End::parse(&target));
        let jobs = Mutex::new(Jobs::default());
        let outcome = tokio::select! {
            r = transfer(&app, &clients, &id, &src, &path, &dst, &dest_name, exclude, keep_source.unwrap_or(false), with_history.unwrap_or(false), &jobs) => r,
            _ = wait_cancel(&cancel) => Err("cancelled".to_string()),
        };
        match outcome {
            Ok(done) => {
                let _ = app.emit(EVT_DONE, DoneEvent { transfer_id: &id, dest_path: done.dest_path, target: &target, files: done.files, bytes: done.bytes, source_token: done.source_token, history: done.history });
            }
            Err(message) => {
                // Drop what the ends still hold: a staging folder never stays behind.
                let (pack, unpack) = {
                    let mut j = jobs.lock().unwrap_or_else(|e| e.into_inner());
                    (j.pack.take(), j.unpack.take())
                };
                if let Some(token) = pack {
                    let _ = src.op(&clients, MoveOp::Cancel { token }).await;
                }
                if let Some(token) = unpack {
                    let _ = dst.op(&clients, MoveOp::Cancel { token }).await;
                }
                let cancelled = cancel.load(Ordering::Relaxed) || message == "cancelled";
                let _ = app.emit(EVT_ERROR, ErrorEvent { transfer_id: &id, message, cancelled });
            }
        }
        TRANSFERS.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    });
    Ok(tid)
}

async fn wait_cancel(flag: &AtomicBool) {
    while !flag.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Deletes the original folder of a verified move, on the computer it is on. `token` is the one the done event
/// carried: the host deletes exactly the folder it packed and refuses when anything in it changed since.
#[tauri::command]
pub async fn remote_project_delete_source(clients: State<'_, Arc<RemoteClients>>, source: String, token: String) -> Result<(), String> {
    let src = End::parse(&source);
    src.require_cap(&clients)?;
    if !src.has_history_cap(&clients) {
        return Err("that computer's Flowcode is too old to move projects (update it)".into());
    }
    match src.op(&clients, MoveOp::DeleteSource { token }).await? {
        MoveResult::SourceDeleted => Ok(()),
        _ => Err("unexpected answer".into()),
    }
}

/// The person kept the original: lets go of what a delete would have needed.
#[tauri::command]
pub async fn remote_project_release_source(clients: State<'_, Arc<RemoteClients>>, source: String, token: String) -> Result<(), String> {
    let _ = End::parse(&source).op(&clients, MoveOp::Cancel { token }).await;
    Ok(())
}

/// Stops a copy; its partial files are deleted on both ends.
#[tauri::command]
pub fn remote_project_cancel(transfer_id: String) {
    if let Some(flag) = TRANSFERS.lock().unwrap_or_else(|e| e.into_inner()).get(&transfer_id) {
        flag.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ends_are_parsed_from_the_webview() {
        assert_eq!(End::parse("local"), End::Local);
        assert_eq!(End::parse(""), End::Local);
        assert_eq!(End::parse("abc"), End::Host("abc".into()));
    }

    #[test]
    fn base64_pieces_are_measured_without_decoding() {
        use base64::Engine;
        for n in [0usize, 1, 2, 3, 4, 5, 383, 384 * 1024] {
            let raw = vec![7u8; n];
            assert_eq!(base64_len(&base64::engine::general_purpose::STANDARD.encode(&raw)), n as u64, "{n}");
        }
    }

    #[test]
    fn only_this_modules_answers_are_routed() {
        let mine = ServerMsg::Move { request_id: "pm-1".into(), result: Some(MoveResult::Cancelled), error: None };
        let (tx, mut rx) = oneshot::channel();
        waiters().insert(("h".into(), "pm-1".into()), tx);
        assert!(route("h", &mine));
        assert!(matches!(rx.try_recv(), Ok(ServerMsg::Move { .. })));
        // The webview's own host-info requests are left alone.
        assert!(!route("h", &ServerMsg::HostInfo { request_id: "hostinfo-3".into(), result: None, error: None }));
        assert!(!route("h", &ServerMsg::Pong));
        assert!(route("h", &ServerMsg::MoveProgress { token: "t".into(), bytes: 1, files: 1 }));
    }
}
