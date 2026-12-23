//! The tools the MCP server offers: definitions (written for an LLM caller) and their dispatch.

use std::time::Duration;

use serde_json::{json, Value};
use tauri::AppHandle;

use super::{sandbox, tasks};

const UNATTENDED: &str = "Agents run unattended inside the sandbox's container: permission prompts are answered automatically (unless the host is set to `ask`), so they can run commands and edit files freely.";

/// Every tool: its name as clients first knew it (what `call` dispatches on), and whether it only reads. The
/// name offered now is `flowcode_<name>` (the contract prefixes tool names with the space id); the old
/// one keeps working as an alias for clients already configured with it.
const TOOLS: &[(&str, bool)] = &[
    ("list_agents", true),
    ("create_sandbox", false),
    ("list_sandboxes", true),
    ("destroy_sandbox", false),
    ("delegate_task", false),
    ("get_task_result", true),
    ("send_message", false),
    ("cancel_task", false),
    ("close_task", false),
    ("read_file", true),
    ("write_file", false),
    ("list_files", true),
];

const PREFIX: &str = "flowcode_";

/// The name `call` knows for a tool asked for by its new name (`flowcode_list_agents`) or its old one
/// (`list_agents`); `None` for anything else.
pub fn canonical(name: &str) -> Option<&'static str> {
    let bare = name.strip_prefix(PREFIX).unwrap_or(name);
    TOOLS.iter().map(|(tool, _)| *tool).find(|tool| *tool == bare)
}

