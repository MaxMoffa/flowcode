//! How full the context window of one agent session is, for the usage
//! popover. Both CLIs log it in the session transcript: Claude Code on every
//! assistant message's `usage`, Codex on its `token_count` events (which also
//! carry the model's window). Only the tail of the file is read - a
//! transcript can reach hundreds of megabytes and the latest figure is
//! always near the end.

use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use crate::util::{has_bytes as has, json_u64 as num, lock};

#[derive(Serialize, Debug, PartialEq, Clone)]
pub struct AgentContext {
    /// Tokens the last model call had in its context (plus what it wrote).
    pub used: u64,
    pub window: u64,
    /// Claude Code doesn't log its window, so it's inferred - see
    /// `claude_window`.
    #[serde(rename = "windowEstimated")]
    pub window_estimated: bool,
    pub model: Option<String>,
}

const CHUNK: u64 = 256 * 1024;
/// A single tool result can fill megabytes of a transcript, so the last
/// assistant message may sit well back from the end.
const MAX_SCAN: u64 = 16 * 1024 * 1024;

const CLAUDE_DEFAULT_WINDOW: u64 = 200_000;
const CLAUDE_LONG_WINDOW: u64 = 1_000_000;

/// The context a Claude Code transcript line reports: a main-thread
/// assistant message's input, cached and output tokens, and its model.
/// Sub-agent (sidechain) messages have contexts of their own and Claude
/// Code's synthetic messages (`<synthetic>`) aren't model calls.
fn parse_claude_context(line: &serde_json::Value) -> Option<(u64, String)> {
    if line.get("type").and_then(|t| t.as_str()) != Some("assistant") {
        return None;
    }
    if line.get("isSidechain").and_then(|s| s.as_bool()) == Some(true) {
        return None;
    }
    let message = line.get("message")?;
    let usage = message.get("usage")?;
    let model = message.get("model").and_then(|m| m.as_str())?;
    if model.is_empty() || model.starts_with('<') {
        return None;
    }
    let used = num(usage.get("input_tokens"))
        + num(usage.get("cache_read_input_tokens"))
        + num(usage.get("cache_creation_input_tokens"))
        + num(usage.get("output_tokens"));
    Some((used, model.to_string()))
}

/// Claude models whose context window is 200K: the Claude 3 family, Haiku 4.5
/// and the Opus/Sonnet 4 releases before 4.6 (`claude-sonnet-4-5`, dated ids
/// like `claude-sonnet-4-20250514`). Every later model has 1M.
fn short_window_model(model: &str) -> bool {
    let m = model.to_lowercase();
    if m.contains("claude-3") || m.contains("haiku-4") {
        return true;
    }
    ["opus-4", "sonnet-4"].iter().any(|family| {
        m.split(family).nth(1).is_some_and(|rest| {
            // `-6`, `-7`, `-8`: the 1M releases; `-5`, `-1`, `-0`, a date or nothing: 200K.
            let minor = rest.strip_prefix('-').unwrap_or("");
            let minor = minor.split(|c: char| !c.is_ascii_digit()).next().unwrap_or("");
            !(minor.len() == 1 && minor >= "6")
        })
    })
}

/// Claude Code never logs the window, so it's inferred from the model: 1M
/// unless it's one of the older 200K models - and even then 1M when the model
/// id or the user's configured model says so (`sonnet[1m]`), or when the
/// session has already outgrown 200K (which only a 1M window allows).
fn claude_window(model: &str, configured: Option<&str>, used: u64) -> u64 {
    let long = |m: &str| m.to_lowercase().contains("[1m]");
    if !short_window_model(model) || long(model) || configured.is_some_and(long) || used > CLAUDE_DEFAULT_WINDOW {
        CLAUDE_LONG_WINDOW
    } else {
        CLAUDE_DEFAULT_WINDOW
    }
}

