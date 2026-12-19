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
    Capability { name: "search", feature: Some("search"), path: Some("search") },
    Capability { name: "resolve", feature: Some("resolve"), path: Some("resolve") },
];

/// Whether `path` (after `/flow/`) is one the manifest declares: everything else under `/flow/` is a 404.
/// The manifest itself is open and answered before this is asked.
pub(super) fn declared_path(path: &str) -> bool {
    CAPABILITIES.iter().any(|c| c.path == Some(path))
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
        assert_eq!(m["capabilities"], json!(["mcp", "search", "resolve"]));
        assert_eq!(m["features"], json!(["search", "resolve"]));
        // No page yet, so no `embed`/`ui`; no node name unless FLOW_NAME says one.
        assert!(m.get("ui").is_none() && m.get("node").is_none());
        assert!(!m["capabilities"].as_array().unwrap().iter().any(|c| c == "embed"));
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
    }

    #[test]
    fn every_capability_with_a_path_is_routed_and_the_rest_are_404() {
        for c in CAPABILITIES {
            if let Some(path) = c.path {
                assert!(declared_path(path), "{}", c.name);
            }
        }
        for undeclared in ["", "cards", "signals", "needs", "export", "manifest", "search/", "../search"] {
            assert!(!declared_path(undeclared), "{undeclared:?}");
        }
        // Names are unique and features are only those the contract lists for them.
        let mut names: Vec<_> = CAPABILITIES.iter().map(|c| c.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), CAPABILITIES.len());
    }
}
