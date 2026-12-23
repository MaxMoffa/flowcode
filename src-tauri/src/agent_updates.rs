//! Installed vs latest versions of the coding-agent CLIs, and updating them
//! from Settings. Detection never trusts the frontend: `agent_update` works out
//! the update command again from what is installed.

use crate::util::{lock, now_ms};
use flowcode_shared::{kill_tree, run_command_blocking_timeout, shell_command, wait_with_timeout};
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader, Read};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentVersion {
    pub id: String,
    pub installed: Option<String>,
    /// The binary is there, even when its `--version` failed (`installed` is then empty).
    #[serde(default)]
    pub present: bool,
    pub latest: Option<String>,
    pub source: String,
    pub can_update: bool,
    pub command: Option<String>,
    pub notes_url: Option<String>,
    pub news: Vec<String>,
    pub wsl: bool,
    pub wsl_distro: Option<String>,
    /// The binary is the host's shared install (`source` is `"shared"`; see `headless::agents_prefix`).
    #[serde(default)]
    pub shared: bool,
    /// The host can install, update and remove this agent into its shared prefix (headless host only).
    #[serde(default)]
    pub can_install: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AgentVersionsReport {
    pub checked_at_ms: u64,
    pub agents: Vec<AgentVersion>,
    pub offline: bool,
}

/// The saved report, with the terminal shell it was made for: a report for
/// another WSL distro is not an answer.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cache {
    wsl_shell: Option<String>,
    report: AgentVersionsReport,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress<'a> {
    id: &'a str,
    wsl: bool,
    wsl_distro: Option<&'a str>,
    line: &'a str,
}

/// What is known statically about one agent CLI.
struct Spec {
    id: &'static str,
    /// npm package; `None` for the Python one.
    npm: Option<&'static str>,
    brew: &'static str,
    /// GitHub `owner/name` and the release tag of version `v` (`{v}` placeholder).
    repo: &'static str,
    tag: &'static str,
}

const SPECS: [Spec; 6] = [
    Spec { id: "claude", npm: Some("@anthropic-ai/claude-code"), brew: "claude-code", repo: "anthropics/claude-code", tag: "v{v}" },
    Spec { id: "codex", npm: Some("@openai/codex"), brew: "codex", repo: "openai/codex", tag: "rust-v{v}" },
    Spec { id: "gemini", npm: Some("@google/gemini-cli"), brew: "gemini-cli", repo: "google-gemini/gemini-cli", tag: "v{v}" },
    Spec { id: "opencode", npm: Some("@opencode/cli"), brew: "opencode", repo: "anomalyco/opencode", tag: "v{v}" },
    Spec { id: "cline", npm: Some("cline"), brew: "cline", repo: "cline/cline", tag: "" },
    Spec { id: "vibe", npm: None, brew: "mistral-vibe", repo: "mistralai/mistral-vibe", tag: "v{v}" },
];

const PYPI_PACKAGE: &str = "mistral-vibe";
const CACHE_MAX_AGE_MS: u64 = 12 * 60 * 60 * 1000;
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
const WSL_PROBE_TIMEOUT: Duration = Duration::from_secs(60);
const UPDATE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const MAX_PROGRESS_LINES: usize = 2000;
const MAX_LINE_CHARS: usize = 400;
const ERROR_TAIL_LINES: usize = 6;
const NEWS_LINES: usize = 3;
const NEWS_CHARS: usize = 140;

fn spec_of(id: &str) -> Option<&'static Spec> {
    SPECS.iter().find(|s| s.id == id)
}

// ---- parsing -------------------------------------------------------------

/// The first `x.y.z[-pre]` in a CLI's `--version` output.
fn parse_version(text: &str) -> Option<String> {
    let b = text.as_bytes();
    let digits = |from: usize| b[from..].iter().take_while(|c| c.is_ascii_digit()).count();
    let mut i = 0;
    while i < b.len() {
        let starts_number = b[i].is_ascii_digit() && (i == 0 || !(b[i - 1].is_ascii_digit() || b[i - 1] == b'.'));
        if starts_number {
            let mut end = i;
            let mut parts = 0;
            loop {
                let n = digits(end);
                if n == 0 {
                    break;
                }
                end += n;
                parts += 1;
                if parts < 3 && b.get(end) == Some(&b'.') {
                    end += 1;
                } else {
                    break;
                }
            }
            if parts == 3 {
                if b.get(end) == Some(&b'-') {
                    let pre = b[end + 1..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == b'.').count();
                    if pre > 0 {
                        end += 1 + pre;
                    }
                }
                return Some(text[i..end].trim_end_matches('.').to_string());
            }
            i = end.max(i + 1);
        } else {
            i += 1;
        }
    }
    None
}

fn triplet(version: &str) -> Option<(u64, u64, u64)> {
    let core = version.split(['-', '+']).next()?;
    let mut parts = core.trim_start_matches('v').split('.').map(|p| p.parse::<u64>().ok());
    Some((parts.next()??, parts.next()??, parts.next()??))
}

/// Whether `latest` is a newer release than `installed`; unparsable means no.
fn is_newer(latest: &str, installed: &str) -> bool {
    matches!((triplet(latest), triplet(installed)), (Some(l), Some(i)) if l > i)
}

