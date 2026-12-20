//! Pay-per-use spend for Claude Code and Codex CLI, for when they run on an
//! API key instead of a subscription: there's no usage limit to show then,
//! only what the work cost. Neither CLI keeps a running total anywhere, but
//! both log every model call's token counts in their session transcripts -
//! Claude Code under `~/.claude/projects/**/*.jsonl` (each assistant
//! message's `usage`), Codex under `~/.codex/sessions/**/rollout-*.jsonl`
//! (`token_count` events with the session's running total). Summed here and
//! priced with the vendors' public list prices, so it's an estimate: a
//! negotiated rate, a partner platform's own pricing (Bedrock, Vertex) or a
//! session run on another machine isn't reflected. Mistral Vibe records its
//! own cost per session instead - see vibe.rs; so does OpenCode, in its sqlite database
//! (opencode_db.rs).
//!
//! Transcripts only ever grow and can reach hundreds of megabytes, so each
//! file is read incrementally: what was already parsed stays cached (by
//! path) along with how far it got, and only new lines are read on the next
//! poll.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use crate::util::{json_u64 as num, lock, now_ms};

const DAY_MS: u64 = 86_400_000;

#[derive(Serialize, Default, Clone, Copy)]
pub struct SpendPeriod {
    /// USD.
    pub cost: f64,
    pub tokens: u64,
    pub sessions: u32,
}

#[derive(Serialize)]
pub struct CliSpend {
    today: SpendPeriod,
    week: SpendPeriod,
    month: SpendPeriod,
    /// Models used in the last 30 days that have no known price - their
    /// tokens are counted, their cost isn't.
    #[serde(rename = "unpricedModels")]
    unpriced_models: Vec<String>,
}

/// One model call: when, what it cost (`None`: unknown model), its tokens,
/// and the session it belongs to.
#[derive(Clone)]
struct Call {
    at: u64,
    cost: Option<f64>,
    tokens: u64,
    model: String,
    session: String,
    /// Claude Code: a hash of the message's `id:requestId`, 0 when it has no
    /// id. A resumed session can copy earlier messages into its new
    /// transcript, so the same call may be logged in several files - this is
    /// what counts it once across all of them.
    key: u64,
}

/// A hash of a message's `id:requestId`, never 0 (see `Call::key`).
pub(crate) fn call_key(id: &str, request: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut hasher);
    request.hash(&mut hasher);
    hasher.finish().max(1)
}

/// List prices, USD per million tokens. `cache_write` is the 5-minute
/// write; the 1-hour write is 2x input (Anthropic's rule).
#[derive(Clone, Copy)]
struct Price {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
}

const fn anthropic(input: f64, output: f64, cache_read: f64) -> Price {
    Price { input, output, cache_read, cache_write: input * 1.25 }
}

/// Anthropic first-party prices by model id prefix - longest prefix wins,
/// so a dated id (`claude-sonnet-4-5-20250929`) finds its family.
const CLAUDE_PRICES: &[(&str, Price)] = &[
    ("claude-fable-5-1", anthropic(10.0, 50.0, 0.25)),
    ("claude-mythos-5-1", anthropic(10.0, 50.0, 0.25)),
    ("claude-fable-5", anthropic(10.0, 50.0, 1.0)),
    ("claude-mythos-5", anthropic(10.0, 50.0, 1.0)),
    ("claude-opus-5-5", anthropic(4.0, 20.0, 0.20)),
    ("claude-opus-5", anthropic(5.0, 25.0, 0.50)),
    ("claude-opus-4-8", anthropic(5.0, 25.0, 0.50)),
    ("claude-opus-4-7", anthropic(5.0, 25.0, 0.50)),
    ("claude-opus-4-6", anthropic(5.0, 25.0, 0.50)),
    ("claude-opus-4-5", anthropic(5.0, 25.0, 0.50)),
    ("claude-opus-4-1", anthropic(15.0, 75.0, 1.50)),
    ("claude-opus-4", anthropic(15.0, 75.0, 1.50)),
    ("claude-sonnet-5-5", anthropic(2.0, 10.0, 0.20)),
    ("claude-sonnet-5", anthropic(2.0, 10.0, 0.20)),
    ("claude-sonnet-4", anthropic(3.0, 15.0, 0.30)),
    ("claude-haiku-4-5", anthropic(1.0, 5.0, 0.10)),
    ("claude-3-5-haiku", anthropic(0.8, 4.0, 0.08)),
];

