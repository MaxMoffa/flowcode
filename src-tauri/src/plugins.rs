use flowcode_shared::i18n::tr;
use flowcode_shared::{combined_output, run_command_blocking};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// The plugin "standard": a small declarative JSON file. `action` picks from a
/// fixed vocabulary, but several of those actions take a `command`, which is a
/// shell line the app runs when the shortcut is clicked - so a plugin file is
/// as trusted as a script, and dropping an unknown one in the plugins folder
/// is a code-execution risk. Full schema and examples: PLUGINS.md at the repo
/// root.
#[derive(Serialize, Deserialize, Clone)]
pub struct PluginButtonManifest {
    pub label: String,
    /// Same vocabulary as `PluginManifest::action`, minus "dialog".
    pub action: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub message: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PluginManifest {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
    /// One of "newTerminal" | "clearTerminal" | "toggleSidebar" |
    /// "toggleAgentsSidebar" | "runCommand" | "notify" | "dialog" |
    /// "commandOutput" | "openInVsCode" | "toggleBrowser" - see `PluginAction` in
    /// src/plugins/types.ts.
    pub action: String,
    /// runCommand: typed into the active terminal exactly as if the user had
    /// typed it themselves. commandOutput: run headlessly (no terminal,
    /// no stdin) and its combined stdout/stderr shown in a popup.
    #[serde(default)]
    pub command: String,
    /// notify: the toast text. dialog: the body text.
    #[serde(default)]
    pub message: String,
    /// dialog only - defaults to `label` client-side if omitted.
    #[serde(default)]
    pub title: String,
    /// dialog only.
    #[serde(default)]
    pub buttons: Vec<PluginButtonManifest>,
    /// SVG path `d` data for a single <path>, drawn in a fixed-size icon
    /// frame - deliberately not a full arbitrary SVG/HTML string.
    #[serde(default)]
    pub icon: String,
}

pub(crate) fn plugins_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?.join("plugins");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Keeps ids filesystem-safe and prevents path traversal - a manifest's id
/// becomes its filename.
fn sanitize_id(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect()
}

#[tauri::command]
pub async fn list_plugins(app: AppHandle) -> Result<Vec<PluginManifest>, String> {
    crate::blocking(move || list_plugins_blocking(app)).await
}

pub(crate) fn list_plugins_blocking(app: AppHandle) -> Result<Vec<PluginManifest>, String> {
    let dir = plugins_dir(&app)?;
    let mut plugins = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let Ok(entry) = entry else { continue };
        if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        match std::fs::read_to_string(entry.path()) {
            Ok(contents) => match serde_json::from_str::<PluginManifest>(&contents) {
                Ok(manifest) => plugins.push(manifest),
                Err(e) => eprintln!("plugins: skipping invalid plugin file {name}: {e}"),
            },
            Err(e) => eprintln!("plugins: couldn't read plugin file {name}: {e}"),
        }
    }
    plugins.sort_by_key(|p| p.label.to_lowercase());
    Ok(plugins)
}

/// The file in `dir` whose manifest id is `id` - its name can differ from the
/// sanitized id (hand-written or imported plugins), so the name alone can't be
/// trusted to find it.
fn find_plugin_file(dir: &std::path::Path, id: &str) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
        .find(|p| {
            std::fs::read_to_string(p)
                .ok()
                .and_then(|c| serde_json::from_str::<PluginManifest>(&c).ok())
                .is_some_and(|m| m.id == id)
        })
}

#[tauri::command]
pub async fn save_plugin(app: AppHandle, plugin: PluginManifest) -> Result<(), String> {
    crate::blocking(move || save_plugin_blocking(app, plugin)).await
}

