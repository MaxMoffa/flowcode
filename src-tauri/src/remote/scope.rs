//! A host with accounts shows each connection only what is its account's: its terminals, chats and folders. The
//! rule is one function (`check`) that every message of a connection goes through before `Conn::handle` acts on
//! it, plus the filters on what the host pushes (`Conn::visible_*`). Plain data in, plain verdict out: it is
//! tested here without a socket.

use std::path::PathBuf;

use flowcode_remote_proto::{BrowserOp, BrowserRoot, ClientMsg, FsRequest, FsResponse, FsRoot, GitRequest, MoveOp, ServerMsg, TabTarget};

use super::*;

/// What a connection's account is, and what the host says of who owns what.
pub(super) trait Scope {
    fn name(&self) -> &str;
    fn is_admin(&self) -> bool;
    fn pty_owner(&self, pty_id: &str) -> Option<String>;
    fn chat_owner(&self, chat_id: &str) -> Option<String>;
    /// The folders the account may touch.
    fn roots(&self) -> Vec<PathBuf>;
    /// Where the account's own folder is, for the explorer's roots.
    fn home(&self) -> String;
}

pub(super) enum Verdict {
    Allow,
    /// Refused: the (Italian, English) text of the error.
    Deny(&'static str, &'static str),
    /// Answered here, nothing more to do.
    Reply(ServerMsg),
}

const NOT_YOURS: Verdict = Verdict::Deny("Non trovato", "Not found");
const NOT_ALLOWED: Verdict = Verdict::Deny("Non consentito su questo host", "Not allowed on this host");
const OUTSIDE: Verdict = Verdict::Deny("Percorso fuori dalla tua cartella", "Path outside your folder");