const fn openai(input: f64, cache_read: f64, output: f64) -> Price {
    Price { input, output, cache_read, cache_write: input }
}

/// OpenAI standard-tier prices by model id (developers.openai.com pricing).
/// Codex variants (`gpt-5.1-codex-max`, `gpt-5.2-codex`...) not listed on
/// their own are priced as their base model - see `codex_price`.
const OPENAI_PRICES: &[(&str, Price)] = &[
    ("gpt-6-astra", openai(10.0, 1.0, 50.0)),
    ("gpt-6.1-sol", openai(2.0, 0.10, 10.0)),
    ("gpt-6-sol", openai(2.0, 0.20, 10.0)),
    ("gpt-6-luna", openai(0.10, 0.01, 0.50)),
    ("gpt-5.6-sol", openai(4.0, 0.40, 20.0)),
    ("gpt-5.6-terra", openai(2.0, 0.20, 12.0)),
    ("gpt-5.6-luna", openai(0.20, 0.02, 1.20)),
    ("gpt-5.5", openai(5.0, 0.50, 30.0)),
    ("gpt-5.4-mini", openai(0.75, 0.075, 4.50)),
    ("gpt-5.4-nano", openai(0.20, 0.02, 1.25)),
    ("gpt-5.4", openai(2.50, 0.25, 15.0)),
    ("gpt-5.3-codex", openai(1.75, 0.175, 14.0)),
    ("gpt-5.2", openai(1.75, 0.175, 14.0)),
    ("gpt-5.1", openai(1.25, 0.125, 10.0)),
    ("gpt-5-mini", openai(0.25, 0.025, 2.0)),
    ("gpt-5-nano", openai(0.05, 0.005, 0.40)),
    ("gpt-5", openai(1.25, 0.125, 10.0)),
    ("o4-mini", openai(1.10, 0.275, 4.40)),
    ("o3", openai(2.0, 0.50, 8.0)),
];

fn by_prefix(table: &[(&str, Price)], model: &str) -> Option<Price> {
    table
        .iter()
        .filter(|(prefix, _)| model.starts_with(prefix))
        .max_by_key(|(prefix, _)| prefix.len())
        .map(|(_, price)| *price)
}

fn claude_price(model: &str) -> Option<Price> {
    by_prefix(CLAUDE_PRICES, &model.to_lowercase())
}

/// A Codex model's price: listed as is (`gpt-5.3-codex`), else as its base
/// model - a `-codex-mini` as that generation's mini, any other `-codex...`
/// as the model it's tuned from (`gpt-5.1-codex-max` -> `gpt-5.1`).
fn codex_price(model: &str) -> Option<Price> {
    let model = model.to_lowercase();
    let exact = |id: &str| OPENAI_PRICES.iter().find(|(listed, _)| *listed == id).map(|(_, price)| *price);
    if let Some(price) = exact(&model) {
        return Some(price);
    }
    if let Some(base) = model.split("-codex").next().filter(|b| *b != model) {
        if model.contains("-codex-mini") {
            return exact(&format!("{base}-mini")).or_else(|| exact("gpt-5-mini"));
        }
        return by_prefix(OPENAI_PRICES, base);
    }
    by_prefix(OPENAI_PRICES, &model)
}

/// USD list price of one Claude call (`None`: unknown model); the cache write
/// is split by TTL like in `parse_claude_line`. Used by agent_insight.rs.
pub(crate) fn claude_cost(
    model: &str,
    input: u64,
    output: u64,
    cache_read: u64,
    write_5m: u64,
    write_1h: u64,
) -> Option<f64> {
    claude_price(model).map(|p| {
        (input as f64 * p.input
            + output as f64 * p.output
            + cache_read as f64 * p.cache_read
            + write_5m as f64 * p.cache_write
            + write_1h as f64 * p.input * 2.0)
            / 1_000_000.0
    })
}

/// USD list price of Codex usage (`None`: unknown model); `input` is the
/// uncached part, `cached` is billed at the cache-read rate.
pub(crate) fn codex_cost(model: &str, input: u64, cached: u64, output: u64) -> Option<f64> {
    codex_price(model)
        .map(|p| (input as f64 * p.input + cached as f64 * p.cache_read + output as f64 * p.output) / 1_000_000.0)
}

