//! Per-message dispatch of what the phone sends.

use super::*;

/// (connection, chat) pairs with a `ChatOlder` page request in flight; held for the task's life.
/// Keyed by connection too, so one client's page request never blocks another's.
static OLDER_INFLIGHT: std::sync::Mutex<Option<std::collections::HashSet<(u64, String)>>> = std::sync::Mutex::new(None);

struct OlderSlot(u64, String);

impl OlderSlot {
    /// `None` when the chat already has a request running.
    fn take(conn: u64, chat_id: &str) -> Option<Self> {
        let mut set = OLDER_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        set.get_or_insert_with(Default::default).insert((conn, chat_id.to_string())).then(|| Self(conn, chat_id.to_string()))
    }
}

impl Drop for OlderSlot {
    fn drop(&mut self) {
        if let Some(set) = OLDER_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            set.remove(&(self.0, self.1.clone()));
        }
    }
}

/// A folder a client names (git root, history project) must stay on this machine (`explorer::resolve`'s rule).
pub(super) fn ensure_local_dir(value: &str) -> Result<(), String> {
    let path = std::path::Path::new(value);
    if value.len() > 4096 || !crate::fs::is_local_path(path, false) || !crate::fs::links_stay_local(path) {
        return Err(tr("Percorso locale non valido", "Invalid local path").into());
    }
    Ok(())
}

/// A shell id a client may start a tab with: the fixed ones (`ShellOption::id`) or a WSL distro (`wsl:<name>`).
/// Anything else would be taken as a program name by `resolve_shell`.
pub(super) fn shell_id_ok(id: &str) -> bool {
    matches!(id, "system" | "cmd" | "powershell" | "pwsh" | "wsl" | "zsh" | "bash" | "sh")
        || id.strip_prefix("wsl:").is_some_and(|d| !d.is_empty() && d.len() <= 128 && !d.chars().any(|c| c.is_control() || matches!(c, '/' | '\\')))
}

/// A command line for a new tab: one line (a tab is fine), at most 4 KiB, no other control character.
pub(super) fn command_ok(command: &str) -> bool {
    command.len() <= 4096 && !command.chars().any(|c| c.is_control() && c != '\t')
}

/// Runs one Git panel request through the same functions the desktop panel invokes.
pub(super) async fn run_git(request: proto::GitRequest) -> Result<serde_json::Value, String> {
    use crate::git;
    use proto::GitRequest as R;
    fn json<T: Serialize>(v: T) -> Result<serde_json::Value, String> {
        serde_json::to_value(v).map_err(|e| e.to_string())
    }
    // Same rule as the explorer: nothing that would make Windows reach a network share or a device.
    let dir = match &request {
        R::Toplevel { path } => path,
        R::Status { root } | R::Stage { root, .. } | R::Unstage { root, .. } | R::Commit { root, .. } | R::Discard { root, .. }
        | R::Branches { root } | R::Switch { root, .. } | R::Show { root, .. } => root,
    };
    ensure_local_dir(dir)?;
    match request {
        R::Toplevel { path } => json(git::git_toplevel(path).await?),
        R::Status { root } => json(git::git_status(root).await?),
        R::Stage { root, paths } => json(git::git_stage(root, paths).await?),
        R::Unstage { root, paths } => json(git::git_unstage(root, paths).await?),
        R::Commit { root, message } => json(git::git_commit(root, message).await?),
        R::Discard { root, paths, untracked } => json(git::git_discard(root, paths, untracked).await?),
        R::Branches { root } => json(git::git_branches(root).await?),
        R::Switch { root, name, create_from_remote } => json(git::git_switch_branch(root, name, create_from_remote).await?),
        R::Show { root, path, rev } => json(git::git_show_file(root, path, rev).await?),
    }
}

/// The agent session lists of the project at `cwd`, as the desktop's History panel loads them.
pub(super) async fn run_history(app: AppHandle, cwd: String) -> Result<serde_json::Value, String> {
    use crate::git;
    ensure_local_dir(&cwd)?;
    // The repo's worktrees count as the project.
    let roots = match git::git_repo_root(cwd.clone()).await {
        Ok(Some(root)) => match git::git_worktrees(root.clone()).await {
            Ok(w) if !w.is_empty() => w.into_iter().map(|w| w.path).collect(),
            _ => vec![root],
        },
        _ => vec![cwd],
    };
    fn list<T: Serialize>(r: Result<Vec<T>, String>) -> serde_json::Value {
        r.ok().and_then(|v| serde_json::to_value(v).ok()).unwrap_or_else(|| serde_json::json!([]))
    }
    // Independent lists: gathered together, so a cold cache costs the slowest one, not their sum.
    let (claude, codex, vibe, opencode, cline) = tokio::join!(
        crate::agents::claude_history::list_claude_sessions(app.clone(), roots.clone()),
        crate::agents::list_codex_sessions(app.clone(), Some(false)),
        crate::vibe::list_vibe_sessions(app.clone(), Some(false)),
        crate::opencode_db::list_opencode_sessions(app.clone(), Some(false)),
        crate::cline_db::list_cline_sessions(app.clone(), Some(false)),
    );
    let (claude, codex, vibe, opencode, cline) = (list(claude), list(codex), list(vibe), list(opencode), list(cline));
    // The names given in the History, of the sessions listed only.
    let mut titles = crate::agents::history_titles(app).await.unwrap_or_default();
    let listed: std::collections::HashSet<String> = [("claude", &claude), ("codex", &codex), ("vibe", &vibe), ("opencode", &opencode), ("cline", &cline)]
        .into_iter()
        .flat_map(|(cli, v)| v.as_array().into_iter().flatten().filter_map(move |s| Some(format!("{cli}:{}", s.get("sessionId")?.as_str()?))))
        .collect();
    titles.retain(|key, _| listed.contains(key));
    Ok(serde_json::json!({ "roots": roots, "titles": titles, "claude": claude, "codex": codex, "vibe": vibe, "opencode": opencode, "cline": cline }))
}

impl Conn {
    /// Who hears how a new tab goes: this connection, when it named the request and this host answers
    /// (a headless one; a window opens tabs on its own).
    fn tab_reply(&self, request_id: Option<String>) -> Option<crate::headless::Reply> {
        let request_id = request_id.filter(|r| !r.is_empty() && r.len() <= MAX_ID_BYTES)?;
        crate::headless::active().then(|| crate::headless::Reply::new(request_id, self.out_tx.clone()))
    }

