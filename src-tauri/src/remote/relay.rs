//! The self-hosted relay of this computer: what the user chose, telling the
//! paired devices, and moving the endpoint once they know. A device can only
//! use a relay whose token it already has, so a new relay (`next`) first goes
//! to every device over the links that work today, and replaces `current` when
//! all of them have stored it.

use super::keystore::{read_sealed, write_sealed};
use super::*;
use flowcode_remote_net::relay as net;
use iroh::Watcher;
use proto::RelaySpec;
use serde::Deserialize;

fn yes() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct RelayPlan {
    /// The relay in use; `None`: the public ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) current: Option<RelaySpec>,
    /// The one to move to when every device knows it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) next: Option<RelaySpec>,
    /// Whether the public relays step in while `current` does not answer.
    #[serde(default = "yes")]
    pub(super) backup: bool,
}

impl Default for RelayPlan {
    fn default() -> Self {
        RelayPlan { current: None, next: None, backup: true }
    }
}

impl RelayPlan {
    /// The relay the devices are asked to know: the coming one, else the one in use.
    fn wanted(&self) -> Option<&RelaySpec> {
        self.next.as_ref().or(self.current.as_ref())
    }

    pub(super) fn known_by(&self, device: &Device) -> bool {
        self.wanted().is_some_and(|spec| device.relay_ack.as_deref() == Some(spec.fingerprint().as_str()))
    }

    /// Asks for `spec` (`None`: the public relays, always at once).
    fn choose(&mut self, spec: Option<RelaySpec>) {
        match spec {
            None => {
                self.current = None;
                self.next = None;
            }
            Some(spec) if self.current.as_ref() == Some(&spec) => self.next = None,
            Some(spec) => self.next = Some(spec),
        }
    }

    /// Puts `next` in use if every device knows it (or `force`). True when it changed.
    fn promote(&mut self, devices: &[Device], force: bool) -> bool {
        if self.next.is_none() || !(force || devices.iter().all(|d| self.known_by(d))) {
            return false;
        }
        self.current = self.next.take();
        true
    }
}

/// What Settings shows. Never the token.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayStatus {
    /// Address of the self-hosted relay in use.
    url: Option<String>,
    /// Address of the one waiting for the devices.
    next: Option<String>,
    /// The public relays step in when it does not answer.
    backup: bool,
    /// They are doing it now.
    on_backup: bool,
    /// Host name of the relay the endpoint is connected to.
    home: Option<String>,
    /// How many devices know the relay in use, or the coming one.
    ready: usize,
    /// The saved choice cannot be read right now.
    unreadable: bool,
}

struct Stored {
    plan: RelayPlan,
    /// The file is there but could not be opened: nothing is told to the devices, and it is not overwritten by itself.
    unreadable: bool,
}

pub(super) struct HostRelay {
    path: PathBuf,
    stored: Mutex<Stored>,
    /// Wakes the connections to tell their device.
    pub(super) changed: watch::Sender<()>,
    on_backup: AtomicBool,
    backup_task: Mutex<Option<tokio::task::AbortHandle>>,
}

fn read(path: &Path) -> Stored {
    match read_sealed(path) {
        Ok(None) => Stored { plan: RelayPlan::default(), unreadable: false },
        Ok(Some(bytes)) => match serde_json::from_slice(&bytes) {
            Ok(plan) => Stored { plan, unreadable: false },
            Err(_) => Stored { plan: RelayPlan::default(), unreadable: true },
        },
        Err(_) => Stored { plan: RelayPlan::default(), unreadable: true },
    }
}

impl HostRelay {
    pub(super) fn load(path: PathBuf) -> HostRelay {
        HostRelay { stored: Mutex::new(read(&path)), path, changed: watch::channel(()).0, on_backup: AtomicBool::new(false), backup_task: Mutex::new(None) }
    }

    /// Another try at a file that could not be opened.
    pub(super) fn reload(&self) {
        let mut stored = lock(&self.stored);
        if stored.unreadable {
            *stored = read(&self.path);
        }
    }

    pub(super) fn plan(&self) -> RelayPlan {
        lock(&self.stored).plan.clone()
    }

