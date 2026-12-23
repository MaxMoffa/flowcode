//! What Settings > Server does to the MCP server, and the state it shares with the running one: the bearer
//! token (replaceable while running) and whether `/mcp` is on. The HTTP side is in `authapi`.

use std::path::PathBuf;
use std::sync::{Mutex, RwLock};

use serde_json::{json, Value};
use tauri::AppHandle;

use super::super::config;
use super::{sandbox, tasks, tools};
use crate::util::lock;

/// Where the token comes from, which says what may be done with it.
pub(super) enum Source {
    /// The file the host made: can be replaced.
    File(PathBuf),
    /// `FLOWCODE_MCP_HTTP_TOKEN`: fixed by whoever runs the container.
    Env,
    /// The space key: it opens the whole host, so it is neither shown nor changed here.
    Space,
}

impl Source {
    fn name(&self) -> &'static str {
        match self {
            Source::File(_) => "file",
            Source::Env => "env",
            Source::Space => "space",
        }
    }
}

/// Why a change from Settings was refused.
#[derive(Debug, PartialEq)]
pub(in crate::headless) enum AdminError {
    Locked,
    Unknown,
    /// The server did not start, so there is no token to speak of.
    NotRunning,
    Io(String),
}

struct Bearer {
    value: String,
    source: Source,
}

/// The token in use. `writing` makes a replacement one step, so the file and the memory always agree.
pub(super) struct Tokens {
    bearer: RwLock<Option<Bearer>>,
    writing: Mutex<()>,
}

pub(super) static TOKENS: Tokens = Tokens::new();

impl Tokens {
    const fn new() -> Self {
        Tokens { bearer: RwLock::new(None), writing: Mutex::new(()) }
    }

    fn with<T>(&self, f: impl FnOnce(&Bearer) -> T) -> Option<T> {
        self.bearer.read().unwrap_or_else(|e| e.into_inner()).as_ref().map(f)
    }

    pub(super) fn set(&self, value: String, source: Source) {
        *self.bearer.write().unwrap_or_else(|e| e.into_inner()) = Some(Bearer { value, source });
    }

    /// Whether an `Authorization` header carries the token in use now.
    pub(super) fn accepts(&self, header: Option<&str>) -> bool {
        self.with(|b| super::authorized(header, &b.value)).unwrap_or(false)
    }

    fn source(&self) -> Option<&'static str> {
        self.with(|b| b.source.name())
    }

    /// With a space key MCP is Flow's: it cannot be turned off.
    fn locked(&self) -> bool {
        self.with(|b| matches!(b.source, Source::Space)).unwrap_or(false)
    }

    fn reveal(&self) -> Result<String, AdminError> {
        self.with(|b| match b.source {
            Source::Space => Err(AdminError::Locked),
            _ => Ok(b.value.clone()),
        })
        .unwrap_or(Err(AdminError::NotRunning))
    }

    /// A new token, saved before it is used: the old one stops working when this returns.
    fn regenerate(&self) -> Result<String, AdminError> {
        let _one_at_a_time = lock(&self.writing);
        let path = self
            .with(|b| match &b.source {
                Source::File(path) => Ok(path.clone()),
                _ => Err(AdminError::Locked),
            })
            .unwrap_or(Err(AdminError::NotRunning))?;
        let value = super::new_token().map_err(AdminError::Io)?;
        crate::headless::users::write_private(&path, value.as_bytes()).map_err(AdminError::Io)?;
        self.set(value.clone(), Source::File(path));
        Ok(value)
    }
}

/// Whether `/mcp` answers, from the lock and `headless.json` `"mcp"`.
pub(super) fn enabled(locked: bool, setting: Option<bool>) -> bool {
    locked || setting.unwrap_or(true)
}

/// Read at each `/mcp` request, so turning it off applies at once.
pub(super) fn on(app: &AppHandle) -> bool {
    enabled(TOKENS.locked(), config::load(app).mcp)
}

/// What the settings page shows. Never the token. Reads folders: call it off the async workers.
pub(in crate::headless) fn status(app: &AppHandle) -> Result<Value, AdminError> {
    let source = TOKENS.source().ok_or(AdminError::NotRunning)?;
    let locked = TOKENS.locked();
    let cfg = config::load(app);
    let running = tasks::running_by_sandbox(app);
    let sandboxes: Vec<Value> = sandbox::list_existing(app)
        .unwrap_or_else(|e| {
            eprintln!("Flowcode headless: cannot list the sandboxes: {e}");
            Vec::new()
        })
        .iter()
        .filter_map(|s| {
            let id = s["id"].as_str()?;
            Some(json!({ "id": id, "createdAt": s["created"], "running": running.get(id).copied().unwrap_or(0) }))
        })
        .collect();
    Ok(json!({
        "enabled": enabled(locked, cfg.mcp),
        "locked": locked,
        "tokenSource": source,
        "permissions": if cfg.auto_permissions() { "auto" } else { "ask" },
        "sandboxes": sandboxes,
    }))
}

/// A `PATCH` body; `None` when a value is not one of those accepted.
#[derive(Debug, PartialEq)]
pub(in crate::headless) struct Patch {
    enabled: Option<bool>,
    permissions: Option<&'static str>,
}