/// Decides one message of a connection of the account `scope` describes.
pub(super) fn check(msg: &ClientMsg, scope: &dyn Scope) -> Verdict {
    let me = scope.name();
    let pty = |id: &str| scope.pty_owner(id).as_deref() == Some(me);
    let chat = |id: &str| scope.chat_owner(id).as_deref() == Some(me);
    let roots = scope.roots();
    let path_ok = |p: &str| crate::headless::confine::guard(&roots, p).is_ok();
    let own = |ok: bool| if ok { Verdict::Allow } else { NOT_YOURS };
    let within = |ok: bool| if ok { Verdict::Allow } else { OUTSIDE };
    match msg {
        ClientMsg::Open { pty_id, .. }
        | ClientMsg::Resize { pty_id, .. }
        | ClientMsg::Close { pty_id }
        | ClientMsg::Input { pty_id, .. }
        | ClientMsg::Rename { pty_id, .. }
        | ClientMsg::CloseTab { pty_id }
        | ClientMsg::Ls { pty_id, .. }
        | ClientMsg::Read { pty_id, .. }
        | ClientMsg::TerminalChat { pty_id }
        | ClientMsg::TypedAgent { pty_id, .. } => own(pty(pty_id)),
        ClientMsg::Action { pty_id, .. } => own(pty_id.as_deref().is_none_or(pty)),
        ClientMsg::ChatOpen { chat_id, .. }
        | ClientMsg::ChatOlder { chat_id, .. }
        | ClientMsg::ChatPrompt { chat_id, .. }
        | ClientMsg::ChatCancel { chat_id }
        | ClientMsg::ChatResume { chat_id, .. }
        | ClientMsg::ChatPermission { chat_id, .. }
        | ClientMsg::ChatQueueHint { chat_id, .. }
        | ClientMsg::ChatAsk { chat_id, .. }
        | ClientMsg::ChatMode { chat_id, .. }
        | ClientMsg::ChatModel { chat_id, .. }
        | ClientMsg::ChatThought { chat_id, .. }
        | ClientMsg::ChatDefault { chat_id, .. }
        | ClientMsg::ChatGoal { chat_id, .. }
        | ClientMsg::ChatTerminal { chat_id }
        | ClientMsg::ChatRename { chat_id, .. }
        | ClientMsg::ChatCloseTab { chat_id }
        | ClientMsg::ChatClear { chat_id }
        | ClientMsg::ChatHandoff { chat_id, .. }
        | ClientMsg::ChatCacheInfo { chat_id }
        | ClientMsg::ChatConnectors { chat_id }
        | ClientMsg::ChatConnectorSet { chat_id, .. }
        | ClientMsg::ChatReopen { chat_id } => own(chat(chat_id)),
        // Letting go of a stream is harmless; the stream was opened under the rule above.
        ClientMsg::ChatClose { .. } => Verdict::Allow,
        // Snapshots are keyed by session id only and belong to the desktop's own data: a headless host has none to give.
        ClientMsg::ChatHandoffHistory { .. } => NOT_ALLOWED,
        ClientMsg::McpIcon { chat_id, .. } => own(chat_id.as_deref().is_none_or(chat)),
        ClientMsg::AgentInsight { pty_id, chat_id } => own(pty_id.as_deref().is_none_or(pty) && chat_id.as_deref().is_none_or(chat)),
        ClientMsg::ChatImage { chat_id, path, .. } => {
            let chat_ok = chat_id.as_deref().is_none_or(chat);
            // A path may be relative to the chat's folder; an absolute one has to stay in the account's.
            let path_fine = path.as_deref().is_none_or(|p| !p.starts_with('/') || path_ok(p));
            if !chat_ok {
                NOT_YOURS
            } else {
                within(path_fine)
            }
        }
        ClientMsg::TabOp { target, .. } => match target {
            TabTarget::Pty { pty_id } => own(pty(pty_id)),
            TabTarget::Chat { chat_id } => own(chat(chat_id)),
        },
        // The shared browser belongs to a window; this host has none, so nobody drives it from here.
        ClientMsg::BrowserOp { op } => match op {
            BrowserOp::OpenFile { root: BrowserRoot::Chat { chat_id }, .. } if chat(chat_id) => Verdict::Allow,
            BrowserOp::OpenFile { root: BrowserRoot::Pty { pty_id }, .. } if pty(pty_id) => Verdict::Allow,
            _ => NOT_ALLOWED,
        },
        ClientMsg::NewChat { in_chat: Some(id), .. } if !chat(id) => NOT_YOURS,
        ClientMsg::NewTab { cwd, .. } | ClientMsg::NewChat { cwd, .. } => within(cwd.as_deref().is_none_or(|c| c.trim().is_empty() || path_ok(c))),
        // The folder to read has to be the account's; the destination is always its own `~/progetti`, and the
        // jobs (finish / cancel) are looked up by token and owner inside `project_move`.
        ClientMsg::Move { op, .. } => match op {
            MoveOp::Estimate { path, .. } => within(path_ok(path)),
            MoveOp::Prepare { dest_dir, .. } => within(dest_dir.as_deref().is_none_or(|d| d.trim().is_empty() || path_ok(d))),
            MoveOp::ExportHistory { path } => within(path_ok(path)),
            MoveOp::ImportHistory { new_path, .. } => within(path_ok(new_path)),
            MoveOp::Finish { .. } | MoveOp::Cancel { .. } | MoveOp::DeleteSource { .. } | MoveOp::HistoryChunk { .. } => Verdict::Allow,
        },
        ClientMsg::Resume { in_chat: Some(id), .. } if !chat(id) => NOT_YOURS,
        ClientMsg::Resume { cwd, .. } | ClientMsg::History { cwd, .. } => within(path_ok(cwd)),
        ClientMsg::Git { request, .. } => {
            let dir = match request {
                GitRequest::Toplevel { path } => path,
                GitRequest::Status { root }
                | GitRequest::Stage { root, .. }
                | GitRequest::Unstage { root, .. }
                | GitRequest::Commit { root, .. }
                | GitRequest::Discard { root, .. }
                | GitRequest::Branches { root }
                | GitRequest::Switch { root, .. }
                | GitRequest::Show { root, .. } => root,
            };
            within(path_ok(dir))
        }
        ClientMsg::Fs { request_id, request } => match request {
            FsRequest::Roots => Verdict::Reply(ServerMsg::Fs {
                request_id: request_id.clone(),
                response: Some(FsResponse::Roots { roots: vec![FsRoot { name: tr("Cartella utente", "Home folder").into(), path: scope.home() }] }),
                error: None,
            }),
            FsRequest::List { path }
            | FsRequest::Read { path }
            | FsRequest::Delete { path }
            | FsRequest::Duplicate { path }
            | FsRequest::Info { path }
            | FsRequest::Create { path, .. }
            | FsRequest::Rename { path, .. }
            | FsRequest::Write { path, .. }
            | FsRequest::Search { path, .. } => within(path_ok(path)),
            FsRequest::Move { path, destination } => within(path_ok(path) && path_ok(destination)),
        },
        // Per account: the settings are the account's own preferences (a file in its home, `headless::settings`)
        // and a profile sign-in / sign-out runs as it. The rest of the profile management has no handler on a host
        // without a window, so it stays with the administrators.
        ClientMsg::Set { .. } => Verdict::Allow,
        ClientMsg::Profile { op, .. } if matches!(op.as_str(), "login" | "logout") => Verdict::Allow,
        // Host-wide: what is changed here changes it for everybody, so only an administrator may (the agents'
        // versions are the host's binaries).
        ClientMsg::Profile { .. }
        | ClientMsg::UpdateCheck
        | ClientMsg::UpdateInstall
        | ClientMsg::AgentInstall { .. }
        | ClientMsg::AgentUninstall { .. } => {
            if scope.is_admin() {
                Verdict::Allow
            } else {
                NOT_ALLOWED
            }
        }
        // The names are one file of the host, shared by its accounts.
        ClientMsg::HistoryRename { .. } => NOT_ALLOWED,
        // The saved sessions are the account's own (its home, see `homectx`); the ids are checked where they are used.
        ClientMsg::HistoryDelete { .. } => Verdict::Allow,
        // The rest names nothing that belongs to an account (handshake frames, pings, lists the host filters itself,
        // dictation of this connection, host facts, plugin views, link previews).
        // Read-only: which agents the host has and their versions.
        ClientMsg::AgentVersions { .. }
        | ClientMsg::ProviderAuth { .. }
        | ClientMsg::Pair { .. }
        | ClientMsg::Login { .. }
        | ClientMsg::Auth { .. }
        | ClientMsg::List
        | ClientMsg::Hello { .. }
        | ClientMsg::Stats { .. }
        | ClientMsg::Shells { .. }
        | ClientMsg::HostInfo { .. }
        | ClientMsg::PeerDecide { .. }
        | ClientMsg::BrowserConsent { .. }
        | ClientMsg::Views
        | ClientMsg::ViewFile { .. }
        | ClientMsg::LinkPreview { .. }
        | ClientMsg::DictStart { .. }
        | ClientMsg::DictStop { .. }
        | ClientMsg::DictCancel { .. }
        | ClientMsg::Background { .. }
        | ClientMsg::RelayAck { .. }
        | ClientMsg::Ping => Verdict::Allow,
    }
}

