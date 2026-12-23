//! What the frontend keeps in localStorage and a windowless host has no frontend for: read from
//! `<app config dir>/headless.json`, every field optional.

use std::path::Path;
use std::sync::Mutex;

use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::chat_mcp::ToolsConfig;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct HeadlessConfig {
    /// The shell id of new terminals and the one chats run beside (`None`: the system's).
    pub shell: Option<String>,
    /// What agents may do through Flowcode's own tools (the "Agent tools" settings; all off by default).
    pub tools: ToolsConfig,
    /// What a chat's permission requests get when nobody is there to answer: `"auto"` (the default; the most
    /// permissive allow option) or `"ask"` (left pending for a connected client).
    pub permissions: Option<String>,
    /// Whether the HTTP server also serves the web UI (`web.rs`); on unless `false` (or `FLOWCODE_WEB=0`).
    pub web: Option<bool>,
    /// What the host is called (see `confine::pick_host_name`); `FLOWCODE_HOST_NAME` wins over it.
    pub name: Option<String>,
    /// Whether `/mcp` answers (`mcp::admin`); on unless `false`. Ignored with a space key, where it belongs to Flow.
    pub mcp: Option<bool>,
}

impl HeadlessConfig {
    /// Whether permission requests are answered by the host itself.
    pub fn auto_permissions(&self) -> bool {
        !self.permissions.as_deref().is_some_and(|p| p.trim().eq_ignore_ascii_case("ask"))
    }
}

/// Read at each use, so editing the file needs no restart. A missing file is the defaults; an unreadable one
/// too, said on stderr (the container's log) rather than failing every new tab.
pub(crate) fn load(app: &AppHandle) -> HeadlessConfig {
    let Ok(dir) = app.path().app_config_dir() else { return HeadlessConfig::default() };
    let path = dir.join("headless.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return HeadlessConfig::default(),
        Err(e) => {
            eprintln!("headless: cannot read {}: {e}", path.display());
            return HeadlessConfig::default();
        }
    };
    serde_json::from_str(&text).unwrap_or_else(|e| {
        eprintln!("headless: invalid {}: {e}", path.display());
        HeadlessConfig::default()
    })
}

/// Sets keys of `headless.json` from Settings, keeping every other one, known here or not.
pub(super) fn set(app: &AppHandle, changes: &[(&str, Value)]) -> Result<(), String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    set_in(&dir.join("headless.json"), changes)
}

/// One writer at a time, so two changes never drop one another.
static WRITE: Mutex<()> = Mutex::new(());

/// A file that is not what the host can read is left alone: rewriting it would lose what its owner meant.
fn set_in(path: &Path, changes: &[(&str, Value)]) -> Result<(), String> {
    let _one_at_a_time = crate::util::lock(&WRITE);
    let mut object = match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<serde_json::Map<String, Value>>(&text).map_err(|e| format!("{} is not a valid JSON object, fix it first: {e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    for (key, value) in changes {
        object.insert((*key).to_string(), value.clone());
    }
    let object = Value::Object(object);
    // A wrong type anywhere makes `load` fall back to the defaults, and the change would silently not apply.
    HeadlessConfig::deserialize(&object).map_err(|e| format!("{} has an invalid value, fix it first: {e}", path.display()))?;
    let text = serde_json::to_vec_pretty(&object).map_err(|e| e.to_string())?;
    super::users::write_private(path, &text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_fields_take_defaults() {
        let cfg: HeadlessConfig = serde_json::from_str(r#"{ "shell": "bash", "acpV2": true }"#).unwrap();
        assert_eq!(cfg.shell.as_deref(), Some("bash"));
        assert!(!cfg.tools.enabled);
        let cfg: HeadlessConfig = serde_json::from_str("{}").unwrap();
        assert!(cfg.shell.is_none());
        assert!(cfg.auto_permissions());
        let cfg: HeadlessConfig = serde_json::from_str(r#"{ "permissions": "ask" }"#).unwrap();
        assert!(!cfg.auto_permissions());
        assert!(cfg.web.is_none());
        let cfg: HeadlessConfig = serde_json::from_str(r#"{ "web": false }"#).unwrap();
        assert_eq!(cfg.web, Some(false));
        let cfg: HeadlessConfig = serde_json::from_str(r#"{ "name": "nas" }"#).unwrap();
        assert_eq!(cfg.name.as_deref(), Some("nas"));
        assert!(cfg.mcp.is_none());
        let cfg: HeadlessConfig = serde_json::from_str(r#"{ "mcp": false }"#).unwrap();
        assert_eq!(cfg.mcp, Some(false));
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("fc-config-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("headless.json")
    }

    fn read(path: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn setting_a_key_keeps_the_others() {
        let path = tmp("keep");
        std::fs::write(&path, r#"{ "shell": "bash", "acpV2": true, "tools": { "enabled": true } }"#).unwrap();
        set_in(&path, &[("mcp", Value::Bool(false))]).unwrap();
        assert_eq!(read(&path), serde_json::json!({ "shell": "bash", "acpV2": true, "tools": { "enabled": true }, "mcp": false }));
    }

    #[test]
    fn setting_a_key_creates_a_missing_file() {
        let path = tmp("missing");
        set_in(&path, &[("permissions", Value::from("ask"))]).unwrap();
        assert_eq!(read(&path), serde_json::json!({ "permissions": "ask" }));
    }

    #[test]
    fn a_file_that_cannot_be_read_as_config_is_left_alone() {
        for (i, bad) in ["{ nope", "[1]", "\"x\"", "", r#"{ "web": "yes" }"#].iter().enumerate() {
            let path = tmp(&format!("bad{i}"));
            std::fs::write(&path, bad).unwrap();
            assert!(set_in(&path, &[("mcp", Value::Bool(false))]).is_err(), "{bad}");
            assert_eq!(&std::fs::read_to_string(&path).unwrap(), bad);
        }
    }
}
