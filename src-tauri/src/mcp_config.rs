//! Connectors: the MCP servers each agent already has in its own config files.
//!
//! Flowcode owns no rules here. Every read and write is on a file the agent
//! itself reads (`~/.claude.json`, `<project>/.mcp.json`, Codex `config.toml`,
//! `opencode.json`, Cline's `cline_mcp_settings.json`), and every action is the
//! same as a terminal command (`claude mcp add -s user ...`) or a file edit.
//! Files are edited in place (key order and TOML comments kept), a
//! `<file>.flowcode-bak` copy of the file as it was before this edit is written
//! (it holds the state before the last Flowcode edit, older ones are replaced),
//! and secrets (env values, headers) are never returned to the UI.
//!
//! TODO(wsl): agents running in WSL are handled through `wsl_distro` (the
//! distro's own `~` over `\\wsl.localhost\...`); the frontend does not pass it
//! yet because the chat's shell choice is not exposed to the settings page.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use toml_edit::{value, Array, DocumentMut, Item, Table};

use crate::agent_insight::{claude_global_json, read_json, sanitize_url};

const AGENTS: [&str; 4] = ["claude", "codex", "opencode", "cline"];

// ---------------------------------------------------------------------------
// Types shared with the frontend
// ---------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnEntry {
    pub id: String,
    pub name: String,
    /// `claude` | `codex` | `opencode` | `cline`.
    pub agent: String,
    /// `user` | `project` | `local` (Claude's per-project-per-user).
    pub scope: String,
    /// Profile id; `None` for the default profile and for project files.
    pub profile: Option<String>,
    pub wsl_distro: Option<String>,
    /// Project folder for `project` / `local` entries.
    pub project: Option<String>,
    pub file: String,
    /// `remote` (url) or `local` (command).
    pub kind: String,
    /// Url without query/credentials, or the command line. Never env or headers.
    pub target: String,
    /// True when env values or headers exist (their values are never sent).
    pub secrets: bool,
    /// True when the url or an arg was altered to hide credentials, so copying
    /// the entry elsewhere would lose data.
    pub args_masked: bool,
    /// Switched on in the file itself (`enabled`/`disabled`); always true for Claude.
    pub enabled: bool,
    /// Claude only: projects where it is switched off.
    pub disabled_in: Vec<String>,
    /// Claude only: the agent recorded that this server answered 401.
    pub needs_login: bool,
    /// The command and its arguments, structured (a local server): for matching running processes, never sent to a view.
    #[serde(skip)]
    pub argv: Vec<String>,
    /// The server sets its own PATH, so its command can't be looked up in ours.
    #[serde(skip)]
    pub own_path: bool,
    /// Why a local server can't start on this PC; filled in by `connectors_overview` only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<ConnProblem>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnProblem {
    /// `wsl` (runs through WSL, which has no distro here) or `missing` (the program isn't on this PC).
    pub kind: String,
    /// The program that can't run.
    pub program: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub path: String,
    pub name: String,
    pub claude_known: bool,
    /// Codex `[projects."<path>"] trust_level`, when present.
    pub codex_trust: Option<String>,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub projects: Vec<ProjectInfo>,
    pub entries: Vec<ConnEntry>,
}

/// One server in one agent's file, as the UI addresses it.
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnRef {
    pub agent: String,
    pub scope: String,
    pub profile: Option<String>,
    pub wsl_distro: Option<String>,
    pub project: Option<String>,
    pub name: String,
}

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ServerDef {
    /// `remote` or `local`.
    pub kind: String,
    pub url: Option<String>,
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
}

// ---------------------------------------------------------------------------
// Where the files are
// ---------------------------------------------------------------------------

struct Home {
    profile: Option<String>,
    wsl: Option<String>,
    claude_json: PathBuf,
    claude_dir: PathBuf,
    codex_toml: PathBuf,
    opencode_dir: PathBuf,
    cline_settings: PathBuf,
}

fn homes(app: &AppHandle, wsl: Option<&str>) -> Result<Vec<Home>, String> {
    if let Some(d) = wsl.filter(|d| !d.is_empty()) {
        let h = crate::util::wsl_home(d).ok_or("WSL distro not running")?;
        let r = |p: &str| crate::util::wsl_unc(d, &format!("{h}/{p}"));
        return Ok(vec![Home {
            profile: None,
            wsl: Some(d.to_string()),
            claude_json: r(".claude.json"),
            claude_dir: r(".claude"),
            codex_toml: r(".codex/config.toml"),
            opencode_dir: r(".config/opencode"),
            cline_settings: r(".cline/data/settings/cline_mcp_settings.json"),
        }]);
    }
    Ok(crate::profiles::all_dirs(app)
        .into_iter()
        .map(|(profile, d)| Home {
            claude_json: claude_global_json(&d.claude, profile.as_deref()),
            claude_dir: d.claude,
            codex_toml: d.codex.join("config.toml"),
            opencode_dir: d.opencode_config,
            cline_settings: d.cline.join("data").join("settings").join("cline_mcp_settings.json"),
            profile,
            wsl: None,
        })
        .collect())
}

fn home_of(app: &AppHandle, r: &ConnRef) -> Result<Home, String> {
    homes(app, r.wsl_distro.as_deref())?
        .into_iter()
        .find(|h| h.profile == r.profile)
        .ok_or_else(|| format!("unknown profile {:?}", r.profile))
}

fn project_fs(home: &Home, p: &str) -> PathBuf {
    match &home.wsl {
        Some(d) if p.starts_with('/') => crate::util::wsl_unc(d, p),
        _ => PathBuf::from(p),
    }
}

