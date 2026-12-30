//! The desktop as a *client*: connects to other PCs running Flowcode exactly
//! like the phone does (same protocol, same pairing), with one live link per
//! paired PC, all alive at the same time. The server side stays in `remote/`.
//!
//! The Tauri-free pieces of the phone app (dial and handshake, the sealed
//! pairing store, backoff timing, the connection log) are shared with
//! `mobile/src-tauri` by path rather than copied, so a fix there reaches both.

#[allow(dead_code)]
#[path = "../../../mobile/src-tauri/src/link.rs"]
mod link;
#[allow(dead_code)]
#[path = "../../../mobile/src-tauri/src/store.rs"]
mod store;
#[allow(dead_code)]
#[path = "../../../mobile/src-tauri/src/backoff.rs"]
mod backoff;
#[allow(dead_code)]
#[path = "../../../mobile/src-tauri/src/connlog.rs"]
pub(crate) mod connlog;

mod host;
pub mod project_move;
pub mod tunnel;

use crate::remote::{keystore, RemoteState};
use flowcode_remote_proto::{ClientMsg, PairingTicket, ServerMsg};
use iroh::Endpoint;
use link::{LinkError, Session};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use store::{Codec, OpenError, Pairing};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use tokio::sync::{mpsc, Notify};

/// Messages waiting for a link; `remote_host_send` refuses more ("busy")
/// instead of growing without bound while the link is stuck.
const OUT_QUEUE: usize = 256;

/// `<app_config_dir>/remote-client.log`: where the connection events to other PCs are also written.
static CLIENT_LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
/// One writer thread for every host, so the calling tasks never touch the file.
static CLIENT_LOG_TX: OnceLock<Mutex<std::sync::mpsc::Sender<String>>> = OnceLock::new();

/// A connection log for host `id` that mirrors its events to `remote-client.log` (memory-only before the path is set).
fn client_log(id: &str, name: &str) -> connlog::ConnLog {
    let Some(path) = CLIENT_LOG_PATH.get() else { return connlog::ConnLog::default() };
    let tx = CLIENT_LOG_TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let path = path.clone();
        let _ = std::thread::Builder::new().name("remote-client-log".into()).spawn(move || {
            for line in rx {
                crate::remote::connlog::append_capped(&path, &line, crate::remote::connlog::LOG_CAP_BYTES);
            }
        });
        Mutex::new(tx)
    });
    let who: String = if id.is_empty() { name } else { id }.chars().take(10).collect();
    connlog::ConnLog::with_sink(Box::new(move |text| {
        let line = format!("{} [{who}] {text}", crate::remote::connlog::format_utc(crate::util::now_ms()));
        let _ = tx.lock().unwrap_or_else(|e| e.into_inner()).send(line);
    }))
}

const EVT_STATE: &str = "remote-host://state";
const EVT_MSGS: &str = "remote-host://msgs";
const EVT_LIST: &str = "remote-host://list";

// ---- secrets ---------------------------------------------------------------

/// Seals the client key and `hosts.json` with DPAPI on Windows (the tokens in
/// them are credentials for the other PCs); pass-through elsewhere, like the
/// server's node key.
struct Dpapi;

/// Start of every DPAPI blob (version 1 + the provider GUID prefix).
const DPAPI_HEADER: [u8; 8] = [0x01, 0x00, 0x00, 0x00, 0xD0, 0x8C, 0x9D, 0xDF];

impl Codec for Dpapi {
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        if cfg!(windows) {
            keystore::seal(plain).ok_or_else(|| "cannot protect the secret".to_string())
        } else {
            Ok(plain.to_vec())
        }
    }
    fn open(&self, sealed: &[u8]) -> Result<Vec<u8>, OpenError> {
        if cfg!(windows) {
            // A blob without the DPAPI header can never be opened (Lost). A
            // well-formed one that fails may be a profile not loaded yet, a
            // locked store...: Transient, so the file is left alone.
            if !sealed.starts_with(&DPAPI_HEADER) {
                return Err(OpenError::Lost("the sealed secret is malformed".into()));
            }
            keystore::unseal(sealed).ok_or_else(|| OpenError::Transient("cannot unprotect the secret (will retry)".into()))
        } else {
            Ok(sealed.to_vec())
        }
    }
    fn seals(&self) -> bool {
        cfg!(windows)
    }
}

// ---- wire types ------------------------------------------------------------

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum HostStatus {
    Offline,
    Connecting,
    Online,
}

/// What the webview knows about a paired PC. While the loop waits to redial,
/// the status is `connecting` with `error` holding why the last attempt failed.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub id: String,
    pub host_name: String,
    pub device_name: String,
    pub status: HostStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub caps: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    /// Who this desktop is signed in as on a host with accounts (`ready.user`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<flowcode_remote_proto::ReadyUser>,
    /// The path the live link is on; none while not online.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route: Option<flowcode_remote_net::Route>,
    /// Counts the links that became usable: a new value means streams must be re-opened.
    pub link: u64,
}

