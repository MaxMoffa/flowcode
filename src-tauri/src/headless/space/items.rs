//! The objects Flow can search and link to: saved chats (the agents' own history), the tabs open on this host
//! and the folders they and the chats were in. Never file contents or terminal output.
//!
//! Favourites are not here: the web UI keeps them in the browser's storage, so the host has none to offer.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use crate::util::{lock, now_ms};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Chat,
    Tab,
    Folder,
}

impl Kind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Kind::Chat => "chat",
            Kind::Tab => "tab",
            Kind::Folder => "folder",
        }
    }

    /// A name of the shared icon set of Flow.
    pub(super) fn icon(self) -> &'static str {
        match self {
            Kind::Chat => "chat",
            Kind::Tab => "terminal",
            Kind::Folder => "folder",
        }
    }
}

/// One thing a search can find and a link can name.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Item {
    pub kind: Kind,
    /// The `id` of its `ItemRef`: `chat:<agent>:<session>`, `tab:<tabId>`, `folder:<hash>`.
    pub id: String,
    pub title: String,
    pub detail: Option<String>,
    /// Where Flow opens it inside the page (`#` is added by the page's router).
    pub route: String,
    /// Words that find it besides its title (the folder of a chat).
    pub extra: Vec<String>,
    /// When it was last touched, ms since the epoch: what breaks ties.
    pub at: u64,
}

/// A saved chat, as the agents' listings give it.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct ChatRecord {
    pub cli: String,
    pub session_id: String,
    pub title: Option<String>,
    pub cwd: String,
    pub at: u64,
}

/// A tab open on the host.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct TabRecord {
    pub id: String,
    pub label: String,
    pub cwd: Option<String>,
    pub chat: bool,
}

/// Separators unified and the trailing one dropped: `/a/b/` and `/a/b` are one folder.
pub(super) fn norm_path(path: &str) -> String {
    path.trim().trim_end_matches(['\\', '/']).replace('\\', "/")
}