/// Milliseconds since the epoch of an RFC 3339 timestamp
/// (`2026-10-06T21:05:03.123Z`, or with a `+02:00` offset).
fn parse_timestamp(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    let num = |from: usize, len: usize| -> Option<i64> { s.get(from..from + len)?.parse().ok() };
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let (year, month, day) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
    let (hour, minute, second) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
    let mut rest = &s[19..];
    let mut millis = 0i64;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
        millis = format!("{digits:0<3}")[..3].parse().ok()?;
        rest = &frac[digits.len()..];
    }
    let offset_min = match rest.as_bytes().first() {
        None | Some(b'Z') | Some(b'z') => 0,
        Some(sign @ (b'+' | b'-')) => {
            let h: i64 = rest.get(1..3)?.parse().ok()?;
            let m: i64 = rest.get(4..6).or_else(|| rest.get(3..5))?.parse().ok()?;
            (h * 60 + m) * if *sign == b'-' { -1 } else { 1 }
        }
        _ => return None,
    };
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_min * 60;
    u64::try_from(secs * 1000 + millis).ok()
}

/// What's been read of one transcript so far.
#[derive(Default)]
struct FileScan {
    /// Bytes parsed - always just after a complete line.
    offset: u64,
    calls: Vec<Call>,
    /// Claude Code: messages already counted (see `call_key`) - a message's
    /// usage can be logged on several lines, one per content block.
    seen: HashSet<u64>,
    /// Codex: the session's running totals at the last `token_count`
    /// (input, cached input, output), its model and id.
    totals: [u64; 3],
    model: Option<String>,
    session: Option<String>,
}

type ParseLine = fn(&mut FileScan, &serde_json::Value);
/// A cheap check on a raw line before it's parsed as JSON: most lines are
/// conversation content with no token counts in them.
type LineFilter = fn(&str) -> bool;

fn claude_filter(line: &str) -> bool {
    line.contains("\"usage\"")
}

/// `token_count` lines, plus the two that set the session's id and model.
fn codex_filter(line: &str) -> bool {
    line.contains("token_count") || line.contains("\"turn_context\"") || line.contains("\"session_meta\"")
}

/// One scan per transcript, each behind its own lock: the global one is only
/// held to find the entry, never across file IO, while two callers wanting the
/// same file take turns instead of both reading it from the start.
static CACHE: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<FileScan>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// New bytes are read this many at a time - a transcript can add hundreds of
/// megabytes between two polls (a first read), which must not sit in memory
/// whole.
const READ_CHUNK: u64 = 4 * 1024 * 1024;

/// Brings `scan` up to date with `path`, reading only what was appended since
/// the last time. A file that shrank (rewritten) is read again from the start.
fn refresh(scan: &mut FileScan, path: &Path, wanted: LineFilter, parse: ParseLine, now: u64) {
    let Ok(mut file) = std::fs::File::open(path) else { return };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len < scan.offset {
        *scan = FileScan::default();
    }
    let before = scan.calls.len();
    let mut buf = Vec::new();
    let mut want = READ_CHUNK;
    while len > scan.offset {
        if file.seek(SeekFrom::Start(scan.offset)).is_err() {
            break;
        }
        buf.clear();
        if (&mut file).take(want).read_to_end(&mut buf).is_err() {
            break;
        }
        // Up to the last complete line - a line still being written is read
        // next time, whole.
        let Some(complete) = buf.iter().rposition(|&b| b == b'\n').map(|i| i + 1) else {
            if buf.len() as u64 >= want {
                // One line longer than the chunk: read more of it.
                want *= 2;
                continue;
            }
            break;
        };
        for line in buf[..complete].split(|&b| b == b'\n') {
            let Ok(text) = std::str::from_utf8(line) else { continue };
            if !wanted(text) {
                continue;
            }
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
                parse(scan, &value);
            }
        }
        scan.offset += complete as u64;
        if (buf.len() as u64) < want {
            break;
        }
    }
    if scan.calls.len() > before {
        // Older than the longest period can't add to any: not kept.
        scan.calls.retain(|c| now.saturating_sub(c.at) < 31 * DAY_MS);
        // Their dedupe keys go with them, or `seen` would only ever grow.
        let kept: HashSet<u64> = scan.calls.iter().map(|c| c.key).collect();
        scan.seen.retain(|k| kept.contains(k));
    }
}

/// Runs `f` over the calls logged in `path` (currently `len` bytes), once it
/// is up to date - a file already read to `len` isn't even opened. Callers of
/// one file wait for each other, so the calls aren't cloned for `f`.
fn with_calls<R>(path: &Path, len: u64, wanted: LineFilter, parse: ParseLine, f: impl FnOnce(&[Call]) -> R) -> R {
    with_calls_at(path, len, wanted, parse, now_ms(), f)
}