/// The real thing: asks the headless host who owns what.
pub(super) struct HostScope {
    pub(super) user: crate::headless::users::User,
}

impl Scope for HostScope {
    fn name(&self) -> &str {
        &self.user.name
    }
    fn is_admin(&self) -> bool {
        self.user.role == crate::headless::users::Role::Admin
    }
    fn pty_owner(&self, pty_id: &str) -> Option<String> {
        crate::headless::owner_of_pty(pty_id)
    }
    fn chat_owner(&self, chat_id: &str) -> Option<String> {
        crate::headless::owner_of_chat(chat_id)
    }
    fn roots(&self) -> Vec<PathBuf> {
        crate::headless::confine::roots_of(&self.user)
    }
    fn home(&self) -> String {
        self.user.home().to_string_lossy().into_owned()
    }
}

impl Shared {
    /// What this host calls itself: a headless host picks its own (see `headless::host_name`).
    pub(super) fn host_name(&self) -> String {
        if crate::headless::active() {
            crate::headless::host_name()
        } else {
            self.host_name.clone()
        }
    }
}

impl Conn {
    /// The account's view of the host, when this connection has one (a host with accounts, an account's device).
    pub(super) fn scope(&self) -> Option<HostScope> {
        if !crate::headless::users_mode() {
            return None;
        }
        let user = self.user.as_deref().and_then(|name| crate::headless::users::get()?.find(name))?;
        Some(HostScope { user })
    }

    /// The home this connection's requests read (see `homectx`): its account's on a host with accounts, else none.
    pub(super) fn home(&self) -> Option<PathBuf> {
        self.scope().map(|s| s.user.home())
    }

