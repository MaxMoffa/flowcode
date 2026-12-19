//! `GET /flow/resolve?ref=` (contract section 8.5): the title, kind and route of the object an `ItemRef`
//! `{space: "flowcode", id}` names, or `gone: true` when it is not there any more (a closed tab, a deleted chat).

use serde_json::{json, Value};

use super::items::{Item, Kind};
use super::SPACE_ID;

/// Longest id taken: the ones this space makes are far shorter.
const MAX_ID: usize = 256;

/// The id out of what `ref` holds: the `ItemRef` as JSON (`{"space":"flowcode","id":"chat:claude:abc"}`) or
/// the bare id. `None` for another space's ref or anything that is not one of ours.
pub(super) fn parse_ref(reference: &str) -> Option<String> {
    let reference = reference.trim();
    let id = if reference.starts_with('{') {
        let parsed: Value = serde_json::from_str(reference).ok()?;
        if parsed.get("space").and_then(Value::as_str) != Some(SPACE_ID) {
            return None;
        }
        parsed.get("id")?.as_str()?.to_string()
    } else {
        reference.to_string()
    };
    let known_kind = ["chat:", "tab:", "folder:"].iter().any(|p| id.starts_with(p));
    let clean = !id.is_empty() && id.len() <= MAX_ID && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-' | b'.'));
    (known_kind && clean).then_some(id)
}

/// What the id says of the kind, for an object that is gone.
fn kind_of(id: &str) -> Kind {
    if id.starts_with("chat:") {
        Kind::Chat
    } else if id.starts_with("tab:") {
        Kind::Tab
    } else {
        Kind::Folder
    }
}

pub(super) fn run(items: &[Item], id: &str) -> Value {
    match items.iter().find(|item| item.id == id) {
        Some(item) => {
            let mut found = json!({ "title": item.title, "kind": item.kind.name(), "icon": item.kind.icon(), "route": item.route });
            if let Some(detail) = &item.detail {
                found["detail"] = json!(detail);
            }
            found
        }
        None => {
            let kind = kind_of(id);
            // Where the page lists such things: the best place left to land.
            json!({ "title": kind.name(), "kind": kind.name(), "icon": kind.icon(), "route": "/", "gone": true })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items() -> Vec<Item> {
        vec![Item { kind: Kind::Chat, id: "chat:claude:abc".into(), title: "Fix login".into(), detail: Some("claude".into()), route: "/chat/claude/abc".into(), extra: vec![], at: 1 }]
    }

    #[test]
    fn refs_are_json_or_bare_ids_of_this_space() {
        assert_eq!(parse_ref(r#"{"space":"flowcode","id":"chat:claude:abc"}"#).as_deref(), Some("chat:claude:abc"));
        assert_eq!(parse_ref("  tab:1f2e-3 ").as_deref(), Some("tab:1f2e-3"));
        assert_eq!(parse_ref("folder:0123456789abcdef").as_deref(), Some("folder:0123456789abcdef"));
        for bad in [
            r#"{"space":"mail","id":"chat:claude:abc"}"#,
            r#"{"id":"chat:claude:abc"}"#,
            r#"{"space":"flowcode"}"#,
            r#"{"space":"flowcode","id":7}"#,
            "{not json",
            "",
            "note:1",
            "chat:../etc",
            "chat:a b",
        ] {
            assert_eq!(parse_ref(bad), None, "{bad}");
        }
        assert_eq!(parse_ref(&format!("chat:{}", "a".repeat(300))), None);
    }

    #[test]
    fn a_known_object_resolves_and_a_missing_one_is_gone() {
        let found = run(&items(), "chat:claude:abc");
        assert_eq!(found, json!({ "title": "Fix login", "kind": "chat", "icon": "chat", "route": "/chat/claude/abc", "detail": "claude" }));
        assert!(found.get("gone").is_none());
        let gone = run(&items(), "tab:closed");
        assert_eq!(gone["gone"], true);
        assert_eq!(gone["kind"], "tab");
        assert!(gone["title"].is_string() && gone["route"].is_string());
        assert_eq!(run(&items(), "chat:claude:other")["kind"], "chat");
        assert_eq!(run(&[], "folder:aa")["kind"], "folder");
    }
}
