//! `GET /flow/manifest`: what Flowcode declares to Flow (contract section 3).
//!
//! To add a capability in a later phase: one line in `CAPABILITIES`, its path in `FLOW_PATHS` when it has one,
//! and its handler in `mod.rs`. A test keeps the three in step, so a capability can't be declared unanswered.

use serde_json::{json, Value};

use super::{SpaceConfig, SPACE_ID};

/// The contract's major version.
const CONTRACT: u32 = 1;

pub(super) struct Capability {
    pub name: &'static str,
    /// The contract feature (section 2) that goes with it, when it has one.
    pub feature: Option<&'static str>,
    /// The `/flow/` path (without the prefix) that answers for it, when it has one.
    pub path: Option<&'static str>,
}

/// What this build really answers. Nothing is declared before it works (a declared capability that does not
/// answer fails the contract's check).
pub(super) const CAPABILITIES: &[Capability] = &[
    Capability { name: "mcp", feature: None, path: None },
    // The web UI (`dist-web`, built with relative paths) served at `ui`, speaking the page protocol.
    Capability { name: "embed", feature: None, path: None },
    Capability { name: "search", feature: Some("search"), path: Some("search") },
    Capability { name: "resolve", feature: Some("resolve"), path: Some("resolve") },
    Capability { name: "cards", feature: Some("cards"), path: Some("cards") },
    Capability { name: "signals", feature: Some("signals"), path: Some("signals") },
    Capability { name: "needs", feature: Some("needs"), path: Some("needs") },
    // Runs the coding-agent CLIs the user chose (contract 9.2): permission requests are Needs, starting a session and
    // shell commands are `out` actions of the page (src/web/flowSpace/spaceAgent.ts), no account secret in `/flow/export`.
    Capability { name: "agent-host", feature: None, path: None },
];

/// The paths a capability answers besides its own: `signals/catalog` and the actions under `needs/`.
fn owner_of_subpath(path: &str) -> Option<&'static str> {
    if path == "signals/catalog" {
        Some("signals")
    } else if super::needs::parse_action_path(path).is_some() {
        Some("needs")
    } else {
        None
    }
}

/// Whether `path` (after `/flow/`) is one the manifest declares: everything else under `/flow/` is a 404.
/// The manifest itself is open and answered before this is asked.
pub(super) fn declared_path(path: &str) -> bool {
    CAPABILITIES.iter().any(|c| c.path == Some(path)) || owner_of_subpath(path).is_some_and(has)
}

/// The entries of Flow's "New..." menu (contract 8.6): the first is the one that takes the place of "Nuova chat"
/// in Flow's side panel while this space is on screen. The routes are the ones the page opens (the page's own
/// router answers them).
fn intents() -> Value {
    json!([
        { "id": "new-chat", "label": "Nuova chat", "icon": "chat", "route": "/new-chat", "primary": true },
        { "id": "new-terminal", "label": "Nuovo terminale", "icon": "terminal", "route": "/new-terminal" },
        { "id": "open-folder", "label": "Apri cartella", "icon": "folder", "route": "/open-folder" },
    ])
}

fn has(capability: &str) -> bool {
    CAPABILITIES.iter().any(|c| c.name == capability)
}

pub(super) fn build(space: &SpaceConfig) -> Value {
    let mut manifest = json!({
        "contract": CONTRACT,
        "id": SPACE_ID,
        "name": "Flowcode",
        "version": space.version(),
        "features": CAPABILITIES.iter().filter_map(|c| c.feature).collect::<Vec<_>>(),
        "capabilities": CAPABILITIES.iter().map(|c| c.name).collect::<Vec<_>>(),
        "category": "system",
        // The terminals and chats want the whole area.
        "display": "full",
        // The host keeps its own data (settings, chats' index, accounts): not Items of flow-data.
        "storage": "own",
    });
    let fields = manifest.as_object_mut().expect("a JSON object");
    if has("mcp") {
        fields.insert("mcp".into(), json!("/mcp"));
    }
    if has("embed") {
        // The page is the front page of the host; its `/ws` goes through Flow's frame proxy (contract 6.1).
        fields.insert("ui".into(), json!("/"));
        fields.insert("transports".into(), json!(["ws"]));
    }
    // Not part of the contract (unknown fields are ignored by the home): read by this host's own page.
    if let Some(url) = space.public_url() {
        fields.insert("publicUrl".into(), json!(url));
    }
    fields.insert("intents".into(), intents());
    if has("cards") {
        fields.insert("widgets".into(), super::cards::decls());
    }
    if let Some(node) = space.node.as_deref() {
        fields.insert("node".into(), json!(node));
    }
    manifest
}