fn norm(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.trim_end_matches('/').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

fn base_name(p: &str) -> String {
    p.replace('\\', "/").trim_end_matches('/').rsplit('/').next().unwrap_or(p).to_string()
}

/// The file an entry lives in, for `scope` of `agent`.
fn location(home: &Home, agent: &str, scope: &str, project: Option<&str>) -> Result<PathBuf, String> {
    let proj = || project.filter(|p| !p.is_empty()).map(|p| project_fs(home, p)).ok_or_else(|| "project required".to_string());
    match (agent, scope) {
        ("claude", "user" | "local") => Ok(home.claude_json.clone()),
        ("claude", "project") => Ok(proj()?.join(".mcp.json")),
        ("codex", "user") => Ok(home.codex_toml.clone()),
        ("codex", "project") => Ok(proj()?.join(".codex").join("config.toml")),
        ("opencode", "user") => Ok(opencode_file(&home.opencode_dir)),
        ("opencode", "project") => Ok(opencode_file(&proj()?)),
        ("cline", "user") => Ok(home.cline_settings.clone()),
        _ => Err(format!("{agent} has no {scope} scope")),
    }
}

/// `opencode.json`, or an existing `opencode.jsonc` when that is all there is.
fn opencode_file(dir: &Path) -> PathBuf {
    let json = dir.join("opencode.json");
    let jsonc = dir.join("opencode.jsonc");
    if !json.exists() && jsonc.exists() {
        jsonc
    } else {
        json
    }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

struct Parsed {
    name: String,
    kind: &'static str,
    target: String,
    secrets: bool,
    masked: bool,
    enabled: bool,
    headers: bool,
    /// The command and its arguments as the file holds them (never joined, never masked); empty for a remote server.
    argv: Vec<String>,
    /// Its env has a PATH.
    own_path: bool,
}

fn is_path_key(k: &str) -> bool {
    k.eq_ignore_ascii_case("PATH")
}

fn non_empty_obj(v: Option<&Value>) -> bool {
    v.and_then(|v| v.as_object()).is_some_and(|m| !m.is_empty())
}

const MASK: &str = "\u{2022}\u{2022}\u{2022}";
const SECRET_WORDS: [&str; 6] = ["key", "token", "secret", "password", "auth", "bearer"];

fn is_secret_flag(f: &str) -> bool {
    let f = f.to_lowercase();
    SECRET_WORDS.iter().any(|w| f.contains(w))
}

/// `a` with credentials hidden; `prev` is the arg before it (`--token <value>`).
fn mask_arg(a: &str, prev: Option<&str>) -> String {
    if a.starts_with('-') {
        if let Some((flag, _)) = a.split_once('=') {
            if is_secret_flag(flag) {
                return format!("{flag}={MASK}");
            }
        }
    } else if prev.is_some_and(|p| p.starts_with('-') && !p.contains('=') && is_secret_flag(p)) {
        return MASK.to_string();
    }
    if a.starts_with("sk-") || a.starts_with("ghp_") || a.starts_with("Bearer ") {
        return MASK.to_string();
    }
    if a.contains("://") {
        sanitize_url(a)
    } else {
        a.to_string()
    }
}

/// The command line of `parts` with credentials hidden, and whether anything was hidden.
fn mask_args(parts: &[String]) -> (String, bool) {
    let (mut masked, mut prev) = (false, None::<&str>);
    let v: Vec<String> = parts
        .iter()
        .map(|a| {
            let m = mask_arg(a, prev);
            masked |= m != *a;
            prev = Some(a);
            m
        })
        .collect();
    (v.join(" "), masked)
}

fn masked_url(u: &str) -> (String, bool) {
    let s = sanitize_url(u);
    let masked = s != u.trim();
    (s, masked)
}

/// The servers of a JSON `mcpServers` / `mcp` object of `agent`.
fn parse_json_servers(agent: &str, servers: Option<&Value>) -> Vec<Parsed> {
    let Some(map) = servers.and_then(|s| s.as_object()) else { return Vec::new() };
    let mut out = Vec::new();
    for (name, def) in map {
        if !def.is_object() {
            continue;
        }
        let url = def.get("url").and_then(|u| u.as_str()).filter(|u| !u.is_empty());
        let mut parts: Vec<String> = Vec::new();
        match def.get("command") {
            Some(Value::String(s)) => parts.push(s.clone()),
            Some(Value::Array(a)) => parts.extend(a.iter().filter_map(|x| x.as_str()).map(str::to_string)),
            _ => {}
        }
        if let Some(a) = def.get("args").and_then(|a| a.as_array()) {
            parts.extend(a.iter().filter_map(|x| x.as_str()).map(str::to_string));
        }
        let headers = non_empty_obj(def.get("headers"));
        let env = non_empty_obj(def.get("env")) || non_empty_obj(def.get("environment"));
        let enabled = match agent {
            "opencode" => def.get("enabled").and_then(|e| e.as_bool()) != Some(false),
            "cline" => def.get("disabled").and_then(|e| e.as_bool()) != Some(true),
            _ => true,
        };
        let (kind, (target, masked)) = match url {
            Some(u) => ("remote", masked_url(u)),
            None => ("local", mask_args(&parts)),
        };
        let argv = if url.is_some() { Vec::new() } else { parts.clone() };
        let own_path = ["env", "environment"].iter().filter_map(|k| def.get(k)?.as_object()).any(|m| m.keys().any(|k| is_path_key(k)));
        out.push(Parsed { name: name.clone(), kind, target, secrets: headers || env, masked, enabled, headers, argv, own_path });
    }
    out
}

#[cfg(test)]
fn parse_codex(text: &str) -> Vec<Parsed> {
    text.parse::<DocumentMut>().map(|d| parse_codex_doc(&d)).unwrap_or_default()
}

/// The `[mcp_servers.*]` tables of a Codex `config.toml`.
fn parse_codex_doc(doc: &DocumentMut) -> Vec<Parsed> {
    let Some(table) = doc.as_table().get("mcp_servers").and_then(|i| i.as_table_like()) else { return Vec::new() };
    let mut out = Vec::new();
    for (name, item) in table.iter() {
        let Some(def) = item.as_table_like() else { continue };
        let url = def.get("url").and_then(|u| u.as_str()).filter(|u| !u.is_empty());
        let mut parts: Vec<String> = Vec::new();
        if let Some(c) = def.get("command").and_then(|c| c.as_str()) {
            parts.push(c.to_string());
        }
        if let Some(a) = def.get("args").and_then(|a| a.as_array()) {
            parts.extend(a.iter().filter_map(|x| x.as_str()).map(str::to_string));
        }
        let tbl = |k: &str| def.get(k).and_then(|i| i.as_table_like()).is_some_and(|t| !t.is_empty());
        let headers = tbl("http_headers") || tbl("env_http_headers");
        let secrets = headers || tbl("env");
        let (kind, (target, masked)) = match url {
            Some(u) => ("remote", masked_url(u)),
            None => ("local", mask_args(&parts)),
        };
        out.push(Parsed {
            name: name.to_string(),
            kind,
            target,
            secrets,
            masked,
            enabled: def.get("enabled").and_then(|e| e.as_bool()) != Some(false),
            headers,
            argv: if url.is_some() { Vec::new() } else { parts },
            own_path: def.get("env").and_then(|i| i.as_table_like()).is_some_and(|t| t.iter().any(|(k, _)| is_path_key(k))),
        });
    }
    out
}

fn read_text(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok()
}

fn strip_bom(s: &str) -> &str {
    s.strip_prefix('\u{feff}').unwrap_or(s)
}

/// OpenCode accepts comments and trailing commas in `opencode.json` too; `strip_jsonc` leaves plain JSON as it is.
fn read_jsonc(p: &Path) -> Option<Value> {
    let raw = read_text(p)?;
    serde_json::from_str(&crate::opencode_db::strip_jsonc(strip_bom(&raw))).ok()
}

fn disabled_names(v: Option<&Value>) -> Vec<String> {
    v.and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str()).map(str::to_string).collect()).unwrap_or_default()
}

struct Ctx<'a> {
    home: &'a Home,
    needs_login: HashSet<String>,
}

#[allow(clippy::too_many_arguments)]
fn push_entries(out: &mut Vec<ConnEntry>, cx: &Ctx, agent: &str, scope: &str, project: Option<&str>, file: &Path, parsed: Vec<Parsed>, disabled: &dyn Fn(&str) -> Vec<String>) {
    for p in parsed {
        let profile = if scope == "project" { None } else { cx.home.profile.clone() };
        let needs_login = agent == "claude" && p.kind == "remote" && !p.headers && cx.needs_login.contains(&p.name);
        out.push(ConnEntry {
            id: format!("{agent}:{scope}:{}:{}:{}", profile.as_deref().unwrap_or(""), project.unwrap_or(""), p.name),
            disabled_in: disabled(&p.name),
            name: p.name,
            agent: agent.into(),
            scope: scope.into(),
            profile,
            wsl_distro: cx.home.wsl.clone(),
            project: project.map(str::to_string),
            file: file.to_string_lossy().into_owned(),
            kind: p.kind.into(),
            target: p.target,
            secrets: p.secrets,
            args_masked: p.masked,
            enabled: p.enabled,
            needs_login,
            argv: p.argv,
            own_path: p.own_path,
            problem: None,
        });
    }
}

/// Servers Claude recorded as answering 401 and not signed in since.
fn claude_needs_login(home: &Home) -> HashSet<String> {
    let cache = read_json(&home.claude_dir.join("mcp-needs-auth-cache.json"));
    let signed: HashSet<String> = read_json(&home.claude_dir.join(".credentials.json"))
        .and_then(|c| c.get("mcpOAuth").and_then(|m| m.as_object()).map(|m| m.keys().map(|k| k.split('|').next().unwrap_or("").to_string()).collect()))
        .unwrap_or_default();
    cache.and_then(|c| c.as_object().map(|m| m.keys().filter(|k| !signed.contains(*k)).cloned().collect())).unwrap_or_default()
}

/// Entries that live in the profile's own files (global + Claude local).
/// Returns them with the project keys the files know about.
fn read_home(home: &Home, out: &mut Vec<ConnEntry>, claude_projects: &mut Vec<String>, codex_projects: &mut Vec<(String, Option<String>)>) {
    let cx = Ctx { home, needs_login: claude_needs_login(home) };
    let cj = read_json(&home.claude_json);
    let projects = cj.as_ref().and_then(|j| j.get("projects")).and_then(|p| p.as_object());
    let mut off_by_name: HashMap<String, Vec<String>> = HashMap::new();
    for (k, p) in projects.into_iter().flatten() {
        for n in disabled_names(p.get("disabledMcpServers")) {
            off_by_name.entry(n).or_default().push(k.clone());
        }
    }
    let disabled_in = |name: &str| -> Vec<String> { off_by_name.get(name).cloned().unwrap_or_default() };
    push_entries(out, &cx, "claude", "user", None, &home.claude_json, parse_json_servers("claude", cj.as_ref().and_then(|j| j.get("mcpServers"))), &disabled_in);
    if let Some(m) = projects {
        for (key, p) in m {
            claude_projects.push(key.clone());
            let parsed = parse_json_servers("claude", p.get("mcpServers"));
            let k = key.clone();
            let off: HashSet<String> = disabled_names(p.get("disabledMcpServers")).into_iter().collect();
            push_entries(out, &cx, "claude", "local", Some(key), &home.claude_json, parsed, &move |name| {
                if off.contains(name) {
                    vec![k.clone()]
                } else {
                    Vec::new()
                }
            });
        }
    }
    let none = |_: &str| Vec::new();
    if let Some(text) = read_text(&home.codex_toml) {
        if let Ok(doc) = text.parse::<DocumentMut>() {
            push_entries(out, &cx, "codex", "user", None, &home.codex_toml, parse_codex_doc(&doc), &none);
            if let Some(t) = doc.as_table().get("projects").and_then(|i| i.as_table_like()) {
                for (k, item) in t.iter() {
                    let trust = item.as_table_like().and_then(|x| x.get("trust_level")).and_then(|v| v.as_str()).map(str::to_string);
                    codex_projects.push((k.to_string(), trust));
                }
            }
        }
    }
    let of = opencode_file(&home.opencode_dir);
    let oc = read_jsonc(&of);
    push_entries(out, &cx, "opencode", "user", None, &of, parse_json_servers("opencode", oc.as_ref().and_then(|c| c.get("mcp"))), &none);
    let cl = read_json(&home.cline_settings);
    push_entries(out, &cx, "cline", "user", None, &home.cline_settings, parse_json_servers("cline", cl.as_ref().and_then(|c| c.get("mcpServers"))), &none);
}

