//! The headless host's start: its accounts opened and made on the machine, remote access forced on, the pairing
//! ticket printed for whoever reads the container's log, and what remote clients expect from a desktop published
//! (see `publish`). Also the host's own stdin, where an operator types `pair`, `relay ...` or `user ...`.

use std::io::BufRead;
use std::path::PathBuf;
use std::sync::OnceLock;

use tauri::{AppHandle, Manager};

use super::users::{self, Role};
use super::{accounts, confine, sessions};
use crate::remote::RemoteState;
use crate::util::now_ms;

/// The app config dir (`headless.json`, `users.json`, ...), known once the app is up.
static CONFIG_DIR: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn set_config_dir(dir: PathBuf) {
    let _ = CONFIG_DIR.set(dir);
}

/// What the host is called: see `confine::pick_host_name`.
pub(super) fn read_host_name() -> String {
    let dir = CONFIG_DIR.get();
    let read = |file: &str| dir.and_then(|d| std::fs::read_to_string(d.join(file)).ok());
    let config = read("headless.json").and_then(|t| serde_json::from_str::<super::config::HeadlessConfig>(&t).ok()).and_then(|c| c.name);
    let first_run = read("host.json").and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()).and_then(|v| v.get("name")?.as_str().map(str::to_string));
    let env = std::env::var("FLOWCODE_HOST_NAME").ok();
    let hostname = sysinfo::System::host_name();
    confine::pick_host_name(env.as_deref(), config.as_deref(), first_run.as_deref(), hostname.as_deref())
}

/// Whether `FLOWCODE_HOST_NAME` or `headless.json` fixes the name, so a name saved from Settings would never show.
pub(super) fn host_name_locked() -> bool {
    let usable = |v: Option<String>| v.is_some_and(|v| !users::clean_display(&v, "").is_empty());
    let config = CONFIG_DIR
        .get()
        .and_then(|d| std::fs::read_to_string(d.join("headless.json")).ok())
        .and_then(|t| serde_json::from_str::<super::config::HeadlessConfig>(&t).ok())
        .and_then(|c| c.name);
    usable(std::env::var("FLOWCODE_HOST_NAME").ok()) || usable(config)
}

/// Remembers the name typed at first run (`host.json`), for when neither the environment nor `headless.json` has one.
pub(super) fn save_first_run_name(name: &str) -> Result<(), String> {
    let Some(dir) = CONFIG_DIR.get() else { return Err("no config folder".into()) };
    let text = serde_json::json!({ "name": users::clean_display(name, "") }).to_string();
    users::write_private(&dir.join("host.json"), text.as_bytes())?;
    super::host_name_changed();
    Ok(())
}

/// Opens the accounts, makes their Linux users again and hands an older host's files to the first administrator.
fn bootstrap(app: &AppHandle) {
    let Ok(dir) = app.path().app_config_dir() else { return };
    set_config_dir(dir.clone());
    let _ = std::fs::create_dir_all(&dir);
    // The node key, the device list and the sessions are the host's alone.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let store = users::init(dir.join("users.json"));
    let sessions = sessions::init(dir.join("sessions.json"));
    sessions.retain_users(|name| store.is_active(name), now_ms());
    for failure in accounts::provision_all() {
        eprintln!("Flowcode headless: account not made: {failure}");
    }
    if let (Some(admin), Some(old_home)) = (store.first_admin(), crate::fs::user_home()) {
        match confine::migrate_legacy(&admin, &old_home) {
            Ok(done) if !done.is_empty() => println!("Flowcode headless: handed to {}: {}", admin.name, done.join(", ")),
            Ok(_) => {}
            Err(e) => eprintln!("Flowcode headless: the files of the older host were not handed over: {e}"),
        }
    }
}

/// Starts everything a headless host does after setup. Needs `RemoteState` to be managed already.
pub fn start(app: &AppHandle) {
    bootstrap(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let remote = app.state::<RemoteState>();
        // The accounts are in `users::get()`; the desktop's devices of an older host belong to the first admin.
        if let Some(admin) = users::get().and_then(|u| u.first_admin()) {
            remote.assign_orphan_devices(&admin.name);
        }
        let status = remote.force_enabled().await;
        let Some(node) = status.node_id else {
            eprintln!("Flowcode headless: remote access did not start: {}", status.error.unwrap_or_default());
            return;
        };
        println!("Flowcode headless host ready - node {node}");
        if let Ok(link) = std::env::var("FLOWCODE_RELAY") {
            relay_command(&app, link.trim()).await;
        }
        super::publish::start(&app);
        match users::get().map(|u| u.is_empty()) {
            Some(true) => println!("Flowcode headless: no account yet - open the web UI to create the administrator (or type `user add <name>` here)"),
            // A first run has nobody to ask, so it prints a ticket; later ones only when asked (`FLOWCODE_PAIR=1`).
            _ => {
                if remote.device_count() == 0 || std::env::var("FLOWCODE_PAIR").is_ok_and(|v| v == "1") {
                    announce(&app, false).await;
                }
            }
        }
        tauri::async_runtime::spawn(super::mcp::serve(app.clone()));
        listen_stdin(&app);
    });
}

