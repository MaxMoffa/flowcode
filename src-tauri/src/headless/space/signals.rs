//! `GET /flow/signals` and `GET /flow/signals/catalog` (contract section 8.2): what is going on now that may
//! need the user, as states: a signal is listed while the thing lasts and is gone when it is over. Flowcode never
//! notifies by itself inside Flow: Pipeline decides what reaches the user.
//!
//! Four kinds: an agent waits for a permission; the usage limit was reached; the agent called the user
//! (`call_user`); a chat's last turn ended in an error. "A chat finished" is not one (noise).

use flowcode_shared::i18n::tr;
use serde_json::{json, Value};

use super::clock::iso;
use super::live::LiveChat;
use super::needs;
use super::redact::clean;

pub(super) const PERMISSION: &str = "agent.permission";
pub(super) const CALL: &str = "agent.call";
pub(super) const LIMIT: &str = "usage.limit";
pub(super) const ERROR: &str = "chat.error";

fn open_action(chat: &LiveChat) -> Value {
    json!({ "id": "open", "label": tr("Apri", "Open"), "kind": "link", "href": chat.route(), "tone": "plain" })
}

fn signal(key: String, kind: &str, at: u64, rev: Option<u64>, need: Value, data: Value) -> Value {
    let mut out = json!({ "key": key, "type": kind, "at": iso(at), "need": need, "data": data });
    if let Some(rev) = rev {
        out["rev"] = json!(rev.to_string());
    }
    out
}

/// A permission request waiting: the Need of `needs`, as the signal's own.
fn permission(chat: &LiveChat, request: &crate::chat::PendingPermission, secrets: &[&str]) -> Value {
    let mut need = needs::item(chat, request, secrets);
    let id = need["id"].as_str().unwrap_or_default().to_string();
    if let Some(fields) = need.as_object_mut() {
        fields.remove("id");
        fields.remove("at");
    }
    let data = json!({ "agent": clean(&chat.watch.agent, 40, secrets), "tool": clean(&request.title, 200, secrets), "waitingSince": iso(request.at) });
    signal(format!("{PERMISSION}:{id}"), PERMISSION, request.at, None, need, data)
}

/// The signals of one chat, in the order of the catalog.
fn of_chat(chat: &LiveChat, secrets: &[&str], out: &mut Vec<Value>) {
    let title = clean(&chat.title(), 80, secrets);
    let agent = clean(&chat.watch.agent, 40, secrets);
    for request in &chat.watch.permissions {
        out.push(permission(chat, request, secrets));
    }
    if let Some(call) = &chat.watch.call {
        let (kind, urgency, group) = match call.reason.as_str() {
            "question" => ("question", "high", "Questions"),
            "review" => ("todo", "normal", "Updates"),
            "done" => ("update", "low", "Updates"),
            _ => ("info", "low", "Updates"),
        };
        let message = clean(&call.message, 300, secrets);
        let need = json!({
            "source": "agent", "kind": kind, "urgency": urgency, "group": group,
            "title": clean(&format!("{title} \u{b7} {}", tr("ti chiama", "is calling you")), 120, secrets),
            "detail": message,
            "short": clean(&format!("{agent} {}", tr("ti chiama", "is calling you")), 120, secrets),
            "actions": [open_action(chat)],
        });
        out.push(signal(format!("{CALL}:{}", chat.short_id()), CALL, call.at, Some(call.at), need, json!({ "agent": agent, "message": message, "reason": call.reason })));
    }
    if let Some(error) = &chat.watch.error {
        let message = clean(&error.message, 300, secrets);
        let (kind, headline) = if error.limit { (LIMIT, tr("limite raggiunto", "usage limit reached")) } else { (ERROR, tr("sessione terminata con errore", "session ended with an error")) };
        let need = json!({
            "source": "agent", "kind": "todo", "urgency": "normal", "group": "Didn't work",
            "title": clean(&format!("{title} \u{b7} {headline}"), 120, secrets),
            "detail": message,
            "short": clean(&format!("{agent}: {headline}"), 120, secrets),
            "actions": [open_action(chat)],
        });
        out.push(signal(format!("{kind}:{}", chat.short_id()), kind, error.at, Some(error.at), need, json!({ "agent": agent, "message": message })));
    }
}

/// The whole answer of `GET /flow/signals`.
pub(super) fn build(chats: &[LiveChat], secrets: &[&str]) -> Value {
    let mut out = Vec::new();
    for chat in chats {
        of_chat(chat, secrets, &mut out);
    }
    json!({ "signals": out })
}