/// Project-level files of one folder: Claude `.mcp.json`, Codex
/// `.codex/config.toml`, OpenCode `opencode.json`.
fn read_project(cx: &Ctx, project: &str, out: &mut Vec<ConnEntry>) {
    let dir = project_fs(cx.home, project);
    if !dir.is_dir() {
        return;
    }
    let mcp = dir.join(".mcp.json");
    let local_settings = read_json(&dir.join(".claude").join("settings.local.json"));
    let off: HashSet<String> = disabled_names(local_settings.as_ref().and_then(|s| s.get("disabledMcpjsonServers"))).into_iter().collect();
    let proj = project.to_string();
    push_entries(out, cx, "claude", "project", Some(project), &mcp, parse_json_servers("claude", read_json(&mcp).as_ref().and_then(|j| j.get("mcpServers"))), &|n| {
        if off.contains(n) {
            vec![proj.clone()]
        } else {
            Vec::new()
        }
    });
    let none = |_: &str| Vec::new();
    let ctoml = dir.join(".codex").join("config.toml");
    if let Some(doc) = read_text(&ctoml).and_then(|t| t.parse::<DocumentMut>().ok()) {
        push_entries(out, cx, "codex", "project", Some(project), &ctoml, parse_codex_doc(&doc), &none);
    }
    let of = opencode_file(&dir);
    let oc = read_jsonc(&of);
    push_entries(out, cx, "opencode", "project", Some(project), &of, parse_json_servers("opencode", oc.as_ref().and_then(|c| c.get("mcp"))), &none);
}

pub fn overview(app: &AppHandle, extra_projects: &[String], wsl: Option<&str>) -> Result<Overview, String> {
    let homes = homes(app, wsl)?;
    let mut entries = Vec::new();
    let mut claude_projects = Vec::new();
    let mut codex_projects = Vec::new();
    for h in &homes {
        read_home(h, &mut entries, &mut claude_projects, &mut codex_projects);
    }
    let mut seen: HashMap<String, ProjectInfo> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut add = |p: &str, claude: bool, trust: Option<String>| {
        if p.is_empty() {
            return;
        }
        let k = norm(p);
        let e = seen.entry(k.clone()).or_insert_with(|| {
            order.push(k.clone());
            ProjectInfo { path: p.to_string(), name: base_name(p), claude_known: false, codex_trust: None }
        });
        e.claude_known |= claude;
        if trust.is_some() {
            e.codex_trust = trust;
        }
    };
    for p in extra_projects {
        add(p, false, None);
    }
    for p in &claude_projects {
        add(p, true, None);
    }
    for (p, t) in codex_projects {
        add(&p, false, t);
    }
    let mut projects: Vec<ProjectInfo> = order.iter().filter_map(|k| seen.remove(k)).collect();
    projects.sort_by_key(|p| p.name.to_lowercase());
    if let Some(h) = homes.first() {
        let cx = Ctx { home: h, needs_login: claude_needs_login(h) };
        for p in &projects {
            // Local entries come from the profiles' files, project files once.
            read_project(&cx, &p.path, &mut entries);
        }
    }
    Ok(Overview { projects, entries })
}

// ---------------------------------------------------------------------------
// Servers that can't start on this PC
// ---------------------------------------------------------------------------

/// The lower-case name of a program, without its folder and a Windows `.exe`.
fn program_stem(program: &str) -> String {
    let name = base_name(program).to_lowercase();
    name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
}

/// Why the command line `argv` can't start, from its program alone: nothing is run. `found` looks a bare name up in
/// PATH or a full path on disk. Anything that can't be judged from here (a relative path, a variable) is no problem.
fn problem_of(argv: &[String], own_path: bool, wsl_ok: bool, found: &mut dyn FnMut(&str) -> bool) -> Option<ConnProblem> {
    let program = argv.first()?.trim();
    let problem = |kind: &str, program: &str| Some(ConnProblem { kind: kind.into(), program: program.into() });
    // `cmd /c wsl ...` is the same thing one step later.
    let behind_cmd = (program_stem(program) == "cmd" && argv.get(1).is_some_and(|a| a.eq_ignore_ascii_case("/c"))).then(|| argv.get(2)).flatten();
    if cfg!(windows) && !wsl_ok && std::iter::once(program).chain(behind_cmd.map(|s| s.trim())).any(|p| program_stem(p) == "wsl") {
        return problem("wsl", "wsl");
    }
    if program.is_empty() || program.starts_with('~') || program.contains(['$', '%', '{']) {
        return None;
    }
    let has_folder = program.contains('/') || (cfg!(windows) && program.contains('\\'));
    let judged = if has_folder { Path::new(program).is_absolute() } else { !own_path && !program.contains(char::is_whitespace) };
    if !judged || found(program) {
        return None;
    }
    problem("missing", &if has_folder { base_name(program) } else { program.to_string() })
}

/// Whether `program` (a bare name or a full path) is a file here. Agents inherit this process's PATH, so what isn't
/// found here isn't found by them either. `symlink_metadata`: a Store app alias can't be followed but does launch.
fn program_exists(program: &str) -> bool {
    let exts: Vec<String> = if cfg!(windows) {
        let list = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        std::iter::once(String::new()).chain(list.split(';').filter(|e| !e.is_empty()).map(str::to_string)).collect()
    } else {
        vec![String::new()]
    };
    let any = |base: &Path| exts.iter().any(|ext| std::fs::symlink_metadata(format!("{}{ext}", base.display())).is_ok_and(|m| !m.is_dir()));
    if Path::new(program).is_absolute() {
        return any(Path::new(program));
    }
    // No PATH at all: nothing can be said, so nothing is reported.
    std::env::var_os("PATH").is_none_or(|paths| std::env::split_paths(&paths).any(|dir| any(&dir.join(program))))
}

/// Fills in `problem` for the local servers of this PC (those inside a WSL distro use that distro's programs).
fn mark_problems(entries: &mut [ConnEntry]) {
    let wsl_ok = crate::util::wsl_present();
    let mut seen: HashMap<String, bool> = HashMap::new();
    let mut found = |program: &str| *seen.entry(program.to_string()).or_insert_with(|| program_exists(program));
    for e in entries.iter_mut().filter(|e| e.kind == "local" && e.wsl_distro.is_none()) {
        e.problem = problem_of(&e.argv, e.own_path, wsl_ok, &mut found);
    }
}

// ---------------------------------------------------------------------------
// The processes the servers start
// ---------------------------------------------------------------------------

/// The command lines (command, then args) of the local servers in `servers` (a
/// `mcpServers` object); remote ones start no process. Unmasked - these are
/// only compared with running processes' command lines, never shown or sent.
fn server_argvs(servers: Option<&Value>) -> Vec<Vec<String>> {
    let Some(map) = servers.and_then(|s| s.as_object()) else { return Vec::new() };
    let mut out = Vec::new();
    for def in map.values() {
        if def.get("url").and_then(|u| u.as_str()).is_some_and(|u| !u.is_empty()) {
            continue;
        }
        let mut parts: Vec<String> = Vec::new();
        match def.get("command") {
            Some(Value::String(s)) if !s.is_empty() => parts.push(s.clone()),
            Some(Value::Array(a)) => parts.extend(a.iter().filter_map(|x| x.as_str()).map(str::to_string)),
            _ => {}
        }
        if parts.is_empty() {
            continue;
        }
        if let Some(a) = def.get("args").and_then(|a| a.as_array()) {
            parts.extend(a.iter().filter_map(|x| x.as_str()).map(str::to_string));
        }
        out.push(parts);
    }
    out
}