    pub(super) async fn handle(&mut self, msg: ClientMsg) {
        // A host with accounts: what the connection's account does not own is not there for it.
        if crate::headless::users_mode() {
            match self.scope() {
                Some(scope) => match scope::check(&msg, &scope) {
                    scope::Verdict::Allow => {}
                    scope::Verdict::Deny(it, en) => {
                        let reply = match &msg {
                            ClientMsg::NewTab { request_id, .. } | ClientMsg::NewChat { request_id, .. } => self.tab_reply(request_id.clone()),
                            _ => None,
                        };
                        return self.refuse_tab(&reply, tr(it, en));
                    }
                    scope::Verdict::Reply(reply) => return self.send(reply),
                },
                None if !matches!(msg, ClientMsg::Ping | ClientMsg::Hello { .. } | ClientMsg::Background { .. }) => {
                    return self.error(tr("Accesso richiesto", "Login required"), None);
                }
                None => {}
            }
        }
        match msg {
            ClientMsg::ProviderAuth { request_id, request } => self.provider_auth(request_id, request),
            ClientMsg::Hello { caps } => {
                self.auth_supported = caps.iter().any(|cap| cap == "providerAuth");
                self.resized_supported = caps.iter().any(|cap| cap == "resized");
                self.relay_supported = caps.iter().any(|cap| cap == "hostRelay");
                self.send_host_relay();
            }
            ClientMsg::RelayAck { fingerprint } => self.shared.relay_acked(self.id, &fingerprint),
            ClientMsg::Auth { .. } | ClientMsg::Pair { .. } | ClientMsg::Login { .. } => {}
            ClientMsg::Ping => self.send(ServerMsg::Pong),
            ClientMsg::List => {
                let tabs = self.shared.latest_tabs();
                self.last_tabs = tabs.clone();
                self.send(ServerMsg::Tabs { tabs });
            }
            ClientMsg::Background { on } => self.set_background(on),
            ClientMsg::Open { pty_id, cols, rows } => {
                self.prune_subs();
                if self.subs.len() >= MAX_SUBS && !self.subs.contains_key(&pty_id) {
                    self.error(tr("Troppi terminali aperti", "Too many open terminals"), Some(pty_id));
                    return;
                }
                if let Some(old) = self.subs.remove(&pty_id) {
                    old.abort();
                }
                // Size first: the window then resizes its terminal before the
                // snapshot request that follows reaches it.
                if let (Some(cols), Some(rows)) = (cols, rows) {
                    self.shared.claim_size(&pty_id, self.id, cols, rows);
                }
                let task = tokio::spawn(stream_pty(Arc::clone(&self.shared), pty_id.clone(), self.out_tx.clone(), self.resized_supported));
                self.subs.insert(pty_id, task);
            }
            ClientMsg::Resize { pty_id, cols, rows } => {
                // Only a tab this phone has open (and so may be sizing).
                if self.subs.contains_key(&pty_id) {
                    self.shared.claim_size(&pty_id, self.id, cols, rows);
                }
            }
            ClientMsg::Close { pty_id } => {
                self.paused_ptys.retain(|id| *id != pty_id);
                if let Some(task) = self.subs.remove(&pty_id) {
                    task.abort();
                }
                self.shared.release_size(&pty_id, self.id);
            }
            ClientMsg::Input { pty_id, data } => {
                if data.len() > proto::MAX_INPUT_BYTES {
                    self.error(tr("Input troppo lungo", "Input too large"), Some(pty_id));
                } else {
                    // A prompt sent from the phone: the window's agent
                    // notifications must count it like an Enter typed there.
                    // A paste with line breaks inside doesn't count, only input
                    // that ends in Enter.
                    if data.ends_with('\r') {
                        if let Some(window) = self.shared.app.state::<PtyState>().owner_of(&pty_id) {
                            let _ = self.shared.app.emit_to(window.as_str(), EVT_SUBMIT, &pty_id);
                        }
                    }
                    self.input(pty_id, data);
                }
            }
            ClientMsg::Action { id, pty_id } => {
                if !self.shared.actions.borrow().iter().any(|a| a.id == id) {
                    self.error(tr("Azione sconosciuta", "Unknown action"), pty_id);
                    return;
                }
                let owner = pty_id.as_deref().and_then(|p| self.shared.app.state::<PtyState>().owner_of(p));
                let Some(window) = owner.or_else(|| self.shared.default_window()) else {
                    self.error(tr("Nessuna finestra aperta", "No window is open"), pty_id);
                    return;
                };
                let payload = serde_json::json!({ "id": id, "ptyId": pty_id });
                let _ = self.shared.app.emit_to(window.as_str(), EVT_RUN_ACTION, payload);
            }
            ClientMsg::Rename { pty_id, label } => {
                let label = label.trim();
                if label.is_empty() {
                    return;
                }
                if label.chars().count() > 128 {
                    self.error(tr("Nome troppo lungo", "Name too long"), Some(pty_id));
                    return;
                }
                let Some(window) = self.shared.app.state::<PtyState>().owner_of(&pty_id) else {
                    self.error(tr("Terminale non trovato", "Terminal not found"), Some(pty_id));
                    return;
                };
                let payload = serde_json::json!({ "ptyId": pty_id, "label": label });
                let _ = self.shared.app.emit_to(window.as_str(), EVT_RENAME_TAB, payload);
            }
            ClientMsg::CloseTab { pty_id } => {
                let Some(window) = self.shared.app.state::<PtyState>().owner_of(&pty_id) else {
                    self.error(tr("Terminale non trovato", "Terminal not found"), Some(pty_id));
                    return;
                };
                if crate::headless::active() {
                    crate::headless::close_tab(&self.shared.app, &pty_id);
                    return;
                }
                let payload = serde_json::json!({ "ptyId": pty_id });
                let _ = self.shared.app.emit_to(window.as_str(), EVT_CLOSE_TAB, payload);
            }
            ClientMsg::NewTab { cwd, cli, profile, shell, command, type_only, request_id } => {
                let reply = self.tab_reply(request_id);
                let cwd = cwd.filter(|c| !c.trim().is_empty());
                if !self.new_target_ok(&reply, &cwd, cli.as_deref(), &profile) {
                    return;
                }
                // Like a local new-tab launch: `shell` is one of the known ids, `command` a single line.
                let command = command.filter(|c| !c.trim().is_empty());
                if shell.as_deref().is_some_and(|s| !shell_id_ok(s)) || command.as_deref().is_some_and(|c| !command_ok(c)) {
                    self.refuse_tab(&reply, tr("Richiesta non valida", "Invalid request"));
                    return;
                }
                let Some(window) = self.shared.default_window() else {
                    self.refuse_tab(&reply, tr("Nessuna finestra aperta", "No window is open"));
                    return;
                };
                let payload = serde_json::json!({ "cwd": cwd, "cli": cli, "profile": profile, "shell": shell, "command": command, "typeOnly": type_only });
                if crate::headless::active() {
                    crate::headless::new_tab(&self.shared.app, self.user.as_deref(), payload, reply);
                    return;
                }
                let _ = self.shared.app.emit_to(window.as_str(), EVT_NEW_TAB, payload);
            }
            ClientMsg::Shells { request_id } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let out = self.out_tx.clone();
                self.spawn_guarded("shells", 1, async move {
                    // Probes for WSL (spawns wsl.exe): off the connection loop.
                    let result = crate::blocking(|| serde_json::to_value(crate::pty::shells::list_shell_options_blocking()).map_err(|e| e.to_string())).await;
                    let (result, error) = match result { Ok(v) => (Some(v), None), Err(e) => (None, Some(e)) };
                    let _ = out.send(ServerMsg::Shells { request_id, result, error }).await;
                });
            }
            ClientMsg::Move { request_id, op } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let out = self.out_tx.clone();
                let user = self.user.clone();
                self.spawn_task(async move {
                    let outcome = match project_move::Ctx::for_conn(user.as_deref(), Some(out.clone())) {
                        Ok(ctx) => project_move::handle(&ctx, op).await,
                        Err(e) => Err(e),
                    };
                    let (result, error) = match outcome { Ok(r) => (Some(r), None), Err(e) => (None, Some(e)) };
                    let _ = out.send(ServerMsg::Move { request_id, result, error }).await;
                });
            }
            ClientMsg::HostInfo { request_id } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let out = self.out_tx.clone();
                self.spawn_guarded("hostinfo", 1, async move {
                    let result = crate::blocking(|| serde_json::to_value(crate::system::system_info_blocking()).map_err(|e| e.to_string())).await;
                    let (result, error) = match result { Ok(v) => (Some(v), None), Err(e) => (None, Some(e)) };
                    let _ = out.send(ServerMsg::HostInfo { request_id, result, error }).await;
                });
            }
            ClientMsg::NewChat { cli, cwd, profile, in_chat, request_id } => {
                let reply = self.tab_reply(request_id);
                let cwd = cwd.filter(|c| !c.trim().is_empty());
                if !self.new_target_ok(&reply, &cwd, Some(&cli), &profile) {
                    return;
                }
                let Some(window) = self.shared.default_window() else {
                    self.refuse_tab(&reply, tr("Nessuna finestra aperta", "No window is open"));
                    return;
                };
                // In the tab of a chat: the window showing that one does it.
                let host_chat = match &in_chat {
                    Some(id) => match self.chat(id) {
                        Some(chat) => Some(chat),
                        None => {
                            self.tab_failed(&reply, tr("Chat non trovata", "Chat not found"));
                            return;
                        }
                    },
                    None => None,
                };
                let window = host_chat.as_ref().map_or(window, |c| c.window.clone());
                let payload = serde_json::json!({ "cwd": cwd, "cli": cli, "profile": profile, "tabId": host_chat.map(|c| c.tab_id) });
                if crate::headless::active() {
                    crate::headless::new_chat(&self.shared.app, self.user.as_deref(), payload, reply);
                    return;
                }
                let _ = self.shared.app.emit_to(window.as_str(), EVT_NEW_CHAT, payload);
            }
            ClientMsg::ChatOpen { chat_id, after_seq, paged } => {
                self.prune_subs();
                if chat_id.len() > MAX_ID_BYTES {
                    self.error(tr("Chat non trovata", "Chat not found"), None);
                    return;
                }
                if self.chat_subs.len() >= MAX_CHAT_SUBS && !self.chat_subs.contains_key(&chat_id) {
                    self.chat_error(tr("Troppe chat aperte", "Too many open chats"), &chat_id);
                    return;
                }
                self.paused_chats.retain(|(id, _)| *id != chat_id);
                self.open_chat(chat_id, after_seq, paged);
            }
            ClientMsg::ChatOlder { chat_id, before_seq } => {
                // Always answered, so the client's "loading" ends: an empty page that says there is no more.
                let empty = ServerMsg::ChatOlder { chat_id: chat_id.clone(), events: Vec::new(), partial: false, has_more: false, first_seq: 0 };
                if chat_id.len() > MAX_ID_BYTES || before_seq == 0 || !self.chat_subs.contains_key(&chat_id) {
                    self.send(empty);
                    return;
                }
                // One page request per chat and connection at a time: a flood of them is dropped (the one
                // running answers).
                let Some(slot) = OlderSlot::take(self.id, &chat_id) else { return };
                let shared = Arc::clone(&self.shared);
                let out = self.out_tx.clone();
                self.spawn_task(async move {
                    let _slot = slot;
                    super::chat::send_older(shared, chat_id, before_seq, out).await;
                });
            }
            ClientMsg::ChatClose { chat_id } => {
                self.paused_chats.retain(|(id, _)| *id != chat_id);
                if let Some((task, _)) = self.chat_subs.remove(&chat_id) {
                    task.abort();
                }
            }
            ClientMsg::ChatPrompt { chat_id, text, request_id, attachments } => self.prompt(chat_id, text, request_id, attachments),
            ClientMsg::ChatCancel { chat_id } => {
                if chat_id.len() > MAX_ID_BYTES {
                    self.error(tr("Chat non trovata", "Chat not found"), None);
                } else {
                    self.spawn_chat(move |chats| chats.cancel(&chat_id));
                }
            }
            ClientMsg::ChatResume { chat_id, text } => {
                if chat_id.len() > MAX_ID_BYTES || text.as_ref().is_some_and(|t| t.len() > crate::chat::MAX_RESUME_TEXT_BYTES) {
                    self.error(tr("Chat non trovata", "Chat not found"), None);
                } else {
                    self.spawn_chat(move |chats| chats.update_resume(&chat_id, text));
                }
            }
            ClientMsg::ChatPermission { chat_id, request_id, option_id } => {
                let short = chat_id.len() <= MAX_ID_BYTES
                    && option_id.as_ref().is_none_or(|o| o.len() <= MAX_ID_BYTES)
                    && request_id.to_string().len() <= MAX_ID_BYTES;
                if short {
                    self.spawn_chat(move |chats| chats.permission(&chat_id, &request_id, option_id.as_deref()));
                } else {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                }
            }
            ClientMsg::PeerDecide { message_id, decision } => {
                if message_id.len() <= MAX_ID_BYTES && decision.len() <= MAX_ID_BYTES {
                    let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
                    tauri::async_runtime::spawn(async move {
                        let result = crate::blocking(move || crate::agent_messages::decide(&app, &message_id, &decision)).await;
                        if let Err(message) = result {
                            let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                        }
                    });
                } else {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                }
            }
            ClientMsg::BrowserConsent { consent_id, choice } => {
                if consent_id.len() <= MAX_ID_BYTES && matches!(choice.as_str(), "full" | "read" | "deny" | "once" | "site") {
                    crate::browser_control::answer_consent(&self.shared.app, &consent_id, &choice);
                } else {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                }
            }
            ClientMsg::ChatQueueHint { chat_id, count } => {
                if chat_id.len() <= MAX_ID_BYTES {
                    let app = self.shared.app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = crate::blocking(move || {
                            crate::agent_messages::queue_hint(&app, &chat_id, count as usize);
                            Ok(())
                        })
                        .await;
                    });
                }
            }
            ClientMsg::ChatAsk { chat_id, request_id, action, content } => {
                let short = chat_id.len() <= MAX_ID_BYTES
                    && action.len() <= MAX_ID_BYTES
                    && request_id.to_string().len() <= MAX_ID_BYTES
                    && content.as_ref().is_none_or(|c| c.to_string().len() <= proto::MAX_INPUT_BYTES);
                if short {
                    self.spawn_chat(move |chats| chats.ask(&chat_id, &request_id, &action, content));
                } else {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                }
            }
            ClientMsg::ChatMode { chat_id, mode_id } => {
                if chat_id.len() > MAX_ID_BYTES || mode_id.is_empty() || mode_id.len() > MAX_ID_BYTES {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                    return;
                }
                let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
                tauri::async_runtime::spawn(async move {
                    let result = app.state::<ChatState>().set_mode(&chat_id, mode_id).await;
                    if let Err(message) = result {
                        let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                    }
                });
            }
            // As `ChatMode`; the new model reaches every view as a chat event
            // and the phones' list as a fresh `chats`.
            ClientMsg::ChatModel { chat_id, model_id } => {
                if chat_id.len() > MAX_ID_BYTES || model_id.is_empty() || model_id.len() > MAX_ID_BYTES {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                    return;
                }
                let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
                tauri::async_runtime::spawn(async move {
                    let result = app.state::<ChatState>().set_model(&chat_id, model_id).await;
                    if let Err(message) = result {
                        let message = format!("{}: {message}", tr("Impossibile cambiare modello", "Couldn't change the model"));
                        let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                    }
                });
            }
            // As `ChatModel`, for the thinking level.
            ClientMsg::ChatThought { chat_id, value } => {
                if chat_id.len() > MAX_ID_BYTES || value.is_empty() || value.len() > MAX_ID_BYTES {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                    return;
                }
                let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
                tauri::async_runtime::spawn(async move {
                    let result = app.state::<ChatState>().set_thought(&chat_id, value).await;
                    if let Err(message) = result {
                        let message = format!("{}: {message}", tr("Impossibile cambiare il livello di ragionamento", "Couldn't change the thinking level"));
                        let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                    }
                });
            }
            // What new chats start with: the phones' list says the outcome with a fresh `chats`.
            ClientMsg::ChatDefault { chat_id, kind, value } => {
                if chat_id.len() > MAX_ID_BYTES || !matches!(kind.as_str(), "model" | "mode") || value.as_ref().is_some_and(|v| v.is_empty() || v.len() > MAX_ID_BYTES) {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                    return;
                }
                let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
                tauri::async_runtime::spawn(async move {
                    if let Err(message) = crate::chat::chat_set_default(app, chat_id, kind, value).await {
                        let message = format!("{}: {message}", tr("Impossibile cambiare il predefinito", "Couldn't change the default"));
                        let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                    }
                });
            }
            // As `ChatThought`, for the goal controls.
            ClientMsg::ChatGoal { chat_id, action } => {
                if chat_id.len() > MAX_ID_BYTES || !matches!(action.as_str(), "pause" | "resume" | "clear") {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                    return;
                }
                let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
                tauri::async_runtime::spawn(async move {
                    let result = app.state::<ChatState>().goal_action(&chat_id, action).await;
                    if let Err(message) = result {
                        let message = format!("{}: {message}", tr("Impossibile controllare il goal", "Couldn't control the goal"));
                        let _ = out.try_send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false });
                    }
                });
            }
            ClientMsg::ChatTerminal { chat_id } => {
                let Some(chat) = self.chat(&chat_id) else { return };
                let _ = self.shared.app.emit_to(chat.window.as_str(), EVT_CHAT_TERMINAL, serde_json::json!({ "tabId": chat.tab_id }));
            }
            ClientMsg::TerminalChat { pty_id } => {
                let Some(window) = self.shared.app.state::<PtyState>().owner_of(&pty_id) else {
                    self.error(tr("Terminale non trovato", "Terminal not found"), Some(pty_id));
                    return;
                };
                let payload = serde_json::json!({ "ptyId": pty_id });
                let _ = self.shared.app.emit_to(window.as_str(), EVT_TERMINAL_CHAT, payload);
            }
            ClientMsg::TypedAgent { pty_id, line } => {
                if line.len() > 64 || pty_id.len() > MAX_ID_BYTES {
                    self.error(tr("Richiesta non valida", "Invalid request"), Some(pty_id));
                    return;
                }
                match self.shared.app.state::<PtyState>().owner_of(&pty_id) {
                    Some(window) => {
                        let payload = serde_json::json!({ "ptyId": pty_id, "line": line });
                        let _ = self.shared.app.emit_to(window.as_str(), EVT_TYPED_AGENT, payload);
                    }
                    None => self.input(pty_id, "\r".into()),
                }
            }
            ClientMsg::ChatRename { chat_id, label } => {
                let label = label.trim();
                if label.is_empty() {
                    return;
                }
                if label.chars().count() > 128 {
                    self.error(tr("Nome troppo lungo", "Name too long"), None);
                    return;
                }
                let Some(chat) = self.chat(&chat_id) else { return };
                let payload = serde_json::json!({ "tabId": chat.tab_id, "label": label });
                let _ = self.shared.app.emit_to(chat.window.as_str(), EVT_CHAT_RENAME, payload);
            }
            ClientMsg::ChatCloseTab { chat_id } => {
                let Some(chat) = self.chat(&chat_id) else { return };
                if crate::headless::active() {
                    crate::headless::close_chat(&self.shared.app, &chat.tab_id);
                    return;
                }
                let payload = serde_json::json!({ "tabId": chat.tab_id });
                let _ = self.shared.app.emit_to(chat.window.as_str(), EVT_CHAT_CLOSE, payload);
            }
            ClientMsg::TabOp { target, op } => {
                match &op {
                    TabOp::Move { index, group, .. } if *index > 1000 || group.as_ref().is_some_and(|g| g.len() > 64) => return,
                    TabOp::Color { color: Some(c) } if c.len() > 64 => return,
                    TabOp::GroupMove { group_id } if group_id.len() > 64 => return,
                    TabOp::GroupUpdate { name, color } => {
                        if name.as_ref().is_some_and(|n| n.len() > 80) || color.as_ref().is_some_and(|c| c.len() > 64) {
                            return;
                        }
                    }
                    _ => {}
                }
                let (window, mut payload) = match target {
                    TabTarget::Pty { pty_id } => {
                        let Some(window) = self.shared.app.state::<PtyState>().owner_of(&pty_id) else {
                            self.error(tr("Terminale non trovato", "Terminal not found"), Some(pty_id));
                            return;
                        };
                        (window, serde_json::json!({ "ptyId": pty_id }))
                    }
                    TabTarget::Chat { chat_id } => {
                        let Some(chat) = self.chat(&chat_id) else { return };
                        (chat.window.clone(), serde_json::json!({ "tabId": chat.tab_id }))
                    }
                };
                if crate::headless::active() {
                    // No window here: moving is the one strip action this host does itself (it has no groups or colours).
                    if let TabOp::Move { index, whole_group: false, .. } = op {
                        crate::headless::move_tab(&self.shared.app, payload["ptyId"].as_str(), payload["tabId"].as_str(), index as usize);
                    }
                    return;
                }
                payload["op"] = serde_json::to_value(&op).unwrap_or_default();
                let _ = self.shared.app.emit_to(window.as_str(), EVT_TAB_OP, payload);
            }
            ClientMsg::BrowserOp { op } => self.browser_op(op),
            ClientMsg::ChatClear { chat_id } => {
                let Some(chat) = self.chat(&chat_id) else { return };
                let _ = self.shared.app.emit_to(chat.window.as_str(), EVT_CHAT_CLEAR, serde_json::json!({ "chatId": chat_id }));
            }
            ClientMsg::ChatHandoff { chat_id, cli, profile, mode } => {
                if !matches!(mode.as_str(), "summary" | "transcript" | "native")
                    || !crate::agents::registry::is_known(&cli)
                    || profile.as_ref().is_some_and(|p| p.len() > 128)
                {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                    return;
                }
                let Some(chat) = self.chat(&chat_id) else { return };
                if crate::headless::active() {
                    self.error(tr("Passaggio non disponibile qui", "Handoff not available here"), None);
                    return;
                }
                let payload = serde_json::json!({ "tabId": chat.tab_id, "chatId": chat_id, "cli": cli, "profile": profile, "mode": mode });
                let _ = self.shared.app.emit_to(chat.window.as_str(), EVT_CHAT_HANDOFF, payload);
            }
            ClientMsg::ChatHandoffHistory { session_id } => self.send_chat_handoff_history(session_id),
            ClientMsg::Views => self.send_views(),
            ClientMsg::AgentVersions { request_id, force } => self.agent_versions(request_id, force),
            ClientMsg::AgentInstall { request_id, id, version } => self.agent_op(request_id, id, version, false),
            ClientMsg::AgentUninstall { request_id, id } => self.agent_op(request_id, id, None, true),
            ClientMsg::UpdateCheck => self.emit_update_event(EVT_UPDATE_CHECK),
            ClientMsg::UpdateInstall => {
                if !lock(&self.shared.config).allow_phone_update {
                    self.error(
                        tr(
                            "Aggiornamento da telefono non consentito: attivalo nelle impostazioni di accesso remoto del desktop",
                            "Updating from the phone is not allowed: enable it in the desktop's remote access settings",
                        ),
                        None,
                    );
                    return;
                }
                self.emit_update_event(EVT_UPDATE_INSTALL);
            }
            ClientMsg::ViewFile { view_id, path } => {
                if view_id.len() > MAX_ID_BYTES || path.len() > 1024 {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                } else {
                    self.send_view_file(view_id, path);
                }
            }
            ClientMsg::ChatImage { chat_id, id, path, url, request_id } => {
                let ok = chat_id.as_ref().map_or(true, |c| c.len() <= MAX_ID_BYTES)
                    && id.as_ref().map_or(true, |i| i.len() <= MAX_ID_BYTES)
                    && path.as_ref().map_or(true, |p| p.len() <= 4096)
                    && url.as_ref().map_or(true, |u| u.len() <= 2048)
                    && request_id.as_ref().is_none_or(|r| !r.is_empty() && r.len() <= MAX_ID_BYTES)
                    && [id.is_some(), path.is_some(), url.is_some()].into_iter().filter(|b| *b).count() == 1;
                if ok {
                    self.send_chat_image(chat_id, id, path, url, request_id);
                } else {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                }
            }
            ClientMsg::LinkPreview { url } => {
                if url.len() > LINK_URL_MAX_BYTES {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                } else {
                    self.send_link_preview(url);
                }
            }
            ClientMsg::McpIcon { chat_id, server } => {
                if server.len() > 200 {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                } else {
                    self.send_mcp_icon(chat_id, server);
                }
            }
            ClientMsg::AgentInsight { pty_id, chat_id } => {
                if pty_id.is_some() == chat_id.is_some() {
                    self.error(tr("Richiesta non valida", "Invalid request"), None);
                } else {
                    self.send_agent_insight(pty_id, chat_id);
                }
            }
            ClientMsg::ChatCacheInfo { chat_id } => self.send_chat_cache_info(chat_id),
            ClientMsg::ChatConnectors { chat_id } => self.send_chat_connectors(chat_id, None),
            ClientMsg::ChatConnectorSet { chat_id, id, on } => self.send_chat_connectors(chat_id, Some((id, on))),
            ClientMsg::ChatReopen { chat_id } => {
                let Some(chat) = self.chat(&chat_id) else { return };
                let _ = self.shared.app.emit_to(chat.window.as_str(), EVT_CHAT_REOPEN, serde_json::json!({ "chatId": chat_id }));
            }
            ClientMsg::DictStart { session, language } => {
                dictation::start(&self.shared.app, self.id, self.out_tx.clone(), session, language)
            }
            ClientMsg::DictStop { session } => dictation::stop(self.id, &session),
            ClientMsg::DictCancel { session } => dictation::cancel(self.id, &session),
            ClientMsg::Set { key, value } => {
                if key.is_empty() || key.len() > 64 {
                    self.error(tr("Impostazione non valida", "Invalid setting"), None);
                    return;
                }
                if serde_json::to_string(&value).map_or(true, |text| text.len() > MAX_SET_BYTES) {
                    self.error(tr("Valore troppo grande", "Value too large"), None);
                    return;
                }
                // A headless host has no window to apply it: the setting is the account's own, kept in its file.
                if crate::headless::active() {
                    let (user, base, out) = (self.user.clone(), self.shared.settings.borrow().clone(), self.out_tx.clone());
                    self.spawn_task(async move {
                        let msg = match crate::headless::settings::set(user.as_deref(), &key, &value).await {
                            Ok(()) => ServerMsg::Settings { settings: crate::headless::settings::effective(&base, user.as_deref()) },
                            Err(e) => {
                                eprintln!("headless: setting {key} not saved: {e}");
                                ServerMsg::Error { message: tr("Impostazione non valida", "Invalid setting").to_string(), pty_id: None, chat_id: None, fatal: false }
                            }
                        };
                        let _ = out.send(msg).await;
                    });
                    return;
                }
                // Global emit: every window's bridge applies it; the setters are
                // idempotent and the windows share localStorage.
                let _ = self.shared.app.emit(EVT_SET_SETTING, serde_json::json!({ "key": key, "value": value }));
            }
            ClientMsg::Profile { op, id, name, color, copy_settings, delete_files, cli, profile_ref, entries } => {
                let short = |v: &Option<String>, max: usize| v.as_ref().is_none_or(|s| s.len() <= max);
                // A ref is `<base>@<cli>.aN`: room for the base id plus the suffix.
                let ok = short(&id, 128) && short(&name, 64) && short(&color, 16) && short(&cli, 16) && short(&profile_ref, 128)
                    && entries.as_ref().is_none_or(|e| e.len() <= 64 && e.iter().all(|e| e.cli.len() <= 16 && e.account.len() <= 16));
                // Sign-in / out also take the default profile (`""`); the rest need a real one.
                let needs_id = matches!(op.as_str(), "update" | "delete");
                let needs_look = matches!(op.as_str(), "create" | "update");
                let cli_ok = cli.as_deref().is_some_and(crate::agents::registry::is_known);
                let valid = ok
                    && matches!(op.as_str(), "create" | "update" | "delete" | "login" | "logout" | "accountAdd" | "accountRemove" | "entriesSet")
                    && (!needs_id || id.as_deref().is_some_and(|s| !s.is_empty()))
                    && (needs_id || !matches!(op.as_str(), "login" | "logout" | "accountAdd" | "entriesSet") || id.is_some())
                    && (!needs_look || (name.as_deref().is_some_and(|s| !s.trim().is_empty()) && color.is_some()))
                    && (!matches!(op.as_str(), "login" | "logout" | "accountAdd" | "accountRemove") || cli_ok)
                    && (op != "accountRemove" || profile_ref.is_some())
                    && (op != "entriesSet" || entries.as_ref().is_some_and(|e| e.iter().all(|e| crate::agents::registry::is_known(&e.cli))));
                if !valid {
                    self.error(tr("Richiesta profilo non valida", "Invalid profile request"), None);
                    return;
                }
                // A headless host has no window for the profile dialogs: it signs an account in (the provider sign-in)
                // and out, as the connection's account; the rest of the profile management needs a window.
                if crate::headless::active() {
                    self.headless_profile(op, id, cli);
                    return;
                }
                // Only the leader window (the one that publishes the profiles) acts on it.
                let Some(window) = self.shared.default_window() else {
                    self.error(tr("Nessuna finestra aperta", "No window is open"), None);
                    return;
                };
                let payload = serde_json::json!({
                    "op": op, "id": id, "name": name, "color": color, "cli": cli,
                    "copySettings": copy_settings, "deleteFiles": delete_files,
                    "ref": profile_ref, "entries": entries,
                });
                // `accountAdd` signs the new account in, like `login`: it needs the window's terminal tabs / auth dialog.
                let event = if matches!(op.as_str(), "login" | "accountAdd") { EVT_PROFILE_LOGIN } else { EVT_PROFILE };
                let _ = self.shared.app.emit_to(window.as_str(), event, payload);
            }
            ClientMsg::Ls { pty_id, path } => self.spawn_fs(pty_id, move |root, pty_id| {
                list_dir(root, path.as_deref().unwrap_or("")).map(|(path, entries, truncated)| ServerMsg::Ls { pty_id, path, entries, truncated })
            }),
            ClientMsg::Read { pty_id, path } => self.spawn_fs(pty_id, move |root, pty_id| {
                read_text(root, &path).map(|(path, text, truncated)| ServerMsg::File { pty_id, path, text, truncated })
            }),
            ClientMsg::Fs { request_id, request } => {
                if request_id.len() > 128 { return; }
                let config = self.shared.app.path().app_config_dir().ok();
                let as_user = self.scope().map(|s| crate::headless::RunAs::of(&s.user));
                let out = self.out_tx.clone();
                // The generation is claimed here, in arrival order: a newer search of this connection stops an older walk.
                let slot = match &request {
                    proto::FsRequest::Search { dirs_only, .. } => Some(explorer::begin_search(self.id, *dirs_only)),
                    _ => None,
                };
                self.spawn_task(async move {
                    let result = crate::blocking(move || explorer::run_for_user(request, config.as_deref(), slot, as_user.as_ref())).await;
                    let (response, error) = match result { Ok(r) => (Some(r), None), Err(e) => (None, Some(e)) };
                    let _ = out.send(ServerMsg::Fs { request_id, response, error }).await;
                });
            }
            ClientMsg::Git { request_id, request } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let out = self.out_tx.clone();
                self.spawn_task(async move {
                    let (result, error) = match run_git(request).await { Ok(v) => (Some(v), None), Err(e) => (None, Some(e)) };
                    let _ = out.send(ServerMsg::Git { request_id, result, error }).await;
                });
            }
            ClientMsg::History { request_id, cwd } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let app = self.shared.app.clone();
                let out = self.out_tx.clone();
                self.spawn_guarded("history", 2, async move {
                    let (result, error) = match run_history(app, cwd).await { Ok(v) => (Some(v), None), Err(e) => (None, Some(e)) };
                    let _ = out.send(ServerMsg::History { request_id, result, error }).await;
                });
            }
            ClientMsg::HistoryRename { cli, session_id, title } => {
                let app = self.shared.app.clone();
                let out = self.out_tx.clone();
                self.spawn_task(async move {
                    match crate::agents::history_rename(app.clone(), cli, session_id, title).await {
                        // The windows' own lists show the new name too.
                        Ok(()) => { let _ = app.emit(EVT_HISTORY_TITLES, ()); }
                        Err(message) => { let _ = out.send(ServerMsg::Error { message, pty_id: None, chat_id: None, fatal: false }).await; }
                    }
                });
            }
            ClientMsg::HistoryDelete { request_id, items } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let bad = |s: &str, max: usize| s.is_empty() || s.len() > max || s.chars().any(|c| c.is_control());
                let bad_path = |s: &str, max: usize| bad(s, max) || s.contains(['/', '\\']);
                let invalid = items.len() > 500
                    || items.iter().any(|i| bad_path(&i.cli, 32) || bad_path(&i.session_id, 256) || i.profile.as_deref().is_some_and(|p| bad_path(p, 128)) || i.wsl_distro.as_deref().is_some_and(|d| bad_path(d, 128)));
                if invalid {
                    self.send(ServerMsg::HistoryDelete { request_id, result: None, error: Some(tr("Richiesta non valida", "Invalid request").to_string()) });
                    return;
                }
                // Sessions open in a tab here (chat or terminal) are never deleted: the tab would lose its history.
                let mut open: std::collections::HashSet<String> = self.shared.chat_infos().into_iter().filter_map(|c| c.session_id).collect();
                open.extend(self.shared.app.state::<ChatState>().list().into_iter().filter_map(|c| c.session_id));
                open.extend(self.shared.latest_tabs().into_iter().filter_map(|t| t.session_id));
                let (items, refused): (Vec<_>, Vec<_>) = items.into_iter().partition(|i| !open.contains(&i.session_id));
                let app = self.shared.app.clone();
                let out = self.out_tx.clone();
                // An account of a host with accounts deletes in its own folders, as itself.
                let as_user = self.scope().map(|s| crate::headless::RunAs::of(&s.user));
                crate::homectx::spawn(async move {
                    let items = items.into_iter().map(|i| crate::agents::HistoryItem { cli: i.cli, session_id: i.session_id, profile: i.profile, wsl_distro: i.wsl_distro }).collect();
                    let (result, error) = match crate::agents::history_delete_for(app, items, as_user).await {
                        Ok(mut report) => {
                            let why = tr("Aperta in una scheda", "Open in a tab");
                            report.failed.extend(refused.into_iter().map(|i| crate::agents::DeleteFailure { session_id: i.session_id, error: why.to_string() }));
                            (serde_json::to_value(serde_json::json!({ "deleted": report.deleted, "failed": report.failed })).ok(), None)
                        }
                        Err(e) => (None, Some(e)),
                    };
                    let _ = out.send(ServerMsg::HistoryDelete { request_id, result, error }).await;
                });
            }
            ClientMsg::Stats { request_id, today_start } => {
                if request_id.len() > MAX_ID_BYTES { return; }
                let app = self.shared.app.clone();
                let out = self.out_tx.clone();
                self.spawn_guarded("stats", 1, async move {
                    let reply = match crate::spend::activity_stats(app, Some(today_start)).await {
                        Ok(v) => (serde_json::to_value(v).ok(), None),
                        Err(e) => (None, Some(e)),
                    };
                    let _ = out.send(ServerMsg::Stats { request_id, result: reply.0, error: reply.1 }).await;
                });
            }
            ClientMsg::Resume { cwd, session_id, cli, wsl_distro, profile, view, in_chat } => {
                let bad = |s: &str, max: usize| s.is_empty() || s.len() > max || s.chars().any(|c| c.is_control());
                if bad(&cwd, 4096) || bad(&session_id, 256) || wsl_distro.as_deref().is_some_and(|d| bad(d, 128)) || is_foreign_unc(&cwd) {
                    self.error(tr("Sessione non valida", "Invalid session"), None);
                    return;
                }
                // The folder may be a WSL path, so only the agent and profile are checked here.
                if !self.new_target_ok(&None, &None, Some(&cli), &profile) {
                    return;
                }
                let Some(window) = self.shared.default_window() else {
                    self.error(tr("Nessuna finestra aperta", "No window is open"), None);
                    return;
                };
                let view = view.filter(|v| v == "chat" || v == "terminal");
                // In the tab of a chat: the window showing that one does it. One closed meanwhile: the desktop picks the tab.
                let host_chat = in_chat.as_deref().and_then(|id| self.shared.chat_infos().into_iter().find(|c| c.chat_id == id));
                let window = host_chat.as_ref().map_or(window, |c| c.window.clone());
                let payload = serde_json::json!({ "cwd": cwd, "sessionId": session_id, "cli": cli, "wslDistro": wsl_distro, "profile": profile, "view": view, "tabId": host_chat.map(|c| c.tab_id) });
                let _ = self.shared.app.emit_to(window.as_str(), EVT_RESUME_SESSION, payload);
            }
        }
    }

    /// Runs a filesystem request rooted at the tab's working directory on the
    /// blocking pool and queues the reply (or an error).
    pub(super) fn spawn_fs<F>(&self, pty_id: String, work: F)
    where
        F: FnOnce(&Path, String) -> Result<ServerMsg, String> + Send + 'static,
    {
        let cwd = self.shared.app.state::<crate::windows::WindowTabs>().cwd_of(&pty_id);
        let out = self.out_tx.clone();
        self.spawn_task(async move {
            let result = match cwd {
                None => Err(tr("Terminale non trovato", "Terminal not found").to_string()),
                Some(cwd) => {
                    let id = pty_id.clone();
                    crate::blocking(move || work(Path::new(&cwd), id)).await
                }
            };
            // A reply that doesn't fit the queue is dropped: the phone isn't reading.
            let _ = out.try_send(match result {
                Ok(msg) => msg,
                Err(message) => ServerMsg::Error { message, pty_id: Some(pty_id), chat_id: None, fatal: false },
            });
        });
    }
}