impl HostInfo {
    fn offline(pairing: &Pairing) -> HostInfo {
        HostInfo {
            id: link::computer_id(&pairing.node),
            host_name: pairing.host_name.clone(),
            device_name: pairing.device_name.clone(),
            status: HostStatus::Offline,
            error: None,
            caps: Vec::new(),
            app_version: None,
            user: None,
            route: None,
            link: 0,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInspect {
    host_name: String,
    fingerprint: String,
    is_self: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct MsgsEvent<'a> {
    host_id: &'a str,
    msgs: &'a [ServerMsg],
}

// ---- per-host state --------------------------------------------------------

/// Everything known about one PC while the app runs. Kept (offline) after a
/// disconnect so the diagnostics log survives; dropped on forget.
struct Conn {
    task: Option<tauri::async_runtime::JoinHandle<()>>,
    /// Bumped on every (re)start so a finishing task knows whether it is
    /// still the current one.
    generation: u64,
    out: Option<mpsc::Sender<ClientMsg>>,
    /// The QUIC connection of the live link: extra streams (tunnels, uploads) open on it.
    quic: Option<iroh::endpoint::Connection>,
    info: HostInfo,
    /// Cuts the backoff sleep short. Only `notify_waiters` is used, so a call
    /// with nobody waiting leaves no permit behind to skip a later backoff.
    retry: Arc<Notify>,
    log: Arc<connlog::ConnLog>,
    /// Latest message of each replayable kind (see `cache_kind`).
    cache: Vec<(&'static str, ServerMsg)>,
    /// References to each stream, counted separately for every window.
    ptys: StreamOwners,
    chats: StreamOwners,
    /// Final closes waiting for room in the bounded outbound queue.
    pending_closes: HashSet<Stream>,
}

impl Conn {
    fn new(info: HostInfo) -> Conn {
        let log = Arc::new(client_log(&info.id, &info.host_name));
        Conn {
            task: None,
            generation: 0,
            out: None,
            quic: None,
            info,
            retry: Arc::new(Notify::new()),
            log,
            cache: Vec::new(),
            ptys: HashMap::new(),
            chats: HashMap::new(),
            pending_closes: HashSet::new(),
        }
    }

    /// The server forgot every stream when the link went down.
    fn clear_streams(&mut self) {
        self.ptys.clear();
        self.chats.clear();
        self.pending_closes.clear();
    }
}

/// Which messages a window that mounts later replays instead of waiting for
/// the next push: the desktop only sends these on change.
fn cache_kind(msg: &ServerMsg) -> Option<&'static str> {
    Some(match msg {
        ServerMsg::Tabs { .. } => "tabs",
        ServerMsg::Chats { .. } => "chats",
        ServerMsg::Settings { .. } => "settings",
        ServerMsg::BrowserTabs { .. } => "browsertabs",
        ServerMsg::Actions { .. } => "actions",
        ServerMsg::Profiles { .. } => "profiles",
        ServerMsg::Usage { .. } => "usage",
        ServerMsg::Views { .. } => "views",
        _ => return None,
    })
}

/// Keeps only the last message of each cached kind.
fn cache_put(cache: &mut Vec<(&'static str, ServerMsg)>, msg: &ServerMsg) {
    let Some(kind) = cache_kind(msg) else { return };
    match cache.iter_mut().find(|(k, _)| *k == kind) {
        Some(slot) => slot.1 = msg.clone(),
        None => cache.push((kind, msg.clone())),
    }
}

type StreamOwners = HashMap<String, HashMap<String, u32>>;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Stream {
    Pty(String),
    Chat(String),
}

impl Stream {
    fn close_message(&self) -> ClientMsg {
        match self {
            Self::Pty(id) => ClientMsg::Close { pty_id: id.clone() },
            Self::Chat(id) => ClientMsg::ChatClose { chat_id: id.clone() },
        }
    }

    fn is_open(&self, conn: &Conn) -> bool {
        match self {
            Self::Pty(id) => conn.ptys.contains_key(id),
            Self::Chat(id) => conn.chats.contains_key(id),
        }
    }
}

struct DeferredClose {
    out: mpsc::Sender<ClientMsg>,
    stream: Stream,
}

/// Multiple views in one window can follow the same stream.
fn track_open(map: &mut StreamOwners, window: &str, id: &str) {
    *map.entry(id.to_string()).or_default().entry(window.to_string()).or_insert(0) += 1;
}

/// One window closed `id`. True when it was the last one, i.e. the server
/// should hear about it; false (and nothing changes) when none was open.
fn track_close(map: &mut StreamOwners, window: &str, id: &str) -> bool {
    let Some(owners) = map.get_mut(id) else { return false };
    let Some(count) = owners.get_mut(window) else { return false };
    if *count > 1 {
        *count -= 1;
        return false;
    }
    owners.remove(window);
    if !owners.is_empty() {
        return false;
    }
    map.remove(id);
    true
}

/// Drops all of a destroyed window's references; returns streams nobody else follows.
fn forget_owner(map: &mut StreamOwners, window: &str) -> Vec<String> {
    let mut closed = Vec::new();
    map.retain(|id, owners| {
        owners.remove(window);
        if owners.is_empty() {
            closed.push(id.clone());
            false
        } else {
            true
        }
    });
    closed
}

fn queue_error(error: mpsc::error::TrySendError<ClientMsg>) -> String {
    match error {
        mpsc::error::TrySendError::Full(_) => "busy".to_string(),
        mpsc::error::TrySendError::Closed(_) => "not connected".to_string(),
    }
}

/// A close cannot be discarded when the queue is full: no later unmount will
/// retry it. Only one bounded-queue waiter is needed for each closed stream.
fn queue_close(conn: &mut Conn, stream: Stream) -> Option<DeferredClose> {
    if conn.pending_closes.contains(&stream) {
        return None;
    }
    let out = conn.out.as_ref()?;
    match out.try_send(stream.close_message()) {
        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => None,
        Err(mpsc::error::TrySendError::Full(_)) => {
            conn.pending_closes.insert(stream.clone());
            Some(DeferredClose { out: out.clone(), stream })
        }
    }
}

fn complete_close(conn: &mut Conn, out: &mpsc::Sender<ClientMsg>, stream: Stream, permit: mpsc::OwnedPermit<ClientMsg>) {
    if !conn.out.as_ref().is_some_and(|current| current.same_channel(out)) {
        return;
    }
    conn.pending_closes.remove(&stream);
    // A new viewer may have opened while the queue was full. Sending
    // its old close now would tear down that viewer's live stream.
    if !stream.is_open(conn) {
        permit.send(stream.close_message());
    }
}

/// Called under the connection lock, so queue order and ownership order agree.
fn send_owned(conn: &mut Conn, window: &str, msg: ClientMsg) -> Result<Option<DeferredClose>, String> {
    match &msg {
        ClientMsg::Close { pty_id } => {
            return Ok(track_close(&mut conn.ptys, window, pty_id).then(|| queue_close(conn, Stream::Pty(pty_id.clone()))).flatten());
        }
        ClientMsg::ChatClose { chat_id } => {
            return Ok(track_close(&mut conn.chats, window, chat_id).then(|| queue_close(conn, Stream::Chat(chat_id.clone()))).flatten());
        }
        _ => {}
    }
    let out = conn.out.as_ref().ok_or_else(|| "not connected".to_string())?;
    out.try_send(msg.clone()).map_err(queue_error)?;
    // A failed enqueue never creates a reference that the server did not see.
    match &msg {
        ClientMsg::Open { pty_id, .. } => track_open(&mut conn.ptys, window, pty_id),
        ClientMsg::ChatOpen { chat_id, .. } => track_open(&mut conn.chats, window, chat_id),
        _ => {}
    }
    Ok(None)
}

// ---- state -----------------------------------------------------------------

pub struct RemoteClients {
    dir: PathBuf,
    codec: Dpapi,
    /// Created lazily and rebuilt after repeated failures (`reset_endpoint`).
    /// One endpoint serves every host.
    endpoint: tokio::sync::Mutex<Option<Endpoint>>,
    conns: Mutex<HashMap<String, Conn>>,
    /// Loopback listeners tunnelling to a port of a host (`remote_host_tunnel`).
    tunnels: Mutex<HashMap<(String, String), tunnel::Tunnel>>,
    /// Last local port of each (host, target) tunnel, kept after its listener closes so the same URL works again.
    tunnel_ports: Mutex<HashMap<(String, String), u16>>,
    /// A `pair` is running; a second one is refused.
    pairing: AtomicBool,
    /// Wakes a running `pair` to abandon the wait for the other PC's confirmation.
    pair_cancel: Notify,
    /// Serializes read-modify-write of hosts.json.
    hosts_lock: Mutex<()>,
}

/// Clears `RemoteClients::pairing` however `remote_host_pair` ends.
struct PairGuard<'a>(&'a AtomicBool);

impl Drop for PairGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl RemoteClients {
    pub fn new(app: &AppHandle) -> Arc<RemoteClients> {
        let dir = app.path().app_data_dir().unwrap_or_default().join("remote-client");
        // remote/lifecycle.rs keeps remote.log under app_config_dir; this one sits beside it.
        if let Ok(cfg) = app.path().app_config_dir() {
            let _ = std::fs::create_dir_all(&cfg);
            let _ = CLIENT_LOG_PATH.set(cfg.join("remote-client.log"));
        }
        Arc::new(RemoteClients {
            dir,
            codec: Dpapi,
            endpoint: tokio::sync::Mutex::new(None),
            conns: Mutex::new(HashMap::new()),
            tunnels: Mutex::new(HashMap::new()),
            tunnel_ports: Mutex::new(HashMap::new()),
            pairing: AtomicBool::new(false),
            pair_cancel: Notify::new(),
            hosts_lock: Mutex::new(()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Conn>> {
        self.conns.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Releases streams even when a webview was destroyed without React cleanup.
    pub fn forget_window(self: &Arc<Self>, window: &str) {
        let mut pending = Vec::new();
        {
            let mut conns = self.lock();
            for (id, conn) in conns.iter_mut() {
                let streams = forget_owner(&mut conn.ptys, window).into_iter().map(Stream::Pty)
                    .chain(forget_owner(&mut conn.chats, window).into_iter().map(Stream::Chat));
                for stream in streams {
                    if let Some(close) = queue_close(conn, stream) {
                        pending.push((id.clone(), close));
                    }
                }
            }
        }
        for (id, close) in pending {
            self.defer_close(id, close);
        }
    }

    fn defer_close(self: &Arc<Self>, id: String, close: DeferredClose) {
        let clients = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let DeferredClose { out, stream } = close;
            let Ok(permit) = out.clone().reserve_owned().await else { return };
            let mut conns = clients.lock();
            let Some(conn) = conns.get_mut(&id) else { return };
            complete_close(conn, &out, stream, permit);
        });
    }

    fn key_path(&self) -> PathBuf {
        self.dir.join("client.key")
    }

    fn hosts_path(&self) -> PathBuf {
        self.dir.join("hosts.json")
    }

    // -- hosts.json --

    fn load_hosts(&self) -> Result<Vec<Pairing>, String> {
        let _guard = self.hosts_lock.lock().unwrap_or_else(|e| e.into_inner());
        store::load_others(&self.hosts_path(), &self.codec)
    }

    /// Read-modify-write of hosts.json under the lock.
    fn modify_hosts<R>(&self, f: impl FnOnce(&mut Vec<Pairing>) -> R) -> Result<R, String> {
        let _guard = self.hosts_lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut list = store::load_others(&self.hosts_path(), &self.codec)?;
        // An unreadable (lost) file loads as empty but stays on disk: writing
        // now would replace it with a list missing every saved computer, so
        // it is set aside first. (A readable empty list, after the last PC was
        // forgotten, lands here too: moving it aside loses nothing.)
        if list.is_empty() && std::fs::metadata(self.hosts_path()).is_ok_and(|m| m.len() > 0) {
            let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
            let aside = self.hosts_path().with_extension(format!("json.unreadable-{stamp}"));
            std::fs::rename(self.hosts_path(), &aside).map_err(|e| format!("hosts.json cannot be set aside: {e}"))?;
        }
        let result = f(&mut list);
        store::save_others(&self.hosts_path(), &list, &self.codec)?;
        Ok(result)
    }

    fn pairing_of(&self, id: &str) -> Result<Option<Pairing>, String> {
        Ok(self.load_hosts()?.into_iter().find(|p| link::computer_id(&p.node) == id))
    }

    /// Stores the relay and the local addresses the PC `id` is reachable through, so the next dial starts
    /// from there. Writes only when they changed; true then.
    fn remember_relay(&self, id: &str, open: &[iroh::RelayUrl], direct: &[std::net::SocketAddr]) -> Result<bool, String> {
        let stale = |p: &Pairing| link::computer_id(&p.node) == id && link::refreshed_ticket(&p.node, open, direct).is_some();
        if !self.load_hosts()?.iter().any(stale) {
            return Ok(false);
        }
        self.modify_hosts(|list| {
            for p in list.iter_mut().filter(|p| link::computer_id(&p.node) == id) {
                if let Some(node) = link::refreshed_ticket(&p.node, open, direct) {
                    p.node = node;
                }
            }
        })?;
        Ok(true)
    }

    /// Stores what the PC `id` said of its own relays; false when it is not paired any more.
    fn save_own_relays(&self, id: &str, own: &link::OwnRelays) -> Result<bool, String> {
        let Some(pairing) = self.pairing_of(id)? else { return Ok(false) };
        if pairing.relay != own.current || pairing.relay_next != own.next {
            self.modify_hosts(|list| {
                for p in list.iter_mut().filter(|p| link::computer_id(&p.node) == id) {
                    p.relay.clone_from(&own.current);
                    p.relay_next.clone_from(&own.next);
                }
            })?;
        }
        Ok(true)
    }

    // -- endpoint --

    async fn endpoint(&self) -> Result<Endpoint, String> {
        let mut slot = self.endpoint.lock().await;
        if let Some(endpoint) = slot.as_ref().filter(|e| !e.is_closed()) {
            return Ok(endpoint.clone());
        }
        let key = store::load_or_create_key(&self.key_path(), &self.codec)?;
        let endpoint = link::bind(key).await?;
        *slot = Some(endpoint.clone());
        Ok(endpoint)
    }

    /// Throws the endpoint away; the next `endpoint()` binds a fresh one.
    async fn reset_endpoint(&self) {
        // The lock is held across the close: `endpoint()` cannot bind the new
        // one while the old still lives (two endpoints with one key alive at
        // once would fight over the relay's single slot for this node id).
        let mut slot = self.endpoint.lock().await;
        if let Some(old) = slot.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), old.close()).await;
        }
    }

    // -- state --

    /// Updates a host's info and tells every window.
    fn update_info(&self, app: &AppHandle, id: &str, f: impl FnOnce(&mut HostInfo)) {
        let info = {
            let mut conns = self.lock();
            let Some(conn) = conns.get_mut(id) else { return };
            f(&mut conn.info);
            conn.info.clone()
        };
        let _ = app.emit(EVT_STATE, info);
    }

    fn set_status(&self, app: &AppHandle, id: &str, status: HostStatus, error: Option<String>) {
        self.update_info(app, id, |info| {
            info.status = status;
            info.error = error;
            if status != HostStatus::Online {
                info.route = None;
            }
        });
    }

    /// Tells the windows the path the link of `id` is on, when it is news.
    fn set_route(&self, app: &AppHandle, id: &str, route: Option<flowcode_remote_net::Route>) {
        let Some(route) = route else { return };
        let known = self.lock().get(id).is_none_or(|c| c.info.route.as_ref().is_some_and(|old| !old.differs(&route)));
        if !known {
            self.update_info(app, id, |info| info.route = Some(route));
        }
    }

    /// The connection record for `pairing`, created offline on first use.
    fn ensure_conn(&self, pairing: &Pairing) {
        let info = HostInfo::offline(pairing);
        self.lock().entry(info.id.clone()).or_insert_with(|| Conn::new(info));
    }

    // -- loop lifecycle --

    /// Stops the host's loop (if any) and drops its outbound queue and streams.
    fn stop_host(&self, id: &str) {
        let mut conns = self.lock();
        if let Some(conn) = conns.get_mut(id) {
            conn.generation += 1;
            conn.out = None;
            conn.quic = None;
            conn.clear_streams();
            if let Some(task) = conn.task.take() {
                task.abort();
            }
        }
        drop(conns);
        self.close_tunnels(id);
    }

    /// Starts the host's loop unless one is running (`only_if_idle`), else
    /// replaces it. Checked and started under one lock so two callers at once
    /// cannot abort each other's dial. `initial` is a session `pair` already
    /// established.
    fn start_host(self: &Arc<Self>, app: &AppHandle, pairing: &Pairing, initial: Option<Session>, only_if_idle: bool) {
        self.ensure_conn(pairing);
        let id = link::computer_id(&pairing.node);
        let mut conns = self.lock();
        let Some(conn) = conns.get_mut(&id) else { return };
        if only_if_idle && conn.task.is_some() {
            return;
        }
        conn.generation += 1;
        let generation = conn.generation;
        if let Some(task) = conn.task.take() {
            task.abort();
        }
        let (clients, app, task_id) = (Arc::clone(self), app.clone(), id.clone());
        conn.task = Some(tauri::async_runtime::spawn(async move {
            host::host_loop(&app, &clients, &task_id, initial).await;
            let mut conns = clients.lock();
            if let Some(conn) = conns.get_mut(&task_id).filter(|c| c.generation == generation) {
                conn.task = None;
                conn.out = None;
                conn.quic = None;
                conn.clear_streams();
            }
            drop(conns);
            clients.close_tunnels(&task_id);
        }));
    }

    /// Whether some host other than `id` has a live link on the endpoint.
    fn other_online(&self, id: &str) -> bool {
        // A host that is dialling right now (Connecting, no error yet) counts too.
        self.lock().iter().any(|(k, c)| k != id && (c.info.status == HostStatus::Online || (c.info.status == HostStatus::Connecting && c.info.error.is_none())))
    }
}

// ---- commands --------------------------------------------------------------

fn is_self(remote: &RemoteState, node: &str) -> bool {
    remote.node_id().is_some_and(|own| own == link::computer_id(node))
}

/// Every paired PC with its live status (offline when no link was started).
// Reading hosts.json is a DPAPI call: it runs on the blocking pool.
#[tauri::command]
pub async fn remote_hosts(clients: State<'_, Arc<RemoteClients>>) -> Result<Vec<HostInfo>, String> {
    let clients = Arc::clone(clients.inner());
    crate::blocking(move || {
        let hosts = clients.load_hosts()?;
        let conns = clients.lock();
        Ok(hosts
            .iter()
            .map(|p| conns.get(&link::computer_id(&p.node)).map_or_else(|| HostInfo::offline(p), |c| c.info.clone()))
            .collect())
    })
    .await
}

/// What a pairing link points at, to ask "connect to <host>?" before pairing.
#[tauri::command]
pub fn remote_host_inspect(remote: State<'_, RemoteState>, ticket: String) -> Result<HostInspect, String> {
    let (host_name, fingerprint) = link::inspect_ticket(&ticket)?;
    let host_name = host::clean_peer_name(&host_name, "Flowcode");
    let parsed = PairingTicket::parse(&ticket).map_err(|e| e.to_string())?;
    Ok(HostInspect { host_name, fingerprint, is_self: is_self(&remote, &parsed.node) })
}

/// Fingerprint of this desktop's client node id; the other PC shows the same
/// one in its confirm dialog, so the user can compare.
#[tauri::command]
pub async fn remote_host_fingerprint(clients: State<'_, Arc<RemoteClients>>) -> Result<String, String> {
    let endpoint = clients.endpoint().await?;
    Ok(flowcode_remote_proto::node_fingerprint(&endpoint.id().to_string()))
}

#[tauri::command]
pub async fn remote_host_pair(
    app: AppHandle,
    clients: State<'_, Arc<RemoteClients>>,
    remote: State<'_, RemoteState>,
    ticket: String,
    device_name: String,
) -> Result<HostInfo, String> {
    let clients = Arc::clone(&clients);
    // A second pair while one waits for the other PC's confirmation is refused
    // before it can touch any state.
    if clients.pairing.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err("a pairing is already in progress".into());
    }
    let _guard = PairGuard(&clients.pairing);
    // Registered before anything else: a cancel that lands before the select
    // below first polls it must still count.
    let cancelled = clients.pair_cancel.notified();
    tokio::pin!(cancelled);
    cancelled.as_mut().enable();
    let parsed = PairingTicket::parse(&ticket).map_err(|e| e.to_string())?;
    let device_name = device_name.trim().to_string();
    if device_name.is_empty() {
        return Err("device name is empty".into());
    }
    if is_self(&remote, &parsed.node) {
        return Err("this is the same computer".into());
    }
    // Checked before the other PC registers this one: failing after the
    // handshake would leave an orphan device there.
    clients.load_hosts()?;
    // A link with no code (a host with accounts, where the account logs in instead): remembered as it is, and the
    // first connection answers `login_required` (see `remote_host_login`).
    if parsed.code.is_empty() {
        let host_name = host::clean_peer_name(&parsed.host, "Flowcode");
        let pairing = Pairing { node: parsed.node, token: String::new(), host_name, device_name, relay: parsed.relay, relay_next: None };
        let id = link::computer_id(&pairing.node);
        clients.modify_hosts(|list| {
            list.retain(|p| link::computer_id(&p.node) != id);
            list.push(pairing.clone());
        })?;
        clients.ensure_conn(&pairing);
        clients.update_info(&app, &id, |info| {
            info.host_name = pairing.host_name.clone();
            info.device_name = pairing.device_name.clone();
        });
        let _ = app.emit(EVT_LIST, ());
        clients.start_host(&app, &pairing, None, false);
        let info = clients.lock().get(&id).map(|c| c.info.clone());
        return info.ok_or_else(|| "the computer vanished".to_string());
    }
    let result = tokio::select! {
        r = async {
            let endpoint = clients.endpoint().await.map_err(LinkError::Transient)?;
            let device_name = device_name.clone();
            link::handshake_with(&endpoint, &parsed.node, parsed.relay.as_slice(), link::DIAL_TIMEOUT, ClientMsg::Pair { code: parsed.code.clone(), device_name }, || {}, |_| {}).await
        } => Some(r),
        _ = &mut cancelled => None,
    };
    let session = match result {
        Some(Ok(s)) => s,
        Some(Err(e)) => return Err(e.message().to_string()),
        None => return Err("cancelled".into()),
    };
    let token = session.token.clone().ok_or_else(|| "the computer did not issue a token".to_string())?;
    // What the other PC says is shown as is in the list: cleaned first, with
    // the ticket's own host name / the name we asked for when nothing is left.
    let host_name = host::clean_peer_name(&session.host_name, &host::clean_peer_name(&parsed.host, "Flowcode"));
    let device_name = host::clean_peer_name(&session.device_name, &device_name);
    let pairing = Pairing { node: parsed.node, token, host_name, device_name, relay: parsed.relay, relay_next: None };
    let id = link::computer_id(&pairing.node);
    // Paired again with a known PC replaces its entry (new token).
    clients.modify_hosts(|list| {
        list.retain(|p| link::computer_id(&p.node) != id);
        list.push(pairing.clone());
    })?;
    // A fresh pairing resets what the record knew (name, error).
    clients.ensure_conn(&pairing);
    clients.update_info(&app, &id, |info| {
        info.host_name = pairing.host_name.clone();
        info.device_name = pairing.device_name.clone();
    });
    let _ = app.emit(EVT_LIST, ());
    clients.start_host(&app, &pairing, Some(session), false);
    let info = clients.lock().get(&id).map(|c| c.info.clone());
    info.ok_or_else(|| "the computer vanished".to_string())
}

/// Logs in to a PC whose host has accounts, where the connection answered `login_required`: the account's name and
/// password are traded for a device token, stored as a pairing is. Errors: `invalid`, `disabled`, `rate:<seconds>`.
#[tauri::command]
pub async fn remote_host_login(app: AppHandle, clients: State<'_, Arc<RemoteClients>>, host_id: String, name: String, password: String) -> Result<(), String> {
    let clients = Arc::clone(clients.inner());
    let pairing = { let c = Arc::clone(&clients); let id = host_id.clone(); crate::blocking(move || c.pairing_of(&id)).await? }.ok_or_else(|| "unknown computer".to_string())?;
    let endpoint = clients.endpoint().await?;
    let login = ClientMsg::Login { user: name.trim().to_string(), password, device_name: pairing.device_name.clone() };
    let session = link::handshake_with(&endpoint, &pairing.node, &pairing.relays(), link::DIAL_TIMEOUT, login, || {}, |_| {}).await.map_err(|e| e.message().to_string())?;
    let token = session.token.clone().ok_or_else(|| "the computer did not issue a token".to_string())?;
    let host_name = host::clean_peer_name(&session.host_name, &pairing.host_name);
    let updated = Pairing { token, host_name, ..pairing };
    let id = link::computer_id(&updated.node);
    // By node id: the stored address may have been refreshed meanwhile (`remember_relay`).
    let (host, replacement) = (id.clone(), updated.clone());
    { let c = Arc::clone(&clients); crate::blocking(move || c.modify_hosts(|list| { if let Some(p) = list.iter_mut().find(|p| link::computer_id(&p.node) == host) { *p = replacement; } })).await?; }
    clients.ensure_conn(&updated);
    clients.update_info(&app, &id, |info| { info.host_name = updated.host_name.clone(); info.error = None; });
    let _ = app.emit(EVT_LIST, ());
    clients.start_host(&app, &updated, Some(session), false);
    Ok(())
}

/// "Cancel" on the waiting page: stops a pair that waits for the other PC.
#[tauri::command]
pub fn remote_host_cancel_pair(clients: State<'_, Arc<RemoteClients>>) {
    clients.pair_cancel.notify_waiters();
}

/// Starts the host's reconnect loop; harmless when it already runs (it
/// republishes the state and ends a backoff sleep early).
// Reading hosts.json is a DPAPI call: it runs on the blocking pool.
#[tauri::command]
pub async fn remote_host_connect(app: AppHandle, clients: State<'_, Arc<RemoteClients>>, id: String) -> Result<(), String> {
    let clients = Arc::clone(clients.inner());
    crate::blocking(move || connect_blocking(app, clients, id)).await
}

fn connect_blocking(app: AppHandle, clients: Arc<RemoteClients>, id: String) -> Result<(), String> {
    let pairing = clients.pairing_of(&id)?.ok_or_else(|| "unknown computer".to_string())?;
    clients.ensure_conn(&pairing);
    let (running, info, retry) = {
        let conns = clients.lock();
        let conn = conns.get(&id).ok_or_else(|| "unknown computer".to_string())?;
        (conn.task.is_some(), conn.info.clone(), Arc::clone(&conn.retry))
    };
    if running {
        retry.notify_waiters();
        let _ = app.emit(EVT_STATE, info);
        return Ok(());
    }
    clients.start_host(&app, &pairing, None, true);
    Ok(())
}

#[tauri::command]
pub fn remote_host_disconnect(app: AppHandle, clients: State<'_, Arc<RemoteClients>>, id: String) {
    clients.stop_host(&id);
    clients.set_status(&app, &id, HostStatus::Offline, None);
}

#[tauri::command]
pub async fn remote_host_forget(app: AppHandle, clients: State<'_, Arc<RemoteClients>>, id: String) -> Result<(), String> {
    let clients = Arc::clone(clients.inner());
    crate::blocking(move || forget_blocking(app, clients, id)).await
}

fn forget_blocking(app: AppHandle, clients: Arc<RemoteClients>, id: String) -> Result<(), String> {
    // Pairing first: a loop that redials meanwhile finds it gone and stops.
    let removed = clients.modify_hosts(|list| list.retain(|p| link::computer_id(&p.node) != id));
    clients.stop_host(&id);
    clients.lock().remove(&id);
    clients.forget_tunnel_ports(&id);
    removed?;
    let _ = app.emit(EVT_LIST, ());
    Ok(())
}

#[tauri::command]
pub fn remote_host_send(window: Window, clients: State<'_, Arc<RemoteClients>>, id: String, msg: serde_json::Value) -> Result<(), String> {
    let msg: ClientMsg = serde_json::from_value(msg).map_err(|e| format!("invalid message: {e}"))?;
    // Handshake messages are the Rust side's business only.
    if matches!(msg, ClientMsg::Pair { .. } | ClientMsg::Auth { .. } | ClientMsg::RelayAck { .. }) {
        return Err("handshake messages cannot be sent".into());
    }
    // Several windows may view the same stream: every open is forwarded (each
    // opener needs the snapshot), but the server only hears about the close
    // of the last one.
    // Before taking the connections lock: no other lock is waited on while it is held.
    if window.app_handle().get_window(window.label()).is_none() {
        return Err("window closed".into());
    }
    let pending = {
        let mut conns = clients.lock();
        let conn = conns.get_mut(&id).ok_or_else(|| "not connected".to_string())?;
        let mut pending = None;
        for part in split_input(msg) {
            pending = send_owned(conn, window.label(), part)?;
        }
        pending
    };
    if let Some(close) = pending {
        clients.defer_close(id, close);
    }
    Ok(())
}

/// A big paste goes out as several `Input`s, none over what the other PC accepts, cut at character boundaries.
fn split_input(msg: ClientMsg) -> Vec<ClientMsg> {
    let ClientMsg::Input { pty_id, data } = msg else { return vec![msg] };
    let max = flowcode_remote_proto::MAX_INPUT_BYTES;
    if data.len() <= max {
        return vec![ClientMsg::Input { pty_id, data }];
    }
    let mut parts = Vec::new();
    let mut rest = data.as_str();
    while !rest.is_empty() {
        let mut end = rest.len().min(max);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let (head, tail) = rest.split_at(end);
        parts.push(ClientMsg::Input { pty_id: pty_id.clone(), data: head.to_string() });
        rest = tail;
    }
    parts
}

/// The latest replayable messages of a host, for a window that mounts (or
/// reloads) after they were sent.
#[tauri::command]
pub fn remote_host_cached(clients: State<'_, Arc<RemoteClients>>, id: String) -> Vec<ServerMsg> {
    clients.lock().get(&id).map(|c| c.cache.iter().map(|(_, m)| m.clone()).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_are_counted_and_only_the_last_close_counts() {
        let mut map = HashMap::new();
        track_open(&mut map, "main", "p1");
        track_open(&mut map, "main", "p1");
        track_open(&mut map, "other", "p1");
        assert!(!track_close(&mut map, "main", "p1"));
        assert!(!track_close(&mut map, "other", "p1"));
        assert!(track_close(&mut map, "main", "p1"));
        assert!(map.is_empty());
    }

    #[test]
    fn closing_something_not_open_is_a_no_op() {
        let mut map = HashMap::new();
        assert!(!track_close(&mut map, "main", "ghost"));
        track_open(&mut map, "main", "a");
        assert!(!track_close(&mut map, "main", "b"));
        assert!(!track_close(&mut map, "other", "a"));
        assert_eq!(map["a"]["main"], 1);
    }

    #[test]
    fn destroying_a_window_releases_all_its_references_but_keeps_other_viewers() {
        let mut map = HashMap::new();
        track_open(&mut map, "main", "shared");
        track_open(&mut map, "main", "shared");
        track_open(&mut map, "other", "shared");
        track_open(&mut map, "main", "private");
        assert_eq!(forget_owner(&mut map, "main"), vec!["private"]);
        assert_eq!(map["shared"]["other"], 1);
        assert_eq!(map["shared"].len(), 1);
        assert_eq!(forget_owner(&mut map, "other"), vec!["shared"]);
        assert!(map.is_empty());
        assert!(forget_owner(&mut map, "main").is_empty());
    }

    fn queued_conn(capacity: usize) -> (Conn, mpsc::Sender<ClientMsg>, mpsc::Receiver<ClientMsg>) {
        let (out, recv) = mpsc::channel(capacity);
        let mut conn = Conn::new(HostInfo {
            id: "host".into(), host_name: "PC".into(), device_name: "me".into(),
            status: HostStatus::Online, error: None, caps: vec![], app_version: None, user: None, route: None, link: 0,
        });
        conn.out = Some(out.clone());
        (conn, out, recv)
    }

    #[test]
    fn failed_opens_never_change_stream_ownership() {
        let (mut conn, out, mut recv) = queued_conn(1);
        out.try_send(ClientMsg::Ping).unwrap();
        let msg = ClientMsg::Open { pty_id: "p".into(), cols: None, rows: None };
        assert_eq!(send_owned(&mut conn, "main", msg.clone()).err().as_deref(), Some("busy"));
        assert!(conn.ptys.is_empty());
        assert_eq!(recv.try_recv().unwrap(), ClientMsg::Ping);
        assert!(send_owned(&mut conn, "main", msg).is_ok());
        assert_eq!(conn.ptys["p"]["main"], 1);
    }

    #[test]
    fn only_a_final_owned_close_is_forwarded() {
        let (mut conn, _, mut recv) = queued_conn(4);
        let msg = ClientMsg::ChatOpen { chat_id: "c".into(), after_seq: 0, paged: false };
        send_owned(&mut conn, "main", msg.clone()).unwrap();
        send_owned(&mut conn, "other", msg).unwrap();
        recv.try_recv().unwrap();
        recv.try_recv().unwrap();
        send_owned(&mut conn, "ghost", ClientMsg::ChatClose { chat_id: "c".into() }).unwrap();
        send_owned(&mut conn, "main", ClientMsg::ChatClose { chat_id: "c".into() }).unwrap();
        assert!(recv.try_recv().is_err());
        send_owned(&mut conn, "other", ClientMsg::ChatClose { chat_id: "c".into() }).unwrap();
        assert_eq!(recv.try_recv().unwrap(), ClientMsg::ChatClose { chat_id: "c".into() });
        assert!(conn.chats.is_empty());
    }

    #[test]
    fn a_full_queue_defers_the_final_close_until_room_is_available() {
        let (mut conn, out, mut recv) = queued_conn(1);
        track_open(&mut conn.ptys, "main", "p");
        out.try_send(ClientMsg::Ping).unwrap();
        let close = send_owned(&mut conn, "main", ClientMsg::Close { pty_id: "p".into() }).unwrap().unwrap();
        assert!(conn.ptys.is_empty());
        assert!(conn.pending_closes.contains(&Stream::Pty("p".into())));
        recv.try_recv().unwrap();
        let permit = out.clone().try_reserve_owned().unwrap();
        complete_close(&mut conn, &close.out, close.stream, permit);
        assert_eq!(recv.try_recv().unwrap(), ClientMsg::Close { pty_id: "p".into() });
        assert!(conn.pending_closes.is_empty());
    }

    #[test]
    fn a_deferred_close_does_not_close_a_reopened_stream_or_a_new_link() {
        let (mut conn, out, mut recv) = queued_conn(2);
        let stream = Stream::Chat("c".into());
        conn.pending_closes.insert(stream.clone());
        track_open(&mut conn.chats, "other", "c");
        complete_close(&mut conn, &out, stream.clone(), out.clone().try_reserve_owned().unwrap());
        assert!(recv.try_recv().is_err());
        assert!(conn.pending_closes.is_empty());

        conn.clear_streams();
        let (replacement, mut replacement_recv) = mpsc::channel(1);
        conn.out = Some(replacement);
        complete_close(&mut conn, &out, stream, out.clone().try_reserve_owned().unwrap());
        assert!(recv.try_recv().is_err());
        assert!(replacement_recv.try_recv().is_err());
    }

    #[test]
    fn big_input_is_split_within_the_limit_at_char_boundaries() {
        let max = flowcode_remote_proto::MAX_INPUT_BYTES;
        let small = ClientMsg::Input { pty_id: "p".into(), data: "ls\r".into() };
        assert_eq!(split_input(small.clone()), vec![small]);
        // 3-byte chars never divide the limit evenly.
        let data = "\u{20ac}".repeat(max);
        let parts = split_input(ClientMsg::Input { pty_id: "p".into(), data: data.clone() });
        assert!(parts.len() >= 3);
        let mut joined = String::new();
        for part in parts {
            let ClientMsg::Input { pty_id, data } = part else { panic!("not input") };
            assert_eq!(pty_id, "p");
            assert!(data.len() <= max && !data.is_empty());
            joined.push_str(&data);
        }
        assert_eq!(joined, data);
        let ping = ClientMsg::Ping;
        assert_eq!(split_input(ping.clone()), vec![ping]);
    }

    #[test]
    fn host_info_serializes_camel_case_with_lowercase_status() {
        let info = HostInfo {
            id: "n".into(),
            host_name: "PC".into(),
            device_name: "me".into(),
            status: HostStatus::Connecting,
            error: None,
            caps: vec!["compress".into()],
            app_version: None,
            user: None, route: None,
            link: 3,
        };
        let json = serde_json::to_value(&info).unwrap();
        assert_eq!(json["status"], "connecting");
        assert_eq!(json["hostName"], "PC");
        assert_eq!(json["deviceName"], "me");
        assert!(json.get("error").is_none());
        assert!(json.get("appVersion").is_none());
        assert_eq!(json["link"], 3);
        let json = serde_json::to_value(HostInfo { error: Some("x".into()), app_version: Some("1".into()), status: HostStatus::Online, ..info }).unwrap();
        assert_eq!(json["status"], "online");
        assert_eq!(json["error"], "x");
        assert_eq!(json["appVersion"], "1");
    }

    #[test]
    fn the_cache_keeps_only_the_last_message_of_each_kind() {
        let mut cache = Vec::new();
        cache_put(&mut cache, &ServerMsg::Tabs { tabs: vec![] });
        cache_put(&mut cache, &ServerMsg::Settings { settings: serde_json::json!({ "a": 1 }) });
        cache_put(&mut cache, &ServerMsg::Settings { settings: serde_json::json!({ "a": 2 }) });
        cache_put(&mut cache, &ServerMsg::Pong);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache[1].1, ServerMsg::Settings { settings: serde_json::json!({ "a": 2 }) });
    }
}