    /// Changes the plan and saves it; nothing changes when it cannot be saved.
    fn change(&self, f: impl FnOnce(&mut RelayPlan)) -> Result<(), String> {
        let mut stored = lock(&self.stored);
        let mut plan = stored.plan.clone();
        f(&mut plan);
        write_sealed(&self.path, &serde_json::to_vec(&plan).map_err(|e| e.to_string())?)?;
        *stored = Stored { plan, unreadable: false };
        Ok(())
    }

    pub(super) fn status(&self, endpoint: Option<&Endpoint>, devices: &[Device]) -> RelayStatus {
        let stored = lock(&self.stored);
        let plan = &stored.plan;
        let home = endpoint.and_then(|e| e.home_relay_status().get().into_iter().find(|r| r.is_connected()).map(|r| flowcode_remote_net::route::relay_host(r.url())));
        RelayStatus {
            url: plan.current.as_ref().map(|s| s.url.clone()),
            next: plan.next.as_ref().map(|s| s.url.clone()),
            backup: plan.backup,
            on_backup: self.on_backup.load(Ordering::Relaxed),
            home,
            ready: devices.iter().filter(|d| plan.known_by(d)).count(),
            unreadable: stored.unreadable,
        }
    }

    pub(super) fn stop_backup(&self) {
        if let Some(task) = lock(&self.backup_task).take() {
            task.abort();
        }
        self.on_backup.store(false, Ordering::Relaxed);
    }
}

impl Conn {
    /// Tells the device which relay this computer uses or is about to use. Only to an app that asked for it: the message
    /// holds the relay's token, which a browser has no use for.
    pub(super) fn send_host_relay(&self) {
        let iroh = lock(&self.shared.conns).get(&self.id).is_some_and(|c| matches!(c.link, Link::Iroh(_)));
        if !self.relay_supported || !iroh || lock(&self.shared.relay.stored).unreadable {
            return;
        }
        let RelayPlan { current, next, .. } = self.shared.relay.plan();
        self.send(ServerMsg::HostRelay { current, next });
    }
}

impl Shared {
    /// The device of connection `conn_id` stored the relay with this fingerprint.
    pub(super) fn relay_acked(self: &Arc<Self>, conn_id: u64, fingerprint: &str) {
        let Some(device_id) = lock(&self.conns).get(&conn_id).map(|c| c.device_id.clone()) else { return };
        // Only what was asked for: anything else would just be stored text.
        if self.relay.plan().wanted().is_none_or(|spec| spec.fingerprint() != fingerprint) {
            return;
        }
        {
            let mut config = lock(&self.config);
            let Some(device) = config.devices.iter_mut().find(|d| d.id == device_id) else { return };
            if device.relay_ack.as_deref() == Some(fingerprint) {
                return;
            }
            device.relay_ack = Some(fingerprint.to_string());
        }
        self.save();
        self.devices_changed();
        self.advance_relay();
    }