fn save_plugin_blocking(app: AppHandle, mut plugin: PluginManifest) -> Result<(), String> {
    let dir = plugins_dir(&app)?;
    // An existing plugin is rewritten in its own file, under its own id.
    let path = match find_plugin_file(&dir, &plugin.id) {
        Some(existing) => existing,
        None => {
            let id = sanitize_id(&plugin.id);
            if id.is_empty() {
                return Err(tr("Id del plugin non valido", "Invalid plugin id").to_string());
            }
            plugin.id = id.clone();
            dir.join(format!("{id}.json"))
        }
    };
    let contents = serde_json::to_string_pretty(&plugin).map_err(|e| e.to_string())?;
    crate::fs::write_atomic(&path, contents.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_plugin(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking(move || delete_plugin_blocking(app, id)).await
}

fn delete_plugin_blocking(app: AppHandle, id: String) -> Result<(), String> {
    let dir = plugins_dir(&app)?;
    let path = find_plugin_file(&dir, &id).unwrap_or_else(|| dir.join(format!("{}.json", sanitize_id(&id))));
    std::fs::remove_file(path).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct CliStatus {
    installed: bool,
    logged_in: bool,
}

/// Whether `claude`/`codex` resolve on PATH at all. Deliberately not "try to
/// run the CLI and see if it errors": on Windows that error text ("'claude'
/// is not recognized as an internal or external command") comes back in the
/// OS's own display language - Italian on this machine - so matching it
/// would silently break for anyone not on an English Windows install.
/// `where`/`command -v` report found-or-not purely via exit code, no text
/// parsing, no locale dependency.
pub(crate) fn cli_is_installed(cli: &str) -> bool {
    let probe = if cfg!(windows) { format!("where {cli}") } else { format!("command -v {cli}") };
    run_command_blocking(&probe).map(|o| o.status.success()).unwrap_or(false)
}

/// Gemini also authenticates from the inherited environment (an API key, or
/// Vertex AI), which leaves no file in its config folder.
fn gemini_env_auth() -> bool {
    let set = |key: &str| std::env::var(key).is_ok_and(|v| !v.trim().is_empty());
    set("GEMINI_API_KEY") || set("GOOGLE_API_KEY")
        || std::env::var("GOOGLE_GENAI_USE_VERTEXAI").is_ok_and(|v| v.eq_ignore_ascii_case("true") || v == "1")
}

/// Best-effort login check for a plugin's CLI, used to decide whether
/// clicking its shortcut should offer to install/log in first instead of
/// just launching it. Claude Code's `claude auth status` prints clean JSON
/// (`{"loggedIn": true/false, ...}`) - Codex has no equivalent structured
/// output, so `codex login status` is matched against the literal English
/// "Not logged in" text it's documented to print (same kind of heuristic
/// src/plugins/codexStatus.ts already uses against Codex's interactive
/// screen - there's no more reliable signal available for it).
pub(crate) fn cli_is_logged_in(app: &AppHandle, cli: &str, profile: Option<&str>) -> bool {
    let envs = crate::profiles::env_for_cli(app, profile, cli);
    match cli {
        "claude" => run_status_command("claude auth status", &envs)
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
            .and_then(|v| v.get("loggedIn").and_then(|b| b.as_bool()))
            .unwrap_or(false),
        "codex" => run_status_command("codex login status", &envs)
            .ok()
            .is_some_and(|o| o.status.success() && !combined_output(&o).to_lowercase().contains("not logged in")),
        // Vibe has no status command: it's "signed in" once a Mistral API key
        // is set - `vibe --setup` saves it to the OS keyring, or to
        // `<vibe home>/.env` when the keyring is off (named profiles).
        "vibe" => {
            let home = crate::profiles::dirs(app, profile).map(|d| d.vibe);
            crate::vibe::has_api_key(home.as_deref(), profile.is_none())
        }
        // Gemini signs in from its own first-run screen (Google account or
        // API key), so a missing sign-in must never block launching it: being
        // installed is enough. Profiles' real sign-in state is file-based
        // (see `gemini::has_login`).
        "gemini" => crate::profiles::dirs(app, profile).is_some_and(|d| crate::gemini::has_login(&d.gemini))
            || crate::provider_auth_keys::has_key(app, cli, profile)
            // Inherited key or Vertex setup: still valid unless a Flowcode
            // method is saved (its env then blanks these variables).
            || (crate::provider_auth_keys::method(app, cli, profile).is_none() && gemini_env_auth()),
        // Credentials sit in OpenCode's sqlite: ask the CLI. Named profiles
        // need `--standalone` or the shared background service answers.
        "opencode" => crate::opencode::is_logged_in(&envs, profile.is_some(), STATUS_TIMEOUT) == Some(true),
        // Cline keeps its login in `providers.json` (file-based, like Gemini).
        "cline" => crate::profiles::dirs(app, profile).is_some_and(|d| crate::cline::has_login(&d.cline)),
        _ => false,
    }
}

/// A browser login must be verified without accepting an existing API key.
pub(crate) fn cli_browser_is_logged_in(app: &AppHandle, cli: &str, profile: Option<&str>, envs: &[(String, String)]) -> bool {
    match cli {
        "claude" => run_status_command("claude auth status", envs)
            .ok().filter(|output| output.status.success())
            .and_then(|output| serde_json::from_slice::<serde_json::Value>(&output.stdout).ok())
            .is_some_and(|status| claude_billing_mode(&status) == "subscription"),
        "codex" => run_status_command("codex login status", envs)
            .ok().is_some_and(|output| output.status.success() && codex_billing_mode(&combined_output(&output)) == "subscription"),
        "opencode" => crate::opencode::is_logged_in(envs, profile.is_some(), STATUS_TIMEOUT) == Some(true),
        "cline" => crate::profiles::dirs(app, profile).is_some_and(|d| crate::cline::has_account_login(&d.cline)),
        "gemini" => crate::profiles::dirs(app, profile).is_some_and(|dirs| {
            let path = dirs.gemini.join(".gemini/oauth_creds.json");
            if !std::fs::metadata(&path).is_ok_and(|metadata| metadata.is_file() && metadata.len() <= 64 * 1024) { return false; }
            std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                .is_some_and(|credentials| ["access_token", "refresh_token"].iter().any(|key| credentials[*key].as_str().is_some_and(|token| !token.is_empty())))
        }),
        _ => false,
    }
}

/// How long a CLI's status command may run: `claude auth status` and
/// `codex login status` can hang on the network, and this runs on a poll.
const STATUS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// A status command run with extra environment variables on the child - how
/// it is pointed at an account profile's own folders - killed after
/// `STATUS_TIMEOUT`.
fn run_status_command(command: &str, envs: &[(String, String)]) -> std::io::Result<std::process::Output> {
    flowcode_shared::run_command_blocking_timeout(command, envs, STATUS_TIMEOUT)
}

/// Checked before a "runCommand" shortcut for a known CLI (Claude Code,
/// Codex) actually launches it - lets the frontend offer a one-click
/// install/login in a fresh terminal instead of the shortcut just silently
/// doing nothing (or, for Codex, launching straight into its interactive
/// login prompt with no explanation).
#[tauri::command]
pub async fn check_cli_status(app: AppHandle, cli: String, profile: Option<String>) -> Result<CliStatus, String> {
    // `cli` ends up inside a shell command line - only the names this knows.
    if !crate::agents::registry::is_known(&cli) {
        return Ok(CliStatus { installed: false, logged_in: false });
    }
    crate::blocking(move || {
        let installed = cli_is_installed(&cli);
        let logged_in = installed && cli_is_logged_in(&app, &cli, profile.as_deref());
        Ok(CliStatus { installed, logged_in })
    })
    .await
}

/// How a CLI is paid for, as far as its own status command tells:
/// `"subscription"` (a Claude / ChatGPT plan, with usage limits to show),
/// `"api"` (billed per token - an API key, or for Claude Code a cloud
/// provider such as Bedrock or Vertex - with spend to show instead) or
/// `"unknown"` (signed out, not installed, unreadable). Decides which popup
/// the CLI's shortcut shows - see src/plugins/usage.ts.
#[tauri::command]
pub async fn cli_billing_mode(
    app: AppHandle,
    cli: String,
    profile: Option<String>,
) -> Result<&'static str, String> {
    crate::blocking(move || {
        let envs = crate::profiles::env_for_cli(&app, profile.as_deref(), &cli);
        Ok(match cli.as_str() {
            "claude" => run_status_command("claude auth status", &envs)
                .ok()
                .and_then(|o| serde_json::from_slice::<serde_json::Value>(&o.stdout).ok())
                .map_or("unknown", |status| claude_billing_mode(&status)),
            "codex" => run_status_command("codex login status", &envs)
                .ok()
                .map_or("unknown", |o| codex_billing_mode(&combined_output(&o))),
            "vibe" => "api",
            // Gemini: a Google plan or an API key, not told apart from outside.
            "gemini" => "unknown",
            _ => "unknown",
        })
    })
    .await
}

/// From `claude auth status`'s JSON: signed in through claude.ai (a Pro /
/// Max / Team plan) is a subscription; any other signed-in method - an API
/// key, a token, a cloud provider - is billed per token.
fn claude_billing_mode(status: &serde_json::Value) -> &'static str {
    if status.get("loggedIn").and_then(|v| v.as_bool()) != Some(true) {
        return "unknown";
    }
    let method = status.get("authMethod").and_then(|v| v.as_str()).unwrap_or_default();
    let provider = status.get("apiProvider").and_then(|v| v.as_str()).unwrap_or("firstParty");
    if method == "claude.ai" && provider == "firstParty" {
        "subscription"
    } else {
        "api"
    }
}

/// From `codex login status`: "Logged in using ChatGPT" is a plan, "Logged
/// in using an API key" is billed per token. English text matched on
/// purpose - it's Codex's own wording, not the OS's (see `cli_is_logged_in`).
fn codex_billing_mode(output: &str) -> &'static str {
    let text = output.to_lowercase();
    if text.contains("not logged in") {
        "unknown"
    } else if text.contains("api key") {
        "api"
    } else if text.contains("chatgpt") {
        "subscription"
    } else {
        "unknown"
    }
}

