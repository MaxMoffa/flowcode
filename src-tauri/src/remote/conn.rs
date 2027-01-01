//! One authenticated connection: its loop and the state it carries.

use super::*;

/// What a connection speaks over: iroh streams (phones and PC clients) or a
/// browser's WebSocket, already split (see `web`).
pub(super) enum Wire {
    Iroh { connection: Connection, send: SendStream, recv: RecvStream },
    Web { sink: web::BoxSink, stream: web::BoxStream, stop: Arc<tokio::sync::Notify> },
}

pub(super) async fn run_connection(
    shared: Arc<Shared>,
    connection: &Connection,
    shutdown: watch::Receiver<bool>,
    admitted: Admitted,
) -> String {
    let Admitted { device, token, send, recv } = admitted;
    run_link(shared, Wire::Iroh { connection: connection.clone(), send, recv }, shutdown, device, token).await
}

/// The loop of one admitted connection, whatever carries it.
pub(super) async fn run_link(
    shared: Arc<Shared>,
    wire: Wire,
    mut shutdown: watch::Receiver<bool>,
    device: Device,
    token: Option<String>,
) -> String {
    shared.touch_device(&device.id);
    let user = device.user.clone();
    let iroh_user_ready = user.is_some() && matches!(wire, Wire::Iroh { .. }) && crate::headless::users_mode();
    // A new pairing was announced when confirmed (a browser has none).
    if token.is_none() && matches!(wire, Wire::Iroh { .. }) && shared.is_fresh_connect(&device.id) {
        let body = format!("{} {}", device.name, tr("ha aperto l'accesso remoto", "opened remote access"));
        shared.notify(tr("Dispositivo connesso", "Device connected").to_string(), body);
    }

    let (kick_tx, mut kick_rx) = watch::channel(None);
    let link = match &wire {
        Wire::Iroh { connection, .. } => Link::Iroh(connection.clone()),
        Wire::Web { stop, .. } => Link::Web(Arc::clone(stop)),
    };
    let conn_id = shared.register_conn(&device.id, device.user.clone(), kick_tx, link);

    let (out_tx, out_rx) = mpsc::channel::<ServerMsg>(OUT_QUEUE);
    let compress = Arc::new(AtomicBool::new(false));
    let (in_tx, mut in_rx) = mpsc::channel::<ClientMsg>(IN_QUEUE);
    let (mut writer, mut reader, previews, iroh, web_stop) = match wire {
        Wire::Iroh { connection, send, recv } => {
            let writer = tokio::spawn(write_task(send, out_rx, Arc::clone(&compress)));
            let reader = tokio::spawn(read_task(recv, in_tx, out_tx.clone(), compress));
            // Every stream after the control one is a preview stream (in-app browser).
            let previews = preview::spawn_accept_loop(connection.clone(), Arc::clone(&shared), conn_id);
            (writer, reader, Some(previews), Some(connection), None)
        }
        Wire::Web { sink, stream, stop } => {
            let writer = tokio::spawn(web::write_task(sink, out_rx));
            let reader = tokio::spawn(web::read_task(stream, in_tx, out_tx.clone()));
            (writer, reader, None, None, Some(stop))
        }
    };

    let mut tabs_rx = shared.tabs.subscribe();
    let mut usage_rx = shared.usage.subscribe();
    let mut actions_rx = shared.actions.subscribe();
    let mut settings_rx = shared.settings.subscribe();
    let mut browser_tabs_rx = shared.browser_tabs.subscribe();
    let mut update_rx = shared.update.subscribe();
    let mut profiles_rx = shared.profiles.subscribe();
    let mut notices_rx = shared.notices.subscribe();
    let mut relay_rx = shared.relay.changed.subscribe();
    let mut chats_rx = shared.app.state::<ChatState>().watch_changes();
    let mut conn = Conn {
        shared: Arc::clone(&shared),
        id: conn_id,
        out_tx,
        user,
        overflow: AtomicBool::new(false),
        subs: HashMap::new(),
        chat_subs: HashMap::new(),
        paused_chats: Vec::new(),
        paused_ptys: Vec::new(),
        last_tabs: Vec::new(),
        last_chats: Vec::new(),
        background: false,
        input_error_at: None,
        auth_alive: Arc::new(AtomicBool::new(true)),
        auth_requests: Arc::new(AtomicUsize::new(0)),
        auth_supported: false,
        resized_supported: false,
        relay_supported: false,
        tasks: ConnTasks::default(),
    };
    if let Some(token) = token {
        conn.send(ServerMsg::Paired { token, device_name: device.name.clone() });
    }
    conn.send(ServerMsg::Ready {
        device_name: device.name.clone(),
        host_name: shared.host_name(),
        app_version: Some(env!("CARGO_PKG_VERSION").to_string()),
        proto: Some(proto::PROTOCOL_VERSION),
        caps: ready_caps(),
        user: conn.ready_user(),
    });
    // A desktop app takes the first `ready` for its handshake and never shows it: it hears who it is once more.
    if iroh_user_ready {
        conn.send(ServerMsg::Ready {
            device_name: device.name.clone(),
            host_name: shared.host_name(),
            app_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            proto: Some(proto::PROTOCOL_VERSION),
            caps: ready_caps(),
            user: conn.ready_user(),
        });
    }
    conn.send(ServerMsg::Usage { items: usage_rx.borrow_and_update().clone() });
    conn.send(ServerMsg::Actions { actions: actions_rx.borrow_and_update().clone() });
    // A headless host shows each account its own settings: read them (as the account) before the first send.
    crate::homectx::scope(conn.home(), crate::headless::settings::load(conn.user.as_deref())).await;
    let settings = conn.shown_settings(settings_rx.borrow_and_update().clone());
    if !settings.is_null() {
        conn.send(ServerMsg::Settings { settings });
    }
    let browser_tabs = browser_tabs_rx.borrow_and_update().clone();
    // Browser tabs belong to a window's user; a host with accounts has no window, so nobody gets them.
    if !browser_tabs.is_null() && !crate::headless::users_mode() {
        conn.send(ServerMsg::BrowserTabs { tabs: browser_tabs });
    }
    let allowed = lock(&shared.config).allow_phone_update;
    if let Some(msg) = update_msg(&update_rx.borrow_and_update(), allowed) {
        conn.send(msg);
    }
    let host_profiles = !crate::headless::users_mode();
    let published = profiles_msg(&profiles_rx.borrow_and_update());
    match (host_profiles, published) {
        (true, Some(msg)) => conn.send(msg),
        (true, None) => {}
        // A host with accounts: this account's own, not the host's.
        (false, _) => conn.feed_profiles(),
    }
    // Tabs right behind `Ready`, so the phone needn't wait for a `list` round
    // trip (an older phone asks anyway and gets the same list again). A list
    // older than `TABS_CACHE` (none was connected for a while) is rebuilt.
    conn.last_tabs = conn.visible_tabs(shared.refresh_tabs(TABS_CACHE).await);
    tabs_rx.mark_unchanged();
    conn.send(ServerMsg::Tabs { tabs: conn.last_tabs.clone() });
    chats_rx.mark_unchanged();
    conn.last_chats = conn.visible_chats(shared.chat_infos());
    conn.send(ServerMsg::Chats { chats: conn.last_chats.clone() });
    conn.send_views();

    let mut tick = tokio::time::interval(TABS_INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // A finished `JoinHandle` must not be polled again (it panics), and the
    // `select!` below may be the one that saw it finish.
    let mut writer_done = false;
    let mut why = "phone closed the stream or the link broke";
    loop {
        tokio::select! {
            msg = in_rx.recv() => match msg {
                Some(msg) => {
                    let home = conn.home();
                    crate::homectx::scope(home, conn.handle(msg)).await
                }
                None => {
                    // The reader ended (it dropped the input queue): it says why.
                    if let Ok(reason) = (&mut reader).await {
                        why = reason;
                    }
                    break;
                }
            },
            _ = tick.tick() => {
                conn.prune_subs();
                // Turned off or removed while connected.
                if conn.user_gone() {
                    let message = tr("Account disattivato", "Account turned off").to_string();
                    conn.send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: true });
                    why = "account turned off";
                    break;
                }
            }
            // The refresh task published a list; only a different one goes out.
            Ok(()) = tabs_rx.changed() => {
                if !conn.background {
                    conn.push_tabs_if_changed();
                    // A window reporting its tabs may have given a chat its tab or its label.
                    conn.push_chats_if_changed();
                }
            }
            Ok(()) = chats_rx.changed() => {
                if !conn.background {
                    conn.push_chats_if_changed();
                }
            }
            // While the phone is in the background the arms below still
            // consume their channel (so it doesn't spin) but send nothing;
            // `Conn::set_background` catches the phone up afterwards.
            Ok(()) = usage_rx.changed() => {
                let items = usage_rx.borrow_and_update().clone();
                if !conn.background {
                    conn.send(ServerMsg::Usage { items });
                }
            }
            Ok(()) = actions_rx.changed() => {
                let actions = actions_rx.borrow_and_update().clone();
                if !conn.background {
                    conn.send(ServerMsg::Actions { actions });
                }
            }
            Ok(()) = settings_rx.changed() => {
                let settings = conn.shown_settings(settings_rx.borrow_and_update().clone());
                if !conn.background && !settings.is_null() {
                    conn.send(ServerMsg::Settings { settings });
                }
            }
            Ok(()) = browser_tabs_rx.changed() => {
                let tabs = browser_tabs_rx.borrow_and_update().clone();
                if !conn.background && !tabs.is_null() {
                    conn.send(ServerMsg::BrowserTabs { tabs });
                }
            }
            Ok(()) = update_rx.changed() => {
                let allowed = lock(&shared.config).allow_phone_update;
                let msg = update_msg(&update_rx.borrow_and_update(), allowed);
                if let (false, Some(msg)) = (conn.background, msg) {
                    conn.send(msg);
                }
            }
            Ok(()) = profiles_rx.changed() => {
                let msg = profiles_msg(&profiles_rx.borrow_and_update());
                if let Some(msg) = msg.filter(|_| !conn.background && host_profiles) {
                    conn.send(msg);
                }
            }
            // Also in the background: the computer waits for every device before it changes relay.
            Ok(()) = relay_rx.changed() => conn.send_host_relay(),
            // Lagging just drops the notifications missed; a closed channel
            // (never, `Shared` holds the sender) would only disable this arm.
            notice = notices_rx.recv() => match notice {
                Ok(msg) => {
                    if (!matches!(&msg, ServerMsg::ProviderAuthRequired { .. }) || conn.auth_supported) && conn.wants_notice(&msg) {
                        conn.send(msg);
                    }
                },
                Err(_) => continue,
            },
            _ = kick_rx.changed() => {
                if *kick_rx.borrow() == Some(Kick::Revoked) {
                    let message = tr("Dispositivo revocato", "Device revoked").to_string();
                    conn.send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: true });
                    why = "device revoked";
                } else {
                    // Recovery is transient: never make the phone forget pairing.
                    why = "connection replaced";
                }
                break;
            }
            _ = shutdown.changed() => {
                why = "remote access stopped";
                break;
            }
            // A newer connection of the same browser device replaced this one (never fires for iroh).
            _ = async { match &web_stop { Some(stop) => stop.notified().await, None => std::future::pending().await } } => {
                why = "connection replaced";
                break;
            }
            _ = &mut writer, if !writer_done => {
                writer_done = true;
                why = "write to the phone failed";
                break;
            }
        }
        // The phone stopped reading, or floods input: not worth keeping.
        if conn.overflow.load(Ordering::Relaxed) {
            why = "queue overflowed (phone not reading or flooding)";
            break;
        }
    }
    conn.shutdown();
    shared.release_all_sizes(conn_id);
    reader.abort();
    if let Some(previews) = previews {
        previews.abort();
    }
    shared.unregister_conn(conn_id);
    // Dropping `conn` closes the writer's channel: it flushes what is queued,
    // then finishes the stream. Give it a moment before closing the link.
    drop(conn);
    if !writer_done {
        let _ = tokio::time::timeout(Duration::from_secs(3), &mut writer).await;
    }
    // Read before closing ourselves: this is why QUIC itself saw it end (idle
    // timeout, the phone's close code, a reset) when it wasn't us.
    // A WebSocket's writer already sent the Close frame when its queue closed.
    let Some(connection) = iroh else { return why.to_string() };
    let quic = connection.close_reason().map_or_else(|| "still open".to_string(), |e| e.to_string());
    connection.close(0u32.into(), b"bye");
    format!("{why}; QUIC: {quic}")
}