const BROWSER_URL_MAX: usize = 4096;
const BROWSER_ID_MAX: usize = 64;

/// An http(s) URL a phone may open or navigate a shared browser tab to.
pub(super) fn browser_url_ok(url: &str) -> bool {
    if url.is_empty() || url.len() > BROWSER_URL_MAX || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    ["http://", "https://"].iter().any(|p| lower.starts_with(p) && lower.len() > p.len())
}

/// A page, tab or nonce id: not empty, at most 64 bytes.
pub(super) fn browser_id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= BROWSER_ID_MAX
}

/// The path of an `openFile` as `/`-separated relative segments: `\` becomes `/`,
/// `.` and empty segments are dropped. `None` for an absolute path, a drive
/// letter, a `..` segment or nothing at all.
pub(super) fn browser_relative_path(path: &str) -> Option<String> {
    if path.is_empty() || path.len() > BROWSER_URL_MAX || path.contains('\0') {
        return None;
    }
    let path = path.replace('\\', "/");
    let bytes = path.as_bytes();
    if path.starts_with('/') || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':') {
        return None;
    }
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => return None,
            p => parts.push(p),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Checks the fields of a phone's `BrowserOp` that don't depend on desktop state.
/// The error is the (Italian, English) text to report.
pub(super) fn check_browser_op(op: &proto::BrowserOp) -> Result<(), (&'static str, &'static str)> {
    use proto::BrowserOp as O;
    const BAD_URL: (&str, &str) = ("Indirizzo non valido (solo http e https)", "Invalid address (http and https only)");
    const BAD_ID: (&str, &str) = ("Pagina non valida", "Invalid page");
    const BAD_NONCE: (&str, &str) = ("Richiesta non valida", "Invalid request");
    match op {
        O::OpenUrl { url, nonce } => {
            if !browser_url_ok(url) {
                return Err(BAD_URL);
            }
            if nonce.len() > BROWSER_ID_MAX {
                return Err(BAD_NONCE);
            }
        }
        O::OpenFile { path, nonce, .. } => {
            if browser_relative_path(path).is_none() {
                return Err(("Percorso non valido", "Invalid path"));
            }
            if nonce.len() > BROWSER_ID_MAX {
                return Err(BAD_NONCE);
            }
        }
        O::Close { id } | O::Back { id } | O::Forward { id } => {
            if !browser_id_ok(id) {
                return Err(BAD_ID);
            }
        }
        O::Navigate { id, url } => {
            if !browser_id_ok(id) {
                return Err(BAD_ID);
            }
            if !browser_url_ok(url) {
                return Err(BAD_URL);
            }
        }
    }
    Ok(())
}