    /// `advance_relay_locked`, on its own.
    pub(super) fn advance_relay(self: &Arc<Self>) {
        let shared = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _guard = shared.lifecycle.lock().await;
            shared.advance_relay_locked(false).await;
        });
    }

    /// Puts the coming relay in use if it is time, and brings the running endpoint in line with the plan. Called with
    /// `lifecycle` held.
    pub(super) async fn advance_relay_locked(self: &Arc<Self>, force: bool) {
        let devices = lock(&self.config).devices.clone();
        if self.relay.plan().clone().promote(&devices, force) {
            if let Err(e) = self.relay.change(|plan| {
                plan.promote(&devices, force);
            }) {
                self.log.line(&format!("the relay change cannot be saved: {e}"));
                return;
            }
            self.relay.changed.send_replace(());
        }
        let plan = self.relay.plan();
        let running = lock(&self.runtime).running.as_ref().map(|r| (r.endpoint.clone(), r.relay.clone()));
        if let Some((endpoint, from)) = running {
            let was_on_backup = self.relay.on_backup.load(Ordering::Relaxed);
            if from != plan.current || (was_on_backup && !plan.backup) {
                self.relay.stop_backup();
                net::switch(&endpoint, from.as_ref(), plan.current.as_ref()).await;
                if let Some(running) = lock(&self.runtime).running.as_mut() {
                    running.relay = plan.current.clone();
                }
                let name = plan.current.as_ref().and_then(net::url_of).map_or("the public ones".to_string(), |u| flowcode_remote_net::route::relay_host(&u));
                self.log.line(&format!("relay in use: {name}"));
            }
            self.keep_backup(&endpoint, &plan);
        }
        self.devices_changed();
    }

    /// Starts or stops the watch that brings in the public relays.
    fn keep_backup(self: &Arc<Self>, endpoint: &Endpoint, plan: &RelayPlan) {
        let Some(spec) = plan.current.clone().filter(|_| plan.backup) else { return self.relay.stop_backup() };
        let mut task = lock(&self.relay.backup_task);
        if task.as_ref().is_some_and(|t| !t.is_finished()) {
            return;
        }
        let shared = Arc::downgrade(self);
        let on_change = move |on: bool| {
            let Some(shared) = shared.upgrade() else { return };
            shared.relay.on_backup.store(on, Ordering::Relaxed);
            shared.log.line(if on { "own relay unreachable: the public ones step in" } else { "own relay reachable again" });
            shared.devices_changed();
        };
        *task = Some(tauri::async_runtime::handle().inner().spawn(net::keep_backup(endpoint.clone(), spec, net::BACKUP_AFTER, on_change)).abort_handle());
    }

    async fn use_relay(self: &Arc<Self>, spec: Option<RelaySpec>) -> Result<(), String> {
        let _guard = self.lifecycle.lock().await;
        self.relay.change(|plan| plan.choose(spec))?;
        self.relay.changed.send_replace(());
        self.advance_relay_locked(false).await;
        Ok(())
    }

    /// Announces this computer on the local network, or stops.
    pub(super) fn apply_lan_discovery(&self, endpoint: &Endpoint) {
        let on = lock(&self.config).lan_discovery_on();
        if let Err(e) = self.announce.set(endpoint.id(), on) {
            self.log.line(&format!("local network discovery is not available: {e}"));
        }
    }
}

impl RemoteState {
    /// For the headless host, which has no Settings: `None` goes back to the public relays.
    pub(crate) async fn relay_use(&self, spec: Option<RelaySpec>) -> Result<(), String> {
        if let Some(Err(e)) = spec.as_ref().map(net::config_of) {
            return Err(e.to_string());
        }
        self.0.use_relay(spec).await
    }

    pub(crate) async fn relay_now(&self) {
        let _guard = self.0.lifecycle.lock().await;
        self.0.advance_relay_locked(true).await;
    }

    /// The state of the relay in one line, for the operator.
    pub(crate) fn relay_line(&self) -> String {
        let plan = self.0.relay.plan();
        let devices = lock(&self.0.config).devices.clone();
        let current = plan.current.as_ref().map_or("the public relays", |s| s.url.as_str());
        match &plan.next {
            Some(next) => format!(
                "using {current}; moving to {} when all devices know it ({} of {}; `relay now` to move at once)",
                next.url,
                devices.iter().filter(|d| plan.known_by(d)).count(),
                devices.len()
            ),
            None => format!("using {current}"),
        }
    }
}

// ---- commands --------------------------------------------------------------

#[derive(Serialize)]
pub struct RelayProbe {
    host: String,
    ms: u32,
    /// Address discovery answered on UDP too (it makes direct links more likely).
    udp: bool,
}

/// `link`, tried the way a device would. Errors are `bad-link` or one of `relay::probe`'s.
async fn try_link(link: &str) -> Result<(RelaySpec, RelayProbe), String> {
    let mut spec = RelaySpec::parse(link).ok_or("bad-link")?;
    let probe = net::probe(&spec).await?;
    // Asking for discovery that never answers would only slow every device down.
    spec.udp &= probe.udp;
    let host = net::url_of(&spec).map(|u| flowcode_remote_net::route::relay_host(&u)).unwrap_or_default();
    Ok((spec, RelayProbe { host, ms: probe.ms, udp: probe.udp }))
}

/// Tries a relay without using it.
#[tauri::command]
pub async fn remote_relay_probe(link: String) -> Result<RelayProbe, String> {
    try_link(&link).await.map(|(_, probe)| probe)
}

