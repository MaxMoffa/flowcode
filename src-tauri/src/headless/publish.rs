//! What the React frontend publishes to remote clients and a windowless host has no frontend for: the
//! mirrored settings (defaults), the account profiles, the agent-message policy. Quick actions and usage
//! stay empty (they come from plugins and the usage popup, which exist only in a window).

use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::remote::RemoteState;

/// How often the profiles are read again: the login state lives in the agents' files.
const PROFILES_EVERY: Duration = Duration::from_secs(60);

pub fn start(app: &AppHandle) {
    crate::remote::remote_publish_settings(app.state::<RemoteState>(), settings());
    // The frontend's `pushAgentMessagesConfig`, from the tools settings.
    let tools = super::config::load(app).tools;
    if let Err(e) = crate::agent_messages::configure(app, tools.enabled && tools.messages, "ask") {
        eprintln!("headless: agent messages policy: {e}");
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            republish_profiles(&app).await;
            tokio::time::sleep(PROFILES_EVERY).await;
        }
    });
}

/// Reads the host's profiles and publishes them (a host without accounts; with accounts each connection feeds its own).
pub(crate) async fn republish_profiles(app: &AppHandle) {
    match profiles(app).await {
        Ok((list, default)) => crate::remote::remote_publish_profiles(app.state::<RemoteState>(), list, Some(default)),
        Err(e) => eprintln!("headless: profiles not published: {e}"),
    }
}

/// `MirroredSettings` (shared/remote-types.ts) with the app's defaults. The colours are left out: the
/// phone falls back to its own theme.
fn settings() -> Value {
    json!({
        "theme": "auto",
        "resolvedTheme": "dark",
        "palette": "flowcode",
        "terminalPalette": null,
        "contrast": 0.5,
        "glassOpacity": 0.6,
        "language": "system",
        "resolvedLanguage": "en",
        "languages": [{ "id": "it", "name": "Italiano" }, { "id": "en", "name": "English" }],
        "colors": {},
        "terminalColors": {},
        "palettes": [],
        "terminalFontSize": 14,
        "bannerEnabled": false,
        "confirmLinkOpen": true,
        "linkPreviews": "never",
        "chatWebImages": false,
        "chatMcpIcons": false,
        "hostOnline": true,
        "restoreSession": false,
        "newTabPage": false,
        "notify": { "done": true, "input": true, "exited": false, "limitReset": true },
        "autoResume": { "enabled": false, "message": "" },
        "accountRotation": false,
    })
}

/// What `remote_publish_profiles` takes, for the account whose home is `home`: its own profiles and sign-ins, not
/// the host's (a host with accounts sends each connection its own, see `remote::Conn::feed_profiles`).
pub(crate) async fn profiles_for(app: &AppHandle, home: std::path::PathBuf) -> Option<Value> {
    let (list, default) = crate::homectx::scope(Some(home), profiles(app)).await.ok()?;
    Some(json!({ "profiles": list, "defaultLoggedIn": default }))
}

/// The profile list and the default profile's login state, shaped as the frontend's bridge sends them.
async fn profiles(app: &AppHandle) -> Result<(Value, Value), String> {
    let state = crate::profiles::profiles_list(app.clone()).await?;
    let list: Vec<Value> = state
        .profiles
        .iter()
        .map(|p| json!({ "id": p.id, "name": p.name, "color": p.color, "loggedIn": to_json(&p.logged_in), "accounts": present(to_json(&p.accounts)), "entries": entries_json(&p.entries) }))
        .collect();
    let default = match &state.default_logged_in {
        Some(login) => {
            let mut login = to_json(login);
            if let (Some(obj), Some(accounts)) = (login.as_object_mut(), state.default_accounts.as_ref()) {
                obj.insert("accounts".into(), present(to_json(accounts)));
            }
            if let Some(obj) = login.as_object_mut() {
                obj.insert("entries".into(), entries_json(&state.default_entries));
            }
            login
        }
        None => Value::Null,
    };
    Ok((Value::Array(list), default))
}

/// A profile's ordered accounts as the phone reads them (`ProfileEntryWire`: camelCase `loggedIn`).
fn entries_json(entries: &[crate::profiles::EntryInfo]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|e| json!({ "cli": e.cli, "account": e.account, "ref": e.ref_id, "rotate": e.rotate, "loggedIn": e.logged_in, "ident": to_json(&e.ident) }))
            .collect(),
    )
}

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// An object without its null members (an agent nobody is signed in to has no identity).
fn present(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(map.into_iter().filter(|(_, v)| !v.is_null()).collect()),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn null_accounts_are_dropped() {
        assert_eq!(present(json!({ "claude": { "kind": "account" }, "codex": null })), json!({ "claude": { "kind": "account" } }));
    }

    #[test]
    fn settings_carry_what_the_phone_requires() {
        let s = settings();
        for key in ["theme", "palette", "languages", "colors", "terminalFontSize", "notify", "autoResume", "linkPreviews"] {
            assert!(s.get(key).is_some(), "{key}");
        }
    }
}
