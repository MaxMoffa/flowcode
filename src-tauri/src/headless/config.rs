//! What the frontend keeps in localStorage and a windowless host has no frontend for: read from
//! `<app config dir>/headless.json`, every field optional.

use serde::Deserialize;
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
    }
}
