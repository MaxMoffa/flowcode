//! What is going on now, gathered for cards, signals and needs: the running chats (with the tab that shows
//! each), the usage readings a frontend published, the chats the agents saved. Gathering is the only part that
//! touches the app; everything built from it is pure.

use flowcode_remote_proto::UsageItem;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager};

use super::items::{self, Item, Kind};
use crate::chat::{ChatState, ChatWatch};
use crate::util::now_ms;

/// A running chat and the tab of this host that shows it, when there is one.
pub(super) struct LiveChat {
    pub watch: ChatWatch,
    pub tab_id: Option<String>,
}

/// A stable, short, URL-safe id for something named by `parts`: what keys and endpoints carry instead of a chat
/// id or a request id (which are the agent's to word).
pub(super) fn short_hash(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.as_bytes());
        hasher.update([0]);
    }
    hasher.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}

impl LiveChat {
    /// `claude · proj`: the agent and the folder it works in.
    pub(super) fn title(&self) -> String {
        let folder = items::base_name(&self.watch.cwd);
        if folder.is_empty() {
            self.watch.agent.clone()
        } else {
            format!("{} \u{b7} {folder}", self.watch.agent)
        }
    }

    /// Where Flow opens it inside the page: its tab, or its saved session.
    pub(super) fn route(&self) -> String {
        match (&self.tab_id, &self.watch.session_id) {
            (Some(tab), _) => format!("/tab/{tab}"),
            (None, Some(session)) => format!("/chat/{}/{session}", self.watch.agent),
            (None, None) => "/".to_string(),
        }
    }

    /// The chat as a key part: never its real id.
    pub(super) fn short_id(&self) -> String {
        short_hash(&[&self.watch.chat_id])
    }
}

/// The running chats, most recently moved first.
pub(super) fn chats(app: &AppHandle) -> Vec<LiveChat> {
    let Some(state) = app.try_state::<ChatState>() else { return Vec::new() };
    let tabs: Vec<(String, String)> = crate::util::lock(&crate::headless::TABS)
        .iter()
        .filter_map(|tab| match tab {
            crate::headless::Tab::Chat { tab_id, chat_id, .. } => Some((chat_id.clone(), tab_id.clone())),
            _ => None,
        })
        .collect();
    state
        .watch(now_ms())
        .into_iter()
        .map(|watch| {
            let tab_id = tabs.iter().find(|(chat, _)| *chat == watch.chat_id).map(|(_, tab)| tab.clone());
            LiveChat { watch, tab_id }
        })
        .collect()
}

/// The usage readings a frontend last published. A windowless host has no page that polls them: empty there
/// until a web UI that does is open.
pub(super) fn usage(app: &AppHandle) -> Vec<UsageItem> {
    app.try_state::<crate::remote::RemoteState>().map(|remote| remote.usage_now()).unwrap_or_default()
}

/// The newest saved chats (the agents' history), at most `n`.
pub(super) async fn recent_chats(app: &AppHandle, n: usize) -> Vec<Item> {
    let mut chats: Vec<Item> = items::collect(app).await.into_iter().filter(|i| i.kind == Kind::Chat).collect();
    chats.sort_by_key(|i| std::cmp::Reverse(i.at));
    chats.truncate(n);
    chats
}

#[cfg(test)]
pub(super) mod fake {
    //! Chats for the tests of the builders.
    use super::*;
    use crate::chat::{ChatStatus, PendingPermission, PermissionOption};

    pub(in crate::headless::space) fn chat(id: &str, agent: &str, cwd: &str, status: ChatStatus) -> LiveChat {
        LiveChat {
            watch: ChatWatch { chat_id: id.into(), agent: agent.into(), cwd: cwd.into(), session_id: Some(format!("sess-{id}")), status, status_at: 1000, permissions: Vec::new(), call: None, error: None },
            tab_id: Some(format!("tab-{id}")),
        }
    }

    pub(in crate::headless::space) fn permission(request_id: u64, title: &str, kinds: &[&str]) -> PendingPermission {
        PendingPermission {
            request_id: serde_json::json!(request_id),
            title: title.into(),
            options: kinds.iter().enumerate().map(|(i, kind)| PermissionOption { option_id: format!("opt-{i}"), kind: (*kind).to_string() }).collect(),
            at: 5000,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::*;
    use super::*;
    use crate::chat::ChatStatus;

    #[test]
    fn a_chat_is_named_by_agent_and_folder_and_opened_at_its_tab() {
        let mut c = chat("c1", "claude", "/work/proj/", ChatStatus::Busy);
        assert_eq!(c.title(), "claude \u{b7} proj");
        assert_eq!(c.route(), "/tab/tab-c1");
        c.tab_id = None;
        assert_eq!(c.route(), "/chat/claude/sess-c1");
        c.watch.session_id = None;
        assert_eq!(c.route(), "/");
        c.watch.cwd = String::new();
        assert_eq!(c.title(), "claude");
    }

    #[test]
    fn short_ids_are_stable_and_do_not_show_their_source() {
        let id = short_hash(&["chat-1", "7"]);
        assert_eq!(id.len(), 16);
        assert_eq!(id, short_hash(&["chat-1", "7"]));
        assert_ne!(id, short_hash(&["chat-1", "8"]));
        // The parts are separated: ("ab", "c") is not ("a", "bc").
        assert_ne!(short_hash(&["ab", "c"]), short_hash(&["a", "bc"]));
        assert!(!id.contains("chat"));
    }
}