fn with_calls_at<R>(path: &Path, len: u64, wanted: LineFilter, parse: ParseLine, now: u64, f: impl FnOnce(&[Call]) -> R) -> R {
    let entry = lock(&CACHE).entry(path.to_path_buf()).or_default().clone();
    let mut scan = lock(&entry);
    if scan.offset != len {
        refresh(&mut scan, path, wanted, parse, now);
    }
    f(&scan.calls)
}

/// Drops the cached transcripts under `root` that weren't in the latest scan
/// of it (deleted, or no longer recent) - the cache would otherwise only grow.
fn forget_unseen(root: &Path, scanned: &[(PathBuf, u64)]) {
    let scanned: HashSet<&PathBuf> = scanned.iter().map(|(path, _)| path).collect();
    lock(&CACHE).retain(|path, _| !path.starts_with(root) || scanned.contains(path));
}

/// One Claude Code transcript line: an assistant message's `usage`.
fn parse_claude_line(scan: &mut FileScan, line: &serde_json::Value) {
    if line.get("type").and_then(|t| t.as_str()) != Some("assistant") {
        return;
    }
    let Some(message) = line.get("message") else { return };
    let Some(usage) = message.get("usage") else { return };
    let model = message.get("model").and_then(|m| m.as_str()).unwrap_or_default();
    // Not a model call: a message Claude Code wrote itself (errors, notices).
    if model.is_empty() || model.starts_with('<') {
        return;
    }
    let id = message.get("id").and_then(|v| v.as_str()).unwrap_or_default();
    let request = line.get("requestId").and_then(|v| v.as_str()).unwrap_or_default();
    let key = if id.is_empty() { 0 } else { call_key(id, request) };
    if key != 0 && !scan.seen.insert(key) {
        return;
    }
    let Some(at) = line.get("timestamp").and_then(|t| t.as_str()).and_then(parse_timestamp) else { return };
    let input = num(usage.get("input_tokens"));
    let output = num(usage.get("output_tokens"));
    let cache_read = num(usage.get("cache_read_input_tokens"));
    let cache_write = num(usage.get("cache_creation_input_tokens"));
    // The write split by TTL, when logged: a 1-hour write costs 2x input.
    let breakdown = usage.get("cache_creation");
    let write_1h = num(breakdown.and_then(|b| b.get("ephemeral_1h_input_tokens"))).min(cache_write);
    let write_5m = cache_write - write_1h;
    let cost = claude_price(model).map(|p| {
        (input as f64 * p.input
            + output as f64 * p.output
            + cache_read as f64 * p.cache_read
            + write_5m as f64 * p.cache_write
            + write_1h as f64 * p.input * 2.0)
            / 1_000_000.0
    });
    scan.calls.push(Call {
        at,
        cost,
        tokens: input + output + cache_read + cache_write,
        model: model.to_string(),
        session: line.get("sessionId").and_then(|s| s.as_str()).unwrap_or_default().to_string(),
        key,
    });
}

/// One Codex rollout line: the session's id and model as they're set, and
/// the growth of its token totals at each `token_count` - its running
/// total, not each event's own figure, so a repeated event never counts
/// twice.
fn parse_codex_line(scan: &mut FileScan, line: &serde_json::Value) {
    let kind = line.get("type").and_then(|t| t.as_str()).unwrap_or_default();
    let payload = line.get("payload");
    let text = |v: Option<&serde_json::Value>| v.and_then(|v| v.as_str()).map(str::to_string);
    match kind {
        "session_meta" => scan.session = text(payload.and_then(|p| p.get("id"))),
        "turn_context" => {
            if let Some(model) = text(payload.and_then(|p| p.get("model"))) {
                scan.model = Some(model);
            }
        }
        "event_msg" if payload.and_then(|p| p.get("type")).and_then(|t| t.as_str()) == Some("token_count") => {
            let Some(total) = payload.and_then(|p| p.get("info")).and_then(|i| i.get("total_token_usage")) else {
                return;
            };
            let now = [
                num(total.get("input_tokens")),
                num(total.get("cached_input_tokens")),
                num(total.get("output_tokens")),
            ];
            let delta: Vec<u64> = now.iter().zip(scan.totals).map(|(n, p)| n.saturating_sub(p)).collect();
            scan.totals = now;
            let (input, cached, output) = (delta[0], delta[1].min(delta[0]), delta[2]);
            if input + output == 0 {
                return;
            }
            let Some(at) = line.get("timestamp").and_then(|t| t.as_str()).and_then(parse_timestamp) else { return };
            let model = scan.model.clone().unwrap_or_default();
            // Cached input is part of `input_tokens`, billed at its own rate.
            let cost = codex_price(&model).map(|p| {
                ((input - cached) as f64 * p.input + cached as f64 * p.cache_read + output as f64 * p.output) / 1_000_000.0
            });
            scan.calls.push(Call {
                at,
                cost,
                tokens: input + output,
                model,
                session: scan.session.clone().unwrap_or_default(),
                key: 0,
            });
        }
        _ => {}
    }
}