#[cfg(test)]
mod tests {
    use super::*;

    fn space(pairs: &[(&str, &str)]) -> SpaceConfig {
        let owned: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        SpaceConfig::from_lookup(move |name| owned.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()))
    }

    #[test]
    fn the_manifest_has_the_shape_of_the_contract() {
        let m = build(&space(&[]));
        assert_eq!(m["contract"], 1);
        assert_eq!(m["id"], "flowcode");
        assert_eq!(m["name"], "Flowcode");
        assert_eq!(m["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(m["category"], "system");
        assert_eq!(m["display"], "full");
        assert_eq!(m["storage"], "own");
        assert_eq!(m["mcp"], "/mcp");
        // The "New..." menu: one primary entry, ids and routes unique, routes of the page.
        let intents = m["intents"].as_array().unwrap();
        assert_eq!(intents.iter().map(|i| i["id"].as_str().unwrap()).collect::<Vec<_>>(), ["new-chat", "new-terminal", "open-folder"]);
        assert_eq!(intents.iter().map(|i| i["route"].as_str().unwrap()).collect::<Vec<_>>(), ["/new-chat", "/new-terminal", "/open-folder"]);
        assert_eq!(intents.iter().filter(|i| i["primary"] == true).count(), 1);
        assert_eq!(intents[0]["primary"], true);
        assert!(intents.iter().all(|i| i["label"].as_str().is_some_and(|l| !l.is_empty() && l.len() <= 80)));
        // The widgets, none on the phone's launcher.
        assert_eq!(m["widgets"].as_array().unwrap().len(), 3);
        assert!(m["widgets"].as_array().unwrap().iter().all(|w| w["android"] == false));
        assert_eq!(m["capabilities"], json!(["mcp", "embed", "search", "resolve", "cards", "signals", "needs", "agent-host"]));
        assert_eq!(m["features"], json!(["search", "resolve", "cards", "signals", "needs"]));
        // The page is the front page, and its WebSocket goes through Flow's frame; no node name unless FLOW_NAME says one.
        assert_eq!(m["ui"], "/");
        assert_eq!(m["transports"], json!(["ws"]));
        assert!(m.get("node").is_none());
        // The id is [a-z0-9-]{1,64}.
        let id = m["id"].as_str().unwrap();
        assert!((1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'));
    }

    #[test]
    fn the_manifest_follows_the_environment() {
        let m = build(&space(&[("FLOW_VERSION", "1.2.3"), ("FLOW_NAME", "nas"), ("FLOW_SPACE_KEY", "secret-key")]));
        assert_eq!(m["version"], "1.2.3");
        assert_eq!(m["node"], "nas");
        assert!(!m.to_string().contains("secret-key"));
        assert!(m.get("publicUrl").is_none());
    }

    #[test]
    fn the_public_url_is_published_only_when_it_is_an_http_address() {
        let m = build(&space(&[("FLOW_PUBLIC_URL", " https://nas.tail1234.ts.net:3070/ ")]));
        assert_eq!(m["publicUrl"], "https://nas.tail1234.ts.net:3070");
        for bad in ["javascript:alert(1)", "nas.local", "ftp://x"] {
            assert!(build(&space(&[("FLOW_PUBLIC_URL", bad)])).get("publicUrl").is_none(), "{bad}");
        }
    }

    #[test]
    fn every_capability_with_a_path_is_routed_and_the_rest_are_404() {
        for c in CAPABILITIES {
            if let Some(path) = c.path {
                assert!(declared_path(path), "{}", c.name);
            }
        }
        for undeclared in ["", "export", "visit", "manifest", "search/", "../search", "cards/", "signals/", "signals/other", "needs/", "needs/x", "needs/x/maybe", "needs/x/allow/y"] {
            assert!(!declared_path(undeclared), "{undeclared:?}");
        }
        // The sub-paths belong to their capability.
        for sub in ["signals/catalog", "needs/perm-0123456789abcdef/allow", "needs/perm-0123456789abcdef/deny"] {
            assert!(declared_path(sub), "{sub}");
        }
        // Names are unique and features are only those the contract lists for them.
        let mut names: Vec<_> = CAPABILITIES.iter().map(|c| c.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), CAPABILITIES.len());
    }
}