/// Where an agent came from, judged by its resolved binary path (symlinks
/// already followed), which decides whether Flowcode can update it itself.
fn classify_source(id: &str, path: &str) -> &'static str {
    let p = path.to_lowercase().replace('\\', "/");
    let has = |needles: &[&str]| needles.iter().any(|n| p.contains(n));
    if has(&["/node_modules/"]) {
        "npm"
    } else if has(&["/cellar/", "/homebrew/", "/linuxbrew/"]) {
        "brew"
    } else if has(&["/winget/"]) {
        "winget"
    } else if has(&["/scoop/"]) {
        "scoop"
    } else if id == "claude" && has(&["/.local/share/claude/versions", "/.local/bin/claude", "appdata/local/claude"]) {
        "native"
    } else if id == "opencode" && has(&["/.opencode/bin"]) {
        "script"
    } else if id == "vibe" && has(&["/uv/tools", "/.local/share/uv", "appdata/roaming/uv", "/.local/bin/vibe"]) {
        "uv"
    } else if id == "vibe" && (has(&["/site-packages"]) || (has(&["/python"]) && has(&["/scripts/"]))) {
        "pip"
    } else {
        "unknown"
    }
}

/// A file of the agent is held by a running copy of it. On Windows npm reports
/// a locked file as EBUSY or EPERM (its global folder is the user's own, so a
/// real rights problem there is rare): the agent is open in a chat or terminal.
fn is_in_use_error(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("ebusy") || t.contains("resource busy or locked") || (cfg!(windows) && t.contains("eperm"))
}

fn is_permission_error(text: &str) -> bool {
    let t = text.to_lowercase();
    ["eacces", "eperm", "permission denied", "access is denied"].iter().any(|n| t.contains(n))
}

/// Strips the markdown a release-notes bullet carries: links keep their text,
/// emphasis and code ticks go.
fn plain_text(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        match after.find("](").and_then(|mid| after[mid + 2..].find(')').map(|end| (mid, end))) {
            Some((mid, end)) => {
                out.push_str(&rest[..open]);
                out.push_str(&after[..mid]);
                rest = &after[mid + 2 + end + 1..];
            }
            None => {
                out.push_str(&rest[..=open]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out.replace("**", "").replace('`', "").trim().to_string()
}

/// The first few `- ` / `* ` bullets of a release body, as plain text.
fn extract_news(body: &str) -> Vec<String> {
    body.lines()
        .filter_map(|l| {
            let l = l.trim();
            l.strip_prefix("- ").or_else(|| l.strip_prefix("* "))
        })
        .map(plain_text)
        .filter(|l| !l.is_empty())
        .map(|l| if l.chars().count() > NEWS_CHARS { format!("{}…", l.chars().take(NEWS_CHARS - 1).collect::<String>().trim_end()) } else { l })
        .take(NEWS_LINES)
        .collect()
}

// ---- commands ------------------------------------------------------------

/// The official install command of a missing agent.
fn install_command(spec: &Spec, windows_host: bool) -> String {
    match spec.id {
        "claude" if windows_host => "irm https://claude.ai/install.ps1 | iex".into(),
        "claude" => "curl -fsSL https://claude.ai/install.sh | bash".into(),
        "vibe" => format!("uv tool install {PYPI_PACKAGE}"),
        _ => npm_command(spec, None),
    }
}

/// npm package of an older line of the agent that must be removed before the
/// current package can own the same `opencode` bin (OpenCode 1 -> 2).
fn legacy_npm_package(spec: &Spec) -> Option<&'static str> {
    (spec.id == "opencode").then_some("opencode-ai")
}

/// Whether the resolved binary path lives inside the agent's legacy npm package.
fn is_legacy_npm_path(spec: &Spec, path: &str) -> bool {
    let p = path.to_lowercase().replace('\\', "/");
    legacy_npm_package(spec).is_some_and(|pkg| p.contains(&format!("/node_modules/{pkg}/")))
}

fn npm_command(spec: &Spec, latest: Option<&str>) -> String {
    let pkg = spec.npm.unwrap_or(spec.id);
    match latest {
        Some(v) => format!("npm install -g {pkg}@{v}"),
        None => format!("npm install -g {pkg}"),
    }
}

/// The update command for an installed agent and whether Flowcode itself may run it.
/// `legacy` marks an npm install of the old package (see `legacy_npm_package`).
fn update_command(spec: &Spec, source: &str, latest: Option<&str>, legacy: bool) -> (Option<String>, bool) {
    let bin = spec.id;
    match source {
        "npm" => match legacy_npm_package(spec).filter(|_| legacy) {
            Some(old) => (Some(format!("npm uninstall -g {old} && {}", npm_command(spec, latest))), latest.is_some()),
            None => (Some(npm_command(spec, latest)), latest.is_some()),
        },
        "native" => (Some("claude update".into()), true),
        "script" => (Some("opencode upgrade".into()), true),
        "uv" => (Some(format!("uv tool upgrade {PYPI_PACKAGE}")), true),
        "pip" => (Some(format!("pip install -U {PYPI_PACKAGE}")), false),
        "brew" => (Some(format!("brew upgrade {}", spec.brew)), false),
        "winget" => (Some(format!("winget upgrade {bin}")), false),
        "scoop" => (Some(format!("scoop update {bin}")), false),
        _ if spec.npm.is_some() => (Some(npm_command(spec, latest)), false),
        _ => (Some(format!("pip install -U {PYPI_PACKAGE}")), false),
    }
}

// ---- detection -----------------------------------------------------------

/// One agent found on the host or in a distro.
struct Found {
    version: Option<String>,
    source: &'static str,
    /// Installed through the agent's legacy npm package.
    legacy: bool,
}

/// The first line of `where` / `command -v`, preferring a real launcher on
/// Windows (the extensionless npm shim comes first but can't be run).
fn locate_host(bin: &str) -> Option<String> {
    let probe = if cfg!(windows) { format!("where {bin}") } else { format!("command -v {bin}") };
    let out = run_command_blocking_timeout(&probe, &[], VERSION_TIMEOUT).ok().filter(|o| o.status.success())?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let runnable = |l: &&&str| {
        let l = l.to_lowercase();
        l.ends_with(".exe") || l.ends_with(".cmd")
    };
    lines.iter().find(runnable).or(lines.first()).map(|l| l.to_string())
}

fn detect_host(spec: &Spec) -> Option<Found> {
    // The shared install comes first, whatever a login shell makes of PATH.
    if let Some(found) = shared_prefix().and_then(|prefix| detect_shared(spec, &prefix)) {
        return Some(found);
    }
    let located = locate_host(spec.id)?;
    let path = PathBuf::from(&located);
    // A Windows npm shim is a stub next to the package folder, not inside it.
    let shim_has = |pkg: &str| cfg!(windows) && path.parent().is_some_and(|dir| dir.join("node_modules").join(pkg.replace('/', "\\")).exists());
    let legacy_shim = legacy_npm_package(spec).is_some_and(shim_has);
    let npm_shim = legacy_shim || spec.npm.is_some_and(shim_has);
    let (source, legacy) = if npm_shim {
        ("npm", legacy_shim && !spec.npm.is_some_and(shim_has))
    } else {
        let resolved = std::fs::canonicalize(&path).unwrap_or(path);
        let resolved = resolved.to_string_lossy();
        (classify_source(spec.id, &resolved), is_legacy_npm_path(spec, &resolved))
    };
    let version = run_command_blocking_timeout(&format!("{} --version", spec.id), &[], VERSION_TIMEOUT)
        .ok()
        .and_then(|o| parse_version(&flowcode_shared::combined_output(&o)));
    Some(Found { version, source, legacy })
}

/// `wsl.exe [-d distro] --exec bash -lc script`, no console window.
fn wsl_command(distro: Option<&str>, script: &str) -> Command {
    let mut cmd = Command::new("wsl.exe");
    if let Some(distro) = distro {
        cmd.args(["-d", distro]);
    }
    cmd.args(["--exec", "bash", "-lc", script]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(flowcode_shared::CREATE_NO_WINDOW);
    }
    cmd
}

/// Probes `specs` inside the distro with ONE `wsl.exe` start: per installed
/// agent a line `id<TAB>resolved path<TAB>first line of --version`.
fn detect_wsl(specs: &[&Spec], distro: Option<&str>) -> Vec<(&'static str, Found)> {
    // No registered distro: the inbox `wsl.exe` stub would open an installer window.
    if !crate::util::wsl_present() {
        return Vec::new();
    }
    let script = specs
        .iter()
        .map(|s| {
            let id = s.id;
            format!(r#"p=$(command -v {id} 2>/dev/null) && printf '{id}\t%s\t%s\n' "$(readlink -f "$p")" "$("$p" --version 2>&1 | head -n 1)""#)
        })
        .collect::<Vec<_>>()
        .join("\n");
    let mut cmd = wsl_command(distro, &script);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let Some(out) = cmd.spawn().ok().and_then(|c| wait_with_timeout(c, WSL_PROBE_TIMEOUT).ok()) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let mut f = line.splitn(3, '\t');
            let (id, path, ver) = (f.next()?, f.next()?, f.next().unwrap_or(""));
            let spec = spec_of(id)?;
            Some((spec.id, Found { version: parse_version(ver), source: classify_source(id, path), legacy: is_legacy_npm_path(spec, path) }))
        })
        .collect()
}

// ---- registries ----------------------------------------------------------

fn http() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(10))
        .user_agent(concat!("Flowcode/", env!("CARGO_PKG_VERSION")))
        .build()
}

