mod acp_adapters;
mod homectx;
mod agent_messages;
mod agents;
mod fs;
mod git;
mod gpu;
mod headless;
mod path_env;
mod attention;
mod chat;
mod chat_images;
mod chat_mcp;
mod terminal_mcp;
mod agent_insight;
mod mcp_config;
mod mcp_match;
mod context;
mod crash;
mod dictation;
pub use dictation::run_gpu_probe_if_requested as run_gpu_probe;
mod agent_updates;
mod net;
mod newtab_background;
mod notify;
mod plugins;
mod profiles;
mod mem_relief;
mod mem_watch;
mod stall_watch;
#[cfg(windows)]
mod hang_dump;
mod process_job;
mod provider_launcher;
pub use provider_launcher::run_if_requested as run_provider_cli;
mod browser_view_mac;
mod browser_open;
pub use browser_open::run_if_requested as run_browser_open;
pub use remote::run_fs_op_if_requested as run_fs_op;
mod provider_auth;
mod provider_auth_keys;
mod preview;
mod pty;
mod remote;
pub use remote::project_move::run_child_if_requested as run_project_move_child;
mod remote_client;
mod session;
mod spend;
mod system;
mod updater;
mod util;
mod gemini;
mod opencode;
mod cline;
mod usage_limits;
mod link_preview;
mod mcp_icons;
mod vibe;
mod opencode_db;
mod cline_db;
mod view_plugins;
mod watcher;
mod webview_health;
mod windows;
mod browser_view;
mod browser_underlay;
mod browser_popup;
mod browser_control;
mod menu_popup;
mod browser_downloads;
mod diagnostics;
mod spellcheck;

use pty::PtyState;
use tauri::Manager;

/// Runs blocking work (filesystem walks, process spawns, process-table
/// refreshes) on Tokio's blocking pool. Tauri runs a plain sync command on the
/// main/event-loop thread, and `#[tauri::command(async)]` on a sync `fn` runs
/// its body INLINE on a tokio core worker (not on the blocking pool): either
/// way slow IO there pins the thread. Slow work belongs in an `async fn`
/// command that awaits this.
pub(crate) async fn blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    // The account whose request this is (see `homectx`) follows the work onto the pool.
    let home = homectx::current();
    tauri::async_runtime::spawn_blocking(move || homectx::run(home, f)).await.map_err(|e| e.to_string())?
}

/// The frontend's current UI language - what the backend's own messages
/// (errors surfaced in the UI) are worded in. See shared/src/i18n.rs.
#[tauri::command]
fn set_ui_language(language: String) {
    flowcode_shared::i18n::set_language(&language);
}

/// Releases what window `label` owned, when it is destroyed: its terminals and
/// chats end with it.
pub(crate) fn release_window(app: &tauri::AppHandle, label: &str) {
    app.state::<PtyState>().kill_owned_by(label);
    app.state::<chat::ChatState>().kill_owned_by(label);
    release_page(app, label);
}