/// Prints a pairing: the ticket (what the QR code of the desktop's remote settings holds, and what the
/// "connect to PC" field takes), its code and how long it lasts. It belongs to the first administrator.
async fn announce(app: &AppHandle, force: bool) {
    let owner = match users::get() {
        Some(store) => match store.first_admin() {
            Some(admin) => Some(admin.name),
            None => {
                eprintln!("Flowcode headless: pairing needs an administrator: create one first");
                return;
            }
        },
        None => None,
    };
    match app.state::<RemoteState>().pair_start_for(force, owner.as_deref()).await {
        Ok(pair) => {
            let secs = pair.expires_at.saturating_sub(now_ms()) / 1000;
            println!("Pairing ticket: {}", pair.ticket);
            println!("Pairing code: {} (valid for {} min {} s, single use)", pair.code, secs / 60, secs % 60);
        }
        Err(e) => eprintln!("Flowcode headless: pairing not started: {e}"),
    }
}

/// One line of the operator's stdin: `pair`, `relay <link>|public|now|status`, or `user add|reset|list|disable|enable ...`.
fn listen_stdin(app: &AppHandle) {
    let app = app.clone();
    let _ = std::thread::Builder::new().name("headless-stdin".into()).spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { return };
            let words: Vec<&str> = line.split_whitespace().collect();
            match words.as_slice() {
                [p] if p.eq_ignore_ascii_case("pair") => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move { announce(&app, true).await });
                }
                [r, what] if r.eq_ignore_ascii_case("relay") => {
                    let (app, what) = (app.clone(), what.to_string());
                    tauri::async_runtime::spawn(async move { relay_command(&app, &what).await });
                }
                [u, rest @ ..] if u.eq_ignore_ascii_case("user") => user_command(&app, rest),
                _ => {}
            }
        }
    });
}

/// `relay <link>`: use this relay; `relay public`: back to the public ones; `relay now`: move without waiting for the
/// devices that do not know it yet; `relay status`. The link holds the relay's token, so it is never printed.
async fn relay_command(app: &AppHandle, what: &str) {
    let remote = app.state::<RemoteState>();
    let result = match what {
        "" => return,
        "status" => Ok(()),
        "now" => {
            remote.relay_now().await;
            Ok(())
        }
        "public" => remote.relay_use(None).await,
        link => match flowcode_remote_proto::RelaySpec::parse(link) {
            Some(spec) => remote.relay_use(Some(spec)).await,
            None => Err("that is not a relay link".to_string()),
        },
    };
    match result {
        Ok(()) => println!("Flowcode headless: {}", remote.relay_line()),
        Err(e) => eprintln!("Flowcode headless: relay not changed: {e}"),
    }
}

fn say(result: Result<String, users::UserError>) {
    match result {
        Ok(text) => println!("{text}"),
        Err(e) => eprintln!("Flowcode headless: {}", e.text()),
    }
}

/// `user add <name> [admin]`, `user reset <name>`, `user list`, `user disable <name>`, `user enable <name>`.
fn user_command(app: &AppHandle, words: &[&str]) {
    let Some(store) = users::get() else { return eprintln!("Flowcode headless: the account store is not open") };
    match words {
        ["list"] => {
            for u in store.snapshot().users {
                let flags = format!("{}{}", if u.disabled { " disabled" } else { "" }, if u.must_change_password { " must-change-password" } else { "" });
                println!("{} ({}) uid {}{flags}", u.name, u.role.as_str(), u.uid);
            }
        }
        ["add", name, rest @ ..] => {
            // The first account is the administrator, and so is one asked for.
            let role = if store.is_empty() || rest.first().is_some_and(|r| r.eq_ignore_ascii_case("admin")) { Role::Admin } else { Role::User };
            say(accounts::create(name, name, role, None, None).map(|(user, temp)| {
                format!("{} created ({}); temporary password: {} (to be changed at the first login)", user.name, user.role.as_str(), temp.unwrap_or_default())
            }));
        }
        ["reset", name] => say(accounts::reset_password(name).map(|temp| format!("{name}: temporary password: {temp} (to be changed at the next login)"))),
        ["disable", name] => say(accounts::set_disabled(app, name, true, None).map(|()| format!("{name} disabled"))),
        ["enable", name] => say(accounts::set_disabled(app, name, false, None).map(|()| format!("{name} enabled"))),
        _ => eprintln!("Flowcode headless: user add <name> [admin] | user reset <name> | user list | user disable <name> | user enable <name>"),
    }
}
