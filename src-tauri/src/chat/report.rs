//! What an outside caller (the headless MCP server) reads of a chat's latest turn: where it stands, its
//! final text, why it failed, what it waits for. The final text is the one a delegated task hands back
//! (`delegate::final_text`).

use super::*;

/// A chat as a task: see `ChatState::task_report`.
pub(crate) struct TaskReport {
    /// `running` (starting or in a turn), `idle` (the turn ended), `error` (it ended on an error), `ended` (the agent is gone).
    pub status: &'static str,
    pub final_text: String,
    pub error: Option<String>,
    /// The permission requests the agent still waits on, as `{requestId, title, options}`.
    pub permissions: Vec<Value>,
    /// The questions it still waits on, as `{requestId, message}`.
    pub questions: Vec<Value>,
}

impl ChatState {
    pub(crate) fn task_report(&self, chat_id: &str) -> Result<TaskReport, String> {
        let chat = self.get(chat_id)?;
        let status = *lock(&chat.status);
        let (mut error, mut ended_on_error, mut exited) = (None, false, false);
        let (mut permissions, mut questions) = (Vec::<Value>::new(), Vec::<Value>::new());
        {
            let log = lock(&chat.log);
            // The latest turn: back to the last prompt, then read forward.
            let events: Vec<&LogEntry> = log.events.iter().rev().take_while(|e| !matches!(e.event.body, ChatBody::User { .. })).collect();
            for entry in events.into_iter().rev() {
                match &entry.event.body {
                    ChatBody::Error { message, .. } => {
                        error = Some(message.clone());
                        ended_on_error = true;
                    }
                    ChatBody::TurnEnd { .. } => ended_on_error = false,
                    ChatBody::Exit { code } => {
                        exited = true;
                        error.get_or_insert_with(|| code.map_or_else(|| "the agent exited".to_string(), |c| format!("the agent exited with code {c}")));
                    }
                    ChatBody::Permission { request_id, tool_call, options } => {
                        let title = tool_call.get("title").and_then(Value::as_str).unwrap_or("permission request");
                        permissions.push(json!({ "requestId": request_id, "title": title, "options": options }));
                    }
                    ChatBody::PermissionResolved { request_id, .. } => permissions.retain(|p| p.get("requestId") != Some(request_id)),
                    ChatBody::Ask { request_id, message, .. } => questions.push(json!({ "requestId": request_id, "message": message })),
                    ChatBody::AskResolved { request_id, .. } => questions.retain(|q| q.get("requestId") != Some(request_id)),
                    _ => {}
                }
            }
        }
        let status = match status {
            ChatStatus::Exited => "ended",
            _ if exited => "ended",
            ChatStatus::Starting | ChatStatus::Busy | ChatStatus::Waiting => "running",
            ChatStatus::Idle if ended_on_error => "error",
            ChatStatus::Idle => "idle",
        };
        if status == "running" {
            error = None;
        }
        Ok(TaskReport { status, final_text: delegate::final_text(&chat), error, permissions, questions })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_most_permissive_option_wins() {
        let params = json!({ "options": [
            { "optionId": "n", "kind": "reject_once" },
            { "optionId": "o", "kind": "allow_once" },
            { "optionId": "a", "kind": "allow_always" },
        ] });
        assert_eq!(session::most_permissive_option(&params).as_deref(), Some("a"));
        let once = json!({ "options": [{ "optionId": "o", "kind": "allow_once" }, { "optionId": "n", "kind": "reject_once" }] });
        assert_eq!(session::most_permissive_option(&once).as_deref(), Some("o"));
        assert_eq!(session::most_permissive_option(&json!({ "options": [{ "optionId": "n", "kind": "reject_once" }] })), None);
        assert_eq!(session::most_permissive_option(&json!({})), None);
    }
}