/// Files under `dir` (to `depth` levels) whose name passes `wanted`,
/// written within the last 31 days - older ones can't add to any period - with
/// their sizes.
fn recent_files(dir: &Path, depth: u8, wanted: fn(&str) -> bool, since: u64, out: &mut Vec<(PathBuf, u64)>) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = crate::homectx::read_dir(dir) else { return };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            recent_files(&path, depth - 1, wanted, since, out);
        } else if path.file_name().and_then(|n| n.to_str()).is_some_and(wanted)
            && crate::fs::system_time_to_millis(meta.modified()).is_some_and(|m| m >= since)
        {
            out.push((path, meta.len()));
        }
    }
}

/// The running sums over calls, fed one at a time so no list of every call
/// is built.
struct Totals {
    now: u64,
    today_start: u64,
    periods: [SpendPeriod; 3],
    sessions: [HashSet<String>; 3],
    unpriced: Vec<String>,
    /// Calls already counted, by `Call::key`.
    seen: HashSet<u64>,
}

impl Totals {
    fn new(now: u64, today_start: u64) -> Self {
        Totals {
            now,
            today_start,
            periods: [SpendPeriod::default(); 3],
            sessions: Default::default(),
            unpriced: Vec::new(),
            seen: HashSet::new(),
        }
    }

    fn add(&mut self, call: &Call) {
        if call.key != 0 && !self.seen.insert(call.key) {
            return;
        }
        let age = self.now.saturating_sub(call.at);
        if age >= 30 * DAY_MS {
            return;
        }
        if call.cost.is_none() && !self.unpriced.contains(&call.model) {
            self.unpriced.push(call.model.clone());
        }
        let within = [call.at >= self.today_start, age < 7 * DAY_MS, true];
        for (i, inside) in within.into_iter().enumerate() {
            if inside {
                self.periods[i].cost += call.cost.unwrap_or(0.0);
                self.periods[i].tokens += call.tokens;
                if !self.sessions[i].contains(call.session.as_str()) {
                    self.sessions[i].insert(call.session.clone());
                }
            }
        }
    }

    fn finish(mut self) -> CliSpend {
        for (period, ids) in self.periods.iter_mut().zip(&self.sessions) {
            period.sessions = ids.len() as u32;
        }
        CliSpend {
            today: self.periods[0],
            week: self.periods[1],
            month: self.periods[2],
            unpriced_models: self.unpriced,
        }
    }
}

/// Spend of an agent CLI on this machine - `cli` is `"claude"`,
/// `"codex"` or `"opencode"` - today (from the frontend's local midnight, `today_start`)
/// and over the last 7 / 30 days. See the module docs for what it counts.
/// `profile` picks the account profile whose folders are read (`None`: the
/// default one). The transcript cache is keyed by full file path, so two
/// profiles - which live in different folders - never share cached totals.
#[tauri::command]
pub async fn cli_spend(
    app: tauri::AppHandle,
    cli: String,
    today_start: Option<u64>,
    profile: Option<String>,
) -> Result<CliSpend, String> {
    crate::blocking(move || {
        let dirs = crate::profiles::dirs(&app, profile.as_deref()).ok_or("Unknown profile")?;
        let now = now_ms();
        let today = today_start.filter(|t| *t <= now).unwrap_or(now - now % DAY_MS);
        let since = now.saturating_sub(31 * DAY_MS);
        if cli == "opencode" {
            // OpenCode records its own cost on every assistant message (sub-agent sessions included).
            let mut totals = Totals::new(now, today);
            for c in crate::opencode_db::cost_calls(&dirs.opencode_db, since) {
                totals.add(&Call { at: c.at, cost: c.cost, tokens: c.tokens, model: c.model, session: c.session, key: 0 });
            }
            return Ok(totals.finish());
        }
        if cli == "cline" {
            // Cline records its own cost per session (sub-agents rolled into the parent).
            let mut totals = Totals::new(now, today);
            for c in crate::cline_db::cost_calls(&dirs.cline, since) {
                totals.add(&Call { at: c.at, cost: Some(c.cost), tokens: c.tokens, model: c.model, session: c.session, key: 0 });
            }
            return Ok(totals.finish());
        }
        let mut files = Vec::new();
        let (root, filter, parse): (PathBuf, LineFilter, ParseLine) = match cli.as_str() {
            "claude" => {
                let root = dirs.claude.join("projects");
                recent_files(&root, 5, |n| n.ends_with(".jsonl"), since, &mut files);
                (root, claude_filter, parse_claude_line)
            }
            "codex" => {
                let root = dirs.codex.join("sessions");
                recent_files(&root, 5, |n| n.starts_with("rollout-") && n.ends_with(".jsonl"), since, &mut files);
                (root, codex_filter, parse_codex_line)
            }
            _ => return Err(format!("unknown CLI: {cli}")),
        };
        let mut totals = Totals::new(now, today);
        for (file, len) in &files {
            with_calls(file, *len, filter, parse, |calls| calls.iter().for_each(|c| totals.add(c)));
        }
        forget_unseen(&root, &files);
        Ok(totals.finish())
    })
    .await
}