pub(super) fn folder_id(path: &str) -> String {
    let mut out = String::from("folder:");
    for b in Sha256::digest(norm_path(path).as_bytes()).iter().take(8) {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

pub(super) fn base_name(path: &str) -> String {
    let norm = norm_path(path);
    norm.rsplit('/').find(|s| !s.is_empty()).map_or_else(|| norm.clone(), str::to_string)
}

/// The chats of one agent's listing (the JSON the `list_*_sessions` commands give): Claude names its
/// conversations `title`, the others `name`. A custom name from History wins over both.
pub(super) fn chat_records(cli: &str, list: &Value, titles: &std::collections::HashMap<String, String>) -> Vec<ChatRecord> {
    let Some(list) = list.as_array() else { return Vec::new() };
    list.iter()
        .filter_map(|entry| {
            let session_id = entry.get("sessionId")?.as_str()?.to_string();
            if !crate::agents::is_safe_session_id(&session_id) {
                return None;
            }
            let cwd = entry.get("cwd").and_then(Value::as_str).unwrap_or_default().to_string();
            let named = |key: &str| entry.get(key).and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
            let title = titles.get(&format!("{cli}:{session_id}")).cloned().or_else(|| named("title")).or_else(|| named("name"));
            let at = entry.get("updatedAt").and_then(Value::as_u64).or_else(|| entry.get("startedAt").and_then(Value::as_u64)).unwrap_or(0);
            Some(ChatRecord { cli: cli.to_string(), session_id, title, cwd, at })
        })
        .collect()
}

/// Every searchable item: the tabs (newest touch), the chats, and the folders they come from. Pure.
pub(super) fn build(tabs: &[TabRecord], chats: &[ChatRecord], now: u64) -> Vec<Item> {
    let mut items = Vec::new();
    // folder (normalised) -> (the path as first seen, last touch)
    let mut folders: Vec<(String, String, u64)> = Vec::new();
    let mut touch = |path: &str, at: u64| {
        let norm = norm_path(path);
        if norm.is_empty() {
            return;
        }
        match folders.iter_mut().find(|(n, ..)| *n == norm) {
            Some(folder) => folder.2 = folder.2.max(at),
            None => folders.push((norm, path.trim().to_string(), at)),
        }
    };
    for tab in tabs {
        items.push(Item {
            kind: Kind::Tab,
            id: format!("tab:{}", tab.id),
            title: tab.label.clone(),
            detail: Some(match (&tab.cwd, tab.chat) {
                (Some(cwd), _) if !cwd.is_empty() => cwd.clone(),
                (_, true) => "chat".to_string(),
                _ => "terminal".to_string(),
            }),
            route: format!("/tab/{}", tab.id),
            extra: tab.cwd.iter().cloned().collect(),
            at: now,
        });
        if let Some(cwd) = &tab.cwd {
            touch(cwd, now);
        }
    }
    for chat in chats {
        items.push(Item {
            kind: Kind::Chat,
            id: format!("chat:{}:{}", chat.cli, chat.session_id),
            title: chat.title.clone().unwrap_or_else(|| format!("{} chat", chat.cli)),
            detail: Some(if chat.cwd.is_empty() { chat.cli.clone() } else { format!("{} \u{b7} {}", chat.cli, chat.cwd) }),
            route: format!("/chat/{}/{}", chat.cli, chat.session_id),
            extra: vec![chat.cwd.clone(), chat.cli.clone()],
            at: chat.at,
        });
        touch(&chat.cwd, chat.at);
    }
    for (_, path, at) in folders {
        items.push(Item { kind: Kind::Folder, id: folder_id(&path), title: base_name(&path), detail: Some(path.clone()), route: format!("/folder/{}", &folder_id(&path)["folder:".len()..]), extra: vec![path], at });
    }
    items
}

// ---- gathering ---------------------------------------------------------------------------------------------

/// How long a gathered history stays good, and how long a search waits for the first one.
const FRESH: Duration = Duration::from_secs(30);
const COLD_WAIT: Duration = Duration::from_millis(600);
/// More than this is never searched (the agents list their newest anyway).
const MAX_CHATS: usize = 600;

struct History {
    chats: Vec<ChatRecord>,
    at: Option<Instant>,
}

static HISTORY: Mutex<History> = Mutex::new(History { chats: Vec::new(), at: None });
static REFRESHING: AtomicBool = AtomicBool::new(false);

/// Reads every agent's listing (they open files: run in parallel, off the request).
async fn gather(app: &AppHandle) -> Vec<ChatRecord> {
    fn list<T: serde::Serialize>(r: Result<Vec<T>, String>) -> Value {
        r.ok().and_then(|v| serde_json::to_value(v).ok()).unwrap_or_else(|| serde_json::json!([]))
    }
    let (claude, codex, vibe, opencode, cline, titles) = tokio::join!(
        crate::agents::claude_history::list_claude_sessions(app.clone(), vec![crate::agents::claude_history::ALL_ROOTS.to_string()]),
        crate::agents::list_codex_sessions(app.clone(), Some(false)),
        crate::vibe::list_vibe_sessions(app.clone(), Some(false)),
        crate::opencode_db::list_opencode_sessions(app.clone(), Some(false)),
        crate::cline_db::list_cline_sessions(app.clone(), Some(false)),
        crate::agents::history_titles(app.clone()),
    );
    let titles = titles.unwrap_or_default();
    let mut chats: Vec<ChatRecord> = [("claude", list(claude)), ("codex", list(codex)), ("vibe", list(vibe)), ("opencode", list(opencode)), ("cline", list(cline))]
        .iter()
        .flat_map(|(cli, value)| chat_records(cli, value, &titles))
        .collect();
    chats.sort_by_key(|c| std::cmp::Reverse(c.at));
    chats.truncate(MAX_CHATS);
    chats
}

/// The saved chats: from the cache when it is fresh; a stale one is served at once while a new reading runs
/// behind; only the very first search waits (briefly) for one.
async fn chats(app: &AppHandle) -> Vec<ChatRecord> {
    let (cached, fresh) = {
        let history = lock(&HISTORY);
        (history.chats.clone(), history.at.is_some_and(|at| at.elapsed() < FRESH))
    };
    if fresh {
        return cached;
    }
    let first = lock(&HISTORY).at.is_none();
    if !REFRESHING.swap(true, Ordering::AcqRel) {
        let app = app.clone();
        let task = tauri::async_runtime::spawn(async move {
            let chats = gather(&app).await;
            *lock(&HISTORY) = History { chats, at: Some(Instant::now()) };
            REFRESHING.store(false, Ordering::Release);
        });
        if first {
            // Dropping the handle on a timeout leaves the reading running: the next search finds it done.
            let _ = tokio::time::timeout(COLD_WAIT, task).await;
        }
    } else if first {
        let started = Instant::now();
        while lock(&HISTORY).at.is_none() && started.elapsed() < COLD_WAIT {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    let history = lock(&HISTORY);
    history.chats.clone()
}

fn open_tabs() -> Vec<TabRecord> {
    use crate::headless::{Tab, TABS};
    lock(&TABS)
        .iter()
        .map(|tab| match tab {
            Tab::Terminal { tab_id, label, cwd, .. } => TabRecord { id: tab_id.clone(), label: label.clone(), cwd: Some(cwd.clone()).filter(|c| !c.is_empty()), chat: false },
            Tab::Chat { tab_id, label, .. } => TabRecord { id: tab_id.clone(), label: label.clone(), cwd: None, chat: true },
        })
        .collect()
}

/// Everything Flow can find now.
pub(super) async fn collect(app: &AppHandle) -> Vec<Item> {
    build(&open_tabs(), &chats(app).await, now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn folder_ids_ignore_separators_and_case_of_the_slash() {
        assert_eq!(folder_id("/home/a/proj"), folder_id("/home/a/proj/"));
        assert_eq!(folder_id(r"C:\a\proj"), folder_id("C:/a/proj/"));
        assert_ne!(folder_id("/home/a/proj"), folder_id("/home/a/other"));
        let id = folder_id("/x");
        assert!(id.starts_with("folder:") && id.len() == "folder:".len() + 16);
        assert_eq!(base_name("/home/a/proj/"), "proj");
        assert_eq!(base_name(r"C:\a\proj"), "proj");
    }

    #[test]
    fn listings_become_chat_records() {
        let titles = std::collections::HashMap::from([("claude:s2".to_string(), "Renamed".to_string())]);
        let claude = json!([
            { "cwd": "/w/a", "sessionId": "s1", "title": " Fix the login ", "startedAt": 5, "updatedAt": 9 },
            { "cwd": "/w/b", "sessionId": "s2", "title": "Old", "updatedAt": 3 },
            { "cwd": "/w/c", "sessionId": "../escape", "title": "bad id" },
            { "cwd": "/w/d" },
        ]);
        let records = chat_records("claude", &claude, &titles);
        assert_eq!(records.len(), 2);
        assert_eq!((records[0].title.as_deref(), records[0].at), (Some("Fix the login"), 9));
        assert_eq!(records[1].title.as_deref(), Some("Renamed"));
        // The other agents say `name` and only `startedAt`.
        let codex = chat_records("codex", &json!([{ "cwd": "/w", "sessionId": "c1", "name": "Refactor", "startedAt": 7 }]), &Default::default());
        assert_eq!((codex[0].title.as_deref(), codex[0].at), (Some("Refactor"), 7));
        assert!(chat_records("codex", &json!({ "not": "a list" }), &Default::default()).is_empty());
    }

    #[test]
    fn tabs_chats_and_their_folders_become_items() {
        let tabs = [
            TabRecord { id: "t1".into(), label: "bash".into(), cwd: Some("/w/a/".into()), chat: false },
            TabRecord { id: "t2".into(), label: "claude".into(), cwd: None, chat: true },
        ];
        let chats = [
            ChatRecord { cli: "claude".into(), session_id: "s1".into(), title: Some("Fix login".into()), cwd: "/w/a".into(), at: 10 },
            ChatRecord { cli: "codex".into(), session_id: "s2".into(), title: None, cwd: "/w/b".into(), at: 20 },
        ];
        let items = build(&tabs, &chats, 1000);
        let by_id = |id: &str| items.iter().find(|i| i.id == id).unwrap_or_else(|| panic!("{id} missing"));
        assert_eq!(by_id("tab:t1").detail.as_deref(), Some("/w/a/"));
        assert_eq!(by_id("tab:t2").detail.as_deref(), Some("chat"));
        assert_eq!(by_id("chat:claude:s1").route, "/chat/claude/s1");
        assert_eq!(by_id("chat:codex:s2").title, "codex chat");
        // /w/a once (a tab and a chat), /w/b once.
        let folders: Vec<_> = items.iter().filter(|i| i.kind == Kind::Folder).collect();
        assert_eq!(folders.len(), 2);
        let a = by_id(&folder_id("/w/a"));
        assert_eq!((a.title.as_str(), a.at), ("a", 1000));
        assert_eq!(a.route, format!("/folder/{}", &a.id["folder:".len()..]));
        assert_eq!(by_id(&folder_id("/w/b")).at, 20);
        // Ids are unique: they are what a link names.
        let mut ids: Vec<_> = items.iter().map(|i| i.id.clone()).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), items.len());
    }
}