/// The window an agent itself reported for a chat session (ACP `usage_update`
/// `size`, e.g. claude-agent-acp's from the SDK's `contextWindow`): exact, so
/// it wins over any estimate. Keyed by session id.
static AGENT_WINDOWS: LazyLock<Mutex<HashMap<String, u64>>> = LazyLock::new(Default::default);

/// Remembers the window of a main-session `usage_update` (child sessions'
/// usage is dropped before it gets here).
pub(crate) fn note_agent_window(session_id: &str, update: &serde_json::Value) {
    if update.get("sessionUpdate").and_then(|k| k.as_str()) != Some("usage_update") || !plain_id(session_id) {
        return;
    }
    if let Some(size) = update.get("size").and_then(|v| v.as_u64()).filter(|s| *s > 0) {
        crate::util::insert_bounded(&mut lock(&AGENT_WINDOWS), session_id.to_string(), size);
    }
}

/// `ctx` with the agent-reported window of its session, when there is one.
fn with_agent_window(session_id: &str, ctx: Option<AgentContext>) -> Option<AgentContext> {
    let window = lock(&AGENT_WINDOWS).get(session_id).copied();
    ctx.map(|c| match window {
        Some(window) => AgentContext { window, window_estimated: false, ..c },
        None => c,
    })
}

/// The estimated window of a model with no known one: Claude's by model,
/// 200K for anything else.
fn estimated_window(model: Option<&str>, used: u64) -> u64 {
    match model {
        Some(m) if m.to_lowercase().contains("claude") => claude_window(m, None, used),
        _ => CLAUDE_DEFAULT_WINDOW,
    }
}

/// A Codex rollout line's context: `(used, window)` of a `token_count`
/// event - the last call's total, not the session's running one. Events
/// without `info` (rate-limit updates) have none.
fn parse_codex_token_count(line: &serde_json::Value) -> Option<(u64, Option<u64>)> {
    let payload = line.get("payload")?;
    if payload.get("type").and_then(|t| t.as_str()) != Some("token_count") {
        return None;
    }
    let info = payload.get("info")?;
    let last = info.get("last_token_usage")?;
    let used = last
        .get("total_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or_else(|| num(last.get("input_tokens")) + num(last.get("output_tokens")));
    let window = info.get("model_context_window").and_then(|v| v.as_u64()).filter(|w| *w > 0);
    Some((used, window))
}

/// The model a Codex `turn_context` line sets.
fn parse_codex_model(line: &serde_json::Value) -> Option<String> {
    if line.get("type").and_then(|t| t.as_str()) != Some("turn_context") {
        return None;
    }
    line.get("payload")?.get("model")?.as_str().map(str::to_string)
}

fn claude_context(path: &Path, configured_model: Option<&str>) -> Option<AgentContext> {
    let (used, model) = crate::agents::scan_lines_backwards(path, CHUNK, MAX_SCAN, |line| {
        // Cheap pre-check so the (often huge) tool-result lines aren't parsed.
        if !has(line, br#""usage""#) || !has(line, br#""assistant""#) {
            return None;
        }
        parse_claude_context(&serde_json::from_slice(line).ok()?)
    })?;
    Some(AgentContext {
        used,
        window: claude_window(&model, configured_model, used),
        window_estimated: true,
        model: Some(model),
    })
}

fn codex_context(path: &Path) -> Option<AgentContext> {
    let mut count: Option<(u64, Option<u64>)> = None;
    let mut model: Option<String> = None;
    crate::agents::scan_lines_backwards(path, CHUNK, MAX_SCAN, |line| {
        if count.is_none() && has(line, br#""token_count""#) {
            count = serde_json::from_slice(line).ok().and_then(|v| parse_codex_token_count(&v));
        } else if model.is_none() && has(line, br#""turn_context""#) {
            model = serde_json::from_slice(line).ok().and_then(|v| parse_codex_model(&v));
        }
        // The model is set once per turn, so it can sit before the last count
        // - keep going until both are known.
        (count.is_some() && model.is_some()).then_some(())
    });
    let (used, window) = count?;
    Some(AgentContext { used, window: window?, window_estimated: false, model })
}

/// OpenCode keeps no transcript to read: the latest assistant message in its
/// database says what the last call had in context, and the window comes
/// from the models.dev catalog it caches there (200K when it isn't known).
fn opencode_context(db: &Path, session_id: &str) -> Option<AgentContext> {
    let read = crate::opencode_db::latest_context(db, session_id)?;
    let limit = read
        .provider
        .as_deref()
        .zip(read.model.as_deref())
        .and_then(|(provider, model)| crate::opencode_db::context_limit(db, provider, model));
    Some(AgentContext { used: read.used, window: limit.unwrap_or_else(|| estimated_window(read.model.as_deref(), read.used)), window_estimated: limit.is_none(), model: read.model })
}

/// Cline's `messages.json` has per-call token metrics but its models carry no
/// context window on disk (no catalog is cached), so the window is estimated
/// from the model.
fn cline_context(home: &Path, session_id: &str) -> Option<AgentContext> {
    let read = crate::cline_db::latest_context(home, session_id)?;
    Some(AgentContext { used: read.used, window: estimated_window(read.model.as_deref(), read.used), window_estimated: true, model: read.model })
}

pub(crate) fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// `<claude dir>/projects/<encoded cwd>/<id>.jsonl`, found by looking in every
/// project folder rather than re-deriving how Claude Code encodes the cwd.
pub(crate) fn find_claude_transcript(claude_dir: &Path, id: &str) -> Option<PathBuf> {
    let name = format!("{id}.jsonl");
    crate::homectx::read_dir(&claude_dir.join("projects"))
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.path().join(&name))
        .find(|p| p.is_file())
}