pub(super) struct Conn {
    pub(super) shared: Arc<Shared>,
    pub(super) id: u64,
    /// The account of this connection on a host with accounts.
    pub(super) user: Option<String>,
    pub(super) out_tx: mpsc::Sender<ServerMsg>,
    /// Set when something couldn't be queued because the phone isn't keeping
    /// up; the connection loop then hangs up.
    pub(super) overflow: AtomicBool,
    /// pty id -> the task streaming it to this client.
    pub(super) subs: HashMap<String, tokio::task::JoinHandle<()>>,
    /// chat id -> the task streaming it to this client, and the last event it sent.
    pub(super) chat_subs: HashMap<String, (tokio::task::JoinHandle<()>, Arc<AtomicU64>)>,
    /// Chats followed when the phone went to the background, with the last
    /// event sent: the phone still counts them as open, so they resume by
    /// themselves when it comes back.
    pub(super) paused_chats: Vec<(String, u64)>,
    /// Terminals streamed when the phone went to the background. They are
    /// streamed again (fresh snapshot first) when it comes back, so a phone
    /// whose page never saw itself hidden doesn't stay on a frozen screen.
    pub(super) paused_ptys: Vec<String>,
    pub(super) last_tabs: Vec<Tab>,
    pub(super) last_chats: Vec<ChatInfo>,
    /// The phone said it is in the background: only notifications go out.
    pub(super) background: bool,
    /// The last input error reported (pty id, when): repeats for the same pty
    /// are held back for `INPUT_ERROR_QUIET`, or each keystroke would toast.
    pub(super) input_error_at: Option<(String, Instant)>,
    /// The connection owns its login processes, including a start still on the blocking pool.
    pub(super) auth_alive: Arc<AtomicBool>,
    pub(super) auth_requests: Arc<AtomicUsize>,
    pub(super) auth_supported: bool,
    /// The client advertised `resized`: it follows the size of the ptys it has open.
    pub(super) resized_supported: bool,
    /// The client advertised `hostRelay`: it keeps the relay this computer uses (see `relay`).
    pub(super) relay_supported: bool,
    /// Per-request tasks, aborted with the connection.
    pub(super) tasks: ConnTasks,
}