fn get_json(url: &str) -> Option<serde_json::Value> {
    let accept = if url.starts_with("https://api.github.com/") { "application/vnd.github+json" } else { "application/json" };
    let response = http().get(url).set("Accept", accept).call().ok()?;
    serde_json::from_reader(response.into_reader()).ok()
}

/// Latest published version from npm / PyPI (`None`: offline or unexpected answer).
fn fetch_latest(spec: &Spec) -> Option<String> {
    let version = match spec.npm {
        Some(pkg) => get_json(&format!("https://registry.npmjs.org/{}/latest", pkg.replace('/', "%2F")))?.get("version")?.as_str()?.to_string(),
        None => get_json(&format!("https://pypi.org/pypi/{PYPI_PACKAGE}/json"))?.pointer("/info/version")?.as_str()?.to_string(),
    };
    Some(version)
}

/// Release notes page and a few bullets of `latest`; best effort, the page
/// link always comes back.
fn fetch_notes(spec: &Spec, latest: &str) -> (String, Vec<String>) {
    let fallback = format!("https://github.com/{}/releases", spec.repo);
    if spec.tag.is_empty() {
        return (fallback, Vec::new());
    }
    let tag = spec.tag.replace("{v}", latest);
    let Some(release) = get_json(&format!("https://api.github.com/repos/{}/releases/tags/{tag}", spec.repo)) else {
        return (fallback, Vec::new());
    };
    let url = release.get("html_url").and_then(|u| u.as_str()).map(str::to_string).unwrap_or(fallback);
    let news = release.get("body").and_then(|b| b.as_str()).map(extract_news).unwrap_or_default();
    (url, news)
}

// ---- assembling ----------------------------------------------------------

fn outdated(found: &Found, latest: Option<&str>) -> bool {
    matches!((found.version.as_deref(), latest), (Some(i), Some(l)) if is_newer(l, i))
}