/// Runs a plugin's `commandOutput` command headlessly and returns its
/// combined stdout+stderr for display in a popup. Still just the same fixed
/// action vocabulary as everything else: the command text comes from a
/// manifest field, never from anywhere else. The webview only names the
/// plugin (and, for a dialog's button, which one): the command is read from
/// the installed manifest on disk, so a compromised page can't run arbitrary
/// strings through here.
#[tauri::command]
pub async fn run_plugin_command(app: AppHandle, plugin_id: String, button: Option<usize>) -> Result<String, String> {
    let dir = plugins_dir(&app)?;
    let not_found = || tr("Plugin non trovato", "Plugin not found").to_string();
    let manifest: PluginManifest = {
        let id = plugin_id.clone();
        let raw = crate::blocking(move || {
            let path = find_plugin_file(&dir, &id).ok_or_else(|| tr("Plugin non trovato", "Plugin not found").to_string())?;
            std::fs::read_to_string(path).map_err(|e| e.to_string())
        })
        .await?;
        serde_json::from_str(&raw).map_err(|e| e.to_string())?
    };
    let (action, command) = match button {
        Some(i) => {
            let b = manifest.buttons.get(i).ok_or_else(not_found)?;
            (b.action.as_str(), b.command.clone())
        }
        None => (manifest.action.as_str(), manifest.command.clone()),
    };
    if action != "commandOutput" || command.trim().is_empty() {
        return Err(tr("Il plugin non ha un comando da eseguire", "The plugin has no command to run").to_string());
    }
    flowcode_shared::run_command_for_display(command).await
}

