//! What Flow may see of the running chats (the headless host's `/flow/signals`, `/flow/needs` and `/flow/cards`):
//! their status, the permission requests the agent still waits on, and how the last turn ended. Read only: an
//! answer to a request goes through `ChatState::permission`, the same call the chat's own card makes.

use std::collections::HashSet;

use super::delegate::CALL_METHOD;
use super::*;

/// A `call_user` bubble or an error older than this is not "now" any more: Flow lists states, not history.
pub(crate) const RECENT_MS: u64 = 12 * 3600 * 1000;

/// One answer the agent offers to a permission request (`allow_once`, `reject_once`...).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PermissionOption {
    pub option_id: String,
    pub kind: String,
}

/// A permission request the agent is waiting on.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PendingPermission {
    pub request_id: Value,
    /// The tool call's title, as the agent worded it (it may carry a command: Flow cleans it before showing it).
    pub title: String,
    pub options: Vec<PermissionOption>,
    pub at: u64,
}

/// The agent called the user (`call_user`) after the user's last prompt.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CallNote {
    pub message: String,
    pub reason: String,
    pub at: u64,
}

/// The last turn ended in an error (`limit`: the plan's usage limit).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ErrorNote {
    pub message: String,
    pub limit: bool,
    pub at: u64,
}

/// A running chat as Flow sees it.
#[derive(Debug, Clone)]
pub(crate) struct ChatWatch {
    pub chat_id: String,
    pub agent: String,
    pub cwd: String,
    pub session_id: Option<String>,
    pub status: ChatStatus,
    pub status_at: u64,
    pub permissions: Vec<PendingPermission>,
    pub call: Option<CallNote>,
    pub error: Option<ErrorNote>,
}

/// Reads a log for what is open now: the permission requests whose ids are in `pending` (the chat's own
/// bookkeeping of what is unanswered), and, since the user's last prompt, the last `call_user` and the last error.
pub(super) fn scan(log: &Log, pending: &HashSet<String>, now: u64) -> (Vec<PendingPermission>, Option<CallNote>, Option<ErrorNote>) {
    let mut permissions = Vec::new();
    let (mut call, mut error) = (None, None);
    let mut since_prompt = true;
    for entry in log.events.iter().rev() {
        let event = &entry.event;
        let recent = now.saturating_sub(event.at) <= RECENT_MS;
        match &event.body {
            ChatBody::Permission { request_id, tool_call, options } if pending.contains(&request_id.to_string()) && !permissions.iter().any(|p: &PendingPermission| &p.request_id == request_id) => {
                permissions.push(PendingPermission {
                    request_id: request_id.clone(),
                    title: tool_call.get("title").and_then(Value::as_str).unwrap_or_default().to_string(),
                    options: options
                        .as_array()
                        .map(|list| {
                            list.iter()
                                .filter_map(|o| Some(PermissionOption { option_id: o.get("optionId")?.as_str()?.to_string(), kind: o.get("kind").and_then(Value::as_str).unwrap_or_default().to_string() }))
                                .collect()
                        })
                        .unwrap_or_default(),
                    at: event.at,
                });
            }
            ChatBody::User { .. } => {
                since_prompt = false;
                if pending.is_empty() {
                    break;
                }
            }
            ChatBody::Ext { method, params } if since_prompt && recent && call.is_none() && method == CALL_METHOD => {
                let text = |key: &str| params.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
                call = Some(CallNote { message: text("message"), reason: text("reason"), at: event.at });
            }
            ChatBody::Error { message, limit } if since_prompt && recent && error.is_none() => {
                error = Some(ErrorNote { message: message.clone(), limit: *limit, at: event.at });
            }
            _ => {}
        }
    }
    permissions.reverse();
    (permissions, call, error)
}

impl ChatState {
    /// Every running chat as Flow sees it, the most recently moved first.
    pub(crate) fn watch(&self, now: u64) -> Vec<ChatWatch> {
        let chats: Vec<Arc<Chat>> = lock(&self.sessions).values().map(|s| Arc::clone(&s.chat)).collect();
        let mut out: Vec<ChatWatch> = chats
            .iter()
            .map(|chat| {
                // The lock order is log, status, permissions: `permissions` is let go before the log is taken.
                let pending: HashSet<String> = lock(&chat.permissions).keys().cloned().collect();
                let (permissions, call, error) = scan(&lock(&chat.log), &pending, now);
                ChatWatch {
                    chat_id: chat.id.clone(),
                    agent: chat.agent.clone(),
                    cwd: chat.cwd.clone(),
                    session_id: lock(&chat.session_id).clone(),
                    status: *lock(&chat.status),
                    status_at: chat.status_at.load(Ordering::Relaxed),
                    permissions,
                    call,
                    error,
                }
            })
            .collect();
        out.sort_by_key(|c| std::cmp::Reverse(c.status_at));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log() -> Log {
        Log::new(1000, 1 << 20)
    }

    fn permission(id: u64, title: &str) -> ChatBody {
        ChatBody::Permission {
            request_id: json!(id),
            tool_call: json!({ "title": title }),
            options: json!([{ "optionId": "o1", "name": "Allow", "kind": "allow_once" }, { "optionId": "o2", "kind": "reject_once" }, { "name": "no id" }]),
        }
    }

    fn keys(ids: &[u64]) -> HashSet<String> {
        ids.iter().map(|i| json!(i).to_string()).collect()
    }

    fn user() -> ChatBody {
        ChatBody::User { text: "go".into(), attachments: vec![], images: vec![], peer: None }
    }

    #[test]
    fn only_the_requests_still_open_are_listed_in_order() {
        let mut log = log();
        log.push(permission(1, "first"), 10);
        log.push(ChatBody::PermissionResolved { request_id: json!(1), option_id: None }, 11);
        log.push(permission(2, "Run ls"), 12);
        log.push(permission(3, "Edit a.rs"), 13);
        let (permissions, call, error) = scan(&log, &keys(&[2, 3]), 20);
        assert_eq!(permissions.iter().map(|p| p.title.as_str()).collect::<Vec<_>>(), ["Run ls", "Edit a.rs"]);
        // The option without an id is not an option.
        assert_eq!(permissions[0].options, vec![PermissionOption { option_id: "o1".into(), kind: "allow_once".into() }, PermissionOption { option_id: "o2".into(), kind: "reject_once".into() }]);
        assert!(call.is_none() && error.is_none());
        assert!(scan(&log, &keys(&[]), 20).0.is_empty());
    }

    #[test]
    fn a_call_or_an_error_lasts_until_the_next_prompt() {
        let mut log = log();
        log.push(ChatBody::Error { message: "old".into(), limit: false }, 5);
        log.push(user(), 6);
        log.push(ChatBody::Ext { method: CALL_METHOD.into(), params: json!({ "message": "done", "reason": "done" }) }, 7);
        log.push(ChatBody::Error { message: "You have hit your limit".into(), limit: true }, 8);
        let (_, call, error) = scan(&log, &keys(&[]), 9);
        assert_eq!(call, Some(CallNote { message: "done".into(), reason: "done".into(), at: 7 }));
        assert_eq!(error, Some(ErrorNote { message: "You have hit your limit".into(), limit: true, at: 8 }));
        log.push(user(), 10);
        let (_, call, error) = scan(&log, &keys(&[]), 11);
        assert!(call.is_none() && error.is_none());
        // Too old to be "now".
        let mut old = self::log();
        old.push(ChatBody::Error { message: "x".into(), limit: false }, 1);
        assert!(scan(&old, &keys(&[]), RECENT_MS + 10).2.is_none());
    }
}