/// One report entry. `notes` is only given for an agent that has an update.
fn assemble(spec: &Spec, found: Option<&Found>, latest: Option<&str>, notes: Option<&(String, Vec<String>)>, wsl: bool, distro: Option<&str>) -> AgentVersion {
    let (source, installed, command, can_update) = match found {
        Some(f) => {
            let (command, can_update) = update_command(spec, f.source, latest, f.legacy);
            (f.source, f.version.clone(), command, can_update)
        }
        None => ("missing", None, Some(install_command(spec, cfg!(windows) && !wsl)), false),
    };
    let (mut command, mut can_update, mut can_install) = (command, can_update, false);
    // A headless host installs into its shared prefix, whatever the agent came with.
    if let Some(prefix) = shared_prefix().filter(|_| !wsl) {
        if let Ok(plan) = shared_plan(spec, &prefix, SharedOp::Install(latest)) {
            command = Some(plan.display());
            can_install = true;
            can_update = found.is_some() && (spec.npm.is_none() || latest.is_some());
        } else {
            can_update = false;
        }
    }
    AgentVersion {
        id: spec.id.into(),
        installed,
        present: found.is_some(),
        latest: latest.map(str::to_string),
        source: source.into(),
        can_update,
        command,
        notes_url: notes.map(|n| n.0.clone()).or_else(|| latest.map(|_| format!("https://github.com/{}/releases", spec.repo))),
        news: notes.map(|n| n.1.clone()).unwrap_or_default(),
        wsl,
        wsl_distro: distro.map(str::to_string),
        shared: source == "shared",
        can_install,
    }
}

/// Everything about one agent in one place (host or distro), registry and notes included.
fn evaluate(spec: &'static Spec, wsl: bool, distro: Option<&str>) -> AgentVersion {
    let (found, latest) = std::thread::scope(|s| {
        let latest = s.spawn(|| fetch_latest(spec));
        let found = if wsl { detect_wsl(&[spec], distro).into_iter().next().map(|(_, f)| f) } else { detect_host(spec) };
        (found, latest.join().ok().flatten())
    });
    let notes = found.as_ref().filter(|f| outdated(f, latest.as_deref())).zip(latest.as_deref()).map(|(_, l)| fetch_notes(spec, l));
    assemble(spec, found.as_ref(), latest.as_deref(), notes.as_ref(), wsl, distro)
}

/// The full check: host agents, plus the WSL distro's when one is selected.
/// Each registry is asked once, whichever side has the agent.
fn compute(wsl_shell: Option<&str>) -> AgentVersionsReport {
    let distro = crate::cline::wsl_distro(wsl_shell, None);
    let (hosts, latests, wsl_found) = std::thread::scope(|s| {
        let per_agent: Vec<_> = SPECS.iter().map(|spec| s.spawn(move || (detect_host(spec), fetch_latest(spec)))).collect();
        let wsl = distro.as_ref().map(|d| s.spawn(|| detect_wsl(&SPECS.iter().collect::<Vec<_>>(), d.as_deref())));
        let (mut hosts, mut latests) = (Vec::new(), Vec::new());
        for h in per_agent {
            let (found, latest) = h.join().unwrap_or((None, None));
            hosts.push(found);
            latests.push(latest);
        }
        (hosts, latests, wsl.map(|h| h.join().unwrap_or_default()).unwrap_or_default())
    });
    // Notes once per agent that has an update on either side.
    let notes: Vec<Option<(String, Vec<String>)>> = std::thread::scope(|s| {
        let handles: Vec<_> = SPECS
            .iter()
            .enumerate()
            .map(|(i, spec)| {
                let latest = latests[i].as_deref();
                let needs = hosts[i].iter().chain(wsl_found.iter().filter(|(id, _)| *id == spec.id).map(|(_, f)| f)).any(|f| outdated(f, latest));
                s.spawn(move || latest.filter(|_| needs).map(|l| fetch_notes(spec, l)))
            })
            .collect();
        handles.into_iter().map(|h| h.join().ok().flatten()).collect()
    });
    let mut agents = Vec::new();
    for (i, spec) in SPECS.iter().enumerate() {
        let n = hosts[i].as_ref().filter(|f| outdated(f, latests[i].as_deref())).and(notes[i].as_ref());
        agents.push(assemble(spec, hosts[i].as_ref(), latests[i].as_deref(), n, false, None));
    }
    if let Some(d) = &distro {
        for (i, spec) in SPECS.iter().enumerate() {
            if let Some((_, f)) = wsl_found.iter().find(|(id, _)| *id == spec.id) {
                let n = Some(f).filter(|f| outdated(f, latests[i].as_deref())).and(notes[i].as_ref());
                agents.push(assemble(spec, Some(f), latests[i].as_deref(), n, true, d.as_deref()));
            }
        }
    }
    AgentVersionsReport { checked_at_ms: now_ms(), agents, offline: latests.iter().all(Option::is_none) }
}

// ---- cache ---------------------------------------------------------------

fn cache_path(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_local_data_dir().ok()?.join("agent-updates.json"))
}

fn load_cache(app: &AppHandle) -> Option<Cache> {
    serde_json::from_slice(&std::fs::read(cache_path(app)?).ok()?).ok()
}

/// Saves the report and tells the windows.
fn publish(app: &AppHandle, wsl_shell: Option<String>, report: &AgentVersionsReport) {
    if let Some(path) = cache_path(app) {
        let cache = Cache { wsl_shell, report: report.clone() };
        if let (Some(dir), Ok(bytes)) = (path.parent(), serde_json::to_vec(&cache)) {
            let _ = std::fs::create_dir_all(dir);
            let _ = crate::fs::write_atomic(&path, &bytes);
        }
    }
    let _ = app.emit("agent-versions-changed", report);
}