pub(in crate::headless) fn parse_patch(body: &Value) -> Option<Patch> {
    let enabled = match body.get("enabled") {
        Some(value) => Some(value.as_bool()?),
        None => None,
    };
    let permissions = match body.get("permissions") {
        Some(value) => Some(match value.as_str()? {
            "auto" => "auto",
            "ask" => "ask",
            _ => return None,
        }),
        None => None,
    };
    Some(Patch { enabled, permissions })
}

pub(in crate::headless) fn apply(app: &AppHandle, patch: &Patch) -> Result<(), AdminError> {
    if patch.enabled.is_some() && TOKENS.locked() {
        return Err(AdminError::Locked);
    }
    let mut changes = Vec::new();
    if let Some(on) = patch.enabled {
        changes.push(("mcp", json!(on)));
    }
    if let Some(permissions) = patch.permissions {
        changes.push(("permissions", json!(permissions)));
    }
    if changes.is_empty() {
        return Ok(());
    }
    config::set(app, &changes).map_err(AdminError::Io)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(in crate::headless) enum TokenAction {
    Reveal,
    Regenerate,
}

pub(in crate::headless) fn parse_action(body: &Value) -> Option<TokenAction> {
    match body.get("action")?.as_str()? {
        "reveal" => Some(TokenAction::Reveal),
        "regenerate" => Some(TokenAction::Regenerate),
        _ => None,
    }
}

/// The token, shown or replaced. It is never logged.
pub(in crate::headless) fn token(action: TokenAction) -> Result<String, AdminError> {
    match action {
        TokenAction::Reveal => TOKENS.reveal(),
        TokenAction::Regenerate => TOKENS.regenerate(),
    }
}

/// What the `destroy_sandbox` tool does, for the settings page.
pub(in crate::headless) async fn destroy(app: &AppHandle, id: &str) -> Result<(), AdminError> {
    match tools::destroy_sandbox(app, id).await {
        Ok(_) => Ok(()),
        Err(tools::DestroyError::Unknown(_)) => Err(AdminError::Unknown),
        Err(tools::DestroyError::Failed(message)) => Err(AdminError::Io(message)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fc-mcp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("headless-mcp.token")
    }

    #[test]
    fn a_new_token_replaces_the_old_one_at_once() {
        let (tokens, path) = (Tokens::new(), file("swap"));
        assert_eq!(tokens.reveal(), Err(AdminError::NotRunning));
        assert!(!tokens.accepts(Some("Bearer ")));
        tokens.set("old-token".into(), Source::File(path.clone()));
        assert!(tokens.accepts(Some("Bearer old-token")));
        let new = tokens.regenerate().unwrap();
        assert_eq!(new.len(), 64);
        assert!(!tokens.accepts(Some("Bearer old-token")));
        assert!(tokens.accepts(Some(&format!("Bearer {new}"))));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), new);
        assert_eq!(tokens.reveal(), Ok(new));
    }

    #[test]
    fn concurrent_replacements_leave_file_and_memory_equal() {
        let (tokens, path) = (Tokens::new(), file("race"));
        tokens.set("old-token".into(), Source::File(path.clone()));
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| tokens.regenerate().unwrap());
            }
        });
        assert_eq!(tokens.reveal(), Ok(std::fs::read_to_string(&path).unwrap()));
    }

    #[test]
    fn fixed_tokens_cannot_be_replaced_and_the_space_key_is_never_shown() {
        let tokens = Tokens::new();
        tokens.set("from-env".into(), Source::Env);
        assert!(!tokens.locked());
        assert_eq!(tokens.reveal(), Ok("from-env".into()));
        assert_eq!(tokens.regenerate(), Err(AdminError::Locked));
        tokens.set("space-key".into(), Source::Space);
        assert!(tokens.locked());
        assert_eq!(tokens.reveal(), Err(AdminError::Locked));
        assert_eq!(tokens.regenerate(), Err(AdminError::Locked));
    }

    #[test]
    fn off_only_when_said_and_not_locked() {
        assert!(enabled(false, None));
        assert!(enabled(false, Some(true)));
        assert!(!enabled(false, Some(false)));
        assert!(enabled(true, Some(false)));
    }

    #[test]
    fn requests_are_parsed_strictly() {
        assert_eq!(parse_patch(&json!({})), Some(Patch { enabled: None, permissions: None }));
        assert_eq!(parse_patch(&json!({ "enabled": false, "permissions": "ask" })), Some(Patch { enabled: Some(false), permissions: Some("ask") }));
        for bad in [json!({ "enabled": "no" }), json!({ "enabled": null }), json!({ "permissions": "Ask" }), json!({ "permissions": true })] {
            assert_eq!(parse_patch(&bad), None, "{bad}");
        }
        assert_eq!(parse_action(&json!({ "action": "reveal" })), Some(TokenAction::Reveal));
        assert_eq!(parse_action(&json!({ "action": "regenerate" })), Some(TokenAction::Regenerate));
        assert_eq!(parse_action(&json!({ "action": "delete" })), None);
        assert_eq!(parse_action(&json!({})), None);
    }
}