/// Activity of the last week, for the phone's home-screen widgets.
#[derive(Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActivityStats {
    /// Sessions with at least one call per day, oldest first; the last entry is today.
    pub days: Vec<u32>,
    /// Consecutive days with a session, ending today or (if today has none) yesterday.
    pub streak: u32,
    /// Estimated minutes of agent activity today.
    pub today_minutes: u32,
}

/// Calls further apart than this belong to different bursts of work.
const BURST_GAP_MS: u64 = 5 * 60_000;

/// Pure part of `activity_stats`: `calls` are (timestamp, "cli:session") pairs.
/// Day `k` of `days` starts at `today_start - (6 - k) * DAY_MS`.
fn compute_activity(calls: Vec<(u64, String)>, today_start: u64) -> ActivityStats {
    // Days back from today (0 = today) -> sessions; 31 days are available at most.
    let mut per_day: HashMap<u64, HashSet<&str>> = HashMap::new();
    let mut today_at: Vec<u64> = Vec::new();
    for (at, key) in &calls {
        let back = if *at >= today_start { 0 } else { (today_start - *at).div_ceil(DAY_MS) };
        per_day.entry(back).or_default().insert(key.as_str());
        if back == 0 {
            today_at.push(*at);
        }
    }
    let count = |back: u64| per_day.get(&back).map_or(0, |s| s.len() as u32);
    let days = (0..7u64).map(|k| count(6 - k)).collect();
    // A morning with no session yet must not zero the streak.
    let mut back = if count(0) > 0 { 0 } else { 1 };
    let mut streak = 0;
    while count(back) > 0 {
        streak += 1;
        back += 1;
    }
    today_at.sort_unstable();
    let mut ms = 0;
    let mut prev: Option<u64> = None;
    for at in today_at {
        match prev {
            Some(p) if at - p <= BURST_GAP_MS => ms += at - p,
            // A call that opens a burst is worth a minute of its own.
            _ => ms += 60_000,
        }
        prev = Some(at);
    }
    ActivityStats { days, streak, today_minutes: (ms / 60_000) as u32 }
}