/// A description names other tools; those names follow the rename.
fn rename_in(value: &mut Value) {
    match value {
        Value::String(text) => {
            for (tool, _) in TOOLS {
                if text.contains(tool) {
                    *text = text.replace(tool, &format!("{PREFIX}{tool}"));
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(rename_in),
        Value::Object(map) => map.values_mut().for_each(rename_in),
        _ => {}
    }
}

/// `tools/list`: the `flowcode_*` names, each with `annotations.readOnlyHint` (a tool that writes starts on
/// "ask me" in Flow). The old names are accepted by `tools/call` and not listed.
pub fn definitions() -> Value {
    let mut tools = base_definitions();
    rename_in(&mut tools);
    for tool in tools.as_array_mut().into_iter().flatten() {
        let new_name = tool["name"].as_str().unwrap_or_default().to_string();
        let old = new_name.strip_prefix(PREFIX).unwrap_or(&new_name).to_string();
        let read_only = TOOLS.iter().any(|(name, ro)| *name == old && *ro);
        if let Some(text) = tool["description"].as_str() {
            tool["description"] = json!(format!("{text} (The former name `{old}` is a deprecated alias and still works.)"));
        }
        tool["annotations"] = json!({ "readOnlyHint": read_only });
    }
    tools
}

fn base_definitions() -> Value {
    let sandbox_id = json!({ "type": "string", "description": "Sandbox id, as returned by create_sandbox or list_sandboxes." });
    let task_id = json!({ "type": "string", "description": "Task id returned by delegate_task." });
    json!([
        {
            "name": "list_agents",
            "description": "List the coding agents available on this host (Claude Code, Codex, ...). Each has `installed` and, when installed, `signed_in`; `ready` means delegate_task can use it now. Call this before delegate_task.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "create_sandbox",
            "description": "Create an isolated working directory on the host for a task. Optionally clone a git repository into it (shallow, 5 minute limit). Returns {id, path}. Use the id with the other tools; destroy it with destroy_sandbox when done.",
            "inputSchema": { "type": "object", "properties": {
                "name": { "type": "string", "description": "Optional human name; becomes the id (lowercased, a-z 0-9 and -). A suffix is added if taken. Omit for a random id." },
                "git_url": { "type": "string", "description": "Optional repository to clone into the sandbox: https://, ssh:// or git@host:path. Private repositories need credentials on the host." },
                "branch": { "type": "string", "description": "Optional branch or tag to clone (with git_url)." }
            }, "additionalProperties": false }
        },
        {
            "name": "list_sandboxes",
            "description": "List the sandboxes on the host: id, path, creation time (ms since the epoch) and how many tasks are running in each.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "destroy_sandbox",
            "description": "Stop every task of a sandbox and delete its directory with everything in it. Irreversible.",
            "inputSchema": { "type": "object", "properties": { "id": sandbox_id.clone() }, "required": ["id"], "additionalProperties": false }
        },
        {
            "name": "delegate_task",
            "description": format!("Start a coding agent on a prompt, working in a sandbox, and return at once with a task_id (it does not wait). Then call get_task_result with wait_seconds to wait for the answer. You may run several tasks in parallel, in the same or different sandboxes. {UNATTENDED}"),
            "inputSchema": { "type": "object", "properties": {
                "sandbox": sandbox_id.clone(),
                "agent": { "type": "string", "description": "Agent id from list_agents, e.g. `claude` or `codex`." },
                "prompt": { "type": "string", "description": "What the agent should do. It starts with no other context: be complete and say where files are, relative to the sandbox." },
                "model": { "type": "string", "description": "Optional model id (agent specific). Omit for the agent's default." }
            }, "required": ["sandbox", "agent", "prompt"], "additionalProperties": false }
        },
        {
            "name": "get_task_result",
            "description": "Where a task stands and, when its turn is over, the agent's final answer. status: `running` (working), `idle` (turn ended; final_text is the answer; you may send_message a follow-up), `error` (the turn failed; see `error`), `ended` (the agent exited). With wait_seconds it waits until the turn ends or the time is up, so poll with long waits (e.g. 60-600) instead of in a tight loop. If the agent waits for a permission, `pending_permission` says what.",
            "inputSchema": { "type": "object", "properties": {
                "task_id": task_id.clone(),
                "wait_seconds": { "type": "number", "minimum": 0, "maximum": 600, "description": "How long to wait for the turn to end. Default 0 (answer at once)." }
            }, "required": ["task_id"], "additionalProperties": false }
        },
        {
            "name": "send_message",
            "description": "Send a follow-up prompt to a task whose turn has ended (status `idle`), in the same conversation. Fails if the agent is still busy. Then wait with get_task_result.",
            "inputSchema": { "type": "object", "properties": { "task_id": task_id.clone(), "prompt": { "type": "string", "description": "The follow-up." } }, "required": ["task_id", "prompt"], "additionalProperties": false }
        },
        {
            "name": "cancel_task",
            "description": "Stop the agent's current turn. The task stays open (status `idle`) and can get a new message.",
            "inputSchema": { "type": "object", "properties": { "task_id": task_id.clone() }, "required": ["task_id"], "additionalProperties": false }
        },
        {
            "name": "close_task",
            "description": "End a task: stop the agent and close its chat. Do this when you have what you need, to free the host's memory.",
            "inputSchema": { "type": "object", "properties": { "task_id": task_id }, "required": ["task_id"], "additionalProperties": false }
        },
        {
            "name": "read_file",
            "description": "Read a text file of a sandbox. The path is relative to the sandbox; absolute paths, `..` and symlinks out are refused.",
            "inputSchema": { "type": "object", "properties": {
                "sandbox": sandbox_id.clone(),
                "path": { "type": "string", "description": "Relative path, `/` separated." },
                "max_bytes": { "type": "integer", "minimum": 1, "description": "Most bytes to return (default 200000); `truncated` says if the file was longer." }
            }, "required": ["sandbox", "path"], "additionalProperties": false }
        },
        {
            "name": "write_file",
            "description": "Write a text file in a sandbox, replacing it if it exists and creating missing folders. The path is relative to the sandbox and confined to it. Do not write while an agent works on the same file.",
            "inputSchema": { "type": "object", "properties": {
                "sandbox": sandbox_id.clone(),
                "path": { "type": "string", "description": "Relative path, `/` separated." },
                "content": { "type": "string", "description": "The whole new content (UTF-8 text)." }
            }, "required": ["sandbox", "path", "content"], "additionalProperties": false }
        },
        {
            "name": "list_files",
            "description": "List files and folders of a sandbox (up to 500 entries, `.git` not entered, symlinks not followed). Paths are relative to the sandbox.",
            "inputSchema": { "type": "object", "properties": {
                "sandbox": sandbox_id,
                "path": { "type": "string", "description": "Folder to list, relative to the sandbox. Default: the sandbox root." },
                "depth": { "type": "integer", "minimum": 1, "maximum": 10, "description": "How many levels to descend. Default 2." }
            }, "required": ["sandbox"], "additionalProperties": false }
        }
    ])
}

fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| format!("`{key}` is required (a string)"))
}

fn opt<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn whole(args: &Value, key: &str) -> Option<usize> {
    args.get(key).and_then(Value::as_f64).filter(|n| *n >= 0.0).map(|n| n as usize)
}

/// A sandbox's canonical folder.
fn sandbox_dir(app: &AppHandle, args: &Value, key: &str) -> Result<std::path::PathBuf, String> {
    sandbox::dir(&sandbox::root(app)?, text(args, key)?)
}

/// Runs a file or sandbox call off the async workers.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    crate::blocking(f).await
}