impl Conn {
    /// A phone's change to the shared browser tabs: checked here, then passed to
    /// the windows (the leader one applies it).
    pub(super) fn browser_op(&self, op: proto::BrowserOp) {
        use proto::BrowserOp as O;
        if let Err((it, en)) = check_browser_op(&op) {
            self.error(tr(it, en), None);
            return;
        }
        let payload = match op {
            O::OpenUrl { url, nonce } => serde_json::json!({ "op": "openUrl", "url": url, "nonce": nonce }),
            O::OpenFile { root, path, nonce } => {
                let cwd = match root {
                    proto::BrowserRoot::Chat { chat_id } => {
                        let Some(chat) = self.chat(&chat_id) else { return };
                        chat.cwd
                    }
                    proto::BrowserRoot::Pty { pty_id } => {
                        let Some(tab) = self.shared.latest_tabs().into_iter().find(|t| t.pty_id == pty_id) else {
                            self.error(tr("Terminale non trovato", "Terminal not found"), Some(pty_id));
                            return;
                        };
                        tab.cwd
                    }
                };
                let Some(rel) = browser_relative_path(&path) else { return };
                if cwd.is_empty() {
                    self.error(tr("Cartella non disponibile", "Folder not available"), None);
                    return;
                }
                let file = PathBuf::from(cwd).join(rel);
                serde_json::json!({ "op": "openFile", "path": file.to_string_lossy(), "nonce": nonce })
            }
            O::Close { id } => serde_json::json!({ "op": "close", "id": id }),
            O::Back { id } => serde_json::json!({ "op": "back", "id": id }),
            O::Forward { id } => serde_json::json!({ "op": "forward", "id": id }),
            O::Navigate { id, url } => serde_json::json!({ "op": "navigate", "id": id, "url": url }),
        };
        let _ = self.shared.app.emit(EVT_BROWSER_OP, payload);
    }
}