#[tauri::command]
pub async fn agent_versions(app: AppHandle, force: bool, wsl_shell: Option<String>) -> Result<AgentVersionsReport, String> {
    versions(app, force, wsl_shell).await
}

/// `agent_versions` for callers that are not the webview (the remote protocol).
pub async fn versions(app: AppHandle, force: bool, wsl_shell: Option<String>) -> Result<AgentVersionsReport, String> {
    crate::blocking(move || {
        if !force {
            if let Some(cache) = load_cache(&app) {
                if cache.wsl_shell == wsl_shell && now_ms().saturating_sub(cache.report.checked_at_ms) < CACHE_MAX_AGE_MS {
                    let mut report = cache.report;
                    if crate::headless::active() {
                        refresh_presence(&mut report, |spec| find_host(spec));
                    }
                    return Ok(report);
                }
            }
        }
        let report = compute(wsl_shell.as_deref());
        publish(&app, wsl_shell, &report);
        Ok(report)
    })
    .await
}

/// Where an agent's binary is now, without running it: `Some(source)` when it is there.
fn find_host(spec: &Spec) -> Option<&'static str> {
    if shared_prefix().is_some_and(|prefix| crate::headless::agents_prefix::bin_dir(&prefix).join(spec.id).exists()) {
        return Some("shared");
    }
    let path = PathBuf::from(locate_host(spec.id)?);
    let resolved = std::fs::canonicalize(&path).unwrap_or(path);
    Some(classify_source(spec.id, &resolved.to_string_lossy()))
}

/// Brings `present` of a saved report up to date: on a headless host an agent can be installed or removed well
/// within the report's lifetime. One that appeared has no version until the next full check. WSL entries stay.
fn refresh_presence(report: &mut AgentVersionsReport, find: impl Fn(&Spec) -> Option<&'static str> + Sync) {
    let find = &find;
    std::thread::scope(|s| {
        for agent in report.agents.iter_mut().filter(|a| !a.wsl) {
            s.spawn(move || {
                let Some(spec) = spec_of(&agent.id) else { return };
                let now = find(spec);
                // The rest of the entry (version, source, commands) is rewritten only when it turned around.
                if now.is_some() == (agent.source == "missing") {
                    let found = now.map(|source| Found { version: None, source, legacy: false });
                    *agent = assemble(spec, found.as_ref(), agent.latest.as_deref(), None, false, None);
                }
                agent.present = now.is_some();
            });
        }
    });
}

// ---- update --------------------------------------------------------------

/// Updates running now, keyed `id|wsl|distro`: a second click is refused.
static RUNNING: Mutex<Option<HashSet<String>>> = Mutex::new(None);

struct RunGuard(String);

impl RunGuard {
    fn take(key: String) -> Option<RunGuard> {
        lock(&RUNNING).get_or_insert_with(HashSet::new).insert(key.clone()).then_some(RunGuard(key))
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if let Some(set) = lock(&RUNNING).as_mut() {
            set.remove(&self.0);
        }
    }
}

/// Forwards each line of a pipe to `tx`.
fn pump(pipe: impl Read + Send + 'static, tx: mpsc::Sender<String>) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(pipe);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            if !matches!(reader.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
                break;
            }
            let line = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).chars().take(MAX_LINE_CHARS).collect::<String>();
            if !line.trim().is_empty() && tx.send(line).is_err() {
                break;
            }
        }
    });
}

/// Runs the update, handing each line of its output to `on_line` (at most `MAX_PROGRESS_LINES`).
/// `Err` carries the last lines, `permission:`-prefixed for a rights problem.
fn run_update(mut on_line: impl FnMut(&str), mut cmd: Command) -> Result<(), String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start the update: {e}"))?;
    let (tx, rx) = mpsc::channel();
    if let Some(out) = child.stdout.take() {
        pump(out, tx.clone());
    }
    if let Some(err) = child.stderr.take() {
        pump(err, tx.clone());
    }
    drop(tx);
    let mut tail: VecDeque<String> = VecDeque::new();
    let (mut emitted, mut permission, mut in_use) = (0usize, false, false);
    let mut handle = |line: String| {
        in_use |= is_in_use_error(&line);
        permission |= is_permission_error(&line);
        if emitted < MAX_PROGRESS_LINES {
            emitted += 1;
            on_line(&line);
        }
        if tail.len() == ERROR_TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(line);
    };
    let deadline = Instant::now() + UPDATE_TIMEOUT;
    let status = loop {
        while let Ok(line) = rx.try_recv() {
            handle(line);
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() >= deadline => {
                kill_tree(&mut child);
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => break None,
        }
    };
    // Output that arrived right before the exit.
    while let Ok(line) = rx.recv_timeout(Duration::from_millis(300)) {
        handle(line);
    }
    if status.is_some_and(|s| s.success()) {
        return Ok(());
    }
    let mut message = tail.iter().cloned().collect::<Vec<_>>().join("\n");
    if message.is_empty() {
        message = match status {
            Some(s) => format!("update failed ({s})"),
            None => "update timed out".into(),
        };
    }
    Err(if in_use {
        format!("in-use: {message}")
    } else if permission {
        format!("permission: {message}")
    } else {
        message
    })
}

/// Replaces (or adds) the agent's entry in the saved report.
fn store_entry(app: &AppHandle, fresh: &AgentVersion) {
    let Some(mut cache) = load_cache(app) else { return };
    let same = |a: &AgentVersion| a.id == fresh.id && a.wsl == fresh.wsl && a.wsl_distro == fresh.wsl_distro;
    match cache.agents_mut().iter_mut().find(|a| same(a)) {
        Some(slot) => *slot = fresh.clone(),
        None => cache.agents_mut().push(fresh.clone()),
    }
    publish(app, cache.wsl_shell.clone(), &cache.report);
}

