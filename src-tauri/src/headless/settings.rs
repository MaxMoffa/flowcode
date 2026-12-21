//! The remote settings of a headless host (`set` / `settings`) are per account: each account has its own overrides
//! file, `~/.config/flowcode/remote-settings.json` under its home (a host without accounts: the process's own
//! home), laid over the defaults `publish::settings` sends. On a host with accounts the file is read and written by
//! a child that *is* the account (`remote::asuser`), never by the host in the account's home.
//!
//! The pure parts (`merge`, `apply`) are tested here; the file I/O is a thin shell around them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};

/// Where the overrides live, relative to the home.
const FILE: &str = ".config/flowcode/remote-settings.json";

/// What a settings key takes.
#[derive(Clone, Copy)]
enum Kind {
    Text,
    TextOrNull,
    Bool,
    Number,
}

/// The keys of `set` (`SettingKey` in shared/remote-types.ts). Every one is a preference of whoever uses the
/// host (look, language, notifications, what a chat does at a limit), none changes the host: all are per account.
const KEYS: &[(&str, Kind)] = &[
    ("theme", Kind::Text),
    ("palette", Kind::Text),
    ("terminalPalette", Kind::TextOrNull),
    ("contrast", Kind::Number),
    ("glassOpacity", Kind::Number),
    ("language", Kind::Text),
    ("terminalFontSize", Kind::Number),
    ("bannerEnabled", Kind::Bool),
    ("confirmLinkOpen", Kind::Bool),
    ("restoreSession", Kind::Bool),
    ("newTabPage", Kind::Bool),
    ("notify.done", Kind::Bool),
    ("notify.input", Kind::Bool),
    ("notify.exited", Kind::Bool),
    ("notify.limitReset", Kind::Bool),
    ("autoResume.enabled", Kind::Bool),
    ("autoResume.message", Kind::Text),
    ("accountRotation", Kind::Bool),
];

/// The account's overrides, by name (`""` on a host without accounts). Filled by `load`, read synchronously.
fn cache() -> &'static Mutex<HashMap<String, Value>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Checks `key` / `value` and lays it into `store` (the nested overrides object). Err is the reason, in English.
fn apply(store: &mut Value, key: &str, value: &Value) -> Result<(), &'static str> {
    let kind = KEYS.iter().find(|(k, _)| *k == key).map(|(_, kind)| *kind).ok_or("unknown setting")?;
    let fine = match kind {
        Kind::Text => value.as_str().is_some_and(|s| s.len() <= 4096),
        Kind::TextOrNull => value.is_null() || value.as_str().is_some_and(|s| s.len() <= 256),
        Kind::Bool => value.is_boolean(),
        Kind::Number => value.as_f64().is_some_and(f64::is_finite),
    };
    if !fine {
        return Err("invalid value");
    }
    if !store.is_object() {
        *store = Value::Object(Map::new());
    }
    let mut node = store;
    let mut parts = key.split('.').peekable();
    while let Some(part) = parts.next() {
        let map = node.as_object_mut().ok_or("invalid store")?;
        if parts.peek().is_none() {
            map.insert(part.to_string(), value.clone());
            break;
        }
        node = map.entry(part.to_string()).or_insert_with(|| Value::Object(Map::new()));
        if !node.is_object() {
            *node = Value::Object(Map::new());
        }
    }
    Ok(())
}

/// Only what `apply` would accept: a file somebody edited by hand may not put anything else on the wire.
fn sanitize(raw: &Value) -> Value {
    let mut clean = Value::Object(Map::new());
    for (key, _) in KEYS {
        let found = key.split('.').try_fold(raw, |node, part| node.get(part));
        if let Some(value) = found {
            let _ = apply(&mut clean, key, value);
        }
    }
    clean
}

