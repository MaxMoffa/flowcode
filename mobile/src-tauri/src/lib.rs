//! Flowcode Mobile: the phone end of the remote protocol. The Rust side owns
//! the iroh connection (so it survives webview reloads and needs no
//! WebSocket/CORS tricks); the webview gets every server message as an event
//! and sends client messages through `send`.

mod background;
mod backoff;
mod commands;
mod computers;
pub mod connlog;
#[cfg(mobile)]
mod deeplink;
pub mod link;
mod native_browser;
mod preview;
mod reconnect;
mod secure;
mod serve;
mod remote_dictation;
mod photos;
mod speech;
mod state;
mod tunnel;
pub mod store;
mod updater;
mod view_cache;
mod widgets;

use background::Background;
use connlog::ConnLog;
use secure::SecureStore;
use state::{Inner, Remote, StateEvent, Status};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use tauri::Manager;
use tokio::sync::{watch, Notify};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default().plugin(tauri_plugin_opener::init()).plugin(secure::init()).plugin(background::init()).plugin(speech::init()).plugin(photos::init()).plugin(native_browser::init()).plugin(remote_dictation::init()).plugin(widgets::init()).plugin(updater::init());
    #[cfg(mobile)]
    {
        builder = builder.plugin(tauri_plugin_barcode_scanner::init()).plugin(tauri_plugin_biometric::init()).plugin(tauri_plugin_deep_link::init()).plugin(tauri_plugin_haptics::init());
    }
    builder
        // Agent-view plugin files the desktop sent, served to the sandboxed iframe
        // (tauri.conf.json's `frame-src` allows exactly this origin).
        .register_uri_scheme_protocol("flowcode-plugin", |ctx, request| view_cache::serve(ctx.app_handle(), &request))
        // The in-app browser: pages fetched from the desktop over the link.
        .register_asynchronous_uri_scheme_protocol("flowcode-remote", |ctx, request, responder| preview::serve(ctx.app_handle(), request, responder))
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let bg_path = dir.join("background.json");
            let log = ConnLog::to_file(dir.join("connection.log"));
            log.push(format!("app started, version {}", env!("CARGO_PKG_VERSION")));
            let remote = Arc::new(Remote {
                dir,
                codec: app.state::<SecureStore>().inner().clone(),
                endpoint: tokio::sync::Mutex::new(None),
                rebuild: AtomicBool::new(false),
                dial_reused: AtomicBool::new(false),
                inner: Mutex::new(Inner { state: StateEvent::new(Status::Connecting), ..Default::default() }),
                restart: watch::channel(()).0,
                pairing: AtomicBool::new(false),
                others_lock: Mutex::new(()),
                pair_cancel: Notify::new(),
                log,
                background: app.state::<Background>().inner().clone(),
                bg: Mutex::new(background::load(&bg_path)),
                bg_texts: Mutex::new((String::new(), String::new())),
                visible: AtomicBool::new(true),
                hide_gen: AtomicU64::new(0),
                bg_capped: AtomicBool::new(false),
                cap_task: Mutex::new(None),
                hidden_at: Mutex::new(None),
                pong_count: AtomicU64::new(0),
                dial_started: Mutex::new(None),
            });
            app.manage(Arc::clone(&remote));
            app.manage(Arc::new(tunnel::Tunnels::default()));
            #[cfg(mobile)]
            deeplink::install(app, &remote);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::platform,
            commands::pairing_state,
            commands::take_pending_link,
            commands::inspect_ticket,
            commands::my_fingerprint,
            commands::pair,
            commands::login,
            commands::upload_chat_file,
            commands::cancel_pair,
            commands::connect,
            commands::remote_route,
            commands::remote_own_relay,
            commands::send,
            commands::retry_now,
            commands::app_resumed,
            commands::network_changed,
            commands::connection_log,
            commands::share_connection_log,
            commands::app_hidden,
            commands::suspend_link,
            commands::background_settings,
            commands::set_background_settings,
            commands::background_texts,
            commands::notification_permission,
            commands::request_notification_permission,
            commands::take_pending_tab,
            commands::unpair,
            tunnel::preview_tunnel,
            native_browser::nb_available,
            native_browser::nb_open,
            native_browser::nb_bounds,
            native_browser::nb_visible,
            native_browser::nb_freeze,
            native_browser::nb_go,
            native_browser::nb_close,
            photos::photos_permission,
            photos::recent_images,
            photos::read_image,
            photos::image_save,
            photos::image_share,
            speech::speech_available,
            speech::speech_start,
            speech::speech_stop,
            speech::speech_cancel,
            remote_dictation::dict_audio_start,
            remote_dictation::dict_audio_stop,
            remote_dictation::dict_audio_cancel,
            widgets::widgets_update,
            widgets::widgets_take_action,
            view_cache::view_cache_has,
            view_cache::view_cache_write,
            view_cache::view_cache_commit,
            view_cache::view_cache_prune,
            updater::update_check,
            updater::update_install,
            updater::release_notes,
            computers::computers,
            computers::switch_computer,
            computers::forget_computer
        ])
        .run(tauri::generate_context!())
        .expect("error while running Flowcode Mobile");
}