impl Cache {
    fn agents_mut(&mut self) -> &mut Vec<AgentVersion> {
        &mut self.report.agents
    }
}

#[tauri::command]
pub async fn agent_update(app: AppHandle, id: String, wsl: bool, wsl_distro: Option<String>) -> Result<AgentVersion, String> {
    crate::blocking(move || {
        let spec = spec_of(&id).filter(|s| crate::agents::registry::is_known(s.id)).ok_or("unknown agent")?;
        let distro = wsl_distro.as_deref();
        // The distro name is an argv entry, never shell text, but not an option.
        if distro.is_some_and(|d| d.starts_with('-') || d.contains(['\0', '\n'])) || (wsl && !cfg!(windows)) {
            return Err("invalid distro".to_string());
        }
        if wsl && !crate::util::wsl_present() {
            return Err("WSL is not installed on this PC".to_string());
        }
        if !wsl && shared_prefix().is_some() {
            // The host's agents live in one shared prefix: an update of an image copy lands there and shadows it.
            let latest = fetch_latest(spec);
            return shared_apply(&app, spec.id, SharedOp::Install(latest.as_deref()), &mut |line| {
                let _ = app.emit("agent-update-progress", UpdateProgress { id: spec.id, wsl: false, wsl_distro: None, line });
            });
        }
        let _guard = RunGuard::take(format!("{}|{wsl}|{}", spec.id, distro.unwrap_or(""))).ok_or("busy")?;
        let before = evaluate(spec, wsl, distro);
        if !before.can_update {
            return Err("cannot update".to_string());
        }
        let command = before.command.clone().ok_or("cannot update")?;
        let cmd = if wsl { wsl_command(distro, &command) } else { shell_command(&command, &[]) };
        run_update(|line| { let _ = app.emit("agent-update-progress", UpdateProgress { id: spec.id, wsl, wsl_distro: distro, line }); }, cmd)?;
        let fresh = evaluate(spec, wsl, distro);
        store_entry(&app, &fresh);
        let done = match (fresh.installed.as_deref(), fresh.latest.as_deref()) {
            (Some(i), Some(l)) => !is_newer(l, i),
            // No registry answer or version to compare: the exit code is all there is.
            _ => true,
        };
        if done {
            Ok(fresh)
        } else {
            Err(format!("unchanged: {} is still {}, latest is {}", spec.id, fresh.installed.as_deref().unwrap_or("?"), fresh.latest.as_deref().unwrap_or("?")))
        }
    })
    .await
}

// ---- shared install (headless host) --------------------------------------

/// The shared agent prefix of a headless unix host, when it can be used.
fn shared_prefix() -> Option<PathBuf> {
    crate::headless::agents_prefix::available()
}

#[derive(Clone, Copy)]
enum SharedOp<'a> {
    /// Install or update to this version (`None`: the registry's latest).
    Install(Option<&'a str>),
    Uninstall,
}

/// One command of the shared install, run directly (no shell: a login shell would reset PATH).
struct Plan {
    program: String,
    args: Vec<String>,
    envs: Vec<(String, String)>,
}

impl Plan {
    /// The command line, for the report (what Update runs).
    fn display(&self) -> String {
        std::iter::once(self.program.as_str()).chain(self.args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        cmd.args(&self.args).envs(self.envs.iter().map(|(k, v)| (k, v)));
        cmd
    }
}

/// Whether `bin` is a file in some folder of this process's PATH.
fn on_path(bin: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(bin).is_file()))
}

fn shared_plan(spec: &Spec, prefix: &std::path::Path, op: SharedOp) -> Result<Plan, String> {
    let prefix_text = prefix.to_string_lossy().into_owned();
    match spec.npm {
        Some(pkg) => {
            let mut args: Vec<String> = match op {
                SharedOp::Install(_) => vec!["install".into(), "-g".into(), "--prefix".into(), prefix_text, "--no-audit".into(), "--no-fund".into()],
                SharedOp::Uninstall => vec!["uninstall".into(), "-g".into(), "--prefix".into(), prefix_text],
            };
            args.push(match op {
                SharedOp::Install(Some(v)) => format!("{pkg}@{v}"),
                _ => pkg.to_string(),
            });
            Ok(Plan { program: "npm".into(), args, envs: vec![("npm_config_update_notifier".into(), "false".into())] })
        }
        None => {
            if !on_path("uv") {
                return Err("uv is not installed on this server: Vibe cannot be installed here".into());
            }
            let args: Vec<String> = match op {
                SharedOp::Install(Some(v)) => vec!["tool".into(), "install".into(), "--force".into(), format!("{PYPI_PACKAGE}=={v}")],
                SharedOp::Install(None) => vec!["tool".into(), "install".into(), "--force".into(), PYPI_PACKAGE.into()],
                SharedOp::Uninstall => vec!["tool".into(), "uninstall".into(), PYPI_PACKAGE.into()],
            };
            let envs = vec![
                ("UV_TOOL_DIR".into(), crate::headless::agents_prefix::uv_dir(prefix).to_string_lossy().into_owned()),
                ("UV_TOOL_BIN_DIR".into(), crate::headless::agents_prefix::bin_dir(prefix).to_string_lossy().into_owned()),
            ];
            Ok(Plan { program: "uv".into(), args, envs })
        }
    }
}