/// Activity stats of the default profile's Claude, Codex and OpenCode
/// transcripts (Vibe is skipped: its logs carry no per-call timestamps). Shares
/// the incremental transcript cache with `cli_spend`.
pub async fn activity_stats(app: tauri::AppHandle, today_start: Option<u64>) -> Result<ActivityStats, String> {
    crate::blocking(move || {
        let dirs = crate::profiles::dirs(&app, None).ok_or("Unknown profile")?;
        let now = now_ms();
        let today = today_start.filter(|t| *t <= now).unwrap_or(now - now % DAY_MS);
        let since = now.saturating_sub(31 * DAY_MS);
        let mut calls: Vec<(u64, String)> = Vec::new();
        for cli in ["claude", "codex"] {
            let mut files = Vec::new();
            let (root, filter, parse): (PathBuf, LineFilter, ParseLine) = if cli == "claude" {
                let root = dirs.claude.join("projects");
                recent_files(&root, 5, |n| n.ends_with(".jsonl"), since, &mut files);
                (root, claude_filter, parse_claude_line)
            } else {
                let root = dirs.codex.join("sessions");
                recent_files(&root, 5, |n| n.starts_with("rollout-") && n.ends_with(".jsonl"), since, &mut files);
                (root, codex_filter, parse_codex_line)
            };
            for (file, len) in &files {
                with_calls(file, *len, filter, parse, |cs| {
                    calls.extend(cs.iter().map(|c| (c.at, format!("{cli}:{}", c.session))))
                });
            }
            forget_unseen(&root, &files);
        }
        for c in crate::opencode_db::cost_calls(&dirs.opencode_db, since) {
            calls.push((c.at, format!("opencode:{}", c.session)));
        }
        for c in crate::cline_db::cost_calls(&dirs.cline, since) {
            calls.push((c.at, format!("cline:{}", c.session)));
        }
        Ok(compute_activity(calls, today))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: u64 = 10 * DAY_MS;

    fn at(back: u64, min: u64, s: &str) -> (u64, String) {
        (T0 - back * DAY_MS + min * 60_000, s.to_string())
    }

    #[test]
    fn activity_buckets_days_by_distinct_session() {
        let r = compute_activity(vec![at(0, 1, "a"), at(0, 2, "a"), at(0, 3, "b"), at(1, 5, "a"), at(6, 0, "c"), at(7, 0, "d")], T0);
        assert_eq!(r.days, vec![1, 0, 0, 0, 0, 1, 2]);
    }

    #[test]
    fn activity_streak_may_end_yesterday() {
        let r = compute_activity(vec![at(1, 5, "a"), at(2, 5, "a"), at(3, 5, "a"), at(5, 5, "a")], T0);
        assert_eq!(r.streak, 3);
        let r = compute_activity(vec![at(0, 5, "a"), at(1, 5, "a")], T0);
        assert_eq!(r.streak, 2);
        assert_eq!(compute_activity(vec![at(2, 5, "a")], T0).streak, 0);
    }

    #[test]
    fn activity_minutes_sum_bursts() {
        // 0, 3 and 5 min: one burst of 5 min + 1; then 30 min: new burst, +1.
        let r = compute_activity(vec![at(0, 30, "a"), at(0, 0, "a"), at(0, 3, "b"), at(0, 5, "a")], T0);
        assert_eq!(r.today_minutes, 7);
    }

    #[test]
    fn parses_timestamps() {
        assert_eq!(parse_timestamp("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_timestamp("1970-01-02T00:00:01.5Z"), Some(DAY_MS + 1500));
        assert_eq!(parse_timestamp("2026-10-06T21:05:03.123Z"), Some(1_791_320_703_123));
        assert_eq!(parse_timestamp("2026-10-06T23:05:03.123+02:00"), Some(1_791_320_703_123));
        assert_eq!(parse_timestamp("not a date"), None);
    }

    #[test]
    fn prices_models_by_family() {
        assert_eq!(claude_price("claude-sonnet-4-5-20250929").map(|p| p.input), Some(3.0));
        assert_eq!(claude_price("claude-opus-4-1-20250805").map(|p| p.input), Some(15.0));
        assert_eq!(claude_price("claude-opus-5-5").map(|p| p.cache_read), Some(0.20));
        assert!(claude_price("claude-unknown-9").is_none());
        assert_eq!(codex_price("gpt-5.3-codex").map(|p| p.output), Some(14.0));
        assert_eq!(codex_price("gpt-5.1-codex-max").map(|p| p.input), Some(1.25));
        assert_eq!(codex_price("gpt-5.1-codex-mini").map(|p| p.input), Some(0.25));
        assert_eq!(codex_price("gpt-5.2-codex").map(|p| p.input), Some(1.75));
        assert_eq!(codex_price("gpt-5.5").map(|p| p.input), Some(5.0));
        assert!(codex_price("some-other-model").is_none());
    }

    fn calls_in(path: &Path, wanted: LineFilter, parse: ParseLine) -> Vec<Call> {
        let len = std::fs::metadata(path).map_or(0, |m| m.len());
        // Keep the fixture clock fixed so retention does not age these calls out.
        let now = parse_timestamp("2026-10-06T12:00:00Z").unwrap();
        with_calls_at(path, len, wanted, parse, now, |calls| calls.to_vec())
    }

    fn summarize(calls: &[Call], now: u64, today_start: u64) -> CliSpend {
        let mut totals = Totals::new(now, today_start);
        calls.iter().for_each(|c| totals.add(c));
        totals.finish()
    }

    fn write(lines: &[&str]) -> PathBuf {
        let path = std::env::temp_dir().join(format!("spend-test-{}.jsonl", uuid::Uuid::new_v4()));
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        path
    }

    #[test]
    fn scan_retention_uses_the_supplied_clock() {
        let path = write(&[r#"{"type":"assistant","timestamp":"2026-10-06T10:00:00Z","message":{"id":"m1","model":"claude-sonnet-4-6","usage":{"input_tokens":100}}}"#]);
        let len = std::fs::metadata(&path).unwrap().len();
        let now = parse_timestamp("2026-10-06T10:00:00Z").unwrap();
        assert_eq!(with_calls_at(&path, len, claude_filter, parse_claude_line, now, |calls| calls.len()), 1);
        // Force a fresh scan of the same transcript at the retention boundary.
        lock(&CACHE).remove(&path);
        assert_eq!(with_calls_at(&path, len, claude_filter, parse_claude_line, now + 31 * DAY_MS, |calls| calls.len()), 0);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn sums_claude_usage_once_per_message() {
        let line = |id: &str| {
            format!(
                r#"{{"type":"assistant","sessionId":"s1","requestId":"r-{id}","timestamp":"2026-10-06T10:00:00Z","message":{{"id":"{id}","model":"claude-sonnet-4-6","usage":{{"input_tokens":1000000,"output_tokens":100000,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#
            )
        };
        let (a, b) = (line("m1"), line("m2"));
        // m1 logged twice (two content blocks), plus a synthetic message.
        let synthetic = r#"{"type":"assistant","timestamp":"2026-10-06T10:00:00Z","message":{"id":"x","model":"<synthetic>","usage":{"input_tokens":5}}}"#;
        let path = write(&[&a, &a, &b, synthetic, r#"{"type":"user","message":{"content":"hi"}}"#]);
        let calls = calls_in(&path, claude_filter, parse_claude_line);
        assert_eq!(calls.len(), 2);
        assert!((calls[0].cost.unwrap() - (3.0 + 1.5)).abs() < 1e-9);
        // Appended later: only the new line is read.
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, (line("m3") + "\n").as_bytes()))
            .unwrap();
        assert_eq!(calls_in(&path, claude_filter, parse_claude_line).len(), 3);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn counts_codex_token_growth() {
        let count = |input: u64, cached: u64, output: u64| {
            format!(
                r#"{{"timestamp":"2026-10-06T10:00:00Z","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input},"cached_input_tokens":{cached},"output_tokens":{output},"reasoning_output_tokens":0,"total_tokens":0}}}}}}}}"#
            )
        };
        let path = write(&[
            r#"{"timestamp":"2026-10-06T09:59:00Z","type":"session_meta","payload":{"id":"t1","cwd":"/x"}}"#,
            r#"{"timestamp":"2026-10-06T09:59:00Z","type":"turn_context","payload":{"model":"gpt-5.5","cwd":"/x"}}"#,
            &count(1_000_000, 0, 0),
            // Repeated with nothing new (a rate-limit update): no new call.
            &count(1_000_000, 0, 0),
            &count(2_000_000, 1_000_000, 100_000),
        ]);
        let calls = calls_in(&path, codex_filter, parse_codex_line);
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].session, "t1");
        // 1M input at $5; then 1M cached at $0.50 + 100K output at $30/M.
        assert!((calls[0].cost.unwrap() - 5.0).abs() < 1e-9);
        assert!((calls[1].cost.unwrap() - (0.5 + 3.0)).abs() < 1e-9);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn sums_periods_and_sessions() {
        let now = 100 * DAY_MS + 12 * 3_600_000;
        let call = |at: u64, cost: Option<f64>, session: &str| Call {
            at,
            cost,
            tokens: 10,
            model: if cost.is_some() { "m".into() } else { "unknown".into() },
            session: session.into(),
            key: 0,
        };
        let calls = vec![
            call(now - 1000, Some(1.0), "a"),
            call(now - 2000, Some(1.0), "a"),
            call(now - 3 * DAY_MS, Some(2.0), "b"),
            call(now - 20 * DAY_MS, None, "c"),
            call(now - 40 * DAY_MS, Some(9.0), "d"),
        ];
        let spend = summarize(&calls, now, now - now % DAY_MS);
        assert!((spend.today.cost - 2.0).abs() < 1e-9);
        assert_eq!(spend.today.sessions, 1);
        assert!((spend.week.cost - 4.0).abs() < 1e-9);
        assert_eq!(spend.month.sessions, 3);
        assert_eq!(spend.month.tokens, 40);
        assert_eq!(spend.unpriced_models, vec!["unknown".to_string()]);
    }
}