/// Uses the relay of `link` (tried first), or the public ones without it.
#[tauri::command]
pub async fn remote_relay_set(state: tauri::State<'_, RemoteState>, link: Option<String>) -> Result<RemoteStatus, String> {
    let shared = Arc::clone(&state.0);
    let spec = match link {
        Some(link) => Some(try_link(&link).await?.0),
        None => None,
    };
    shared.use_relay(spec).await?;
    Ok(shared.status())
}

/// Moves to the coming relay without waiting for the devices that do not know it yet.
#[tauri::command]
pub async fn remote_relay_switch_now(state: tauri::State<'_, RemoteState>) -> Result<RemoteStatus, String> {
    state.relay_now().await;
    Ok(state.0.status())
}

/// Whether the public relays step in while the own one does not answer.
#[tauri::command]
pub async fn remote_relay_backup(state: tauri::State<'_, RemoteState>, on: bool) -> Result<RemoteStatus, String> {
    let shared = Arc::clone(&state.0);
    let _guard = shared.lifecycle.lock().await;
    shared.relay.change(|plan| plan.backup = on)?;
    shared.advance_relay_locked(false).await;
    Ok(shared.status())
}

/// Lets (or stops) the paired devices find this computer on the local network.
#[tauri::command]
pub async fn remote_set_lan_discovery(state: tauri::State<'_, RemoteState>, on: bool) -> Result<RemoteStatus, String> {
    let shared = Arc::clone(&state.0);
    let _guard = shared.lifecycle.lock().await;
    lock(&shared.config).lan_discovery = Some(on);
    shared.save();
    let endpoint = lock(&shared.runtime).running.as_ref().map(|r| r.endpoint.clone());
    if let Some(endpoint) = endpoint {
        shared.apply_lan_discovery(&endpoint);
    }
    Ok(shared.status())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(url: &str) -> RelaySpec {
        RelaySpec { url: url.into(), token: Some("t".into()), udp: true }
    }

    fn devices(acks: &[Option<&RelaySpec>]) -> Vec<Device> {
        let mut config = Config::default();
        for (i, ack) in acks.iter().enumerate() {
            config.add_device("d", &format!("node{i}"), 0).unwrap();
            config.devices[i].relay_ack = ack.map(RelaySpec::fingerprint);
        }
        config.devices
    }

    #[test]
    fn a_new_relay_waits_for_every_device() {
        let (a, b) = (spec("https://a.example"), spec("https://b.example"));
        let mut plan = RelayPlan::default();
        plan.choose(Some(a.clone()));
        assert!(!plan.promote(&devices(&[Some(&a), None]), false));
        assert_eq!(plan.current, None);
        assert!(plan.promote(&devices(&[Some(&a), Some(&a)]), false));
        assert_eq!((plan.current.as_ref(), plan.next.as_ref()), (Some(&a), None));
        // From one relay to another: the first stays until then.
        plan.choose(Some(b.clone()));
        assert!(!plan.promote(&devices(&[Some(&a)]), false));
        assert_eq!(plan.current.as_ref(), Some(&a));
        assert!(plan.promote(&devices(&[Some(&a)]), true));
        assert_eq!(plan.current.as_ref(), Some(&b));
        plan.choose(None);
        assert_eq!((plan.current, plan.next), (None, None));
    }

    #[test]
    fn without_devices_it_is_immediate_and_choosing_the_same_one_changes_nothing() {
        let a = spec("https://a.example");
        let mut plan = RelayPlan::default();
        plan.choose(Some(a.clone()));
        assert!(plan.promote(&[], false));
        plan.choose(Some(a.clone()));
        assert_eq!(plan.next, None);
        assert!(!plan.promote(&[], true));
    }

    #[test]
    fn an_unreadable_file_is_neither_used_nor_replaced_by_itself() {
        let dir = scratch("relay-plan");
        let path = dir.join("remote-relay.key");
        std::fs::write(&path, "nonsense").unwrap();
        let relay = HostRelay::load(path.clone());
        assert!(relay.status(None, &[]).unreadable);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "nonsense");
        std::fs::write(&path, r#"{"current":{"url":"https://a.example"}}"#).unwrap();
        relay.reload();
        assert_eq!(relay.status(None, &[]).url.as_deref(), Some("https://a.example"));
        assert!(relay.plan().backup);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