/// The agent in the prefix's `bin`, with its version.
fn detect_shared(spec: &Spec, prefix: &std::path::Path) -> Option<Found> {
    let bin = crate::headless::agents_prefix::bin_dir(prefix).join(spec.id);
    if !bin.exists() {
        return None;
    }
    let child = Command::new(&bin).arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let version = wait_with_timeout(child, VERSION_TIMEOUT).ok().and_then(|o| parse_version(&flowcode_shared::combined_output(&o)));
    Some(Found { version, source: "shared", legacy: false })
}

/// A version a client names: what a package manager takes after `@` / `==`, nothing that could be an option.
fn version_ok(v: &str) -> bool {
    !v.is_empty() && v.len() <= 64 && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+')) && !v.starts_with(['-', '.'])
}

/// Installs, updates or removes `id` in the shared prefix as the host's own uid, streaming the output to `on_line`.
/// Blocking. Returns the agent's fresh entry (also stored in the saved report, which tells the windows).
fn shared_apply(app: &AppHandle, id: &str, op: SharedOp, on_line: &mut dyn FnMut(&str)) -> Result<AgentVersion, String> {
    let spec = spec_of(id).filter(|s| crate::agents::registry::is_known(s.id)).ok_or("unknown agent")?;
    let prefix = shared_prefix().ok_or("the shared agent install is not available on this host")?;
    if let SharedOp::Install(Some(v)) = op {
        if !version_ok(v) {
            return Err("invalid version".to_string());
        }
    }
    let _guard = RunGuard::take(format!("{}|false|", spec.id)).ok_or("busy")?;
    // OpenCode 1 and 2 both own the `opencode` bin: the old package goes first.
    if let (SharedOp::Install(_), Some(old)) = (op, legacy_npm_package(spec)) {
        if prefix.join("lib").join("node_modules").join(old).exists() {
            let plan = Plan { program: "npm".into(), args: vec!["uninstall".into(), "-g".into(), "--prefix".into(), prefix.to_string_lossy().into_owned(), old.into()], envs: Vec::new() };
            let _ = run_update(&mut *on_line, plan.command());
        }
    }
    let plan = shared_plan(spec, &prefix, op)?;
    run_update(&mut *on_line, plan.command())?;
    let fresh = evaluate(spec, false, None);
    store_entry(app, &fresh);
    Ok(fresh)
}

/// Installs `id` (at `version`, else the latest) into the host's shared prefix. Blocking.
pub fn shared_install(app: &AppHandle, id: &str, version: Option<&str>, on_line: &mut dyn FnMut(&str)) -> Result<AgentVersion, String> {
    shared_apply(app, id, SharedOp::Install(version), on_line)
}