/// A network share path (`\\host\share`, `//host/share`) other than a WSL one: a phone must not make the
/// desktop open an agent on a remote share (an SMB connection leaks the user's credentials to that host).
fn is_foreign_unc(cwd: &str) -> bool {
    let norm = cwd.replace('/', "\\").to_ascii_lowercase();
    norm.starts_with("\\\\") && !norm.starts_with("\\\\wsl.localhost\\") && !norm.starts_with("\\\\wsl$\\")
}

#[cfg(test)]
mod browser_op_tests {
    use super::*;
    use proto::{BrowserOp as O, BrowserRoot};

    #[test]
    fn resume_refuses_network_shares_but_not_wsl() {
        for bad in ["\\\\host\\share\\p", "//host/share/p", "\\\\wsl.localhost", "\\\\?\\UNC\\host\\s", "\\\\wsl$"] {
            assert!(is_foreign_unc(bad), "{bad:?}");
        }
        for ok in ["\\\\wsl.localhost\\Ubuntu\\home\\u", "\\\\WSL$\\Ubuntu\\home", "//wsl.localhost/Ubuntu/home", "C:\\p", "/home/u/p", "C:/a//b"] {
            assert!(!is_foreign_unc(ok), "{ok:?}");
        }
    }

    #[test]
    fn new_tab_shell_and_command_are_checked() {
        for ok in ["system", "cmd", "pwsh", "bash", "wsl", "wsl:Ubuntu-22.04"] {
            assert!(shell_id_ok(ok), "{ok:?}");
        }
        for bad in ["", "C:\\Windows\\evil.exe", "/bin/sh", "bash -c x", "wsl:", "wsl:a/b", "wsl:a\nb", "SYSTEM"] {
            assert!(!shell_id_ok(bad), "{bad:?}");
        }
        assert!(command_ok("npm run dev\t--port 3000"));
        assert!(!command_ok("ls\r\nrm -rf x"));
        assert!(!command_ok("a\u{1b}[31m"));
        assert!(!command_ok(&"x".repeat(4097)));
    }