/// Whether `codex` has to be launched with `--no-daemon` from this app: on
/// Windows, whenever the installed Codex knows the flag (older versions have
/// no daemon, so nothing to disable, and reject unknown flags outright).
///
/// The daemon (Codex's shared background server) runs detached, with no
/// console of its own, so every console program it starts for a session -
/// MCP servers, `node_repl`, `codex-code-mode-host.exe` - gets a brand-new
/// console window (a Windows Terminal one, where that's the default
/// terminal) popping up over the app. Without it they're children of the
/// `codex` in the tab and share its pseudoconsole instead, invisibly. It also
/// covers hosts whose Job Object forbids breakaway, where Codex refuses to
/// start the daemon at all ("host Job Object prevents daemon detachment").
#[tauri::command]
pub async fn codex_needs_no_daemon() -> Result<bool, String> {
    crate::blocking(|| {
        if !cfg!(target_os = "windows") {
            return Ok(false);
        }
        Ok(run_command_blocking("codex --help")
            .map(|o| combined_output(&o).contains("--no-daemon"))
            .unwrap_or(false))
    })
    .await
}

/// What `open_in_vscode` fails with when no VS Code install can be found -
/// matched by the frontend to show its own translated message instead of
/// this raw text.
const VSCODE_NOT_FOUND: &str = "vscode-not-found";