/// Chat image requests waiting or running for one connection.
const IMAGE_QUEUE: usize = 16;
/// Chat images read and queued at once for one connection.
const IMAGE_CONN_SLOTS: usize = 2;

/// The detached tasks one connection started for its requests, so they end with it
/// (they would otherwise run on, then find the queue closed), and the kinds of
/// request already running (a polling client doesn't stack the same heavy one).
pub(super) struct ConnTasks {
    handles: std::sync::Mutex<Vec<tokio::task::AbortHandle>>,
    lanes: std::sync::Mutex<HashMap<&'static str, Arc<Lane>>>,
    pub(super) image_queue: Arc<tokio::sync::Semaphore>,
    pub(super) image_slots: Arc<tokio::sync::Semaphore>,
}

impl Default for ConnTasks {
    fn default() -> Self {
        Self {
            handles: Default::default(),
            lanes: Default::default(),
            image_queue: Arc::new(tokio::sync::Semaphore::new(IMAGE_QUEUE)),
            image_slots: Arc::new(tokio::sync::Semaphore::new(IMAGE_CONN_SLOTS)),
        }
    }
}

/// One request kind of one connection: a turn at a time, and how many are running or waiting.
struct Lane {
    turn: tokio::sync::Semaphore,
    queued: AtomicUsize,
}

