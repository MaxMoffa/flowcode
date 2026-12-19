//! `GET /flow/needs` and `POST /flow/needs/<id>/<action>` (contract section 8.3): every permission request an
//! agent of a chat is still waiting on is a Need, with `allow` and `deny` buttons.
//!
//! The buttons do what the chat's own permission card does, through the same call (`ChatState::permission`, also
//! what the phone's `ChatPermission` message ends in): there is no other way to answer a request. Only `allow_once`
//! and `reject_once` are ever chosen for the user: a standing allow is the user's to give in the chat.
//!
//! Permissions are asked of the user only when the host's `permissions` setting is `ask` (headless.json); on
//! `auto` (the default) the host answers them itself and there is nothing to list.

use flowcode_shared::i18n::tr;
use serde_json::{json, Value};

use super::clock::iso;
use super::live::{short_hash, LiveChat};
use super::redact::clean;
use crate::chat::PendingPermission;

/// The two things a button can do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::headless) enum Action {
    Allow,
    Deny,
}

impl Action {
    pub(super) fn parse(name: &str) -> Option<Action> {
        match name {
            "allow" => Some(Action::Allow),
            "deny" => Some(Action::Deny),
            _ => None,
        }
    }
}

/// `needs/<id>/<action>`: the id as `need_id` makes it, the action one of ours. Anything else is not a path of
/// this space.
pub(super) fn parse_action_path(path: &str) -> Option<(String, Action)> {
    let rest = path.strip_prefix("needs/")?;
    let (id, action) = rest.split_once('/')?;
    let id_ok = (1..=80).contains(&id.len()) && id.as_bytes()[0].is_ascii_alphanumeric() && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'));
    id_ok.then_some(())?;
    Some((id.to_string(), Action::parse(action)?))
}

/// The id of a request's Need: stable while it waits, and not the agent's own words.
pub(super) fn need_id(chat: &LiveChat, request: &PendingPermission) -> String {
    format!("perm-{}", short_hash(&[&chat.watch.chat_id, &request.request_id.to_string()]))
}

/// The id of the option an action picks: `allow_once` / `reject_once`. A deny with no reject option cancels the
/// request (`None`), as the card's cancel does; an allow with no one-time allow is refused (`Err`).
pub(super) fn option_for(request: &PendingPermission, action: Action) -> Result<Option<String>, &'static str> {
    let of = |kind: &str| request.options.iter().find(|o| o.kind == kind).map(|o| o.option_id.clone());
    match action {
        Action::Allow => of("allow_once").map(Some).ok_or("this request has no one-time allow option: answer it in the chat"),
        Action::Deny => Ok(of("reject_once")),
    }
}

/// The pending request a Need id names, and its chat.
pub(super) fn find<'a>(chats: &'a [LiveChat], id: &str) -> Option<(&'a LiveChat, &'a PendingPermission)> {
    chats.iter().flat_map(|c| c.watch.permissions.iter().map(move |p| (c, p))).find(|(c, p)| need_id(c, p) == id)
}

/// One Need (`NeedItem` of the contract's model). The agent's words are cleaned of anything secret.
pub(super) fn item(chat: &LiveChat, request: &PendingPermission, secrets: &[&str]) -> Value {
    let id = need_id(chat, request);
    let agent = clean(&chat.watch.agent, 40, secrets);
    let asks = format!("{agent} {}", tr("chiede un permesso", "asks permission"));
    let tool = clean(&request.title, 200, secrets);
    let mut actions = Vec::new();
    if option_for(request, Action::Allow).is_ok() {
        actions.push(json!({ "id": "allow", "label": tr("Consenti", "Allow"), "kind": "post", "endpoint": format!("/flow/needs/{id}/allow"), "tone": "ok" }));
    }
    actions.push(json!({ "id": "deny", "label": tr("Rifiuta", "Deny"), "kind": "post", "endpoint": format!("/flow/needs/{id}/deny"), "tone": "no" }));
    actions.push(json!({ "id": "open", "label": tr("Apri", "Open"), "kind": "link", "href": chat.route(), "tone": "plain" }));
    json!({
        "id": id,
        "source": "agent",
        "kind": "approval",
        "title": clean(&format!("{} \u{b7} {}", clean(&chat.title(), 80, secrets), tr("chiede un permesso", "asks permission")), 120, secrets),
        "detail": tool,
        "at": iso(request.at),
        "urgency": "high",
        "actions": actions,
        "group": "Approvals",
        "rank": 12,
        "short": asks,
    })
}

/// The whole answer of `GET /flow/needs`, oldest request first.
pub(super) fn build(chats: &[LiveChat], secrets: &[&str]) -> Value {
    let mut all: Vec<(u64, Value)> = chats.iter().flat_map(|c| c.watch.permissions.iter().map(move |p| (p.at, item(c, p, secrets)))).collect();
    all.sort_by_key(|(at, _)| *at);
    json!({ "needs": all.into_iter().map(|(_, need)| need).collect::<Vec<_>>() })
}