/// Why a sandbox was not destroyed.
pub enum DestroyError {
    /// The id is not one, or there is no such sandbox.
    Unknown(String),
    Failed(String),
}

/// Closes a sandbox's tasks and removes its folder (the tool, and Settings > Server): how many tasks there were.
pub async fn destroy_sandbox(app: &AppHandle, id: &str) -> Result<usize, DestroyError> {
    // Validated before anything is closed.
    sandbox::dir(&sandbox::root(app).map_err(DestroyError::Failed)?, id).map_err(DestroyError::Unknown)?;
    let closed = tasks::close_sandbox(app, id).await;
    let (app, id) = (app.clone(), id.to_string());
    blocking(move || sandbox::destroy(&app, &id)).await.map_err(DestroyError::Failed)?;
    Ok(closed)
}

/// Runs the tool `name`; its result as the text the caller reads.
pub async fn call(app: &AppHandle, name: &str, args: &Value) -> Result<String, String> {
    let value = match name {
        "list_agents" => list_agents(app).await?,
        "create_sandbox" => {
            let (app, name, url, branch) = (app.clone(), opt(args, "name").map(str::to_string), opt(args, "git_url").map(str::to_string), opt(args, "branch").map(str::to_string));
            blocking(move || sandbox::create(&app, name.as_deref(), url.as_deref(), branch.as_deref())).await?
        }
        "list_sandboxes" => {
            let app = app.clone();
            blocking(move || {
                let running = tasks::running_by_sandbox(&app);
                let mut list = sandbox::list(&app)?;
                for item in &mut list {
                    item["running_tasks"] = json!(item["id"].as_str().and_then(|id| running.get(id)).copied().unwrap_or(0));
                }
                Ok(json!(list))
            })
            .await?
        }
        "destroy_sandbox" => {
            let id = text(args, "id")?;
            let closed = destroy_sandbox(app, id).await.map_err(|(DestroyError::Unknown(e) | DestroyError::Failed(e))| e)?;
            json!({ "destroyed": id, "closed_tasks": closed })
        }
        "delegate_task" => tasks::delegate(app, text(args, "sandbox")?, text(args, "agent")?, text(args, "prompt")?, opt(args, "model")).await?,
        "get_task_result" => {
            let wait = args.get("wait_seconds").and_then(Value::as_f64).unwrap_or(0.0).clamp(0.0, tasks::MAX_WAIT_SECS);
            tasks::result(app, text(args, "task_id")?, Duration::from_secs_f64(wait)).await?
        }
        "send_message" => tasks::send(app, text(args, "task_id")?, text(args, "prompt")?).await?,
        "cancel_task" => tasks::cancel(app, text(args, "task_id")?).await?,
        "close_task" => tasks::close(app, text(args, "task_id")?).await?,
        "read_file" => {
            let (base, path, max) = (sandbox_dir(app, args, "sandbox")?, text(args, "path")?.to_string(), whole(args, "max_bytes"));
            blocking(move || sandbox::read_file(&base, &path, max)).await?
        }
        "write_file" => {
            let (base, path, content) = (sandbox_dir(app, args, "sandbox")?, text(args, "path")?.to_string(), text(args, "content")?.to_string());
            blocking(move || sandbox::write_file(&base, &path, &content)).await?
        }
        "list_files" => {
            let (base, path, depth) = (sandbox_dir(app, args, "sandbox")?, opt(args, "path").map(str::to_string), whole(args, "depth"));
            blocking(move || sandbox::list_files(&base, path.as_deref(), depth)).await?
        }
        _ => return Err(format!("unknown tool `{name}`")),
    };
    Ok(serde_json::to_string_pretty(&value).unwrap_or_default())
}

