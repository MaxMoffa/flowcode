//! Tasks: headless chats opened for the MCP caller, one per `delegate_task`. A task id is the chat id; only
//! chats opened here can be reached through the MCP server.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::chat::ChatState;
use crate::util::lock;

const POLL: Duration = Duration::from_millis(250);
pub const MAX_WAIT_SECS: f64 = 600.0;

struct Meta {
    sandbox: String,
    agent: String,
}

static TASKS: Mutex<Option<HashMap<String, Meta>>> = Mutex::new(None);

fn with_tasks<T>(f: impl FnOnce(&mut HashMap<String, Meta>) -> T) -> T {
    f(lock(&TASKS).get_or_insert_with(HashMap::new))
}

fn meta(task_id: &str) -> Result<(String, String), String> {
    with_tasks(|t| t.get(task_id).map(|m| (m.sandbox.clone(), m.agent.clone()))).ok_or_else(|| format!("unknown task_id `{task_id}`"))
}

/// The task ids of a sandbox.
fn of_sandbox(sandbox: &str) -> Vec<String> {
    with_tasks(|t| t.iter().filter(|(_, m)| m.sandbox == sandbox).map(|(id, _)| id.clone()).collect())
}

/// How many tasks of each sandbox are running now.
pub fn running_by_sandbox(app: &AppHandle) -> HashMap<String, usize> {
    let state = app.state::<ChatState>();
    let ids: Vec<(String, String)> = with_tasks(|t| t.iter().map(|(id, m)| (id.clone(), m.sandbox.clone())).collect());
    let mut counts = HashMap::new();
    for (id, sandbox) in ids {
        if state.task_report(&id).is_ok_and(|r| r.status == "running") {
            *counts.entry(sandbox).or_insert(0) += 1;
        }
    }
    counts
}

pub async fn delegate(app: &AppHandle, sandbox: &str, agent: &str, prompt: &str, model: Option<&str>) -> Result<Value, String> {
    if !crate::agents::registry::is_known(agent) {
        return Err(format!("unknown agent `{agent}`: call list_agents"));
    }
    if prompt.trim().is_empty() {
        return Err("prompt is empty".into());
    }
    if prune(app) >= MAX_TASKS {
        return Err(format!("too many open tasks ({MAX_TASKS}): close some with close_task"));
    }
    let root = super::sandbox::root(app)?;
    let dir = super::sandbox::dir(&root, sandbox)?;
    let chat_id = super::super::open_chat_tab(app, agent, dir.to_string_lossy().into_owned()).await.map_err(|e| format!("could not start {agent}: {e}"))?;
    with_tasks(|t| t.insert(chat_id.clone(), Meta { sandbox: sandbox.to_string(), agent: agent.to_string() }));
    let state = app.state::<ChatState>();
    let started = async {
        if let Some(model) = model.filter(|m| !m.trim().is_empty()) {
            state.set_model(&chat_id, model.trim().to_string()).await.map_err(|e| format!("model `{model}` not applied: {e}"))?;
        }
        let (app, id, text) = (app.clone(), chat_id.clone(), prompt.to_string());
        crate::blocking(move || app.state::<ChatState>().prompt(&id, text, Vec::new())).await
    }
    .await;
    if let Err(e) = started {
        discard(app, &chat_id).await;
        return Err(e);
    }
    Ok(json!({ "task_id": chat_id, "sandbox": sandbox, "agent": agent, "status": "running" }))
}

/// Most tasks open at once.
const MAX_TASKS: usize = 256;

/// Forgets the tasks whose chat no longer exists (closed from a client); how many are left.
fn prune(app: &AppHandle) -> usize {
    let state = app.state::<ChatState>();
    let ids: Vec<String> = with_tasks(|t| t.keys().cloned().collect());
    let gone: Vec<String> = ids.into_iter().filter(|id| state.task_report(id).is_err()).collect();
    with_tasks(|t| {
        for id in &gone {
            t.remove(id);
        }
        t.len()
    })
}

async fn discard(app: &AppHandle, task_id: &str) {
    super::super::close_chat_by_id(app, task_id).await;
    with_tasks(|t| t.remove(task_id));
}

/// Where a task stands; waits up to `wait` for a running turn to end (or to need an answer).
pub async fn result(app: &AppHandle, task_id: &str, wait: Duration) -> Result<Value, String> {
    let (sandbox, agent) = meta(task_id)?;
    let state = app.state::<ChatState>();
    let deadline = Instant::now() + wait;
    loop {
        let report = match state.task_report(task_id) {
            Ok(report) => report,
            // The chat is gone (closed from a client, or the host restarted its agent away).
            Err(_) => return Ok(json!({ "task_id": task_id, "sandbox": sandbox, "agent": agent, "status": "ended", "final_text": "", "error": "the chat was closed" })),
        };
        let blocked = !report.permissions.is_empty() || !report.questions.is_empty();
        if report.status != "running" || blocked || Instant::now() >= deadline {
            let mut out = json!({ "task_id": task_id, "sandbox": sandbox, "agent": agent, "status": report.status });
            if report.status != "running" {
                out["final_text"] = json!(report.final_text.trim());
            }
            if let Some(error) = report.error {
                out["error"] = json!(error);
            }
            if !report.permissions.is_empty() {
                out["pending_permission"] = json!(report.permissions);
                out["note"] = json!("The agent waits for a permission. Permissions are set to `ask` on this host: someone must answer it in Flowcode (web UI or desktop app).");
            }
            if !report.questions.is_empty() {
                out["pending_question"] = json!(report.questions);
            }
            return Ok(out);
        }
        tokio::time::sleep(POLL).await;
    }
}

pub async fn send(app: &AppHandle, task_id: &str, prompt: &str) -> Result<Value, String> {
    let (sandbox, _) = meta(task_id)?;
    if prompt.trim().is_empty() {
        return Err("prompt is empty".into());
    }
    let status = app.state::<ChatState>().task_report(task_id).map_err(|_| "the task's chat was closed".to_string())?.status;
    match status {
        "running" => return Err("busy: the agent is still working on the previous turn; wait for it with get_task_result".into()),
        "ended" => return Err("the agent has exited; start a new task with delegate_task".into()),
        _ => {}
    }
    let (app2, id, text) = (app.clone(), task_id.to_string(), prompt.to_string());
    crate::blocking(move || app2.state::<ChatState>().prompt(&id, text, Vec::new())).await?;
    Ok(json!({ "task_id": task_id, "sandbox": sandbox, "status": "running" }))
}

pub async fn cancel(app: &AppHandle, task_id: &str) -> Result<Value, String> {
    meta(task_id)?;
    let (app2, id) = (app.clone(), task_id.to_string());
    crate::blocking(move || app2.state::<ChatState>().cancel(&id)).await?;
    Ok(json!({ "task_id": task_id, "cancelled": true }))
}

pub async fn close(app: &AppHandle, task_id: &str) -> Result<Value, String> {
    meta(task_id)?;
    discard(app, task_id).await;
    Ok(json!({ "task_id": task_id, "closed": true }))
}

/// Closes every task of a sandbox (before its folder goes); how many there were.
pub async fn close_sandbox(app: &AppHandle, sandbox: &str) -> usize {
    let ids = of_sandbox(sandbox);
    for id in &ids {
        discard(app, id).await;
    }
    ids.len()
}