/// A `.mcp.json`: `{ "mcpServers": {...} }`, or - plugins write it so - the servers directly.
fn mcp_json_argvs(root: &Value) -> Vec<Vec<String>> {
    match root.get("mcpServers") {
        Some(servers) => server_argvs(Some(servers)),
        None => server_argvs(Some(root)),
    }
}

/// Plugin `.mcp.json` files below `dir`, a few levels deep and bounded in how many folders are looked at.
fn plugin_mcp_files(dir: &Path, depth: u32, budget: &mut u32, out: &mut Vec<PathBuf>) {
    if depth == 0 || *budget == 0 {
        return;
    }
    *budget -= 1;
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        if name == ".mcp.json" {
            out.push(path);
        } else if path.is_dir() && name != "node_modules" && name != ".git" {
            plugin_mcp_files(&path, depth - 1, budget, out);
        }
    }
}

/// Command lines of the local MCP servers Claude Code's plugins bring.
fn claude_plugin_argvs(claude_dir: &Path) -> Vec<Vec<String>> {
    let (mut files, mut budget) = (Vec::new(), 3000u32);
    plugin_mcp_files(&claude_dir.join("plugins"), 7, &mut budget, &mut files);
    files.iter().filter_map(|file| crate::agent_insight::read_json(file)).flat_map(|root| mcp_json_argvs(&root)).collect()
}

/// Command lines of the local MCP servers Claude Code may start for a session in
/// `cwd`: the user's own (`claude_json`, global and for the project), the
/// `.mcp.json` of the folder and its parents, and those of installed plugins.
/// Used to tell an MCP server child of the agent from anything else it runs
/// (see `agents/hibernate.rs`); a server this misses only makes the agent look
/// busier than it is.
pub(crate) fn claude_local_server_argvs(claude_json: &Path, claude_dir: &Path, cwd: &str) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    if let Some(root) = crate::agent_insight::read_json(claude_json) {
        out.extend(server_argvs(root.get("mcpServers")));
        let want = norm(cwd);
        if let Some(projects) = root.get("projects").and_then(|p| p.as_object()) {
            for (key, project) in projects {
                if norm(key) == want {
                    out.extend(server_argvs(project.get("mcpServers")));
                }
            }
        }
    }
    for dir in Path::new(cwd).ancestors().take(8) {
        if let Some(root) = crate::agent_insight::read_json(&dir.join(".mcp.json")) {
            out.extend(mcp_json_argvs(&root));
        }
    }
    out.extend(claude_plugin_argvs(claude_dir));
    out
}

// ---------------------------------------------------------------------------
// Writing: pure text -> text edits
// ---------------------------------------------------------------------------

fn indent_of(text: &str) -> Vec<u8> {
    for line in text.lines() {
        let ws: String = line.chars().take_while(|c| *c == ' ' || *c == '\t').collect();
        if !ws.is_empty() && !line.trim().is_empty() {
            return ws.into_bytes();
        }
    }
    b"  ".to_vec()
}

fn to_json_text(root: &Value, indent: &[u8], trailing_newline: bool) -> Result<String, String> {
    let mut buf = Vec::new();
    let fmt = serde_json::ser::PrettyFormatter::with_indent(indent);
    let mut ser = serde_json::Serializer::with_formatter(&mut buf, fmt);
    root.serialize(&mut ser).map_err(|e| e.to_string())?;
    let mut s = String::from_utf8(buf).map_err(|e| e.to_string())?;
    if trailing_newline {
        s.push('\n');
    }
    Ok(s)
}

/// Parses `text` (empty = `{}`), runs `f`, and writes it back with the same
/// indent and key order. A file that doesn't parse is an error, never rewritten.
fn json_edit(text: &str, f: impl FnOnce(&mut Value) -> Result<(), String>) -> Result<String, String> {
    let bom = text.starts_with('\u{feff}');
    let text = strip_bom(text);
    let mut root: Value = if text.trim().is_empty() { Value::Object(Map::new()) } else { serde_json::from_str(text).map_err(|e| format!("invalid JSON: {e}"))? };
    if !root.is_object() {
        return Err("config is not a JSON object".into());
    }
    f(&mut root)?;
    let out = to_json_text(&root, &indent_of(text), text.is_empty() || text.ends_with('\n'))?;
    Ok(if bom { format!("\u{feff}{out}") } else { out })
}

fn obj_at<'a>(root: &'a mut Value, path: &[&str]) -> Result<&'a mut Map<String, Value>, String> {
    let mut cur = root;
    for key in path {
        let m = cur.as_object_mut().ok_or_else(|| format!("{key}: parent is not an object"))?;
        cur = m.entry(key.to_string()).or_insert_with(|| Value::Object(Map::new()));
    }
    cur.as_object_mut().ok_or_else(|| format!("{} is not an object", path.last().copied().unwrap_or("root")))
}

/// The key Claude uses for `project` in `projects`: an existing spelling, else forward slashes.
fn claude_project_key(root: &Value, project: &str) -> String {
    let want = norm(project);
    root.get("projects")
        .and_then(|p| p.as_object())
        .and_then(|m| m.keys().find(|k| norm(k) == want).cloned())
        .unwrap_or_else(|| project.replace('\\', "/"))
}

fn json_def(agent: &str, d: &ServerDef) -> Result<Value, String> {
    let remote = d.kind == "remote";
    let url = d.url.clone().filter(|u| !u.is_empty());
    let cmd = d.command.clone().filter(|c| !c.is_empty());
    if remote && url.is_none() {
        return Err("url required".into());
    }
    if !remote && cmd.is_none() {
        return Err("command required".into());
    }
    let env: Map<String, Value> = d.env.iter().filter(|(k, _)| !k.is_empty()).map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
    let mut m = Map::new();
    let s = |x: &str| Value::String(x.to_string());
    match (agent, remote) {
        ("opencode", true) => {
            m.insert("type".into(), s("remote"));
            m.insert("url".into(), s(&url.unwrap()));
            m.insert("enabled".into(), Value::Bool(true));
        }
        ("opencode", false) => {
            m.insert("type".into(), s("local"));
            let mut c = vec![s(&cmd.unwrap())];
            c.extend(d.args.iter().map(|a| s(a)));
            m.insert("command".into(), Value::Array(c));
            if !env.is_empty() {
                m.insert("environment".into(), Value::Object(env));
            }
            m.insert("enabled".into(), Value::Bool(true));
        }
        ("cline", true) => {
            m.insert("url".into(), s(&url.unwrap()));
            m.insert("type".into(), s("streamableHttp"));
            m.insert("disabled".into(), Value::Bool(false));
        }
        ("cline", false) => {
            m.insert("command".into(), s(&cmd.unwrap()));
            m.insert("args".into(), Value::Array(d.args.iter().map(|a| s(a)).collect()));
            if !env.is_empty() {
                m.insert("env".into(), Value::Object(env));
            }
            m.insert("disabled".into(), Value::Bool(false));
        }
        (_, true) => {
            m.insert("type".into(), s("http"));
            m.insert("url".into(), s(&url.unwrap()));
        }
        (_, false) => {
            m.insert("type".into(), s("stdio"));
            m.insert("command".into(), s(&cmd.unwrap()));
            m.insert("args".into(), Value::Array(d.args.iter().map(|a| s(a)).collect()));
            m.insert("env".into(), Value::Object(env));
        }
    }
    Ok(Value::Object(m))
}

#[derive(Clone, Copy)]
enum Op<'a> {
    Add(&'a ServerDef),
    Remove,
    SetEnabled(bool),
}