    #[test]
    fn urls_are_http_or_https_and_bounded() {
        assert!(browser_url_ok("http://localhost:3000/x"));
        assert!(browser_url_ok("HTTPS://example.com"));
        for bad in ["", "http://", "javascript:alert(1)", "file:///C:/x", "ftp://a.b", "example.com", "https://a b", "https://a\n.b"] {
            assert!(!browser_url_ok(bad), "{bad:?}");
        }
        assert!(!browser_url_ok(&format!("https://a.b/{}", "x".repeat(BROWSER_URL_MAX))));
    }

    #[test]
    fn relative_paths_are_normalized_and_confined() {
        assert_eq!(browser_relative_path("a\\b/c.html").as_deref(), Some("a/b/c.html"));
        assert_eq!(browser_relative_path("./a//b.html").as_deref(), Some("a/b.html"));
        for bad in ["", ".", "/etc/passwd", "\\a", "C:\\x", "c:/x", "C:x", "../a", "a/../b", "a\\..\\b", "a\0b"] {
            assert_eq!(browser_relative_path(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn ops_are_checked() {
        let root = || BrowserRoot::Chat { chat_id: "c".into() };
        assert!(check_browser_op(&O::OpenUrl { url: "https://a.b".into(), nonce: "n".into() }).is_ok());
        assert!(check_browser_op(&O::OpenUrl { url: "https://a.b".into(), nonce: "n".repeat(65) }).is_err());
        assert!(check_browser_op(&O::OpenUrl { url: "file:///x".into(), nonce: "n".into() }).is_err());
        assert!(check_browser_op(&O::OpenFile { root: root(), path: "a.html".into(), nonce: "n".into() }).is_ok());
        assert!(check_browser_op(&O::OpenFile { root: root(), path: "../a.html".into(), nonce: "n".into() }).is_err());
        assert!(check_browser_op(&O::Close { id: "p".into() }).is_ok());
        assert!(check_browser_op(&O::Back { id: "p".repeat(65) }).is_err());
        assert!(check_browser_op(&O::Forward { id: String::new() }).is_err());
        assert!(check_browser_op(&O::Navigate { id: "p".into(), url: "http://localhost:1".into() }).is_ok());
        assert!(check_browser_op(&O::Navigate { id: "p".into(), url: "data:text/html,x".into() }).is_err());
    }
}

#[cfg(test)]
mod older_slot_tests {
    use super::OlderSlot;

    #[test]
    fn page_requests_are_limited_per_connection_and_chat() {
        let a = OlderSlot::take(9001, "chat-x").expect("first");
        assert!(OlderSlot::take(9001, "chat-x").is_none(), "same connection and chat: busy");
        let other = OlderSlot::take(9002, "chat-x").expect("another connection is not blocked");
        let other_chat = OlderSlot::take(9001, "chat-y").expect("another chat is not blocked");
        drop(a);
        assert!(OlderSlot::take(9001, "chat-x").is_some(), "released on drop");
        drop((other, other_chat));
    }
}