/// Releases what only the window's current page can use. Also run when the page
/// is replaced after a crash (webview_health.rs), where terminals and chats stay.
pub(crate) fn release_page(app: &tauri::AppHandle, label: &str) {
    provider_auth::cancel_owner(&format!("desktop:{label}"));
    app.state::<std::sync::Arc<remote_client::RemoteClients>>().forget_window(label);
    app.state::<dictation::DictationState>().forget(label);
    app.state::<watcher::DirWatchers>().forget(label);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First, so a panic anywhere later (even in startup) is recorded for the
    // next launch to report; see crash.rs.
    crash::install_panic_hook();
    gpu::apply_at_startup();
    path_env::apply_at_startup();
    // The headless host's own PATH sees the shared agent install first (see headless::agents_prefix).
    if headless::active() {
        headless::agents_prefix::init();
    }
    let builder = tauri::Builder::default();
    // The other platforms hook the engine per webview (see `on_page_load`).
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(webview_health::content_process_terminated);
    builder
        .plugin(tauri_plugin_opener::init())
        // Serves installed agent view plugins to their sandboxed iframes (see
        // view_plugins.rs). The app CSP's `frame-src` (tauri.conf.json, which
        // can't carry comments) names this scheme and nothing else: it governs
        // both where an iframe may load from and where it may navigate, which
        // is what stops a view from sending itself off to exfiltrate data.
        // Asynchronous for the same reason as `flowcode-preview` below: reading a view's file off the main thread.
        .register_asynchronous_uri_scheme_protocol("flowcode-plugin", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(view_plugins::serve(&app, &request)));
        })
        // Serves the browser panel's host page and the files of a previewed
        // folder (see preview.rs). Its own scheme, separate from flowcode-plugin,
        // because the two have opposite trust: a plugin is sandboxed from the
        // network, a preview artifact may load CDN scripts.
        // Asynchronous: a sync handler runs on the main thread, and reading a
        // previewed file under \\wsl$ can hang there for good.
        .register_asynchronous_uri_scheme_protocol("flowcode-preview", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || responder.respond(preview::serve(&app, &request)));
        })
        // Linux: every webview's 2D canvases drawn on the CPU (see gpu.rs).
        // At load start, before the page's scripts create any canvas.
        .on_page_load(|_webview, payload| {
            // Recover a dead or crashed page (see webview_health.rs).
            #[cfg(windows)]
            webview_health::attach(_webview);
            #[cfg(target_os = "linux")]
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                // Not the browser children (`fcb-*`): they render untrusted sites,
                // where CPU-drawn canvases make canvas-heavy pages crawl.
                if !_webview.label().starts_with("fcb-") {
                    gpu::linux_webview_settings(_webview);
                }
                webview_health::attach(_webview);
            }
            #[cfg(not(target_os = "linux"))]
            let _ = payload;
        })
        .setup(|app| {
            // The main window is declared in tauri.conf.json with `create: false`, so a headless host
            // (no display, one container) never opens it; the desktop builds it here from that same entry.
            if !headless::active() {
                let window = windows::build_app_window(app.handle(), "main")?;
                let _ = window.show();
                let _ = window.set_focus();
            }
            #[cfg(target_os = "windows")]
            {
                // On its own thread: `setup()` runs on the main/event-loop
                // thread, and this app's window is already shown by the
                // time `setup()` runs (shown just above, not created
                // lazily) - blocking this closure on warmup_conpty's
                // own child.wait() would freeze that window (visible but
                // "not responding") for however long it takes, instead of
                // just delaying how soon the *frontend's* first real pty
                // spawn is safe. See warmup_conpty's own doc comment for
                // why it exists at all.
                std::thread::spawn(pty::warmup_conpty);
            }
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            if let Some(window) = app.get_window("main") {
                flowcode_shared::apply_window_chrome(&window);
            }
            // Pictures of past chats; replayed history stores the ones it needs again.
            if let Ok(cache) = app.path().app_cache_dir() {
                chat_images::init(cache.join("chat-images"));
            }
            std::thread::spawn(chat_images::purge_old);
            std::thread::spawn(chat::purge_attachments);
            browser_downloads::purge_pending(app.handle());
            let remote = remote::RemoteState::load(app.handle());
            if !headless::active() {
                remote.autostart();
            }
            app.manage(remote);
            app.manage(remote_client::RemoteClients::new(app.handle()));
            if headless::active() {
                headless::start(app.handle());
            }
            // Late, so the check never competes with the app's own startup.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(20));
                acp_adapters::refresh_in_background(&handle, "claude");
                acp_adapters::refresh_in_background(&handle, "codex");
            });
            // After the marker exists, look for sessions that died uncleanly.
            crash::init(app.handle());
            // Judge a leftover GPU marker now, while `crash` still knows which sessions died badly.
            if let Ok(dir) = app.path().app_local_data_dir() {
                dictation::init_gpu_guard(dir);
            }
            mem_watch::start(app.handle());
            stall_watch::start(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "windows")]
            if let tauri::WindowEvent::Resized(_) = event {
                windows::sync_webview_visibility(window);
            }
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                let label = window.label();
                webview_health::forget(label);
                // A menu popup holds none of the state cleaned up below.
                if !menu_popup::is_app_window(label) {
                    return;
                }
                // A closed window takes its terminals with it - nothing is
                // left to show them in. One being rebuilt after a crash keeps
                // them, its saved tabs and what its new page starts with.
                if !webview_health::is_reviving(label) {
                    release_window(app, label);
                    app.state::<session::SessionStore>().forget_window(app, label);
                    app.state::<windows::WindowInits>().forget(label);
                }
                app.state::<windows::WindowTabs>().forget(label);
                #[cfg(target_os = "windows")]
                windows::forget_minimized(label);
                browser_view::forget_window(app, label);
            }
        })
        .manage(preview::PreviewRoots::default())
        .manage(PtyState::default())
        .manage(chat::ChatState::default())
        .manage(dictation::DictationState::default())
        .manage(agents::ProbePids::default())
        .manage(session::SessionStore::default())
        .manage(browser_view::BrowserViews::default())
        .manage(windows::WindowInits::default())
        .manage(windows::WindowTabs::default())
        .manage(watcher::DirWatchers::default())
        .manage(updater::UpdaterState::default())
        .invoke_handler(tauri::generate_handler![
            menu_popup::menu_popup_ensure,
            menu_popup::menu_popup_open,
            menu_popup::menu_popup_hide,
            browser_control::browser_control_reply,
            browser_control::browser_control_consent,
            browser_control::browser_control_release,
            browser_control::browser_control_watch,
            browser_view::browser_view_show,
            browser_view::browser_view_bounds,
            browser_view::browser_view_hide,
            browser_view::browser_view_navigate,
            browser_view::browser_view_back,
            browser_view::browser_view_forward,
            browser_view::browser_view_reload,
            browser_view::browser_view_close,
            browser_view::browser_view_devtools,
            browser_view::browser_view_clear_data,
            browser_view::browser_view_snapshot,
            browser_view::browser_view_set_holes,
            browser_underlay::browser_view_set_underlay,
            browser_underlay::browser_view_set_passthrough,
            browser_view::browser_favicon,
            browser_view::browser_probe_local,
            browser_view::browser_view_theme,
            browser_downloads::browser_downloads_list,
            browser_downloads::browser_download_answer,
            browser_downloads::browser_download_cancel,
            browser_downloads::browser_download_open,
            browser_downloads::browser_download_reveal,
            browser_downloads::browser_downloads_open_folder,
            browser_downloads::browser_download_remove,
            browser_downloads::browser_downloads_clear,
            browser_downloads::browser_download_retry,
            set_ui_language,
            spellcheck::spell_languages,
            spellcheck::spell_check,
            spellcheck::spell_suggest,
            spellcheck::spell_add,
            spellcheck::spell_open_language_settings,
            crash::crash_pending,
            crash::crash_report,
            diagnostics::diag_summary,
            diagnostics::diag_open_folder,
            diagnostics::diag_build_package,
            diagnostics::diag_mark_reported,
            diagnostics::diag_reveal,
            diagnostics::diag_issue_url,
            crash::crash_dismiss,
            crash::crash_dismiss_all,
            crash::crash_issue_url,
            webview_health::ui_crash_record,
            webview_health::ui_reload,
            #[cfg(debug_assertions)]
            crash::crash_simulate,
            gpu::get_hardware_acceleration,
            gpu::set_hardware_acceleration,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_detach,
            pty::pty_attach,
            chat::chat_start,
            chat::chat_prompt,
            chat::chat_stage_attachment,
            chat::chat_unstage_attachment,
            chat::chat_cancel,
            chat::chat_cancel_background,
            chat::chat_resume_schedule,
            chat::chat_resume_update,
            chat::chat_resume_cancel_all,
            chat::chat_hibernation_get,
            chat::chat_hibernation_set,
            chat::chat_permission,
            chat::chat_ask,
            chat::chat_set_mode,
            chat::chat_set_model,
            chat::chat_set_thought,
            chat::chat_defaults,
            chat::chat_set_default,
            chat::chat_defaults_import,
            chat::chat_goal,
            chat::chat_close,
            chat::chat_rejoin,
            chat::chat_renew,
            chat::chat_wake,
            chat::delegate::delegate_cancel,
            chat::delegate::terminal_delegates,
            agent_messages::peer_decide,
            agent_messages::chat_queue_hint,
            agent_messages::agent_messages_config,
            agent_messages::agent_messages_of_tab,
            agent_messages::peer_open_tab,
            chat::chat_adapter_ready,
            chat::chat_events,
            chat::chat_events_page,
            chat::chat_preview,
            chat::chat_preview_save,
            chat::chat_handoff_snapshot,
            chat::chat_handoff_history,
            chat::chat_image,
            chat::chat_image_file,
            chat::chat_image_path,
            chat::chat_image_url,
            dictation::dictation_supported,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::cleanup::dictation_cleanup,
            dictation::dictation_models,
            dictation::dictation_gpus,
            dictation::dictation_reset_gpu_guard,
            dictation::dictation_download_model,
            dictation::dictation_cancel_download,
            dictation::dictation_delete_model,
            dictation::dictation_set_remote_prefs,
            session::session_put,
            windows::window_open,
            windows::window_take_init,
            windows::window_release_live,
            windows::window_move_to_cursor,
            windows::window_at_cursor,
            windows::window_report_tabs,
            notify::notify_show,
            notify::notify_phones,
            notify::notify_once,
            attention::attention_set,
            updater::update_check,
            updater::update_install,
            updater::release_notes,
            updater::release_cover,
            pty::pty_foreground,
            pty::list_shell_options,
            fs::read_dir,
            fs::is_directory,
            fs::project_markers,
            fs::missing_dirs,
            stall_watch::diag_ping,
            fs::search_dir,
            fs::home_dir,
            fs::config_dir,
            fs::take_installer_features,
            fs::read_shortcuts_defaults,
            fs::read_shortcuts_overrides,
            fs::write_shortcuts_overrides,
            fs::create_file_entry,
            fs::create_dir_entry,
            fs::rename_entry,
            fs::duplicate_entry,
            fs::delete_entry,
            fs::read_text_file,
            fs::write_text_file,
            fs::get_file_info,
            fs::path_kind,
            fs::path_kinds,
            plugins::list_plugins,
            plugins::save_plugin,
            plugins::delete_plugin,
            plugins::run_plugin_command,
            net::network_online,
            plugins::check_cli_status,
            agent_updates::agent_versions,
            agent_updates::agent_update,
            provider_auth::provider_auth,
            plugins::codex_needs_no_daemon,
            plugins::open_in_vscode,
            agents::list_agent_sessions,
            agents::agent_detection_dump,
            agents::end_pty_agent,
            agents::hibernate::agent_hibernate_check,
            agents::hibernate::agent_hibernate,
            agents::hibernate::agent_wake,
            agents::agent_session_saved,
            agents::list_claude_agents,
            agents::list_claude_sessions,
            agents::list_codex_sessions,
            agents::history_session_path,
            agents::history_delete_sessions,
            agents::history_titles,
            agents::history_rename,
            agents::run_claude_usage_probe,
            git::git_repo_root,
            git::git_worktrees,
            git::git_toplevel,
            git::git_status,
            git::git_stage,
            git::git_unstage,
            git::git_commit,
            git::git_show_file,
            git::git_discard,
            git::git_branches,
            git::git_switch_branch,
            profiles::profiles_list,
            profiles::profile_create,
            profiles::profile_update,
            profiles::profile_delete,
            profiles::profile_for_path,
            profiles::profile_logout,
            profiles::profile_account_add,
            profiles::profile_account_remove,
            profiles::profile_entries_set,
            spend::cli_spend,
            opencode::opencode_console,
            cline::cline_usage,
            context::agent_context,
            agent_insight::agent_tools,
            mcp_config::connectors_overview,
            mcp_config::connectors_add,
            mcp_config::connectors_remove,
            mcp_config::connectors_set_enabled,
            mcp_config::connectors_files,
            agent_insight::agent_session_usage,
            agent_insight::chat_cache_info,
            plugins::cli_billing_mode,
            view_plugins::view_plugins_list,
            view_plugins::view_plugin_install,
            view_plugins::view_plugin_delete,
            newtab_background::newtab_background_set,
            newtab_background::newtab_background_get,
            newtab_background::newtab_background_clear,
            vibe::list_vibe_sessions,
            opencode_db::list_opencode_sessions,
            cline_db::list_cline_sessions,
            vibe::vibe_usage_stats,
            vibe::vibe_ensure_model,
            link_preview::link_preview,
            mcp_icons::mcp_icon,
            preview::preview_register_root,
            preview::preview_frame_check,
            preview::preview_pdf_bytes,
            preview::preview_image_bytes,
            preview::preview_probe_port,
            preview::preview_file_mtime,
            system::system_info,
            system::open_with_default_app,
            system::open_with_chooser,
            system::open_in_system_browser,
            system::wsl_default_distro,
            system::wsl_home_dir,
            system::powershell_history,
            system::set_window_square_corners,
            watcher::watch_dir,
            watcher::unwatch_dir,
            remote::remote_status,
            remote::remote_set_enabled,
            remote::remote_pair_start,
            remote::remote_revoke,
            remote::remote_snapshot_reply,
            remote::remote_pair_decide,
            remote::remote_pair_cancel,
            remote::remote_size_claim,
            remote::remote_publish_usage,
            remote::remote_publish_settings,
            remote::remote_publish_browser_tabs,
            remote::remote_publish_update,
            remote::remote_set_allow_update,
            remote::remote_relay_probe,
            remote::remote_relay_set,
            remote::remote_relay_switch_now,
            remote::remote_relay_backup,
            remote::remote_set_lan_discovery,
            remote::remote_publish_profiles,
            remote::remote_publish_actions,
            remote_client::remote_hosts,
            remote_client::remote_host_inspect,
            remote_client::remote_host_fingerprint,
            remote_client::remote_host_pair,
            remote_client::remote_host_login,
            remote_client::remote_host_cancel_pair,
            remote_client::remote_host_connect,
            remote_client::remote_host_disconnect,
            remote_client::remote_host_forget,
            remote_client::remote_host_send,
            remote_client::remote_host_cached,
            remote_client::tunnel::remote_host_tunnel,
            remote_client::tunnel::remote_host_upload,
            remote_client::project_move::remote_project_estimate,
            remote_client::project_move::remote_project_copy,
            remote_client::project_move::remote_project_cancel,
            remote_client::project_move::remote_project_delete_source,
            remote_client::project_move::remote_project_release_source,
        ])
        .build({
            // The `devtools` cargo feature (browser_view.rs) enables devtools on
            // every webview in release; the config-created main window opts out.
            let mut context = tauri::generate_context!();
            for w in context.config_mut().app.windows.iter_mut() {
                w.devtools = Some(cfg!(debug_assertions));
            }
            context
        })
        .expect("error while building tauri application")
        .run(|app, event| {
            // A host with no window must not leave when the event loop finds none,
            // nor the app while its windows are being built again after a crash.
            let mut revival = false;
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = &event {
                revival = webview_health::reviving();
                if headless::active() || revival {
                    api.prevent_exit();
                }
            }
            // Web processes ending from here on are the shutdown, not a crash.
            if !revival && matches!(event, tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }) {
                webview_health::set_exiting();
            }
            if matches!(event, tauri::RunEvent::Exit) {
                crash::end_session();
                provider_auth::shutdown();
                app.state::<chat::ChatState>().shutdown();
                app.state::<PtyState>().shutdown();
            }
        });
}

#[cfg(test)]
mod command_guard_tests {
    use std::path::Path;

    fn rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                rs_files(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }

    /// `#[tauri::command(async)]` on a sync `fn` runs the body inline on a
    /// tokio worker, where slow IO pins the worker. Commands must be `async fn`
    /// going through `crate::blocking` instead.
    #[test]
    fn no_sync_fn_behind_command_async_attribute() {
        let mut files = Vec::new();
        rs_files(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
        let mut bad = Vec::new();
        for file in files {
            let text = std::fs::read_to_string(&file).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if line.trim() != "#[tauri::command(async)]" {
                    continue;
                }
                let next = lines[i + 1..].iter().map(|l| l.trim()).find(|l| !l.is_empty() && !l.starts_with("#[") && !l.starts_with("//"));
                if let Some(next) = next {
                    if !next.contains("async fn") {
                        bad.push(format!("{}:{}: {}", file.display(), i + 1, next));
                    }
                }
            }
        }
        assert!(bad.is_empty(), "sync fn behind #[tauri::command(async)]:\n{}", bad.join("\n"));
    }
}