    /// A host with accounts does not hand every connection the host-wide profiles (they are one account's sign-ins):
    /// each gets its own account's, now and every minute (the login state lives in the agents' files).
    pub(super) fn feed_profiles(&self) {
        let Some(home) = self.home() else { return };
        let (app, out) = (self.shared.app.clone(), self.out_tx.clone());
        self.spawn_task(async move {
            loop {
                if let Some(msg) = crate::headless::profiles_for(&app, home.clone()).await.and_then(|p| super::commands::profiles_msg(&p)) {
                    let _ = out.try_send(msg);
                }
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        });
    }

    /// Whether this connection's account was turned off or removed (it is then hung up on).
    pub(super) fn user_gone(&self) -> bool {
        crate::headless::users_mode() && !self.user.as_deref().is_some_and(|u| crate::headless::users::get().is_some_and(|s| s.is_active(u)))
    }

    pub(super) fn visible_tabs(&self, tabs: Vec<Tab>) -> Vec<Tab> {
        match (crate::headless::users_mode(), self.user.as_deref()) {
            (true, Some(me)) => tabs.into_iter().filter(|t| crate::headless::owner_of_pty(&t.pty_id).as_deref() == Some(me)).collect(),
            (true, None) => Vec::new(),
            _ => tabs,
        }
    }

    pub(super) fn visible_chats(&self, chats: Vec<ChatInfo>) -> Vec<ChatInfo> {
        match (crate::headless::users_mode(), self.user.as_deref()) {
            (true, Some(me)) => chats.into_iter().filter(|c| crate::headless::owner_of_chat(&c.chat_id).as_deref() == Some(me)).collect(),
            (true, None) => Vec::new(),
            _ => chats,
        }
    }

    /// Whether a notification is for this connection: one about a tab goes to its owner, a host-wide one to the
    /// administrators.
    pub(super) fn wants_notice(&self, msg: &ServerMsg) -> bool {
        if !crate::headless::users_mode() {
            return true;
        }
        let Some(me) = self.user.as_deref() else { return false };
        match msg {
            ServerMsg::Notify { tab_id: Some(tab), .. } => crate::headless::owner_of_tab(tab).as_deref() == Some(me),
            ServerMsg::Notify { tab_id: None, .. } => self.scope().is_some_and(|s| s.is_admin()),
            // A sign-in is one account's: nobody else is asked for it.
            ServerMsg::ProviderAuthRequired { user, .. } => user.as_deref() == Some(me),
            _ => true,
        }
    }

    /// `ServerMsg::Ready`'s `user`.
    pub(super) fn ready_user(&self) -> Option<proto::ReadyUser> {
        let scope = self.scope()?;
        let u = &scope.user;
        Some(proto::ReadyUser { name: u.name.clone(), display: u.display.clone(), default_agent: u.default_agent.clone(), home: scope.home(), role: u.role.as_str().to_string() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flowcode_remote_proto::{ClientMsg as C, FsRequest as F};

    struct Fake {
        admin: bool,
        roots: Vec<PathBuf>,
    }

    impl Scope for Fake {
        fn name(&self) -> &str {
            "max"
        }
        fn is_admin(&self) -> bool {
            self.admin
        }
        fn pty_owner(&self, id: &str) -> Option<String> {
            match id {
                "mine" => Some("max".into()),
                "theirs" => Some("pal".into()),
                _ => None,
            }
        }
        fn chat_owner(&self, id: &str) -> Option<String> {
            match id {
                "c-mine" => Some("max".into()),
                "c-theirs" => Some("pal".into()),
                _ => None,
            }
        }
        fn roots(&self) -> Vec<PathBuf> {
            self.roots.clone()
        }
        fn home(&self) -> String {
            self.roots[0].to_string_lossy().into_owned()
        }
    }

    fn allowed(v: Verdict) -> bool {
        matches!(v, Verdict::Allow)
    }

    fn fake(admin: bool) -> (Fake, PathBuf, PathBuf) {
        static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!("flowcode-scope-{}-{}-{}", std::process::id(), admin, n));
        let _ = std::fs::remove_dir_all(&base);
        let (mine, theirs) = (base.join("max"), base.join("pal"));
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::create_dir_all(&theirs).unwrap();
        (Fake { admin, roots: vec![mine.clone()] }, mine, theirs)
    }

    #[test]
    fn terminals_and_chats_are_the_owners_only() {
        let (s, ..) = fake(true);
        assert!(allowed(check(&C::Open { pty_id: "mine".into(), cols: None, rows: None }, &s)));
        assert!(!allowed(check(&C::Open { pty_id: "theirs".into(), cols: None, rows: None }, &s)), "not even an admin reads another's terminal");
        assert!(!allowed(check(&C::Input { pty_id: "ghost".into(), data: "x".into() }, &s)));
        assert!(allowed(check(&C::ChatPrompt { chat_id: "c-mine".into(), text: "hi".into(), request_id: None, attachments: Vec::new() }, &s)));
        assert!(!allowed(check(&C::ChatOpen { chat_id: "c-theirs".into(), after_seq: 0, paged: false }, &s)));
        assert!(!allowed(check(&C::ChatCancel { chat_id: "c-theirs".into() }, &s)));
        assert!(!allowed(check(&C::TabOp { target: TabTarget::Chat { chat_id: "c-theirs".into() }, op: flowcode_remote_proto::TabOp::Move { index: 0, group: None, whole_group: false } }, &s)));
        assert!(allowed(check(&C::Action { id: "a".into(), pty_id: None }, &s)));
        assert!(!allowed(check(&C::Action { id: "a".into(), pty_id: Some("theirs".into()) }, &s)));
    }

    #[test]
    fn folders_stay_inside_the_account() {
        let (s, mine, theirs) = fake(false);
        let p = |x: &std::path::Path| x.to_string_lossy().into_owned();
        assert!(allowed(check(&C::Fs { request_id: "r".into(), request: F::List { path: p(&mine) } }, &s)));
        assert!(!allowed(check(&C::Fs { request_id: "r".into(), request: F::List { path: p(&theirs) } }, &s)));
        assert!(!allowed(check(&C::Fs { request_id: "r".into(), request: F::Move { path: p(&mine.join("a")), destination: p(&theirs) } }, &s)));
        assert!(!allowed(check(&C::Fs { request_id: "r".into(), request: F::Search { path: "/".into(), query: "x".into(), dirs_only: false, max_depth: None, show_hidden: false } }, &s)));
        assert!(allowed(check(&C::NewTab { cwd: None, cli: None, profile: None, shell: None, command: None, type_only: false, request_id: None }, &s)));
        assert!(!allowed(check(&C::NewChat { cli: "claude".into(), cwd: Some(p(&theirs)), profile: None, in_chat: None, request_id: None }, &s)));
        assert!(!allowed(check(&C::History { request_id: "r".into(), cwd: "/etc".into() }, &s)));
        assert!(!allowed(check(&C::Git { request_id: "r".into(), request: GitRequest::Status { root: p(&theirs) } }, &s)));
        // The explorer's roots are answered with the account's home only.
        let Verdict::Reply(ServerMsg::Fs { response: Some(FsResponse::Roots { roots }), .. }) = check(&C::Fs { request_id: "r".into(), request: F::Roots }, &s) else { panic!() };
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].path, p(&mine));
        std::fs::remove_dir_all(mine.parent().unwrap()).unwrap();
    }

    #[test]
    fn host_wide_changes_are_for_administrators() {
        let (user, ..) = fake(false);
        let (admin, ..) = fake(true);
        assert!(!allowed(check(&C::UpdateInstall, &user)));
        assert!(allowed(check(&C::UpdateInstall, &admin)));
        assert!(allowed(check(&C::HistoryDelete { request_id: "r".into(), items: Vec::new() }, &user)));
        assert!(allowed(check(&C::Ping, &user)));
    }

    #[test]
    fn settings_and_sign_in_are_every_accounts_own() {
        let (user, ..) = fake(false);
        let set = C::Set { key: "theme".into(), value: serde_json::json!("dark") };
        assert!(allowed(check(&set, &user)));
        let profile = |op: &str| C::Profile { op: op.into(), id: None, name: None, color: None, copy_settings: None, delete_files: None, cli: Some("claude".into()), profile_ref: None, entries: None };
        assert!(allowed(check(&profile("login"), &user)));
        assert!(allowed(check(&profile("logout"), &user)));
        for op in ["create", "update", "delete", "accountAdd", "accountRemove", "entriesSet"] {
            assert!(!allowed(check(&profile(op), &user)), "{op}");
        }
    }

    #[test]
    fn shared_agents_are_installed_by_administrators_and_listed_for_everybody() {
        let (user, ..) = fake(false);
        let (admin, ..) = fake(true);
        let install = C::AgentInstall { request_id: "r".into(), id: "codex".into(), version: None };
        let remove = C::AgentUninstall { request_id: "r".into(), id: "codex".into() };
        let list = C::AgentVersions { request_id: "r".into(), force: false };
        assert!(!allowed(check(&install, &user)));
        assert!(!allowed(check(&remove, &user)));
        assert!(allowed(check(&list, &user)));
        assert!(allowed(check(&install, &admin)));
        assert!(allowed(check(&remove, &admin)));
        assert!(allowed(check(&list, &admin)));
    }
}