/// Removes `id` from the host's shared prefix. Blocking.
pub fn shared_uninstall(app: &AppHandle, id: &str, on_line: &mut dyn FnMut(&str)) -> Result<AgentVersion, String> {
    shared_apply(app, id, SharedOp::Uninstall, on_line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_versions_from_cli_output() {
        assert_eq!(parse_version("codex-cli 0.168.0").as_deref(), Some("0.168.0"));
        assert_eq!(parse_version("2.4.12 (Claude Code)").as_deref(), Some("2.4.12"));
        assert_eq!(parse_version("vibe 1.4.0\n").as_deref(), Some("1.4.0"));
        assert_eq!(parse_version("cline v3.1.2-beta.4 (x)").as_deref(), Some("3.1.2-beta.4"));
        assert_eq!(parse_version("node 1.2 then 4.5.6").as_deref(), Some("4.5.6"));
        assert_eq!(parse_version("no version"), None);
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("0.169.0", "0.168.9"));
        assert!(is_newer("1.0.0", "0.99.99"));
        assert!(is_newer("0.10.0", "0.9.0"));
        assert!(!is_newer("1.2.3", "1.2.3"));
        assert!(!is_newer("1.2.2", "1.2.3"));
        assert!(!is_newer("1.2.3", "1.2.3-beta.1"));
        assert!(!is_newer("garbage", "1.2.3"));
    }

    #[test]
    fn classifies_sources() {
        let c = classify_source;
        assert_eq!(c("codex", r"C:\Users\u\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js"), "npm");
        assert_eq!(c("gemini", "/usr/lib/node_modules/@google/gemini-cli/dist/index.js"), "npm");
        assert_eq!(c("gemini", "/opt/homebrew/lib/node_modules/@google/gemini-cli/dist/index.js"), "npm");
        assert_eq!(c("claude", r"C:\Users\u\.local\bin\claude.exe"), "native");
        assert_eq!(c("claude", "/home/u/.local/share/claude/versions/2.1.0"), "native");
        assert_eq!(c("claude", r"C:\Users\u\AppData\Local\claude\claude.exe"), "native");
        assert_eq!(c("codex", "/opt/homebrew/Cellar/codex/0.168.0/bin/codex"), "brew");
        assert_eq!(c("codex", "/home/linuxbrew/.linuxbrew/Cellar/codex/1/bin/codex"), "brew");
        assert_eq!(c("opencode", r"C:\Users\u\AppData\Local\Microsoft\WinGet\Links\opencode.exe"), "winget");
        assert_eq!(c("opencode", r"C:\Users\u\AppData\Local\Microsoft\WinGet\Packages\sst.opencode\opencode.exe"), "winget");
        assert_eq!(c("cline", r"C:\Users\u\scoop\shims\cline.exe"), "scoop");
        assert_eq!(c("opencode", "/home/u/.opencode/bin/opencode"), "script");
        assert_eq!(c("vibe", "/home/u/.local/share/uv/tools/mistral-vibe/bin/vibe"), "uv");
        assert_eq!(c("vibe", r"C:\Users\u\AppData\Roaming\uv\tools\mistral-vibe\Scripts\vibe.exe"), "uv");
        assert_eq!(c("vibe", "/usr/lib/python3.12/site-packages/vibe/cli.py"), "pip");
        assert_eq!(c("vibe", r"C:\Python312\Scripts\vibe.exe"), "pip");
        assert_eq!(c("codex", "/usr/local/bin/codex"), "unknown");
        assert_eq!(c("opencode", "/home/u/.local/bin/claude"), "unknown");
    }

    #[test]
    fn extracts_news_bullets() {
        let body = "## What's new\n\n- **Added** `--foo` flag, see [the docs](https://x.y/z)\n* Fixed a crash\n  - nested\nplain line\n-\n- last one\n- fourth";
        assert_eq!(extract_news(body), vec!["Added --foo flag, see the docs", "Fixed a crash", "nested"]);
        let long = format!("- {}", "a".repeat(300));
        assert_eq!(extract_news(&long)[0].chars().count(), NEWS_CHARS);
    }

    #[test]
    fn detects_permission_errors() {
        assert!(is_permission_error("npm ERR! code EACCES"));
        assert!(is_permission_error("Error: EPERM: operation not permitted"));
        assert!(is_permission_error("bash: /usr/lib/x: Permission denied"));
        assert!(is_permission_error("Access is denied."));
        assert!(!is_permission_error("network timeout"));
        assert!(is_in_use_error("npm error code EBUSY"));
        assert!(is_in_use_error("EBUSY: resource busy or locked, rename"));
        assert!(!is_in_use_error("npm error code EACCES"));
        assert!(is_in_use_error("npm error code EBUSY"));
        assert!(is_in_use_error("EBUSY: resource busy or locked, rename"));
        assert!(!is_in_use_error("npm error code EACCES"));
    }

    #[test]
    fn builds_update_commands() {
        let codex = spec_of("codex").unwrap();
        assert_eq!(update_command(codex, "npm", Some("0.169.0"), false), (Some("npm install -g @openai/codex@0.169.0".into()), true));
        assert_eq!(update_command(codex, "npm", None, false).1, false);
        assert_eq!(update_command(codex, "brew", Some("1.0.0"), false), (Some("brew upgrade codex".into()), false));
        assert_eq!(update_command(spec_of("claude").unwrap(), "native", None, false), (Some("claude update".into()), true));
        assert_eq!(update_command(spec_of("vibe").unwrap(), "uv", None, false), (Some("uv tool upgrade mistral-vibe".into()), true));
        assert_eq!(update_command(codex, "unknown", Some("1.0.0"), false), (Some("npm install -g @openai/codex@1.0.0".into()), false));
    }

    #[test]
    fn shared_plans_install_into_the_prefix() {
        let p = std::path::Path::new("/home/.flowcode-agents");
        let codex = shared_plan(spec_of("codex").unwrap(), p, SharedOp::Install(Some("0.169.0"))).unwrap();
        assert_eq!(codex.display(), "npm install -g --prefix /home/.flowcode-agents --no-audit --no-fund @openai/codex@0.169.0");
        let gone = shared_plan(spec_of("codex").unwrap(), p, SharedOp::Uninstall).unwrap();
        assert_eq!(gone.display(), "npm uninstall -g --prefix /home/.flowcode-agents @openai/codex");
        assert!(version_ok("1.2.3-beta.1") && !version_ok("--force") && !version_ok("1 2") && !version_ok(""));
    }

    #[test]
    fn a_saved_report_follows_what_is_installed_now() {
        let codex = spec_of("codex").unwrap();
        let found = Found { version: Some("1.0.0".into()), source: "npm", legacy: false };
        let entry = assemble(codex, Some(&found), None, None, false, None);
        assert!(entry.present);
        let mut report = AgentVersionsReport { checked_at_ms: 0, agents: vec![entry], offline: false };
        // Still there: the version read earlier is kept (an older saved report has no `present`).
        report.agents[0].present = false;
        refresh_presence(&mut report, |_| Some("npm"));
        assert!(report.agents[0].present && report.agents[0].installed.as_deref() == Some("1.0.0"));
        refresh_presence(&mut report, |_| None);
        assert!(!report.agents[0].present && report.agents[0].installed.is_none() && report.agents[0].source == "missing");
        refresh_presence(&mut report, |_| Some("unknown"));
        assert!(report.agents[0].present && report.agents[0].installed.is_none() && report.agents[0].source == "unknown");
    }

    #[test]
    fn opencode_uses_the_v2_package() {
        let oc = spec_of("opencode").unwrap();
        assert_eq!(install_command(oc, false), "npm install -g @opencode/cli");
        assert_eq!(oc.repo, "anomalyco/opencode");
        // Plain install over the current package.
        assert_eq!(update_command(oc, "npm", Some("2.5.1"), false), (Some("npm install -g @opencode/cli@2.5.1".into()), true));
        // OpenCode 1 on npm: remove it first, both bins are `opencode`.
        assert_eq!(
            update_command(oc, "npm", Some("2.5.1"), true),
            (Some("npm uninstall -g opencode-ai && npm install -g @opencode/cli@2.5.1".into()), true)
        );
        assert!(is_legacy_npm_path(oc, "/usr/lib/node_modules/opencode-ai/bin/opencode"));
        assert!(is_legacy_npm_path(oc, r"C:\npm\node_modules\opencode-ai\bin\opencode.exe"));
        assert!(!is_legacy_npm_path(oc, "/usr/lib/node_modules/@opencode/cli/bin/opencode.exe"));
        assert!(!is_legacy_npm_path(spec_of("codex").unwrap(), "/usr/lib/node_modules/opencode-ai/bin/opencode"));
    }
}