/// Applies `op` to server `name` inside a JSON config of `agent` / `scope`.
fn apply_json(agent: &str, scope: &str, project: Option<&str>, text: &str, name: &str, op: Op) -> Result<String, String> {
    json_edit(text, |root| {
        let key = if scope == "local" { Some(claude_project_key(root, project.ok_or("project required")?)) } else { None };
        let path: Vec<&str> = match (agent, key.as_deref()) {
            ("opencode", _) => vec!["mcp"],
            ("claude", Some(k)) => vec!["projects", k, "mcpServers"],
            _ => vec!["mcpServers"],
        };
        match op {
            Op::Add(def) => {
                let servers = obj_at(root, &path)?;
                if servers.contains_key(name) {
                    return Err(format!("{name} already exists in this file"));
                }
                servers.insert(name.to_string(), json_def(agent, def)?);
            }
            Op::Remove => {
                let servers = obj_at(root, &path)?;
                if servers.shift_remove(name).is_none() {
                    return Err(format!("{name} not found in this file"));
                }
                if let Some(k) = key.as_deref() {
                    let off = root.get_mut("projects").and_then(|p| p.get_mut(k)).and_then(|p| p.get_mut("disabledMcpServers")).and_then(|a| a.as_array_mut());
                    if let Some(arr) = off {
                        set_listed(arr, name, false);
                    }
                }
            }
            Op::SetEnabled(on) => {
                let servers = obj_at(root, &path)?;
                let def = servers.get_mut(name).and_then(|d| d.as_object_mut()).ok_or_else(|| format!("{name} not found in this file"))?;
                match agent {
                    "opencode" => {
                        def.insert("enabled".into(), Value::Bool(on));
                    }
                    "cline" => {
                        def.insert("disabled".into(), Value::Bool(!on));
                    }
                    _ => return Err("this agent has no global off switch".into()),
                }
            }
        }
        Ok(())
    })
}

fn set_listed(arr: &mut Vec<Value>, name: &str, listed: bool) {
    arr.retain(|v| v.as_str() != Some(name));
    if listed {
        arr.push(Value::String(name.to_string()));
    }
}

/// Claude's per-project switch for user/local servers: `projects[key].disabledMcpServers`.
fn claude_disable_in_project(text: &str, project: &str, name: &str, disabled: bool) -> Result<String, String> {
    json_edit(text, |root| {
        let key = claude_project_key(root, project);
        let p = obj_at(root, &["projects", &key])?;
        let list = p.entry("disabledMcpServers").or_insert_with(|| Value::Array(Vec::new()));
        let arr = list.as_array_mut().ok_or("disabledMcpServers is not a list")?;
        set_listed(arr, name, disabled);
        Ok(())
    })
}

/// Claude's switch for `.mcp.json` servers: `<project>/.claude/settings.local.json`.
/// Enabling also approves the server (`enabledMcpjsonServers`) unless everything is approved already.
fn claude_disable_mcpjson(text: &str, name: &str, disabled: bool) -> Result<String, String> {
    json_edit(text, |root| {
        let m = root.as_object_mut().ok_or("not an object")?;
        let approve_all = m.get("enableAllProjectMcpServers").and_then(|v| v.as_bool()) == Some(true);
        let list = m.entry("disabledMcpjsonServers").or_insert_with(|| Value::Array(Vec::new()));
        let arr = list.as_array_mut().ok_or("disabledMcpjsonServers is not a list")?;
        set_listed(arr, name, disabled);
        if !approve_all {
            let list = m.entry("enabledMcpjsonServers").or_insert_with(|| Value::Array(Vec::new()));
            let arr = list.as_array_mut().ok_or("enabledMcpjsonServers is not a list")?;
            set_listed(arr, name, !disabled);
        }
        Ok(())
    })
}

fn apply_toml(text: &str, name: &str, op: Op) -> Result<String, String> {
    let mut doc: DocumentMut = text.parse().map_err(|e| format!("invalid TOML: {e}"))?;
    if doc.get("mcp_servers").is_none() {
        let mut t = Table::new();
        t.set_implicit(true);
        doc.insert("mcp_servers", Item::Table(t));
    }
    let servers = doc["mcp_servers"].as_table_mut().ok_or("mcp_servers is not a table")?;
    match op {
        Op::Add(d) => {
            if servers.contains_key(name) {
                return Err(format!("{name} already exists in this file"));
            }
            let mut t = Table::new();
            if d.kind == "remote" {
                t["url"] = value(d.url.clone().filter(|u| !u.is_empty()).ok_or("url required")?);
            } else {
                t["command"] = value(d.command.clone().filter(|c| !c.is_empty()).ok_or("command required")?);
                let mut a = Array::new();
                for x in &d.args {
                    a.push(x.as_str());
                }
                t["args"] = value(a);
                let env: Vec<_> = d.env.iter().filter(|(k, _)| !k.is_empty()).collect();
                if !env.is_empty() {
                    let mut e = Table::new();
                    for (k, v) in env {
                        e[k.as_str()] = value(v.as_str());
                    }
                    t.insert("env", Item::Table(e));
                }
            }
            servers.insert(name, Item::Table(t));
        }
        Op::Remove => {
            if servers.remove(name).is_none() {
                return Err(format!("{name} not found in this file"));
            }
        }
        Op::SetEnabled(on) => {
            let def = servers.get_mut(name).and_then(|i| i.as_table_like_mut()).ok_or_else(|| format!("{name} not found in this file"))?;
            def.insert("enabled", value(on));
        }
    }
    Ok(doc.to_string())
}

fn apply_text(r: &ConnRef, text: &str, op: Op) -> Result<String, String> {
    if r.agent == "codex" {
        apply_toml(text, &r.name, op)
    } else {
        apply_json(&r.agent, &r.scope, r.project.as_deref(), text, &r.name, op)
    }
}

// ---------------------------------------------------------------------------
// Writing: files, with a backup per call
// ---------------------------------------------------------------------------

/// Edits collected in memory first, so a failure while editing leaves every file untouched.
/// `commit` writes the files one after the other: an IO error on a later file leaves the
/// earlier ones already written.
#[derive(Default)]
struct Batch<'a> {
    files: Vec<Slot<'a>>,
}

type EditFn<'a> = Box<dyn Fn(&str) -> Result<String, String> + 'a>;

struct Slot<'a> {
    path: PathBuf,
    orig: Option<String>,
    new: String,
    edits: Vec<EditFn<'a>>,
}

fn read_current(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

impl<'a> Batch<'a> {
    fn edit(&mut self, path: &Path, f: impl Fn(&str) -> Result<String, String> + 'a) -> Result<(), String> {
        let key = norm(&path.to_string_lossy());
        if let Some(slot) = self.files.iter_mut().find(|s| norm(&s.path.to_string_lossy()) == key) {
            slot.new = f(&slot.new)?;
            slot.edits.push(Box::new(f));
            return Ok(());
        }
        if path.extension().is_some_and(|e| e == "jsonc") {
            return Err(format!("{}: editing .jsonc files is not supported, move the servers to opencode.json", path.display()));
        }
        let orig = read_current(path)?;
        let new = f(orig.as_deref().unwrap_or(""))?;
        self.files.push(Slot { path: path.to_path_buf(), orig, new, edits: vec![Box::new(f)] });
        Ok(())
    }

    fn commit(self) -> Result<Vec<String>, String> {
        let mut written = Vec::new();
        for Slot { path, orig, mut new, edits } in self.files {
            // The agent may have rewritten the file since it was read: redo the edits on what is there now.
            let base = read_current(&path)?;
            if base != orig {
                let mut text = base.clone().unwrap_or_default();
                for f in &edits {
                    text = f(&text)?;
                }
                new = text;
            }
            if base.as_deref() == Some(new.as_str()) {
                continue;
            }
            if let Some(o) = &base {
                let mut bak = path.clone().into_os_string();
                bak.push(".flowcode-bak");
                let bak = PathBuf::from(bak);
                // A new backup starts empty with the original's permissions: it holds the same secrets.
                #[cfg(unix)]
                if !bak.exists() {
                    if let Ok(meta) = std::fs::metadata(&path) {
                        if std::fs::File::create(&bak).is_ok() {
                            let _ = std::fs::set_permissions(&bak, meta.permissions());
                        }
                    }
                }
                crate::fs::write_atomic(&bak, o.as_bytes()).map_err(|e| format!("backup of {}: {e}", path.display()))?;
            }
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
            }
            crate::fs::write_atomic(&path, new.as_bytes()).map_err(|e| format!("{}: {e}", path.display()))?;
            written.push(path.to_string_lossy().into_owned());
        }
        Ok(written)
    }
}

/// Validates the agent and trims the name, so every later step uses the same spelling.
fn check_agent(r: &ConnRef) -> Result<ConnRef, String> {
    if !AGENTS.contains(&r.agent.as_str()) {
        return Err(format!("unknown agent {}", r.agent));
    }
    let name = r.name.trim();
    if name.is_empty() {
        return Err("name required".into());
    }
    Ok(ConnRef { name: name.to_string(), ..r.clone() })
}