/// The answer of `GET /flow/signals/catalog`: the kinds above, and no ready templates (the user's own pipelines
/// are Pipeline's to make).
pub(super) fn catalog() -> Value {
    json!({
        "types": [
            { "type": PERMISSION, "title": "Permesso richiesto", "does": "Un agente aspetta il tuo permesso per usare uno strumento.",
              "fields": { "agent": "the agent (claude, codex...)", "tool": "what it wants to do", "waitingSince": "ISO time the request was made" } },
            { "type": CALL, "title": "L'agente ti chiama", "does": "Un agente ha usato call_user dopo il tuo ultimo messaggio.",
              "fields": { "agent": "the agent", "message": "what it says", "reason": "question, review, done or info" } },
            { "type": LIMIT, "title": "Limite d'uso raggiunto", "does": "L'ultimo turno di una chat si e' fermato sul limite del piano.",
              "fields": { "agent": "the agent", "message": "what the agent said, with the reset time when it gave one" } },
            { "type": ERROR, "title": "Errore di sessione", "does": "L'ultimo turno di una chat e' finito con un errore.",
              "fields": { "agent": "the agent", "message": "the error" } },
        ],
        "gallery": [],
    })
}

#[cfg(test)]
mod tests {
    use super::super::live::fake::{chat, permission};
    use super::*;
    use crate::chat::{CallNote, ChatStatus, ErrorNote};

    fn types(body: &Value) -> Vec<String> {
        body["signals"].as_array().unwrap().iter().map(|s| s["type"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn each_state_is_one_signal_and_ends_with_the_state() {
        let mut waiting = chat("c1", "claude", "/w/a", ChatStatus::Waiting);
        waiting.watch.permissions = vec![permission(7, "Run ls", &["allow_once", "reject_once"])];
        let mut calling = chat("c2", "codex", "/w/b", ChatStatus::Idle);
        calling.watch.call = Some(CallNote { message: "Which branch?".into(), reason: "question".into(), at: 2000 });
        let mut limited = chat("c3", "claude", "/w/c", ChatStatus::Idle);
        limited.watch.error = Some(ErrorNote { message: "You have hit your 5-hour limit".into(), limit: true, at: 3000 });
        let mut broken = chat("c4", "opencode", "/w/d", ChatStatus::Idle);
        broken.watch.error = Some(ErrorNote { message: "boom".into(), limit: false, at: 4000 });
        let busy = chat("c5", "claude", "/w/e", ChatStatus::Busy);
        let chats = vec![waiting, calling, limited, broken, busy];
        let body = build(&chats, &[]);
        assert_eq!(types(&body), [PERMISSION, CALL, LIMIT, ERROR]);
        let signals = body["signals"].as_array().unwrap();
        // Keys are unique and use only the characters the model allows.
        let keys: Vec<_> = signals.iter().map(|s| s["key"].as_str().unwrap()).collect();
        assert_eq!(keys.iter().collect::<std::collections::HashSet<_>>().len(), keys.len());
        for key in &keys {
            assert!(key.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:@/-".contains(&b)), "{key}");
            assert!(key.rsplit(':').next().is_some_and(|tail| tail.len() >= 16), "a key ends with a hash, not a chat id: {key}");
        }
        // The permission signal carries the Need with its buttons under /flow/needs/.
        let need = &signals[0]["need"];
        assert_eq!(need["kind"], "approval");
        assert!(need["actions"].as_array().unwrap().iter().any(|a| a["endpoint"].as_str().is_some_and(|e| e.starts_with("/flow/needs/perm-"))));
        assert!(need.get("id").is_none() && need.get("at").is_none());
        // A call asking a question is pressing; its revision is when it was made.
        assert_eq!((signals[1]["need"]["kind"].as_str(), signals[1]["need"]["urgency"].as_str(), signals[1]["rev"].as_str()), (Some("question"), Some("high"), Some("2000")));
        assert_eq!(signals[2]["need"]["group"], "Didn't work");
        assert_eq!(signals[3]["data"]["message"], "boom");
        // Every `at` is an ISO time.
        assert!(signals.iter().all(|s| s["at"].as_str().is_some_and(|t| t.ends_with('Z') && t.contains('T'))));
        // Over: nothing listed.
        assert_eq!(build(&[chat("c5", "claude", "/w/e", ChatStatus::Busy)], &[]), json!({ "signals": [] }));
    }

    #[test]
    fn the_catalog_names_every_type_the_signals_use() {
        let body = catalog();
        let declared: Vec<_> = body["types"].as_array().unwrap().iter().map(|t| t["type"].as_str().unwrap()).collect();
        assert_eq!(declared, [PERMISSION, CALL, LIMIT, ERROR]);
        for t in body["types"].as_array().unwrap() {
            assert!(t["title"].as_str().is_some_and(|s| !s.is_empty() && s.len() <= 80));
            assert!(t["fields"].is_object());
        }
        assert_eq!(body["gallery"], json!([]));
    }
}