/// The user's configured Claude model (`settings.json` `model`), where a
/// `[1m]` suffix marks the 1M window.
fn claude_configured_model(claude_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(claude_dir.join("settings.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value.get("model")?.as_str().map(str::to_string)
}

/// A session's file, once found, doesn't move - and finding a Codex one walks
/// the date folders - so it's remembered, keyed by CLI, profile and id.
type PathCache = HashMap<(String, Option<String>, String), PathBuf>;
static PATHS: LazyLock<Mutex<PathCache>> = LazyLock::new(Default::default);

/// The last answer per file, with the file's length when it was read: while
/// the popover polls an idle session nothing is appended, and re-scanning
/// (up to MAX_SCAN backwards) would find the same line again.
type ResultCache = HashMap<PathBuf, (u64, Option<AgentContext>)>;
static RESULTS: LazyLock<Mutex<ResultCache>> = LazyLock::new(Default::default);

/// The message for a transcript that exists but has no usable model call yet.
fn no_usage_error(path: &Path) -> String {
    format!("no model call with usage found in {}", path.display())
}

/// How full the context window of a `cli` (`"claude"` or `"codex"`) session
/// is, read from its transcript. `Err` says why it can't be read: the CLI is
/// unknown, the id isn't a plain one, the transcript can't be found or has no
/// model call yet. `profile` picks the account profile whose folders are read.
#[tauri::command]
pub async fn agent_context(
    app: tauri::AppHandle,
    cli: String,
    session_id: String,
    profile: Option<String>,
) -> Result<Option<AgentContext>, String> {
    crate::blocking(move || read_context(&app, &cli, &session_id, profile)).await
}

/// The body of `agent_context`, synchronous so the remote-access server
/// (remote.rs) can show the same figure per tab; it does file I/O, so call
/// it from a blocking task.
pub(crate) fn read_context(
    app: &tauri::AppHandle,
    cli: &str,
    session_id: &str,
    profile: Option<String>,
) -> Result<Option<AgentContext>, String> {
    read_context_estimated(app, cli, session_id, profile).map(|ctx| with_agent_window(session_id, ctx))
}

/// `read_context` with the window as the transcript or database gives it.
fn read_context_estimated(
    app: &tauri::AppHandle,
    cli: &str,
    session_id: &str,
    profile: Option<String>,
) -> Result<Option<AgentContext>, String> {
    // The id ends up in a path.
    if !plain_id(session_id) {
        return Err("invalid session id".into());
    }
    let Some(dirs) = crate::profiles::dirs(app, profile.as_deref()) else {
        return Err(format!("unknown profile {profile:?}"));
    };
    if cli == "opencode" {
        return Ok(opencode_context(&dirs.opencode_db, session_id));
    }
    if cli == "cline" {
        return Ok(cline_context(&dirs.cline, session_id));
    }
    let key = (cli.to_string(), profile, session_id.to_string());
    let cached = lock(&PATHS).get(&key).cloned().filter(|p| p.is_file());
    let path = match cached {
        Some(p) => p,
        None => {
            let found = match cli {
                "claude" => find_claude_transcript(&dirs.claude, session_id),
                "codex" => crate::agents::find_codex_rollout(&dirs.codex.join("sessions"), session_id),
                _ => return Err(format!("unsupported cli {cli}")),
            };
            let Some(found) = found else {
                let searched = if cli == "claude" { dirs.claude.clone() } else { dirs.codex.join("sessions") };
                return Err(format!(
                    "no transcript for {cli} session {session_id} under {}",
                    searched.display()
                ));
            };
            crate::util::insert_bounded(&mut lock(&PATHS), key.clone(), found.clone());
            found
        }
    };
    let Ok(len) = std::fs::metadata(&path).map(|m| m.len()) else {
        // The file is gone: its cache entries would only linger.
        lock(&RESULTS).remove(&path);
        lock(&PATHS).remove(&key);
        return Err(no_usage_error(&path));
    };
    if let Some((at, ctx)) = lock(&RESULTS).get(&path) {
        if *at == len {
            return ctx.clone().map(Some).ok_or_else(|| no_usage_error(&path));
        }
    }
    let ctx = match cli {
        "claude" => claude_context(&path, claude_configured_model(&dirs.claude).as_deref()),
        _ => codex_context(&path),
    };
    crate::util::insert_bounded(&mut lock(&RESULTS), path.clone(), (len, ctx.clone()));
    ctx.map(Some).ok_or_else(|| no_usage_error(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> serde_json::Value {
        serde_json::from_str(text).unwrap()
    }

    #[test]
    fn claude_context_sums_input_cache_and_output() {
        let line = json(
            r#"{"type":"assistant","message":{"model":"claude-opus-4-6","usage":{"input_tokens":6,"cache_read_input_tokens":80000,"cache_creation_input_tokens":4000,"output_tokens":994}}}"#,
        );
        assert_eq!(parse_claude_context(&line), Some((85_000, "claude-opus-4-6".to_string())));
    }

    #[test]
    fn claude_context_skips_sidechain_synthetic_and_other_lines() {
        let usage = r#""usage":{"input_tokens":5,"output_tokens":1}"#;
        let side = json(&format!(r#"{{"type":"assistant","isSidechain":true,"message":{{"model":"claude-opus-4-6",{usage}}}}}"#));
        let synthetic = json(&format!(r#"{{"type":"assistant","message":{{"model":"<synthetic>",{usage}}}}}"#));
        let user = json(&format!(r#"{{"type":"user","message":{{"model":"claude-opus-4-6",{usage}}}}}"#));
        let no_usage = json(r#"{"type":"assistant","message":{"model":"claude-opus-4-6"}}"#);
        for line in [side, synthetic, user, no_usage] {
            assert_eq!(parse_claude_context(&line), None);
        }
    }

    #[test]
    fn claude_window_follows_the_model() {
        // Current models: 1M whatever the configuration says.
        for m in ["claude-opus-5-5", "claude-opus-4-6", "claude-opus-4-8", "claude-sonnet-4-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1"] {
            assert_eq!(claude_window(m, Some("opus"), 85_000), 1_000_000, "{m}");
        }
        // Older 200K models.
        for m in ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-sonnet-4-5", "claude-sonnet-4-20250514", "claude-opus-4-1", "claude-opus-4-5-20251101", "claude-3-7-sonnet-20250219"] {
            assert_eq!(claude_window(m, None, 85_000), 200_000, "{m}");
        }
        // ... unless the 1M window is configured or already in use.
        assert_eq!(claude_window("claude-sonnet-4-5", Some("sonnet[1m]"), 85_000), 1_000_000);
        assert_eq!(claude_window("claude-sonnet-4-5[1m]", None, 10), 1_000_000);
        assert_eq!(claude_window("claude-sonnet-4-5", None, 250_000), 1_000_000);
    }

    #[test]
    fn the_agent_reported_window_wins() {
        let ctx = || Some(AgentContext { used: 10, window: 200_000, window_estimated: true, model: None });
        assert_eq!(with_agent_window("ses-ctx-unknown", ctx()), ctx());
        note_agent_window("ses-ctx-a", &json(r#"{"sessionUpdate":"usage_update","used":10,"size":1000000}"#));
        note_agent_window("ses-ctx-a", &json(r#"{"sessionUpdate":"agent_message_chunk","size":5}"#));
        note_agent_window("ses-ctx-a", &json(r#"{"sessionUpdate":"usage_update","used":10,"size":0}"#));
        assert_eq!(
            with_agent_window("ses-ctx-a", ctx()),
            Some(AgentContext { used: 10, window: 1_000_000, window_estimated: false, model: None })
        );
    }

    #[test]
    fn non_claude_models_keep_the_200k_estimate() {
        assert_eq!(estimated_window(Some("anthropic/claude-opus-4-7"), 10), 1_000_000);
        assert_eq!(estimated_window(Some("qwen3-coder"), 10), 200_000);
        assert_eq!(estimated_window(None, 10), 200_000);
    }

    #[test]
    fn codex_token_count_reads_last_call_and_window() {
        let line = json(
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":900000},"last_token_usage":{"input_tokens":84000,"output_tokens":1000,"total_tokens":85000},"model_context_window":258400}}}"#,
        );
        assert_eq!(parse_codex_token_count(&line), Some((85_000, Some(258_400))));
        let no_total = json(
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":70,"output_tokens":5}}}}"#,
        );
        assert_eq!(parse_codex_token_count(&no_total), Some((75, None)));
        // A rate-limit-only event has no `info`.
        let limits = json(r#"{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{}}}"#);
        assert_eq!(parse_codex_token_count(&limits), None);
        let other = json(r#"{"type":"event_msg","payload":{"type":"agent_message"}}"#);
        assert_eq!(parse_codex_token_count(&other), None);
    }

    #[test]
    fn codex_model_comes_from_turn_context() {
        let line = json(r#"{"type":"turn_context","payload":{"model":"gpt-5.5"}}"#);
        assert_eq!(parse_codex_model(&line), Some("gpt-5.5".to_string()));
        assert_eq!(parse_codex_model(&json(r#"{"type":"session_meta","payload":{"model":"x"}}"#)), None);
    }

    #[test]
    fn reads_the_tail_of_a_codex_rollout() {
        let path = std::env::temp_dir().join(format!("context-test-{}.jsonl", uuid::Uuid::new_v4()));
        let lines = [
            r#"{"type":"turn_context","payload":{"model":"gpt-5.5"}}"#,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":10},"model_context_window":258400}}}"#,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":20},"model_context_window":258400}}}"#,
        ];
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        let ctx = codex_context(&path).unwrap();
        std::fs::remove_file(&path).ok();
        assert_eq!(
            ctx,
            AgentContext { used: 20, window: 258_400, window_estimated: false, model: Some("gpt-5.5".to_string()) }
        );
    }

    #[test]
    fn only_plain_ids_reach_a_path() {
        assert!(plain_id("0199a1b2-c3d4_e5"));
        assert!(!plain_id(""));
        assert!(!plain_id("../x"));
        assert!(!plain_id("a/b"));
    }
}