pub fn add(app: &AppHandle, targets: &[ConnRef], def: &ServerDef) -> Result<Vec<String>, String> {
    let targets = targets.iter().map(check_agent).collect::<Result<Vec<_>, _>>()?;
    let mut batch = Batch::default();
    for r in &targets {
        let home = home_of(app, r)?;
        let file = location(&home, &r.agent, &r.scope, r.project.as_deref())?;
        batch.edit(&file, |t| apply_text(r, t, Op::Add(def)))?;
    }
    batch.commit()
}

pub fn remove(app: &AppHandle, targets: &[ConnRef]) -> Result<Vec<String>, String> {
    let targets = targets.iter().map(check_agent).collect::<Result<Vec<_>, _>>()?;
    let mut batch = Batch::default();
    for r in &targets {
        let home = home_of(app, r)?;
        let file = location(&home, &r.agent, &r.scope, r.project.as_deref())?;
        batch.edit(&file, |t| apply_text(r, t, Op::Remove))?;
    }
    batch.commit()
}

/// Switches a server off/on without deleting it. Claude has no global switch:
/// it needs `project` (the folder it should be off in).
pub fn set_enabled(app: &AppHandle, r: &ConnRef, project: Option<&str>, enabled: bool) -> Result<Vec<String>, String> {
    let r = &check_agent(r)?;
    let home = home_of(app, r)?;
    let mut batch = Batch::default();
    if r.agent == "claude" {
        let project = project.filter(|p| !p.is_empty()).ok_or("Claude can only switch a server off per project")?;
        if r.scope == "project" {
            let file = project_fs(&home, project).join(".claude").join("settings.local.json");
            batch.edit(&file, |t| claude_disable_mcpjson(t, &r.name, !enabled))?;
        } else {
            batch.edit(&home.claude_json, |t| claude_disable_in_project(t, project, &r.name, !enabled))?;
        }
    } else {
        let file = location(&home, &r.agent, &r.scope, r.project.as_deref())?;
        batch.edit(&file, |t| apply_text(r, t, Op::SetEnabled(enabled)))?;
    }
    batch.commit()
}