struct LaneGuard(Arc<Lane>);

impl Drop for LaneGuard {
    fn drop(&mut self) {
        self.0.queued.fetch_sub(1, Ordering::AcqRel);
    }
}

/// What `ready` advertises: the protocol's capabilities, fitted to what this host is.
fn ready_caps() -> Vec<String> {
    let headless = crate::headless::active();
    proto::CAPABILITIES
        .iter()
        // Handing a chat over, or showing a saved one in a chat's tab, is done by a window, which a headless host has none of.
        .filter(|c| !matches!(**c, "chatHandoff" | "chatInTab") || !headless)
        .map(|c| c.to_string())
        .chain(crate::headless::users_mode().then(|| "users".to_string()))
        .chain(agent_admin_cap())
        // Not in `CAPABILITIES`: only a headless host reports how a new tab goes, a desktop never does.
        .chain(headless.then(|| "tabOpen".to_string()))
        .collect()
}

/// `agentAdmin`: a host with accounts and a shared agent install the administrators manage.
fn agent_admin_cap() -> Option<String> {
    (crate::headless::users_mode() && crate::headless::agents_prefix::available().is_some()).then(|| "agentAdmin".to_string())
}

impl Conn {
    /// Queues a message without waiting: a full queue means the phone stopped
    /// reading, which ends the connection (see `overflow`).
    pub(super) fn send(&self, msg: ServerMsg) {
        if let Err(mpsc::error::TrySendError::Full(_)) = self.out_tx.try_send(msg) {
            self.overflow.store(true, Ordering::Relaxed);
        }
    }