/// VS Code's own executable: on Windows `Code.exe` (a GUI program, so
/// launching it directly never flashes a console the way going through
/// `code.cmd` would), elsewhere the bundled `code` CLI. Looked up on PATH
/// first, then in the standard install locations - an app started from the
/// Start menu can have a PATH older than the VS Code install.
#[cfg(target_os = "windows")]
fn find_vscode() -> Option<PathBuf> {
    // `where code` finds `<install>\bin\code.cmd`; Code.exe sits one level up.
    let from_path = run_command_blocking("where code.cmd")
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .filter_map(|line| PathBuf::from(line.trim()).parent()?.parent().map(|dir| dir.join("Code.exe")))
                .find(|exe| exe.is_file())
        });
    from_path.or_else(|| {
        ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"]
            .iter()
            .filter_map(std::env::var_os)
            .map(|base| {
                let base = PathBuf::from(base);
                // Per-user installs land in %LOCALAPPDATA%\Programs.
                let base = if base.ends_with("Local") { base.join("Programs") } else { base };
                base.join("Microsoft VS Code").join("Code.exe")
            })
            .find(|exe| exe.is_file())
    })
}

#[cfg(not(target_os = "windows"))]
fn find_vscode() -> Option<PathBuf> {
    let from_path = run_command_blocking("command -v code")
        .ok()
        .filter(|o| o.status.success())
        .map(|o| PathBuf::from(String::from_utf8_lossy(&o.stdout).trim()))
        .filter(|p| p.is_file());
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let candidates = [
        PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
        home.join("Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
        PathBuf::from("/usr/bin/code"),
        PathBuf::from("/usr/local/bin/code"),
        PathBuf::from("/snap/bin/code"),
    ];
    from_path.or_else(|| candidates.into_iter().find(|p| p.is_file()))
}

/// The built-in "Apri in VS Code" feature: opens `folder` in VS Code, or
/// fails with `VSCODE_NOT_FOUND` when it isn't installed. With `wsl_distro`,
/// `folder` is a Linux path inside that distro and opens through VS Code's
/// WSL remote, like `code .` typed in a WSL shell - not as a
/// `\wsl.localhost\...` share, which VS Code only opens behind a warning.
#[tauri::command]
pub async fn open_in_vscode(folder: String, wsl_distro: Option<String>) -> Result<(), String> {
    // Never a folder VS Code could read as one of its options (`--inspect`,
    // `--install-extension`, ...): only absolute paths come here today, but
    // an argument starting with `-` must not reach it whatever the caller.
    if folder.is_empty() || folder.starts_with('-') {
        return Err(format!("Not a folder: {folder}"));
    }
    crate::blocking(move || {
        let exe = find_vscode().ok_or_else(|| VSCODE_NOT_FOUND.to_string())?;
        let mut command = std::process::Command::new(exe);
        if let Some(distro) = wsl_distro.filter(|d| !d.is_empty()) {
            command.args(["--remote", &format!("wsl+{distro}")]);
        }
        command
            .arg(&folder)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{claude_billing_mode, codex_billing_mode};

    #[test]
    fn tells_a_plan_from_pay_per_use() {
        let status = |method: &str, provider: &str| {
            serde_json::json!({ "loggedIn": true, "authMethod": method, "apiProvider": provider })
        };
        assert_eq!(claude_billing_mode(&status("claude.ai", "firstParty")), "subscription");
        assert_eq!(claude_billing_mode(&status("api_key", "firstParty")), "api");
        assert_eq!(claude_billing_mode(&status("claude.ai", "bedrock")), "api");
        assert_eq!(claude_billing_mode(&serde_json::json!({ "loggedIn": false })), "unknown");
        assert_eq!(codex_billing_mode("Logged in using ChatGPT"), "subscription");
        assert_eq!(codex_billing_mode("Logged in using an API key - sk-proj-***"), "api");
        assert_eq!(codex_billing_mode("Not logged in"), "unknown");
    }
}