/// `defaults` with the account's `overrides` laid over (objects merge key by key), and the resolved look / language
/// that follow from a chosen one.
fn merge(defaults: &Value, overrides: &Value) -> Value {
    fn deep(base: &mut Value, over: &Value) {
        match (base, over) {
            (Value::Object(b), Value::Object(o)) => {
                for (k, v) in o {
                    match b.get_mut(k) {
                        Some(slot) => deep(slot, v),
                        None => {
                            b.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
            (slot, v) => *slot = v.clone(),
        }
    }
    let mut out = defaults.clone();
    deep(&mut out, overrides);
    if let Some(map) = out.as_object_mut() {
        if let Some(theme @ ("dark" | "light")) = overrides.get("theme").and_then(Value::as_str) {
            map.insert("resolvedTheme".into(), json!(theme));
        }
        if let Some(lang @ ("it" | "en")) = overrides.get("language").and_then(Value::as_str) {
            map.insert("resolvedLanguage".into(), json!(lang));
        }
    }
    out
}

/// The settings a connection of `user` (`None` on a host without accounts) is shown: the published `base`, with the
/// account's own choices over it. The desktop app (not headless) never goes through here.
pub(crate) fn effective(base: &Value, user: Option<&str>) -> Value {
    if !crate::headless::active() || base.is_null() {
        return base.clone();
    }
    match lock(cache()).get(user.unwrap_or("")) {
        Some(overrides) => merge(base, overrides),
        None => base.clone(),
    }
}

/// Where the current request's account keeps its overrides.
fn file() -> Option<PathBuf> {
    Some(crate::fs::user_home()?.join(FILE))
}

fn read(path: PathBuf, run_as: Option<crate::headless::RunAs>) -> Value {
    let bytes: Option<Vec<u8>> = match run_as {
        Some(run_as) => crate::remote::asuser::call_as(&run_as, &crate::remote::asuser::Op::ReadFile { path })
            .ok()
            .and_then(|v| serde_json::from_value(v).ok()),
        None => std::fs::read(path).ok(),
    };
    bytes.and_then(|b| serde_json::from_slice::<Value>(&b).ok()).map(|v| sanitize(&v)).unwrap_or_else(|| json!({}))
}

fn write(path: PathBuf, run_as: Option<crate::headless::RunAs>, store: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(store).map_err(|e| e.to_string())?;
    match run_as {
        Some(run_as) => crate::remote::asuser::call_as(&run_as, &crate::remote::asuser::Op::WriteFile { path, bytes }).map(drop),
        None => crate::provider_auth_keys::write_private_here(&path, &bytes).map_err(|e| e.to_string()),
    }
}

/// Reads the current request's account's file into the cache, once. Call inside the connection's home scope.
pub(crate) async fn load(user: Option<&str>) {
    let key = user.unwrap_or("").to_string();
    if lock(cache()).contains_key(&key) {
        return;
    }
    let Some(path) = file() else { return };
    let run_as = crate::homectx::scoped_run_as();
    let overrides = crate::blocking(move || Ok(read(path, run_as))).await.unwrap_or_else(|_| json!({}));
    lock(cache()).entry(key).or_insert(overrides);
}

/// Applies a `set` of the current request's account and saves it; the overrides after it, or why not. Call inside
/// the connection's home scope.
pub(crate) async fn set(user: Option<&str>, key: &str, value: &Value) -> Result<(), String> {
    load(user).await;
    let name = user.unwrap_or("").to_string();
    let mut next = lock(cache()).get(&name).cloned().unwrap_or_else(|| json!({}));
    apply(&mut next, key, value).map_err(str::to_string)?;
    let path = file().ok_or_else(|| "no home folder".to_string())?;
    let run_as = crate::homectx::scoped_run_as();
    let saved = next.clone();
    crate::blocking(move || write(path, run_as, &saved)).await?;
    lock(cache()).insert(name, next);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn defaults() -> Value {
        json!({ "theme": "auto", "resolvedTheme": "dark", "language": "system", "resolvedLanguage": "en",
                "notify": { "done": true, "input": true, "exited": false, "limitReset": true },
                "autoResume": { "enabled": false, "message": "" }, "hostOnline": true })
    }

    #[test]
    fn overrides_are_laid_over_the_defaults() {
        let mut store = json!({});
        apply(&mut store, "notify.done", &json!(false)).unwrap();
        apply(&mut store, "theme", &json!("light")).unwrap();
        apply(&mut store, "language", &json!("it")).unwrap();
        let out = merge(&defaults(), &store);
        assert_eq!(out["notify"], json!({ "done": false, "input": true, "exited": false, "limitReset": true }));
        assert_eq!(out["theme"], "light");
        assert_eq!(out["resolvedTheme"], "light");
        assert_eq!(out["resolvedLanguage"], "it");
        assert_eq!(out["hostOnline"], true, "host facts stay");
        assert_eq!(merge(&defaults(), &json!({})), defaults());
    }

    #[test]
    fn only_known_keys_with_the_right_type_are_taken() {
        let mut store = json!({});
        assert!(apply(&mut store, "hostOnline", &json!(false)).is_err());
        assert!(apply(&mut store, "notify.done", &json!("yes")).is_err());
        assert!(apply(&mut store, "contrast", &json!("0.5")).is_err());
        assert!(apply(&mut store, "terminalPalette", &json!(null)).is_ok());
        assert_eq!(store, json!({ "terminalPalette": null }));
    }

    #[test]
    fn a_hand_edited_file_is_cleaned() {
        let raw = json!({ "theme": "dark", "hostOnline": false, "notify": { "done": false, "evil": 1 }, "contrast": "x" });
        assert_eq!(sanitize(&raw), json!({ "theme": "dark", "notify": { "done": false } }));
    }
}