    /// Starts a request task that ends with the connection.
    pub(super) fn spawn_task<F>(&self, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        // The work of an account's request reads that account's home (see `homectx`).
        let handle = tokio::spawn(crate::homectx::scope(crate::homectx::current(), fut)).abort_handle();
        let mut handles = self.tasks.handles.lock().unwrap_or_else(|e| e.into_inner());
        handles.retain(|h| !h.is_finished());
        handles.push(handle);
    }

    /// Like `spawn_task`, but of one `kind` only one request runs at a time. A
    /// request that arrives meanwhile waits its turn, up to `waiting` of them;
    /// past that it is dropped (the client's own timeout or next poll covers it).
    pub(super) fn spawn_guarded<F>(&self, kind: &'static str, waiting: usize, fut: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        let lane = {
            let mut lanes = self.tasks.lanes.lock().unwrap_or_else(|e| e.into_inner());
            let lane = Arc::clone(lanes.entry(kind).or_insert_with(|| Arc::new(Lane { turn: tokio::sync::Semaphore::new(1), queued: std::sync::atomic::AtomicUsize::new(0) })));
            // `queued` counts the running one and the waiting ones.
            if lane.queued.fetch_add(1, Ordering::AcqRel) > waiting {
                lane.queued.fetch_sub(1, Ordering::AcqRel);
                return;
            }
            lane
        };
        self.spawn_task(async move {
            let _leave = LaneGuard(Arc::clone(&lane));
            let Ok(_turn) = lane.turn.acquire().await else { return };
            fut.await;
        });
    }

    /// Tells the leader window a phone wants an update check / install.
    pub(super) fn emit_update_event(&self, event: &str) {
        let Some(window) = self.shared.default_window() else {
            self.error(tr("Nessuna finestra aperta", "No window is open"), None);
            return;
        };
        let _ = self.shared.app.emit_to(window.as_str(), event, ());
    }

    /// The published settings as this connection's account sees them (see `headless::settings`).
    pub(super) fn shown_settings(&self, base: serde_json::Value) -> serde_json::Value {
        crate::headless::settings::effective(&base, self.user.as_deref())
    }

    pub(super) fn error(&self, message: &str, pty_id: Option<String>) {
        self.send(ServerMsg::Error { message: message.to_string(), pty_id, chat_id: None, fatal: false });
    }

    /// An error about one chat's request: the chat id lets the client settle that chat's state.
    pub(super) fn chat_error(&self, message: &str, chat_id: &str) {
        self.send(ServerMsg::Error { message: message.to_string(), pty_id: None, chat_id: Some(chat_id.to_string()), fatal: false });
    }

    /// Forgets streams that ended on their own (the program exited), with
    /// everything tied to them.
    pub(super) fn prune_subs(&mut self) {
        let ended: Vec<String> = self.subs.iter().filter(|(_, task)| task.is_finished()).map(|(p, _)| p.clone()).collect();
        for pty_id in ended {
            self.subs.remove(&pty_id);
            self.shared.release_size(&pty_id, self.id);
        }
        self.chat_subs.retain(|_, (task, _)| !task.is_finished());
    }

    /// Stops every task this connection started.
    pub(super) fn shutdown(&mut self) {
        self.auth_alive.store(false, Ordering::Release);
        dictation::cancel_all(self.id);
        for label in explorer::search_labels(self.id) {
            crate::fs::forget_search_label(&label);
        }
        crate::provider_auth::cancel_owner(&self.auth_owner());
        for (_, task) in self.subs.drain() {
            task.abort();
        }
        for (_, (task, _)) in self.chat_subs.drain() {
            task.abort();
        }
        for handle in self.tasks.handles.lock().unwrap_or_else(|e| e.into_inner()).drain(..) {
            handle.abort();
        }
    }

    /// `profile` on a host without windows: `login` starts the provider sign-in of `cli` for profile `id` (the same
    /// flow as `providerauth`, answered with a `providerauth` message whose request id is `profile-login:<cli>`)
    /// and `logout` signs it out, both as the connection's account. Anything else is refused.
    pub(super) fn headless_profile(&self, op: String, id: Option<String>, cli: Option<String>) {
        let profile = id.filter(|p| !p.is_empty());
        let (Some(cli), "login" | "logout") = (cli, op.as_str()) else {
            self.error(tr("Gestione profili non disponibile su questo host", "Profile management is not available on this host"), None);
            return;
        };
        if op == "login" {
            self.provider_auth(format!("profile-login:{cli}"), serde_json::json!({ "op": "start", "cli": cli, "profile": profile, "method": "browser" }));
            return;
        }
        let (app, out, home) = (self.shared.app.clone(), self.out_tx.clone(), self.home());
        self.spawn_task(async move {
            if let Err(e) = crate::profiles::profile_logout(app.clone(), profile, cli).await {
                eprintln!("headless: profile logout: {e}");
                let _ = out.send(ServerMsg::Error { message: tr("Disconnessione non riuscita", "Sign-out failed").to_string(), pty_id: None, chat_id: None, fatal: false }).await;
                return;
            }
            // The sign-in state is read again now, not at the next minute.
            match home {
                Some(home) => {
                    if let Some(msg) = crate::headless::profiles_for(&app, home).await.and_then(|p| super::commands::profiles_msg(&p)) {
                        let _ = out.send(msg).await;
                    }
                }
                None => crate::headless::republish_profiles(&app).await,
            }
        });
    }

    pub(super) fn auth_owner(&self) -> String {
        // Connection id is generated by the server, never accepted from a request.
        format!("remote:{}", self.id)
    }

    pub(super) fn provider_auth(&self, request_id: String, request: serde_json::Value) {
        if request_id.is_empty() || request_id.len() > MAX_ID_BYTES {
            return;
        }
        let refuse = |message: &str| self.send(ServerMsg::ProviderAuth {
            request_id: request_id.clone(), state: None, error: Some(message.to_string()),
        });
        if serde_json::to_vec(&request).map_or(true, |bytes| bytes.len() > 20 * 1024) {
            refuse(tr("Richiesta di accesso troppo grande", "Sign-in request is too large"));
            return;
        }
        let Ok(mut request) = serde_json::from_value::<crate::provider_auth::AuthRequest>(request) else {
            refuse(tr("Richiesta di accesso non valida", "Invalid sign-in request"));
            return;
        };
        // A phone cannot opt into a desktop-only loopback callback flow.
        request.remote = true;
        request.run_as = if crate::headless::users_mode() { self.user.as_deref().and_then(crate::headless::run_as_of) } else { None };
        if crate::headless::users_mode() && request.run_as.is_none() {
            refuse(tr("Account non disponibile", "Account not available"));
            return;
        }
        if self.auth_requests.fetch_add(1, Ordering::AcqRel) >= 4 {
            self.auth_requests.fetch_sub(1, Ordering::AcqRel);
            refuse(tr("Troppe richieste di accesso. Riprova.", "Too many sign-in requests. Try again."));
            return;
        }
        let app = self.shared.app.clone();
        let owner = self.auth_owner();
        let alive = Arc::clone(&self.auth_alive);
        let count = Arc::clone(&self.auth_requests);
        let out = self.out_tx.clone();
        crate::homectx::spawn(async move {
            let result = crate::blocking(move || {
                if !alive.load(Ordering::Acquire) {
                    return Err("Connection closed".to_string());
                }
                let result = crate::provider_auth::handle(&app, &owner, request);
                if !alive.load(Ordering::Acquire) {
                    // A start may finish after shutdown cancelled the old sessions.
                    crate::provider_auth::cancel_owner(&owner);
                    return Err("Connection closed".to_string());
                }
                result.and_then(|state| serde_json::to_value(state).map_err(|_| "Invalid sign-in response".to_string()))
            }).await;
            count.fetch_sub(1, Ordering::AcqRel);
            let (state, error) = match result { Ok(state) => (Some(state), None), Err(error) => (None, Some(error)) };
            let _ = out.send(ServerMsg::ProviderAuth { request_id, state, error }).await;
        });
    }

    /// Streams `chat_id` to this client from after `after_seq`, replacing any
    /// stream of it already running. Errs (already reported) when it can't.
    /// `paged` (the phone supports `chatPaging`) with nothing seen yet answers
    /// with only the newest page of the log.
    pub(super) fn open_chat(&mut self, chat_id: String, after_seq: u64, paged: bool) {
        let state = self.shared.app.state::<ChatState>();
        let subscribed = if paged && after_seq == 0 {
            crate::chat::subscribe_tail(&state, &chat_id).map(|((events, has_more, first_seq), feed)| (events, Some((has_more, first_seq)), feed))
        } else {
            state.subscribe(&chat_id, after_seq).map(|(events, feed)| (events, None, feed))
        };
        let Ok((replay, page, feed)) = subscribed else {
            self.chat_error(tr("Chat non trovata", "Chat not found"), &chat_id);
            return;
        };
        if let Some((old, _)) = self.chat_subs.remove(&chat_id) {
            old.abort();
        }
        let sent = Arc::new(AtomicU64::new(after_seq));
        let task = tokio::spawn(stream_chat(
            Arc::clone(&self.shared),
            chat_id.clone(),
            after_seq,
            replay,
            page,
            feed,
            self.out_tx.clone(),
            Arc::clone(&sent),
        ));
        self.chat_subs.insert(chat_id, (task, sent));
    }

    /// Enters or leaves background mode. Entering stops every stream (the
    /// phone closes them too); leaving sends the current state again, like
    /// right after the connection was admitted.
    pub(super) fn set_background(&mut self, on: bool) {
        if self.background == on {
            return;
        }
        self.background = on;
        if on {
            for (pty_id, task) in self.subs.drain() {
                task.abort();
                self.shared.release_size(&pty_id, self.id);
                self.paused_ptys.push(pty_id);
            }
            for (chat_id, (task, sent)) in self.chat_subs.drain() {
                task.abort();
                self.paused_chats.push((chat_id, sent.load(Ordering::Relaxed)));
            }
            return;
        }
        // The phone may `open` them again too: that just replaces the stream.
        let ptys = self.shared.app.state::<PtyState>();
        for pty_id in std::mem::take(&mut self.paused_ptys) {
            if ptys.exists(&pty_id) && !self.subs.contains_key(&pty_id) {
                let task = tokio::spawn(stream_pty(Arc::clone(&self.shared), pty_id.clone(), self.out_tx.clone(), self.resized_supported));
                self.subs.insert(pty_id, task);
            }
        }
        // A chat closed meanwhile is just gone from the `chats` sent below.
        let live = self.shared.chat_infos();
        for (chat_id, after_seq) in std::mem::take(&mut self.paused_chats) {
            if live.iter().any(|c| c.chat_id == chat_id) {
                self.open_chat(chat_id, after_seq, false);
            }
        }
        self.last_tabs = self.visible_tabs(self.shared.latest_tabs());
        self.send(ServerMsg::Tabs { tabs: self.last_tabs.clone() });
        self.last_chats = self.visible_chats(self.shared.chat_infos());
        self.send(ServerMsg::Chats { chats: self.last_chats.clone() });
        self.send(ServerMsg::Usage { items: self.shared.usage.borrow().clone() });
        self.send(ServerMsg::Actions { actions: self.shared.actions.borrow().clone() });
        let settings = self.shown_settings(self.shared.settings.borrow().clone());
        if !settings.is_null() {
            self.send(ServerMsg::Settings { settings });
        }
        let browser_tabs = self.shared.browser_tabs.borrow().clone();
        if !browser_tabs.is_null() && !crate::headless::users_mode() {
            self.send(ServerMsg::BrowserTabs { tabs: browser_tabs });
        }
        let allowed = lock(&self.shared.config).allow_phone_update;
        if let Some(msg) = update_msg(&self.shared.update.borrow(), allowed) {
            self.send(msg);
        }
        if let Some(msg) = profiles_msg(&self.shared.profiles.borrow()).filter(|_| !crate::headless::users_mode()) {
            self.send(msg);
        }
    }

    pub(super) fn push_tabs_if_changed(&mut self) {
        let tabs = self.visible_tabs(self.shared.latest_tabs());
        if tabs != self.last_tabs {
            self.last_tabs = tabs.clone();
            self.send(ServerMsg::Tabs { tabs });
        }
    }

    pub(super) fn push_chats_if_changed(&mut self) {
        let chats = self.visible_chats(self.shared.chat_infos());
        if chats != self.last_chats {
            self.last_chats = chats.clone();
            self.send(ServerMsg::Chats { chats });
        }
    }
}