pub fn files_of(app: &AppHandle, targets: &[ConnRef]) -> Result<Vec<String>, String> {
    targets
        .iter()
        .map(|r| {
            let home = home_of(app, r)?;
            Ok(location(&home, &r.agent, &r.scope, r.project.as_deref())?.to_string_lossy().into_owned())
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Whether `e` applies to a chat of `agent` in `project` under `profile` (`None` = default).
/// Mirrors `appliesTo` in `src/connectors/connectorsApi.ts`.
pub fn applies_to(e: &ConnEntry, agent: &str, project: Option<&str>, profile: Option<&str>) -> bool {
    if e.agent != agent {
        return false;
    }
    if e.scope == "user" {
        return e.profile.as_deref() == profile;
    }
    let (Some(p), Some(ep)) = (project.filter(|p| !p.is_empty()), e.project.as_deref()) else { return false };
    if norm(p) != norm(ep) {
        return false;
    }
    e.scope == "project" || e.profile.as_deref() == profile
}

/// Whether `e` is on for `project`: the file says so and, for Claude, no per-project switch is off.
pub fn is_on(e: &ConnEntry, project: Option<&str>) -> bool {
    e.enabled && !project.filter(|p| !p.is_empty()).is_some_and(|p| e.disabled_in.iter().any(|d| norm(d) == norm(p)))
}

/// The connectors a chat of `agent` in `cwd` under `profile` loads, read from the agent's own files.
pub fn chat_entries(app: &AppHandle, agent: &str, cwd: &str, profile: Option<&str>, wsl: Option<&str>) -> Result<Vec<ConnEntry>, String> {
    if !matches!(agent, "claude" | "codex" | "opencode" | "cline") {
        return Ok(Vec::new());
    }
    let ov = overview(app, &[cwd.to_string()], wsl)?;
    Ok(ov.entries.into_iter().filter(|e| applies_to(e, agent, Some(cwd), profile)).collect())
}

/// The command lines (command, then arguments, as the files hold them) of the enabled local servers `chat_entries`
/// lists, plus those of Claude's plugins (not in that list: they aren't edited as connectors), for telling a chat's
/// MCP servers from anything else its agent runs. Never rebuilt from display text.
pub fn chat_server_argvs(app: &AppHandle, agent: &str, cwd: &str, profile: Option<&str>, wsl: Option<&str>) -> Result<Vec<Vec<String>>, String> {
    let mut out: Vec<Vec<String>> =
        chat_entries(app, agent, cwd, profile, wsl)?.into_iter().filter(|e| e.kind == "local" && e.enabled && !e.argv.is_empty()).map(|e| e.argv).collect();
    if agent == "claude" {
        if let Some(home) = homes(app, wsl)?.into_iter().find(|h| wsl.is_some() || h.profile.as_deref() == profile) {
            out.extend(claude_plugin_argvs(&home.claude_dir));
        }
    }
    Ok(out)
}

/// Switches one of `chat_entries` (by its `id`) on or off, as `connectors_set_enabled` does for the chat menu.
pub fn set_chat_entry(app: &AppHandle, agent: &str, cwd: &str, profile: Option<&str>, wsl: Option<&str>, id: &str, on: bool) -> Result<Vec<String>, String> {
    let entries = chat_entries(app, agent, cwd, profile, wsl)?;
    let e = entries.iter().find(|e| e.id == id).ok_or("Connector not found")?;
    if e.needs_login {
        return Err("Connector needs sign-in first".into());
    }
    let r = ConnRef { agent: e.agent.clone(), scope: e.scope.clone(), profile: e.profile.clone(), wsl_distro: e.wsl_distro.clone(), project: e.project.clone(), name: e.name.clone() };
    set_enabled(app, &r, (e.agent == "claude").then_some(cwd), on)
}

/// Every MCP server of every agent, per profile and per known project folder.
#[tauri::command]
pub async fn connectors_overview(app: AppHandle, extra_projects: Vec<String>, wsl_distro: Option<String>) -> Result<Overview, String> {
    crate::blocking(move || {
        let mut ov = overview(&app, &extra_projects, wsl_distro.as_deref())?;
        mark_problems(&mut ov.entries);
        Ok(ov)
    })
    .await
}

/// Adds one server to each target file. Fails (writing nothing) when any target already has it.
#[tauri::command]
pub async fn connectors_add(app: AppHandle, targets: Vec<ConnRef>, def: ServerDef) -> Result<Vec<String>, String> {
    crate::blocking(move || add(&app, &targets, &def)).await
}

#[tauri::command]
pub async fn connectors_remove(app: AppHandle, targets: Vec<ConnRef>) -> Result<Vec<String>, String> {
    crate::blocking(move || remove(&app, &targets)).await
}

#[tauri::command]
pub async fn connectors_set_enabled(app: AppHandle, target: ConnRef, project: Option<String>, enabled: bool) -> Result<Vec<String>, String> {
    crate::blocking(move || set_enabled(&app, &target, project.as_deref(), enabled)).await
}

/// The file each target lives in (for the "equivalent terminal command" box and "open file").
#[tauri::command]
pub async fn connectors_files(app: AppHandle, targets: Vec<ConnRef>) -> Result<Vec<String>, String> {
    crate::blocking(move || files_of(&app, &targets)).await
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_command_lines_skip_remote_servers() {
        let v: Value = serde_json::json!({
            "a": { "command": "npx", "args": ["-y", "pkg"] },
            "b": { "url": "https://x.test/mcp" },
            "c": { "command": ["node", "srv.js"], "args": ["--x"] },
            "d": { "args": ["orphan"] }
        });
        let mut got = server_argvs(Some(&v));
        got.sort();
        assert_eq!(got, vec![vec!["node", "srv.js", "--x"], vec!["npx", "-y", "pkg"]]);
    }

    #[test]
    fn a_plugin_mcp_json_may_list_the_servers_directly() {
        let wrapped = serde_json::json!({ "mcpServers": { "a": { "command": "uvx", "args": ["tool"] } } });
        let flat = serde_json::json!({ "a": { "command": "uvx", "args": ["tool"] } });
        assert_eq!(mcp_json_argvs(&wrapped), vec![vec!["uvx", "tool"]]);
        assert_eq!(mcp_json_argvs(&flat), vec![vec!["uvx", "tool"]]);
    }

    fn problem(argv: &[&str], own_path: bool, wsl_ok: bool, on_pc: &[&str]) -> Option<(String, String)> {
        let argv: Vec<String> = argv.iter().map(|s| s.to_string()).collect();
        problem_of(&argv, own_path, wsl_ok, &mut |p| on_pc.contains(&p)).map(|p| (p.kind, p.program))
    }

    #[test]
    fn a_program_that_is_not_here_is_a_problem() {
        let missing = |p: &str| Some(("missing".to_string(), p.to_string()));
        assert_eq!(problem(&["uvx", "tool"], false, true, &["npx"]), missing("uvx"));
        assert_eq!(problem(&["npx", "-y", "pkg"], false, true, &["npx"]), None);
        let full = if cfg!(windows) { "C:\\tools\\srv.exe" } else { "/opt/tools/srv.exe" };
        assert_eq!(problem(&[full], false, true, &[]), missing("srv.exe"));
        assert_eq!(problem(&[full], false, true, &[full]), None);
    }

    #[test]
    fn what_cannot_be_judged_is_no_problem() {
        for p in ["./srv", "bin/srv", "~/bin/srv", "${HOME}/srv", "{env:SRV}", "%TOOLS%\\srv", "npx -y pkg", ""] {
            assert_eq!(problem(&[p], false, true, &[]), None, "{p}");
        }
        assert_eq!(problem(&["uvx"], true, true, &[]), None, "own PATH");
        assert_eq!(problem(&[], false, false, &[]), None, "remote");
    }

    #[test]
    #[cfg(windows)]
    fn wsl_without_a_distro_is_a_problem() {
        let wsl = Some(("wsl".to_string(), "wsl".to_string()));
        for argv in [&["wsl", "--exec", "python3"][..], &["C:\\Windows\\System32\\WSL.exe"], &["cmd", "/c", "wsl", "ls"], &["cmd.exe", "/C", "wsl.exe"]] {
            assert_eq!(problem(argv, false, false, &["wsl", "cmd", "cmd.exe"]), wsl, "{argv:?}");
        }
        assert_eq!(problem(&["wsl", "ls"], false, true, &["wsl"]), None);
        assert_eq!(problem(&["cmd", "/c", "npx"], false, false, &["cmd"]), None);
    }

    #[test]
    fn a_servers_own_path_is_noticed() {
        let v = serde_json::json!({ "a": { "command": "x", "env": { "Path": "/o" } }, "b": { "command": "x", "env": { "K": "v" } } });
        let own: Vec<bool> = parse_json_servers("claude", Some(&v)).iter().map(|p| p.own_path).collect();
        assert_eq!(own, [true, false]);
        assert!(parse_codex("[mcp_servers.a]\ncommand = \"x\"\n[mcp_servers.a.env]\nPATH = \"/o\"\n")[0].own_path);
    }

    fn r(agent: &str, scope: &str, project: Option<&str>, name: &str) -> ConnRef {
        ConnRef { agent: agent.into(), scope: scope.into(), profile: None, wsl_distro: None, project: project.map(str::to_string), name: name.into() }
    }

    fn remote() -> ServerDef {
        ServerDef { kind: "remote".into(), url: Some("https://mcp.example.com/mcp".into()), ..Default::default() }
    }

    fn local() -> ServerDef {
        ServerDef { kind: "local".into(), command: Some("npx".into()), args: vec!["-y".into(), "pkg".into()], env: vec![("KEY".into(), "s3cret".into())], url: None }
    }

    const CLAUDE_JSON: &str = "{\n    \"zeta\": 1,\n    \"mcpServers\": {\n        \"b\": { \"type\": \"http\", \"url\": \"https://x/mcp\" }\n    },\n    \"projects\": {\n        \"C:/dev/app\": { \"allowedTools\": [], \"mcpServers\": {} }\n    },\n    \"alpha\": true\n}\n";

    #[test]
    fn json_add_keeps_order_indent_and_unrelated_keys() {
        let out = apply_text(&r("claude", "user", None, "a"), CLAUDE_JSON, Op::Add(&remote())).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["mcpServers"]["a"]["url"], "https://mcp.example.com/mcp");
        assert_eq!(v["mcpServers"]["a"]["type"], "http");
        assert!(out.contains("\n        \"b\""), "4-space indent kept: {out}");
        assert!(out.ends_with("}\n"));
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["zeta", "mcpServers", "projects", "alpha"]);
        let names: Vec<_> = v["mcpServers"].as_object().unwrap().keys().cloned().collect();
        assert_eq!(names, ["b", "a"]);
    }

    #[test]
    fn json_add_duplicate_and_invalid_are_errors() {
        assert!(apply_text(&r("claude", "user", None, "b"), CLAUDE_JSON, Op::Add(&remote())).is_err());
        assert!(apply_text(&r("claude", "user", None, "a"), "{ not json", Op::Add(&remote())).is_err());
    }

    #[test]
    fn claude_local_scope_uses_existing_project_key_spelling() {
        let out = apply_text(&r("claude", "local", Some("C:\\dev\\app"), "pg"), CLAUDE_JSON, Op::Add(&local())).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["projects"]["C:/dev/app"]["mcpServers"]["pg"]["command"], "npx");
        assert_eq!(v["projects"]["C:/dev/app"]["mcpServers"]["pg"]["env"]["KEY"], "s3cret");
        assert_eq!(v["projects"]["C:/dev/app"]["allowedTools"], serde_json::json!([]));
        assert!(v["projects"].as_object().unwrap().len() == 1);
    }

    #[test]
    fn json_remove_and_missing_file_content() {
        let out = apply_text(&r("claude", "user", None, "b"), CLAUDE_JSON, Op::Remove).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert!(v["mcpServers"].as_object().unwrap().is_empty());
        assert!(apply_text(&r("claude", "user", None, "zz"), CLAUDE_JSON, Op::Remove).is_err());
        // a new .mcp.json
        let created = apply_text(&r("claude", "project", Some("/p"), "a"), "", Op::Add(&remote())).unwrap();
        assert!(created.starts_with("{\n  \"mcpServers\""));
        assert!(created.ends_with('\n'));
    }

    #[test]
    fn opencode_and_cline_shapes_and_switches() {
        let oc = apply_text(&r("opencode", "user", None, "a"), "{\"theme\":\"x\"}", Op::Add(&local())).unwrap();
        let v: Value = serde_json::from_str(&oc).unwrap();
        assert_eq!(v["mcp"]["a"]["type"], "local");
        assert_eq!(v["mcp"]["a"]["command"], serde_json::json!(["npx", "-y", "pkg"]));
        assert_eq!(v["mcp"]["a"]["environment"]["KEY"], "s3cret");
        let off = apply_text(&r("opencode", "user", None, "a"), &oc, Op::SetEnabled(false)).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&off).unwrap()["mcp"]["a"]["enabled"], false);
        assert!(!parse_json_servers("opencode", serde_json::from_str::<Value>(&off).unwrap().get("mcp"))[0].enabled);

        let cl = apply_text(&r("cline", "user", None, "a"), "", Op::Add(&remote())).unwrap();
        let v: Value = serde_json::from_str(&cl).unwrap();
        assert_eq!(v["mcpServers"]["a"]["type"], "streamableHttp");
        let off = apply_text(&r("cline", "user", None, "a"), &cl, Op::SetEnabled(false)).unwrap();
        let p = parse_json_servers("cline", serde_json::from_str::<Value>(&off).unwrap().get("mcpServers"));
        assert!(!p[0].enabled);
        assert!(apply_text(&r("claude", "user", None, "a"), &cl, Op::SetEnabled(false)).is_err());
    }

    #[test]
    fn claude_switches_per_project() {
        let off = claude_disable_in_project(CLAUDE_JSON, "C:\\dev\\app", "b", true).unwrap();
        let v: Value = serde_json::from_str(&off).unwrap();
        assert_eq!(v["projects"]["C:/dev/app"]["disabledMcpServers"], serde_json::json!(["b"]));
        let back = claude_disable_in_project(&off, "C:/dev/app", "b", false).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&back).unwrap()["projects"]["C:/dev/app"]["disabledMcpServers"], serde_json::json!([]));
        let s = claude_disable_mcpjson("", "figma", true).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&s).unwrap()["disabledMcpjsonServers"], serde_json::json!(["figma"]));
    }

    const CODEX: &str = "# my config\nmodel = \"gpt-5\"\n\n[projects.\"C:\\\\dev\\\\app\"]\ntrust_level = \"trusted\"\n\n[mcp_servers.old]\n# keep me\nurl = \"https://old/mcp\"\n";

    #[test]
    fn toml_round_trip_keeps_comments_and_formats() {
        let out = apply_text(&r("codex", "user", None, "pg"), CODEX, Op::Add(&local())).unwrap();
        assert!(out.starts_with("# my config\nmodel = \"gpt-5\""));
        assert!(out.contains("# keep me"));
        assert!(out.contains("[mcp_servers.pg]"));
        assert!(out.contains("[mcp_servers.pg.env]"));
        let p = parse_codex(&out);
        assert_eq!(p.len(), 2);
        let pg = p.iter().find(|x| x.name == "pg").unwrap();
        assert_eq!(pg.kind, "local");
        assert_eq!(pg.target, "npx -y pkg");
        assert!(pg.secrets);

        let off = apply_text(&r("codex", "user", None, "old"), &out, Op::SetEnabled(false)).unwrap();
        assert!(!parse_codex(&off).iter().find(|x| x.name == "old").unwrap().enabled);
        assert!(off.contains("# keep me"));

        let gone = apply_text(&r("codex", "user", None, "old"), &off, Op::Remove).unwrap();
        assert!(!gone.contains("old"));
        assert!(gone.contains("trust_level = \"trusted\""));
        assert!(apply_text(&r("codex", "user", None, "pg"), &out, Op::Add(&local())).is_err());
    }

    #[test]
    fn toml_into_empty_file() {
        let out = apply_text(&r("codex", "project", Some("/p"), "a"), "", Op::Add(&remote())).unwrap();
        assert_eq!(out.trim(), "[mcp_servers.a]\nurl = \"https://mcp.example.com/mcp\"");
    }

    #[test]
    fn parsing_never_exposes_secrets() {
        let v: Value = serde_json::from_str(
            "{\"x\":{\"command\":\"npx\",\"args\":[\"-y\",\"postgresql://u:pw@h/db?pw=1\"],\"env\":{\"T\":\"secret\"}},\"y\":{\"url\":\"https://u:p@h/p?token=1\",\"headers\":{\"Authorization\":\"Bearer z\"}}}",
        )
        .unwrap();
        let p = parse_json_servers("claude", Some(&v));
        assert_eq!(p[0].target, "npx -y postgresql://h/db");
        assert!(p[0].secrets && !p[0].headers);
        assert_eq!(p[1].target, "https://h/p");
        assert!(p[1].secrets && p[1].headers);
        assert!(!p.iter().any(|x| x.target.contains("secret") || x.target.contains("pw")));
    }

    #[test]
    fn batch_backs_up_and_writes_nothing_on_error() {
        let dir = std::env::temp_dir().join(format!("flowcode-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(".mcp.json");
        std::fs::write(&file, "{\"mcpServers\":{}}").unwrap();
        let mut b = Batch::default();
        b.edit(&file, |t| apply_json("claude", "project", None, t, "a", Op::Add(&remote()))).unwrap();
        let other = dir.join("sub").join("opencode.json");
        b.edit(&other, |t| apply_json("opencode", "project", None, t, "a", Op::Add(&remote()))).unwrap();
        let written = b.commit().unwrap();
        assert_eq!(written.len(), 2);
        assert_eq!(std::fs::read_to_string(dir.join(".mcp.json.flowcode-bak")).unwrap(), "{\"mcpServers\":{}}");
        assert!(other.exists());

        let before = std::fs::read_to_string(&file).unwrap();
        let mut b = Batch::default();
        b.edit(&file, |t| apply_json("claude", "project", None, t, "a", Op::Remove)).unwrap();
        assert!(b.edit(&other, |t| apply_json("opencode", "project", None, t, "missing", Op::Remove)).is_err());
        drop(b);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before);
        let mut b = Batch::default();
        assert!(b.edit(&dir.join("opencode.jsonc"), |_| Ok(String::new())).is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn mask_arg_hides_credentials() {
        assert_eq!(mask_arg("--api-key=abc", None), format!("--api-key={MASK}"));
        assert_eq!(mask_arg("--TOKEN=abc", None), format!("--TOKEN={MASK}"));
        assert_eq!(mask_arg("abc", Some("--password")), MASK);
        assert_eq!(mask_arg("--verbose", Some("--token")), "--verbose");
        assert_eq!(mask_arg("abc", Some("--token=x")), "abc");
        assert_eq!(mask_arg("abc", Some("-y")), "abc");
        assert_eq!(mask_arg("sk-123", None), MASK);
        assert_eq!(mask_arg("ghp_123", None), MASK);
        assert_eq!(mask_arg("Bearer xyz", None), MASK);
        assert_eq!(mask_arg("postgresql://u:pw@h/db?pw=1", None), "postgresql://h/db");
        assert_eq!(mask_arg("--port=80", None), "--port=80");
        let (t, m) = mask_args(&["npx".into(), "--token".into(), "abc".into()]);
        assert_eq!(t, format!("npx --token {MASK}"));
        assert!(m);
        assert!(!mask_args(&["npx".into(), "-y".into(), "pkg".into()]).1);
    }

    #[test]
    fn bom_is_kept_and_mcpjson_enable_approves() {
        let out = claude_disable_mcpjson("\u{feff}{\"a\":1}\n", "fig", false).unwrap();
        assert!(out.starts_with('\u{feff}'));
        let v: Value = serde_json::from_str(strip_bom(&out)).unwrap();
        assert_eq!(v["enabledMcpjsonServers"], serde_json::json!(["fig"]));
        assert_eq!(v["disabledMcpjsonServers"], serde_json::json!([]));
        let all = claude_disable_mcpjson("{\"enableAllProjectMcpServers\":true}", "fig", false).unwrap();
        assert!(serde_json::from_str::<Value>(&all).unwrap().get("enabledMcpjsonServers").is_none());
    }

    #[test]
    fn remove_local_drops_project_switch_and_batch_replays_on_change() {
        let src = "{\"projects\":{\"C:/p\":{\"mcpServers\":{\"x\":{\"command\":\"c\"}},\"disabledMcpServers\":[\"x\"]}}}";
        let out = apply_text(&r("claude", "local", Some("C:\\p"), "x"), src, Op::Remove).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&out).unwrap()["projects"]["C:/p"]["disabledMcpServers"], serde_json::json!([]));

        let dir = std::env::temp_dir().join(format!("flowcode-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(".mcp.json");
        std::fs::write(&file, "{\"mcpServers\":{}}").unwrap();
        let mut b = Batch::default();
        b.edit(&file, |t| apply_json("claude", "project", None, t, "a", Op::Add(&remote()))).unwrap();
        std::fs::write(&file, "{\"other\":1,\"mcpServers\":{}}").unwrap();
        b.commit().unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(v["other"], 1);
        assert!(v["mcpServers"]["a"].is_object());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_a_home_and_project() {
        let dir = std::env::temp_dir().join(format!("flowcode-mcp-{}", uuid::Uuid::new_v4()));
        let proj = dir.join("proj");
        std::fs::create_dir_all(proj.join(".claude")).unwrap();
        std::fs::write(proj.join(".mcp.json"), "{\"mcpServers\":{\"fig\":{\"url\":\"http://127.0.0.1:3845/mcp\"}}}").unwrap();
        std::fs::write(proj.join(".claude").join("settings.local.json"), "{\"disabledMcpjsonServers\":[\"fig\"]}").unwrap();
        std::fs::write(proj.join(".codex_none"), "").unwrap();
        let cj = serde_json::json!({
            "mcpServers": {"gh": {"type": "http", "url": "https://gh/mcp"}},
            "projects": { proj.to_string_lossy().replace('\\', "/"): { "disabledMcpServers": ["gh"], "mcpServers": {"pg": {"command": "x"}} } }
        });
        std::fs::write(dir.join(".claude.json"), cj.to_string()).unwrap();
        let home = Home {
            profile: None,
            wsl: None,
            claude_json: dir.join(".claude.json"),
            claude_dir: dir.join(".claude"),
            codex_toml: dir.join("config.toml"),
            opencode_dir: dir.join("oc"),
            cline_settings: dir.join("cline.json"),
        };
        let (mut out, mut cp, mut xp) = (Vec::new(), Vec::new(), Vec::new());
        read_home(&home, &mut out, &mut cp, &mut xp);
        let gh = out.iter().find(|e| e.name == "gh").unwrap();
        assert_eq!(gh.scope, "user");
        assert_eq!(gh.disabled_in.len(), 1);
        assert!(out.iter().any(|e| e.name == "pg" && e.scope == "local"));
        assert_eq!(cp.len(), 1);
        let mut pe = Vec::new();
        let cx = Ctx { home: &home, needs_login: claude_needs_login(&home) };
        read_project(&cx, &proj.to_string_lossy(), &mut pe);
        assert_eq!(pe.len(), 1);
        assert_eq!(pe[0].disabled_in.len(), 1);
        assert!(pe[0].file.ends_with(".mcp.json"));
        std::fs::remove_dir_all(&dir).ok();
    }
}