#[cfg(test)]
mod tests {
    use super::super::live::fake::{chat, permission};
    use super::*;
    use crate::chat::ChatStatus;

    fn waiting() -> Vec<LiveChat> {
        let mut a = chat("c1", "claude", "/w/proj", ChatStatus::Waiting);
        a.watch.permissions = vec![permission(1, "Run `cargo test`", &["allow_always", "allow_once", "reject_once"])];
        let mut b = chat("c2", "codex", "/w/other", ChatStatus::Waiting);
        b.watch.permissions = vec![permission(1, "Edit a.rs", &["allow_always", "reject_always"])];
        vec![a, b, chat("c3", "claude", "/w/idle", ChatStatus::Idle)]
    }

    #[test]
    fn each_pending_request_is_a_need_with_buttons_under_the_needs_path() {
        let chats = waiting();
        let answer = build(&chats, &[]);
        let needs = answer["needs"].as_array().unwrap();
        assert_eq!(needs.len(), 2);
        // Same request id in two chats: still two Needs.
        let ids: Vec<_> = needs.iter().map(|n| n["id"].as_str().unwrap().to_string()).collect();
        assert_ne!(ids[0], ids[1]);
        let first = &needs[0];
        assert_eq!((first["source"].as_str(), first["kind"].as_str()), (Some("agent"), Some("approval")));
        assert_eq!(first["detail"], "Run `cargo test`");
        let actions = first["actions"].as_array().unwrap();
        assert_eq!(actions.iter().map(|a| a["id"].as_str().unwrap()).collect::<Vec<_>>(), ["allow", "deny", "open"]);
        for action in actions.iter().filter(|a| a["kind"] == "post") {
            let endpoint = action["endpoint"].as_str().unwrap();
            let id = first["id"].as_str().unwrap();
            assert!(endpoint == format!("/flow/needs/{id}/{}", action["id"].as_str().unwrap()));
            assert!(parse_action_path(&endpoint["/flow/".len()..]).is_some(), "{endpoint}");
        }
        assert_eq!(actions[2]["href"], "/tab/tab-c1");
        // A request with no one-time allow offers no allow button: the user answers it in the chat.
        let second: Vec<_> = needs[1]["actions"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap()).collect();
        assert_eq!(second, ["deny", "open"]);
        assert_eq!(build(&[], &[]), json!({ "needs": [] }));
    }

    #[test]
    fn buttons_pick_the_one_time_options_only() {
        let both = permission(1, "x", &["allow_always", "allow_once", "reject_always", "reject_once"]);
        assert_eq!(option_for(&both, Action::Allow), Ok(Some("opt-1".into())));
        assert_eq!(option_for(&both, Action::Deny), Ok(Some("opt-3".into())));
        let standing = permission(1, "x", &["allow_always", "reject_always"]);
        assert!(option_for(&standing, Action::Allow).is_err());
        // No one-time reject: the request is cancelled, never "always rejected".
        assert_eq!(option_for(&standing, Action::Deny), Ok(None));
    }

    #[test]
    fn a_need_is_found_by_its_id_and_only_while_it_waits() {
        let mut chats = waiting();
        let id = need_id(&chats[1], &chats[1].watch.permissions[0]);
        let (chat, request) = find(&chats, &id).unwrap();
        assert_eq!((chat.watch.chat_id.as_str(), request.request_id.clone()), ("c2", json!(1)));
        assert!(find(&chats, "perm-0000000000000000").is_none());
        chats[1].watch.permissions.clear();
        assert!(find(&chats, &id).is_none());
    }

    #[test]
    fn action_paths_are_checked() {
        assert_eq!(parse_action_path("needs/perm-0123456789abcdef/allow"), Some(("perm-0123456789abcdef".into(), Action::Allow)));
        assert_eq!(parse_action_path("needs/x/deny").map(|(_, a)| a), Some(Action::Deny));
        for bad in ["needs", "needs/", "needs/x", "needs/x/", "needs/x/maybe", "needs//allow", "needs/a b/allow", "needs/x/allow/more", "needs/../allow", "signals/x/allow"] {
            assert!(parse_action_path(bad).is_none(), "{bad}");
        }
        assert!(parse_action_path(&format!("needs/{}/allow", "a".repeat(81))).is_none());
    }

    #[test]
    fn an_agents_words_are_cleaned() {
        let mut c = chat("c1", "claude", "/w/proj", ChatStatus::Waiting);
        c.watch.permissions = vec![permission(1, "curl -H 'Authorization: Bearer s3cret-key' https://x", &["allow_once"])];
        let body = build(&[c], &["s3cret-key"]).to_string();
        assert!(!body.contains("s3cret-key") && body.contains("[hidden]"));
    }
}