/// The agents of this host: installed, signed in (checked in parallel, each is a CLI call), ready for a chat.
async fn list_agents(app: &AppHandle) -> Result<Value, String> {
    let app = app.clone();
    blocking(move || {
        let agents: Vec<Value> = std::thread::scope(|scope| {
            let handles: Vec<_> = crate::agents::registry::AGENT_CLIS
                .iter()
                .map(|&id| {
                    let app = &app;
                    scope.spawn(move || {
                        let installed = crate::plugins::cli_is_installed(id);
                        let adapter = crate::chat::adapter_ready(app, id);
                        let signed_in = installed && crate::plugins::cli_is_logged_in(app, id, None);
                        json!({ "id": id, "installed": installed, "signed_in": signed_in, "ready": installed && signed_in && adapter })
                    })
                })
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        Ok(json!(agents))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_has_a_schema_and_a_description() {
        let defs = definitions();
        let names: Vec<_> = defs.as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names.len(), 12);
        for d in defs.as_array().unwrap() {
            assert!(d["description"].as_str().is_some_and(|s| s.len() > 20), "{}", d["name"]);
            assert_eq!(d["inputSchema"]["type"], "object");
        }
        for tool in ["list_agents", "create_sandbox", "list_sandboxes", "destroy_sandbox", "delegate_task", "get_task_result", "send_message", "cancel_task", "close_task", "read_file", "write_file", "list_files"] {
            assert!(names.iter().any(|n| *n == format!("flowcode_{tool}")), "{tool}");
            // Only the new names are listed.
            assert!(!names.iter().any(|n| n == tool), "{tool} listed under its old name");
        }
    }

    #[test]
    fn tools_carry_the_read_only_hint() {
        let defs = definitions();
        let read_only: Vec<_> = defs.as_array().unwrap().iter().filter(|d| d["annotations"]["readOnlyHint"] == true).map(|d| d["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(read_only, ["flowcode_list_agents", "flowcode_list_sandboxes", "flowcode_get_task_result", "flowcode_read_file", "flowcode_list_files"]);
        // Every tool states it, true or false; the ones that change things are false.
        for d in defs.as_array().unwrap() {
            assert!(d["annotations"]["readOnlyHint"].is_boolean(), "{}", d["name"]);
        }
        for writes in ["flowcode_create_sandbox", "flowcode_destroy_sandbox", "flowcode_delegate_task", "flowcode_send_message", "flowcode_cancel_task", "flowcode_close_task", "flowcode_write_file"] {
            let d = defs.as_array().unwrap().iter().find(|d| d["name"] == writes).unwrap();
            assert_eq!(d["annotations"]["readOnlyHint"], false, "{writes}");
        }
    }

    #[test]
    fn old_names_are_aliases_and_descriptions_follow_the_rename() {
        assert_eq!(canonical("flowcode_delegate_task"), Some("delegate_task"));
        assert_eq!(canonical("delegate_task"), Some("delegate_task"));
        for bad in ["", "flowcode_", "flowcode_flowcode_list_agents", "flowcode_rm_rf", "rm_rf", "FLOWCODE_list_agents", "list_agents "] {
            assert_eq!(canonical(bad), None, "{bad:?}");
        }
        let defs = definitions();
        let delegate = defs.as_array().unwrap().iter().find(|d| d["name"] == "flowcode_delegate_task").unwrap();
        let text = delegate["description"].as_str().unwrap();
        assert!(text.contains("flowcode_get_task_result"), "{text}");
        assert!(text.contains("deprecated alias") && text.contains("`delegate_task`"));
        // No tool is offered under an old name, and none is prefixed twice.
        let json = defs.to_string();
        assert!(!json.contains("\"name\":\"list_agents\"") && !json.contains("flowcode_flowcode_"));
    }
}
