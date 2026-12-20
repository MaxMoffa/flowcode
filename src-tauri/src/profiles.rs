//! Account profiles: run Claude Code, Codex CLI and Mistral Vibe under a
//! separate account. Each CLI keeps its whole state (login, settings,
//! sessions, usage) in one folder picked by an env var, so a profile is just
//! three private folders plus the env vars pointing the CLIs at them.
//!
//! The implicit "default" profile (no env vars, the CLIs' normal folders) is
//! never stored: it is `None` / an absent id everywhere.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use tauri::{AppHandle, Manager};

use crate::util::lock;

/// A named account profile, as stored in `profiles.json`.
#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub color: String,
    /// Ordered accounts (agent + account) of this profile; see `Entry`. Empty =
    /// derived from the signed-in CLIs, as before multi-account existed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<Entry>,
}

/// The CLIs a profile can hold accounts for, in the order auto-derived entries
/// are listed.
const CLIS: [&str; 6] = ["claude", "codex", "gemini", "vibe", "opencode", "cline"];

fn default_true() -> bool {
    true
}

/// One account of one agent inside a profile. `account` is `"main"` (the
/// profile's own folder for that CLI, so no path ever changed) or `aN` (an
/// extra account living under `accounts/<cli>/<aN>/`). The list order is the
/// rotation order.
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq)]
pub struct Entry {
    pub cli: String,
    pub account: String,
    /// Whether rotation at a usage limit may switch to this account.
    #[serde(default = "default_true")]
    pub rotate: bool,
    /// A main account the user removed from the list: kept in the store so it
    /// isn't re-added while its CLI is still signed in. Never shown nor rotated to.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

/// Profile ref:the string every backend API takes as `profile`. A plain id (or
/// `None`) is the profile's main account, exactly as before. An extra account
/// is `"<base>@<cli>.<acc>"`, with an empty base for the default profile
/// (`"@claude.a2"`). Profile ids never contain `@`, so there is no collision.
/// A suffix that doesn't parse leaves the whole string as a plain id, which then
/// fails the usual "unknown profile" checks.
pub(crate) fn parse_ref(profile: Option<&str>) -> (Option<&str>, Option<(&str, &str)>) {
    let Some(p) = profile else { return (None, None) };
    if let Some((base, suffix)) = p.rsplit_once('@') {
        if let Some((cli, acc)) = suffix.split_once('.') {
            if CLIS.contains(&cli) && valid_account_id(acc) {
                return (Some(base).filter(|b| !b.is_empty()), Some((cli, acc)));
            }
        }
    }
    (Some(p), None)
}

pub(crate) fn make_ref(base: Option<&str>, cli: &str, acc: &str) -> String {
    format!("{}@{cli}.{acc}", base.unwrap_or(""))
}

/// `a` + 1-3 digits (`"main"` is not an extra account id).
fn valid_account_id(acc: &str) -> bool {
    acc.len() >= 2 && acc.len() <= 4 && acc.starts_with('a') && acc[1..].bytes().all(|b| b.is_ascii_digit())
}

/// The three folders a profile's CLIs use. For the default profile they are the
/// CLIs' own defaults, honouring CLAUDE_CONFIG_DIR / CODEX_HOME / VIBE_HOME if
/// Flowcode's own process env has them (same lookups as spend.rs / vibe.rs).
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct ProfileDirs {
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub vibe: PathBuf,
    /// Gemini CLI's `GEMINI_CLI_HOME`: the folder it creates `.gemini` in.
    pub gemini: PathBuf,
    /// OpenCode's config folder (`OPENCODE_CONFIG_DIR` for a named profile).
    pub opencode_config: PathBuf,
    /// OpenCode's sqlite database (sessions and credentials; `OPENCODE_DB`).
    pub opencode_db: PathBuf,
    /// Cline's config folder (`CLINE_DIR`): data, settings, sessions.
    pub cline: PathBuf,
}

/// On-disk shape of `profiles.json`.
#[derive(serde::Serialize, serde::Deserialize, Default, Clone)]
struct Store {
    #[serde(default)]
    profiles: Vec<Profile>,
    /// Normalized project path (see `norm_key`) -> profile id.
    #[serde(default)]
    project_defaults: HashMap<String, String>,
    /// The default profile's entries (it has no `Profile` record).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    default_entries: Vec<Entry>,
}

#[derive(serde::Serialize)]
pub struct LoginState {
    pub claude: bool,
    pub codex: bool,
    pub vibe: bool,
    pub gemini: bool,
    pub opencode: bool,
    pub cline: bool,
}

#[derive(serde::Serialize)]
pub struct ProfileInfo {
    pub id: String,
    pub name: String,
    pub color: String,
    /// `<app_config_dir>/profiles/<id>`.
    pub dir: String,
    pub logged_in: LoginState,
    pub accounts: Accounts,
    pub entries: Vec<EntryInfo>,
}

/// An `Entry` with what the UI needs to show it.
#[derive(serde::Serialize)]
pub struct EntryInfo {
    pub cli: String,
    pub account: String,
    /// The profile ref to launch it with: the base id for a main account
    /// (`None` = main of the default profile), `make_ref` for an extra one.
    #[serde(rename = "ref")]
    pub ref_id: Option<String>,
    pub rotate: bool,
    pub logged_in: bool,
    pub ident: Option<AccountIdent>,
}

/// Who a CLI is signed in as, read off its files: the email of an account
/// login, or the last characters of an API key. Never the key itself.
#[derive(serde::Serialize, Clone)]
pub struct AccountIdent {
    /// "account" or "apiKey".
    pub kind: &'static str,
    /// account: the email. apiKey: "…" + the key's last 4 chars, `None` when unknown.
    pub label: Option<String>,
    /// Claude's organization, Codex's ChatGPT plan, Vibe's plan.
    pub detail: Option<String>,
}

#[derive(serde::Serialize, Default)]
pub struct Accounts {
    pub claude: Option<AccountIdent>,
    pub codex: Option<AccountIdent>,
    pub vibe: Option<AccountIdent>,
    pub gemini: Option<AccountIdent>,
    pub cline: Option<AccountIdent>,
}

#[derive(serde::Serialize)]
pub struct ProfilesState {
    pub profiles: Vec<ProfileInfo>,
    pub project_defaults: HashMap<String, String>,
    /// The default profile's login state; `None` when the home folder can't be found.
    pub default_logged_in: Option<LoginState>,
    /// Who the default profile's CLIs are signed in as.
    pub default_accounts: Option<Accounts>,
    pub default_entries: Vec<EntryInfo>,
}

/// Where the profiles live: the app's config folder, or - for an account of a headless host - a folder of its own in
/// its home (profiles are per account there, see `homectx`).
fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    match crate::homectx::current() {
        Some(home) => crate::homectx::confined(&home.join(".config").join("flowcode")).ok_or_else(|| "path outside your folder".to_string()),
        None => app.path().app_config_dir().map_err(|e| e.to_string()),
    }
}

fn store_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("profiles.json"))
}

fn profiles_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("profiles"))
}

/// Serializes the load-modify-save of every command that changes the store,
/// so two of them can't each save over the other's change.
static STORE_LOCK: Mutex<()> = Mutex::new(());

/// The store as last read, with the file's mtime then.
static LOADED: Mutex<Option<(PathBuf, Option<SystemTime>, Store)>> = Mutex::new(None);

/// Read on every call (other modules call in from anywhere, polling), but
/// parsed again only when the file's mtime changed: a missing or corrupt file
/// just means no extra profiles.
fn load(app: &AppHandle) -> Store {
    let Ok(path) = store_path(app) else { return Store::default() };
    let mtime = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
    if let Some((from, at, store)) = lock(&LOADED).as_ref() {
        if mtime.is_some() && *at == mtime && *from == path {
            return store.clone();
        }
    }
    let store: Store = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    *lock(&LOADED) = Some((path, mtime, store.clone()));
    store
}

/// Written atomically (see `fs::write_atomic`), so a crash mid-write can never
/// leave a half-written (and then silently discarded) profiles list.
fn save(app: &AppHandle, store: &Store) -> Result<(), String> {
    let path = store_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let written = crate::fs::write_atomic(&path, json.as_bytes()).map_err(|e| e.to_string());
    // Dropped after the write: the file's mtime may not have moved yet.
    *lock(&LOADED) = None;
    written
}

fn env_dir(var: &str) -> Option<PathBuf> {
    // An account of a headless host has its own folders, whatever the host's environment says.
    std::env::var_os(var).filter(|v| !v.is_empty()).filter(|_| !crate::homectx::active()).map(PathBuf::from)
}

/// The CLIs' own folders, as they would resolve for Flowcode's process.
pub(crate) fn default_dirs() -> Option<ProfileDirs> {
    let home = crate::fs::user_home()?;
    // OpenCode follows the XDG base dirs on Linux/macOS; on Windows it uses the
    // home-relative layout regardless.
    let xdg = |var: &str, rel: &[&str]| {
        let base = if cfg!(windows) { None } else { env_dir(var).filter(|p| p.is_absolute()) };
        base.unwrap_or_else(|| rel.iter().fold(home.clone(), |p, s| p.join(s)))
    };
    let (config_rel, data_rel): (&[&str], &[&str]) = (&[".config"], &[".local", "share"]);
    Some(ProfileDirs {
        claude: env_dir("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home.join(".claude")),
        codex: env_dir("CODEX_HOME").unwrap_or_else(|| home.join(".codex")),
        vibe: crate::vibe::vibe_home()?,
        opencode_config: xdg("XDG_CONFIG_HOME", config_rel).join("opencode"),
        opencode_db: xdg("XDG_DATA_HOME", data_rel).join("opencode").join("opencode.db"),
        cline: env_dir("CLINE_DIR").unwrap_or_else(|| home.join(".cline")),
        gemini: env_dir("GEMINI_CLI_HOME").unwrap_or(home),
    })
}

/// `d` as an account of a headless host may have it: a folder that leads out of its home (a link it made to
/// somebody else's) is replaced by one that is not there, so nothing reads through it. Unchanged anywhere else.
fn held(mut d: ProfileDirs) -> ProfileDirs {
    let Some(home) = crate::homectx::current() else { return d };
    let nowhere = home.join(".flowcode-unreachable");
    for dir in [&mut d.claude, &mut d.codex, &mut d.vibe, &mut d.gemini, &mut d.opencode_config, &mut d.opencode_db, &mut d.cline] {
        if crate::homectx::confined(dir).is_none() {
            *dir = nowhere.clone();
        }
    }
    d
}

fn profile_dirs(root: &Path, id: &str) -> ProfileDirs {
    let base = root.join(id);
    ProfileDirs { claude: base.join("claude"), codex: base.join("codex"), vibe: base.join("vibe"), gemini: base.join("gemini"),
        opencode_config: base.join("opencode").join("config"),
        opencode_db: base.join("opencode").join("opencode.db"),
        cline: base.join("cline"),
    }
}

/// Folder of an extra account: `<profiles>/<base or "_default">/accounts/<cli>/<acc>`.
fn account_root(root: &Path, base: Option<&str>, cli: &str, acc: &str) -> PathBuf {
    root.join(base.unwrap_or("_default")).join("accounts").join(cli).join(acc)
}

/// `main` with only `cli`'s folder(s) swapped for the account folder `r`.
fn account_dirs(r: &Path, cli: &str, mut main: ProfileDirs) -> ProfileDirs {
    match cli {
        "claude" => main.claude = r.to_path_buf(),
        "codex" => main.codex = r.to_path_buf(),
        "vibe" => main.vibe = r.to_path_buf(),
        "gemini" => main.gemini = r.to_path_buf(),
        "cline" => main.cline = r.to_path_buf(),
        "opencode" => {
            main.opencode_config = r.join("config");
            main.opencode_db = r.join("opencode.db");
        }
        _ => {}
    }
    main
}

fn store_entries<'a>(store: &'a Store, base: Option<&str>) -> Option<&'a Vec<Entry>> {
    match base {
        None => Some(&store.default_entries),
        Some(id) => store.profiles.iter().find(|p| p.id == id).map(|p| &p.entries),
    }
}

fn store_entries_mut<'a>(store: &'a mut Store, base: Option<&str>) -> Result<&'a mut Vec<Entry>, String> {
    match base {
        None => Ok(&mut store.default_entries),
        Some(id) => store.profiles.iter_mut().find(|p| p.id == id).map(|p| &mut p.entries).ok_or_else(|| "Unknown profile".to_string()),
    }
}

/// The folders of `profile` (a profile ref, `None` = default). `None` back when
/// the home folder can't be found, the id is unknown, or the ref names an
/// account that has no entry in the store.
pub fn dirs(app: &AppHandle, profile: Option<&str>) -> Option<ProfileDirs> {
    dirs_unheld(app, profile).map(held)
}

fn dirs_unheld(app: &AppHandle, profile: Option<&str>) -> Option<ProfileDirs> {
    let (base, acc) = parse_ref(profile);
    let store = load(app);
    let root = profiles_root(app).ok();
    let main = match base {
        None => default_dirs()?,
        Some(id) => {
            if !store.profiles.iter().any(|p| p.id == id) {
                return None;
            }
            profile_dirs(root.as_deref()?, id)
        }
    };
    let Some((cli, acc)) = acc else { return Some(main) };
    if !store_entries(&store, base)?.iter().any(|e| e.cli == cli && e.account == acc) {
        return None;
    }
    Some(account_dirs(&account_root(root.as_deref()?, base, cli, acc), cli, main))
}

/// The env vars that point `cli` at the folders in `d`.
fn cli_env(d: &ProfileDirs, cli: &str) -> Vec<(String, String)> {
    let s = |p: &Path| p.to_string_lossy().into_owned();
    match cli {
        "claude" => vec![("CLAUDE_CONFIG_DIR".to_string(), s(&d.claude))],
        "codex" => vec![("CODEX_HOME".to_string(), s(&d.codex))],
        // Vibe stores its API key in the OS keyring, which is shared by the
        // whole OS user and would make every profile (and the default one)
        // use the same key. With the keyring off it falls back to
        // `<VIBE_HOME>/.env`, which is per profile.
        "vibe" => vec![
            ("VIBE_HOME".to_string(), s(&d.vibe)),
            ("VIBE_TEST_DISABLE_KEYRING".to_string(), "1".to_string()),
        ],
        "gemini" => vec![("GEMINI_CLI_HOME".to_string(), s(&d.gemini))],
        "opencode" => vec![
            ("OPENCODE_CONFIG_DIR".to_string(), s(&d.opencode_config)),
            ("OPENCODE_DB".to_string(), s(&d.opencode_db)),
        ],
        "cline" => vec![("CLINE_DIR".to_string(), s(&d.cline))],
        _ => Vec::new(),
    }
}

/// Env vars to set on a process launched under `profile` (a profile ref): none
/// for the default profile's main accounts (the CLIs then use their own
/// folders), one set per CLI for a named profile, and only the account's own
/// CLI for an extra account of the default profile.
pub fn env_for(app: &AppHandle, profile: Option<&str>) -> Vec<(String, String)> {
    let (base, acc) = parse_ref(profile);
    if base.is_none() && acc.is_none() {
        return Vec::new();
    }
    let Some(d) = dirs(app, profile) else { return Vec::new() };
    if let Some((cli, _)) = acc {
        // Cheap and idempotent: keeps links right after a reinstall or when a
        // CLI replaced a linked folder with a real one.
        if let Some(main) = dirs(app, base) {
            ensure_account_links(&main, &d, cli);
        }
    }
    match (base, acc) {
        (None, Some((cli, _))) => cli_env(&d, cli),
        _ => CLIS.iter().flat_map(|cli| cli_env(&d, cli)).collect(),
    }
}

/// Credentials belong to this provider's process, never a general terminal.
pub fn env_for_cli(app: &AppHandle, profile: Option<&str>, cli: &str) -> Vec<(String, String)> {
    let mut env = env_for(app, profile);
    env.extend(crate::provider_auth_keys::env_for_cli(app, profile, cli));
    env
}

/// Every profile, the default one first.
pub fn all_dirs(app: &AppHandle) -> Vec<(Option<String>, ProfileDirs)> {
    let mut out = Vec::new();
    if let Some(d) = default_dirs() {
        out.push((None, held(d)));
    }
    if let Ok(root) = profiles_root(app) {
        for p in load(app).profiles {
            let d = held(profile_dirs(&root, &p.id));
            out.push((Some(p.id), d));
        }
    }
    out
}

/// The databases of every extra OpenCode account (their own `opencode.db`),
/// each with its profile ref (`make_ref`), for the History scan.
pub fn extra_opencode_dbs(app: &AppHandle) -> Vec<(String, PathBuf)> {
    let Ok(root) = profiles_root(app) else { return Vec::new() };
    let store = load(app);
    let mut out = Vec::new();
    let mut scan = |base: Option<&str>, entries: &[Entry]| {
        for e in entries.iter().filter(|e| e.cli == "opencode" && e.account != "main" && valid_account_id(&e.account)) {
            let folder = account_root(&root, base, "opencode", &e.account);
            if folder.is_dir() {
                out.push((make_ref(base, "opencode", &e.account), folder.join("opencode.db")));
            }
        }
    };
    scan(None, &store.default_entries);
    for p in &store.profiles {
        scan(Some(&p.id), &p.entries);
    }
    out
}

/// Cheap, file-only login check of one CLI under the folders `d`. Claude keeps
/// OAuth in `.credentials.json` on Windows/Linux (the keychain on macOS, where
/// the account shows up in `.claude.json` instead), or an API key in
/// `.claude.json`. `profile` is the profile ref (for the saved-key lookup);
/// the OS keyring only counts when `use_keyring` (the default profile's main
/// account; everything else runs with it off, see `cli_env`).
fn cli_logged_in(app: &AppHandle, d: &ProfileDirs, profile: Option<&str>, cli: &str, use_keyring: bool) -> bool {
    let saved = |cli: &str| crate::provider_auth_keys::has_key(app, cli, profile);
    match cli {
        "claude" => {
            d.claude.join(".credentials.json").exists()
                || std::fs::read_to_string(d.claude.join(".claude.json"))
                    .ok()
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                    .is_some_and(|v| {
                        let account = v.get("oauthAccount").is_some_and(|a| match a {
                            serde_json::Value::Null => false,
                            serde_json::Value::Object(o) => !o.is_empty(),
                            serde_json::Value::String(s) => !s.is_empty(),
                            _ => true,
                        });
                        account || v.get("primaryApiKey").is_some_and(|k| !k.is_null())
                    })
                || saved("claude")
        }
        "codex" => d.codex.join("auth.json").exists() || saved("codex"),
        "vibe" => crate::vibe::has_api_key(Some(&d.vibe), use_keyring) || saved("vibe"),
        "gemini" => crate::gemini::has_login(&d.gemini) || saved("gemini"),
        // OpenCode keeps its credentials inside the sqlite database, unreadable
        // here: a database that has content is the best file-only hint.
        "opencode" => std::fs::metadata(&d.opencode_db).is_ok_and(|m| m.len() > 0),
        "cline" => crate::cline::has_login(&d.cline),
        _ => false,
    }
}

fn login_state(app: &AppHandle, d: &ProfileDirs, profile: Option<&str>, use_keyring: bool) -> LoginState {
    let on = |cli: &str| cli_logged_in(app, d, profile, cli, use_keyring);
    LoginState {
        claude: on("claude"),
        codex: on("codex"),
        vibe: on("vibe"),
        gemini: on("gemini"),
        opencode: on("opencode"),
        cline: on("cline"),
    }
}

/// The last 4 characters of an API key for display, never the key. `None` for
/// anything too short to be a real key.
pub(crate) fn key_hint(key: &str) -> Option<String> {
    let key = key.trim().trim_matches(|c| c == '"' || c == '\'');
    let count = key.chars().count();
    if count >= 12 {
        let tail: String = key.chars().skip(count - 4).collect();
        Some(format!("…{tail}"))
    } else {
        None
    }
}

/// Dotenv lookup of `key` in `env`.
fn env_value(env: &str, key: &str) -> Option<String> {
    env.lines().find_map(|line| {
        let line = line.trim();
        let line = line.strip_prefix("export ").unwrap_or(line).trim();
        let (k, v) = line.split_once('=')?;
        if k.trim() != key {
            return None;
        }
        let v = v.trim().trim_matches(|c| c == '"' || c == '\'');
        (!v.is_empty()).then(|| v.to_string())
    })
}

fn non_empty_str<'a>(v: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|s| s.as_str()).filter(|s| !s.is_empty())
}

fn claude_ident(v: &serde_json::Value) -> Option<AccountIdent> {
    if let Some(account) = v.get("oauthAccount") {
        if let Some(email) = non_empty_str(account, "emailAddress") {
            return Some(AccountIdent {
                kind: "account",
                label: Some(email.to_string()),
                detail: non_empty_str(account, "organizationName").map(str::to_string),
            });
        }
    }
    let key = non_empty_str(v, "primaryApiKey")?;
    Some(AccountIdent { kind: "apiKey", label: key_hint(key), detail: None })
}

/// Reads the email and plan out of Codex's `id_token`. The JWT signature is NOT
/// verified: this is display only, never an authorization decision.
fn codex_ident(v: &serde_json::Value) -> Option<AccountIdent> {
    use base64::Engine;
    let from_token = v
        .get("tokens")
        .and_then(|t| non_empty_str(t, "id_token"))
        .and_then(|token| {
            let payload = token.split('.').nth(1)?.trim_end_matches('=');
            let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).ok()?;
            let payload: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
            let email = non_empty_str(&payload, "email")?.to_string();
            let detail = payload
                .get("https://api.openai.com/auth")
                .and_then(|a| non_empty_str(a, "chatgpt_plan_type"))
                .map(|plan| {
                    let mut chars = plan.chars();
                    let first: String = chars.next().into_iter().flat_map(char::to_uppercase).collect();
                    format!("ChatGPT {first}{}", chars.as_str())
                });
            Some(AccountIdent { kind: "account", label: Some(email), detail })
        });
    if from_token.is_some() {
        return from_token;
    }
    let key = non_empty_str(v, "OPENAI_API_KEY")?;
    Some(AccountIdent { kind: "apiKey", label: key_hint(key), detail: None })
}

/// Cline's `data/settings/providers.json`: the email of the last used provider's
/// account login, else the hint of its API key.
fn cline_ident(v: &serde_json::Value) -> Option<AccountIdent> {
    let provider = non_empty_str(v, "lastUsedProvider").unwrap_or("cline");
    let settings = v.get("providers")?.get(provider)?.get("settings")?;
    let email = settings.pointer("/auth/metadata/userInfo").and_then(|u| non_empty_str(u, "email"));
    if let Some(email) = email {
        return Some(AccountIdent { kind: "account", label: Some(email.to_string()), detail: None });
    }
    let key = non_empty_str(settings, "apiKey")?;
    Some(AccountIdent { kind: "apiKey", label: key_hint(key), detail: None })
}

/// First plan name found in Vibe's `whoami_cache.json`.
fn vibe_plan(v: &serde_json::Value) -> Option<String> {
    v.as_object()?
        .values()
        .find_map(|e| e.get("payload").and_then(|p| non_empty_str(p, "plan_name")))
        .map(str::to_string)
}

/// Claude's global `.claude.json`: in the home folder for the default profile
/// unless CLAUDE_CONFIG_DIR moves it, else inside the profile's Claude folder.
fn claude_global_json(d: &ProfileDirs, profile: Option<&str>) -> PathBuf {
    if profile.is_none() && env_dir("CLAUDE_CONFIG_DIR").is_none() {
        if let Some(home) = crate::fs::user_home() {
            return home.join(".claude.json");
        }
    }
    d.claude.join(".claude.json")
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    if !crate::homectx::plain(path) {
        return None;
    }
    if std::fs::metadata(path).ok()?.len() > 1024 * 1024 {
        return None;
    }
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Who `cli` is signed in as under the folders `d`. File-only and cheap, like
/// `cli_logged_in`. OpenCode is left out: its credentials can only be listed by
/// running the CLI.
fn cli_ident(app: &AppHandle, d: &ProfileDirs, profile: Option<&str>, cli: &str, use_keyring: bool) -> Option<AccountIdent> {
    let saved_key = |cli: &str| crate::provider_auth_keys::method(app, cli, profile).as_deref() == Some("apiKey");
    let saved = |cli: &str, detail: Option<String>| AccountIdent {
        kind: "apiKey",
        label: crate::provider_auth_keys::key_hint(app, cli, profile),
        detail,
    };
    match cli {
        "claude" if saved_key("claude") => Some(saved("claude", None)),
        "claude" => read_json(&claude_global_json(d, profile)).as_ref().and_then(claude_ident),
        "codex" if saved_key("codex") => Some(saved("codex", None)),
        "codex" => read_json(&d.codex.join("auth.json")).as_ref().and_then(codex_ident),
        "gemini" if saved_key("gemini") => Some(saved("gemini", None)),
        "gemini" => {
            let gdir = d.gemini.join(".gemini");
            let active = read_json(&gdir.join("google_accounts.json"))
                .and_then(|v| non_empty_str(&v, "active").map(str::to_string));
            if let Some(email) = active {
                Some(AccountIdent { kind: "account", label: Some(email), detail: None })
            } else {
                std::fs::read_to_string(gdir.join(".env")).ok().and_then(|env| {
                    let key = env_value(&env, "GEMINI_API_KEY").or_else(|| env_value(&env, "GOOGLE_API_KEY"))?;
                    Some(AccountIdent { kind: "apiKey", label: key_hint(&key), detail: None })
                })
            }
        }
        "vibe" => {
            let vibe_plan = read_json(&d.vibe.join("whoami_cache.json")).as_ref().and_then(vibe_plan);
            if saved_key("vibe") {
                return Some(saved("vibe", vibe_plan));
            }
            let hint = std::fs::read_to_string(d.vibe.join(".env"))
                .ok()
                .and_then(|env| env_value(&env, "MISTRAL_API_KEY"))
                .or_else(|| std::env::var("MISTRAL_API_KEY").ok().filter(|k| !k.is_empty()))
                .and_then(|k| key_hint(&k));
            if hint.is_some() || crate::vibe::has_api_key(Some(&d.vibe), use_keyring) {
                Some(AccountIdent { kind: "apiKey", label: hint, detail: vibe_plan })
            } else {
                None
            }
        }
        "cline" => read_json(&d.cline.join("data").join("settings").join("providers.json")).as_ref().and_then(cline_ident),
        _ => None,
    }
}

fn accounts(app: &AppHandle, d: &ProfileDirs, profile: Option<&str>, use_keyring: bool) -> Accounts {
    let id = |cli: &str| cli_ident(app, d, profile, cli, use_keyring);
    Accounts { claude: id("claude"), codex: id("codex"), vibe: id("vibe"), gemini: id("gemini"), cline: id("cline") }
}

/// Folder-name-safe id stem: lowercase ascii alphanumerics and single dashes,
/// capped at 20 chars.
fn slug(name: &str) -> String {
    let mut slug = String::new();
    for c in name.to_lowercase().chars() {
        let c = if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' { c } else { '-' };
        if c == '-' && slug.ends_with('-') {
            continue;
        }
        slug.push(c);
    }
    let slug: String = slug.trim_matches('-').chars().take(20).collect();
    let slug = slug.trim_end_matches('-').to_string();
    if slug.is_empty() {
        "profile".to_string()
    } else {
        slug
    }
}

fn valid_color(color: &str) -> bool {
    color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// Shared by create and update: a non-empty trimmed name, unique ignoring case
/// among the other profiles, and a `#rrggbb` colour. Returns the trimmed name.
fn validate(store: &Store, own_id: Option<&str>, name: &str, color: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("The name can't be empty".to_string());
    }
    let lower = name.to_lowercase();
    if store.profiles.iter().any(|p| Some(p.id.as_str()) != own_id && p.name.to_lowercase() == lower) {
        return Err("A profile with this name already exists".to_string());
    }
    if !valid_color(color) {
        return Err("The color must look like #rrggbb".to_string());
    }
    Ok(name.to_string())
}

/// Key under which a project folder is stored in `project_defaults`: native
/// separators, no trailing separator, and lowercase on Windows where paths are
/// case-insensitive.
fn norm_key(path: &str) -> String {
    let p = if cfg!(windows) { path.replace('/', "\\").to_lowercase() } else { path.to_string() };
    let trimmed = p.trim_end_matches(['/', '\\']);
    // A bare root ("/" or "C:\") would trim to nothing / lose its separator.
    if trimmed.is_empty() {
        return p;
    }
    trimmed.to_string()
}

/// The default of the deepest folder that contains `key` (or equals it), so a
/// default set on a repo also covers its sub-folders and worktrees, while a
/// more specific entry still wins. `exists` drops entries whose profile is gone.
fn best_match(
    defaults: &HashMap<String, String>,
    key: &str,
    sep: char,
    exists: impl Fn(&str) -> bool,
) -> Option<String> {
    defaults
        .iter()
        .filter(|(k, id)| {
            exists(id)
                && (k.as_str() == key
                    || (key.starts_with(k.as_str())
                        && (k.ends_with(sep) || key[k.len()..].starts_with(sep))))
        })
        .max_by_key(|(k, _)| k.len())
        .map(|(_, id)| id.clone())
}

fn sep() -> char {
    if cfg!(windows) {
        '\\'
    } else {
        '/'
    }
}

const COPY_MAX_DEPTH: usize = 8;
const COPY_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// Seeds a profile folder. Links may point outside `from` (skills kept
/// elsewhere), so instead of a root check it refuses cycles (canonical active
/// ancestors) and caps depth and total size: a loop would overflow the stack
/// and abort the whole app.
fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    copy_dir_guarded(from, to, &mut Vec::new(), &mut 0)
}

fn copy_dir_guarded(from: &Path, to: &Path, ancestors: &mut Vec<PathBuf>, bytes: &mut u64) -> std::io::Result<()> {
    let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidInput, m.to_string());
    if ancestors.len() >= COPY_MAX_DEPTH {
        return Err(bad("folder nesting too deep"));
    }
    let real = std::fs::canonicalize(from)?;
    if ancestors.contains(&real) {
        return Err(bad("folder link creates a cycle"));
    }
    std::fs::create_dir_all(to)?;
    ancestors.push(real);
    let result = (|| {
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            let target = to.join(entry.file_name());
            // Symlinks are resolved so a linked folder is copied as a folder
            // (`file_type()` alone would send it to `fs::copy`, which fails).
            let file_type = entry.file_type()?;
            let is_dir = if file_type.is_symlink() { std::fs::metadata(entry.path())?.is_dir() } else { file_type.is_dir() };
            if is_dir {
                copy_dir_guarded(&entry.path(), &target, ancestors, bytes)?;
            } else {
                *bytes = bytes.saturating_add(std::fs::metadata(entry.path())?.len());
                if *bytes > COPY_MAX_BYTES {
                    return Err(bad("folder too large to copy"));
                }
                std::fs::copy(entry.path(), &target)?;
            }
        }
        Ok(())
    })();
    ancestors.pop();
    result
}

/// Copies the listed files/folders that exist from `from` into `to`. A failed
/// item is ignored: seeding a new profile is a convenience, never a reason to
/// refuse creating it.
fn copy_items(from: &Path, to: &Path, items: &[&str]) {
    for item in items {
        let src = from.join(item);
        let dst = to.join(item);
        let _ = if src.is_dir() {
            copy_dir(&src, &dst)
        } else if src.is_file() {
            std::fs::copy(&src, &dst).map(|_| ())
        } else {
            Ok(())
        };
    }
}

/// Seeds a new profile with the default profile's settings. Only configuration
/// is copied - never credentials, sessions, history or logs - so the new
/// account starts clean but familiar. MCP servers live in Claude's global
/// `.claude.json` together with login data, so just that key is carried over.
fn copy_settings_from_default(new: &ProfileDirs) {
    let Some(def) = default_dirs() else { return };
    copy_items(
        &def.claude,
        &new.claude,
        &["settings.json", "CLAUDE.md", "commands", "agents", "skills", "output-styles"],
    );
    let global = claude_global_json(&def, None);
    let servers = std::fs::read_to_string(global)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get("mcpServers").filter(|s| s.is_object()).cloned());
    if let Some(servers) = servers {
        let doc = serde_json::json!({ "mcpServers": servers });
        if let Ok(json) = serde_json::to_string_pretty(&doc) {
            let _ = std::fs::write(new.claude.join(".claude.json"), json);
        }
    }
    copy_items(&def.codex, &new.codex, &["config.toml", "AGENTS.md", "prompts"]);
    copy_items(&def.vibe, &new.vibe, &["config.toml", "prompts", "agents"]);
    copy_items(&def.gemini.join(".gemini"), &new.gemini.join(".gemini"), &["settings.json", "GEMINI.md", "commands"]);
    copy_items(
        &def.opencode_config,
        &new.opencode_config,
        &["opencode.json", "opencode.jsonc", "AGENTS.md", "agent", "agents", "command", "commands", "skills", "plugin", "plugins"],
    );
    // `providers.json` holds Cline's credentials: only the settings are copied.
    copy_items(
        &def.cline,
        &new.cline,
        &["rules", "skills", "agents", "hooks", "plugins"],
    );
    copy_items(
        &def.cline.join("data").join("settings"),
        &new.cline.join("data").join("settings"),
        &["global-settings.json", "cline_mcp_settings.json"],
    );
}

/// Root of `cli`'s own state inside `d` (where its settings and history live).
fn cli_root(d: &ProfileDirs, cli: &str) -> PathBuf {
    match cli {
        "claude" => d.claude.clone(),
        "codex" => d.codex.clone(),
        "vibe" => d.vibe.clone(),
        "gemini" => d.gemini.join(".gemini"),
        "cline" => d.cline.clone(),
        _ => d.opencode_config.clone(),
    }
}

/// What an extra account shares with the main one, relative to `cli_root`:
/// folders (linked) and single files (hard-linked). Credentials and identity
/// files are deliberately absent: they stay per account.
fn link_spec(cli: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match cli {
        "claude" => (
            &["projects", "file-history", "todos", "sessions", "plans", "commands", "agents", "skills", "output-styles"],
            &["settings.json", "CLAUDE.md"],
        ),
        // `goals_*.sqlite` are added by `ensure_account_links`.
        "codex" => (&["sessions", "archived_sessions", "prompts", "skills"], &["session_index.jsonl", "config.toml", "AGENTS.md"]),
        "gemini" => (&["tmp", "commands", "history"], &["GEMINI.md"]),
        "vibe" => (&["logs", "prompts", "agents"], &["config.toml"]),
        "cline" => (
            &["data/db", "data/sessions", "rules", "skills", "agents", "hooks", "plugins"],
            &["data/settings/global-settings.json", "data/settings/cline_mcp_settings.json"],
        ),
        _ => (&[], &[]),
    }
}

fn rel(root: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(root.to_path_buf(), |p, part| p.join(part))
}

/// Folder link: a junction on Windows (no admin needed), a symlink elsewhere.
fn make_dir_link(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        junction::create(target, link)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
}

/// Whether `meta` describes a link (symlink, or a Windows junction / any reparse point).
fn is_link(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        return meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0;
    }
    #[cfg(not(windows))]
    false
}

/// Makes `link` a folder link to `target`. An existing link or non-empty
/// folder is left alone; an empty real folder (a CLI created it before the
/// link existed) is replaced so history is not split.
fn link_dir(target: &Path, link: &Path) {
    if let Ok(meta) = std::fs::symlink_metadata(link) {
        if is_link(&meta) || !meta.is_dir() || std::fs::remove_dir(link).is_err() {
            return;
        }
    }
    // The target must exist for the link to be valid.
    if std::fs::create_dir_all(target).is_err() {
        return;
    }
    if let Some(parent) = link.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = make_dir_link(target, link);
}

/// Hard link, falling back to a copy (other volume, FS without hard links).
fn link_file(main: &Path, acc: &Path) {
    if !main.is_file() || std::fs::symlink_metadata(acc).is_ok() {
        return;
    }
    if let Some(parent) = acc.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::hard_link(main, acc).is_err() {
        let _ = std::fs::copy(main, acc);
    }
}

/// Points the shared parts of an extra account's `cli` folder at the main
/// account's (see `link_spec`), so history and settings are common while the
/// credentials stay separate. Idempotent and cheap: also run on every launch.
fn ensure_account_links(main: &ProfileDirs, acc: &ProfileDirs, cli: &str) {
    if cli == "opencode" {
        // Only the config folder; the database holds credentials and sessions together.
        link_dir(&main.opencode_config, &acc.opencode_config);
        return;
    }
    let (main_root, acc_root) = (cli_root(main, cli), cli_root(acc, cli));
    let (dirs, files) = link_spec(cli);
    for d in dirs {
        link_dir(&rel(&main_root, d), &rel(&acc_root, d));
    }
    for f in files {
        link_file(&rel(&main_root, f), &rel(&acc_root, f));
    }
    if cli == "codex" {
        if let Ok(read) = std::fs::read_dir(&main_root) {
            for e in read.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with("goals_") && name.ends_with(".sqlite") {
                    link_file(&e.path(), &acc_root.join(&name));
                }
            }
        }
    }
}

/// One-off copies when an extra account is created: Claude's `mcpServers` (the
/// rest of `.claude.json` is identity) and Gemini's `settings.json` (it mixes
/// the auth type with settings, so it cannot be shared).
fn seed_account(main: &ProfileDirs, acc: &ProfileDirs, cli: &str, base: Option<&str>) {
    match cli {
        "claude" => {
            let servers = read_json(&claude_global_json(main, base)).and_then(|v| v.get("mcpServers").filter(|s| s.is_object()).cloned());
            if let Some(servers) = servers {
                if let Ok(json) = serde_json::to_string_pretty(&serde_json::json!({ "mcpServers": servers })) {
                    let _ = std::fs::write(acc.claude.join(".claude.json"), json);
                }
            }
        }
        "gemini" => {
            let dst = acc.gemini.join(".gemini").join("settings.json");
            if !dst.exists() {
                let _ = std::fs::copy(main.gemini.join(".gemini").join("settings.json"), dst);
            }
        }
        _ => {}
    }
}

/// Removes every link inside `dir` (never what they point at), recursing into
/// real folders only. Needed before `remove_dir_all`: an account folder holds
/// links into the main account's history, which must survive.
fn strip_links(dir: &Path) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    for e in read.flatten() {
        let path = e.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if is_link(&meta) {
            // A folder link goes with remove_dir, a file symlink with remove_file.
            if std::fs::remove_dir(&path).is_err() {
                let _ = std::fs::remove_file(&path);
            }
        } else if meta.is_dir() {
            strip_links(&path);
        }
    }
}

/// Deletes an account folder: links first, then the folder, and only when it
/// really sits inside `root` (the ids come from the frontend).
fn remove_account_folder(root: &Path, folder: &Path) -> Result<(), String> {
    let (Ok(root), Ok(target)) = (root.canonicalize(), folder.canonicalize()) else { return Ok(()) };
    if target == root || !target.starts_with(&root) {
        return Err("Account folder is outside the profiles folder".to_string());
    }
    strip_links(&target);
    std::fs::remove_dir_all(&target).map_err(|e| e.to_string())
}

/// The first `aN` (N from 2) that is neither an entry of `cli` nor an existing folder.
fn next_account_id(entries: &[Entry], cli: &str, folder_exists: impl Fn(&str) -> bool) -> String {
    (2u32..)
        .map(|n| format!("a{n}"))
        .find(|id| !entries.iter().any(|e| e.cli == cli && e.account == *id) && !folder_exists(id))
        .unwrap_or_else(|| "a2".to_string())
}

/// The stored entries minus extra accounts whose folder is gone, then a "main"
/// entry (rotation on) appended for every CLI whose main account is signed in
/// but has none yet (a hidden main counts as present and is kept, so stores
/// round-trip; consumers skip `hidden`). An empty store thus yields the
/// pre-multi-account list.
fn merge_entries(stored: &[Entry], folder_exists: impl Fn(&Entry) -> bool, main_signed_in: impl Fn(&str) -> bool) -> Vec<Entry> {
    let mut out: Vec<Entry> = stored.iter().filter(|e| e.account == "main" || folder_exists(e)).cloned().collect();
    for cli in CLIS {
        if !out.iter().any(|e| e.cli == cli && e.account == "main") && main_signed_in(cli) {
            out.push(Entry { cli: cli.to_string(), account: "main".to_string(), rotate: true, hidden: false });
        }
    }
    out
}

fn effective_entries(app: &AppHandle, base: Option<&str>, stored: &[Entry], main: &ProfileDirs) -> Vec<Entry> {
    let Ok(root) = profiles_root(app) else { return stored.to_vec() };
    merge_entries(
        stored,
        |e| account_root(&root, base, &e.cli, &e.account).is_dir(),
        |cli| cli_logged_in(app, main, base, cli, base.is_none()),
    )
}

/// `entries` of one profile with login state and identity, for the UI.
fn entry_infos(app: &AppHandle, root: &Path, base: Option<&str>, main: &ProfileDirs, stored: &[Entry]) -> Vec<EntryInfo> {
    effective_entries(app, base, stored, main)
        .into_iter()
        .filter(|e| !e.hidden)
        .map(|e| {
            let (d, profile, keyring, ref_id) = if e.account == "main" {
                (main.clone(), base.map(str::to_string), base.is_none(), base.map(str::to_string))
            } else {
                let r = make_ref(base, &e.cli, &e.account);
                (account_dirs(&account_root(root, base, &e.cli, &e.account), &e.cli, main.clone()), Some(r.clone()), false, Some(r))
            };
            EntryInfo {
                logged_in: cli_logged_in(app, &d, profile.as_deref(), &e.cli, keyring),
                ident: cli_ident(app, &d, profile.as_deref(), &e.cli, keyring),
                cli: e.cli,
                account: e.account,
                ref_id,
                rotate: e.rotate,
            }
        })
        .collect()
}

#[tauri::command]
pub async fn profiles_list(app: AppHandle) -> Result<ProfilesState, String> {
    crate::blocking(move || {
        let root = profiles_root(&app)?;
        let store = load(&app);
        let profiles = store
            .profiles
            .into_iter()
            .map(|p| {
                let dirs = held(profile_dirs(&root, &p.id));
                let logged_in = login_state(&app, &dirs, Some(&p.id), false);
                let accounts = accounts(&app, &dirs, Some(&p.id), false);
                let entries = entry_infos(&app, &root, Some(&p.id), &dirs, &p.entries);
                let dir = root.join(&p.id).to_string_lossy().into_owned();
                ProfileInfo { id: p.id, name: p.name, color: p.color, dir, logged_in, accounts, entries }
            })
            .collect();
        let default = default_dirs().map(held);
        Ok(ProfilesState {
            profiles,
            project_defaults: store.project_defaults,
            default_logged_in: default.as_ref().map(|d| login_state(&app, d, None, true)),
            default_accounts: default.as_ref().map(|d| accounts(&app, d, None, true)),
            default_entries: default
                .as_ref()
                .map(|d| entry_infos(&app, &root, None, d, &store.default_entries))
                .unwrap_or_default(),
        })
    })
    .await
}

#[tauri::command]
pub async fn profile_create(
    app: AppHandle,
    name: String,
    color: String,
    copy_settings: bool,
) -> Result<Profile, String> {
    crate::blocking(move || {
        let _guard = lock(&STORE_LOCK);
        let mut store = load(&app);
        let name = validate(&store, None, &name, &color)?;
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let id = format!("{}-{}", slug(&name), &suffix[..6]);
        let d = profile_dirs(&profiles_root(&app)?, &id);
        for dir in [&d.claude, &d.codex, &d.vibe, &d.gemini.join(".gemini"), &d.opencode_config, &d.cline.join("data").join("settings")] {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        if copy_settings {
            copy_settings_from_default(&d);
        }
        let profile = Profile { id, name, color, entries: Vec::new() };
        store.profiles.push(profile.clone());
        save(&app, &store)?;
        Ok(profile)
    })
    .await
}

#[tauri::command]
pub async fn profile_update(app: AppHandle, id: String, name: String, color: String) -> Result<(), String> {
    crate::blocking(move || {
        let _guard = lock(&STORE_LOCK);
        let mut store = load(&app);
        let name = validate(&store, Some(&id), &name, &color)?;
        let profile = store.profiles.iter_mut().find(|p| p.id == id).ok_or("Unknown profile")?;
        profile.name = name;
        profile.color = color;
        save(&app, &store)
    })
    .await
}

#[tauri::command]
pub async fn profile_delete(app: AppHandle, id: String, delete_files: bool) -> Result<(), String> {
    crate::blocking(move || {
        let _guard = lock(&STORE_LOCK);
        let mut store = load(&app);
        store.profiles.retain(|p| p.id != id);
        store.project_defaults.retain(|_, v| *v != id);
        save(&app, &store)?;
        if delete_files {
            let root = profiles_root(&app)?;
            let target = root.join(&id);
            // The id comes from the frontend: only ever remove something that
            // really sits inside the profiles folder (`..` and symlinks included).
            if let (Ok(root), Ok(target)) = (root.canonicalize(), target.canonicalize()) {
                if target != root && target.starts_with(&root) {
                    // Extra accounts hold links into the main account's history.
                    strip_links(&target);
                    std::fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
                }
            }
        }
        Ok(())
    })
    .await
}

/// `None` / empty = the default profile. An unknown profile, or a ref (these
/// commands take the base id), is rejected.
fn base_of(app: &AppHandle, profile: Option<&str>) -> Result<Option<String>, String> {
    let base = profile.filter(|b| !b.is_empty());
    if let Some(id) = base {
        if parse_ref(Some(id)).1.is_some() || !load(app).profiles.iter().any(|p| p.id == id) {
            return Err("Unknown profile".to_string());
        }
    }
    Ok(base.map(str::to_string))
}

fn check_cli(cli: &str) -> Result<(), String> {
    if CLIS.contains(&cli) {
        Ok(())
    } else {
        Err(format!("unknown CLI: {cli}"))
    }
}

/// Adds an account of `cli` to a profile. With no entry for that CLI yet this
/// adds the main account (returns the base id); otherwise a new extra account
/// folder is created, linked to the main one, and its ref returned.
#[tauri::command]
pub async fn profile_account_add(app: AppHandle, profile: Option<String>, cli: String) -> Result<Option<String>, String> {
    crate::blocking(move || {
        check_cli(&cli)?;
        let _guard = lock(&STORE_LOCK);
        let base = base_of(&app, profile.as_deref())?;
        let base = base.as_deref();
        let main = dirs(&app, base).ok_or_else(|| "profile not found".to_string())?;
        let mut store = load(&app);
        let stored = store_entries(&store, base).cloned().unwrap_or_default();
        let mut list = effective_entries(&app, base, &stored, &main);
        if !list.iter().any(|e| e.cli == cli && !e.hidden) {
            if let Some(m) = list.iter_mut().find(|e| e.cli == cli && e.account == "main") {
                m.hidden = false;
                m.rotate = true;
            } else {
                list.push(Entry { cli, account: "main".to_string(), rotate: true, hidden: false });
            }
            *store_entries_mut(&mut store, base)? = list;
            save(&app, &store)?;
            return Ok(base.map(str::to_string));
        }
        let root = profiles_root(&app)?;
        let acc = next_account_id(&list, &cli, |id| account_root(&root, base, &cli, id).exists());
        let folder = account_root(&root, base, &cli, &acc);
        let acc_dirs = account_dirs(&folder, &cli, main.clone());
        let created = (|| {
            std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
            match cli.as_str() {
                "gemini" => std::fs::create_dir_all(folder.join(".gemini")),
                "cline" => std::fs::create_dir_all(folder.join("data").join("settings")),
                _ => Ok(()),
            }
            .map_err(|e| e.to_string())?;
            ensure_account_links(&main, &acc_dirs, &cli);
            seed_account(&main, &acc_dirs, &cli, base);
            list.push(Entry { cli: cli.clone(), account: acc.clone(), rotate: true, hidden: false });
            *store_entries_mut(&mut store, base)? = list;
            save(&app, &store)
        })();
        if let Err(e) = created {
            let _ = remove_account_folder(&root, &folder);
            return Err(e);
        }
        Ok(Some(make_ref(base, &cli, &acc)))
    })
    .await
}

/// Removes an account from its profile's list. A main account is only hidden
/// (its folder is the profile's own); `cli` says which one, since a main ref is
/// just the base id. An extra account's folder is deleted too when
/// `delete_files`, links first so nothing in the main folders is touched.
#[tauri::command]
pub async fn profile_account_remove(app: AppHandle, profile_ref: String, cli: Option<String>, delete_files: bool) -> Result<(), String> {
    crate::blocking(move || {
        let _guard = lock(&STORE_LOCK);
        let (base, acc) = parse_ref(Some(&profile_ref));
        let (cli, account) = match acc {
            Some((c, a)) => (c.to_string(), a.to_string()),
            None => (cli.ok_or_else(|| "cli is required for a main account".to_string())?, "main".to_string()),
        };
        check_cli(&cli)?;
        // An unparsable ref has the whole string as `base`, which `base_of` rejects.
        let base = base_of(&app, base)?;
        let base = base.as_deref();
        let main = dirs(&app, base).ok_or_else(|| "profile not found".to_string())?;
        let mut store = load(&app);
        let stored = store_entries(&store, base).cloned().unwrap_or_default();
        let mut list = effective_entries(&app, base, &stored, &main);
        if account == "main" {
            // Hide, don't drop: `merge_entries` would re-add a signed-in main.
            for e in list.iter_mut().filter(|e| e.cli == cli && e.account == "main") {
                e.hidden = true;
            }
        } else {
            list.retain(|e| !(e.cli == cli && e.account == account));
        }
        *store_entries_mut(&mut store, base)? = list;
        save(&app, &store)?;
        if account != "main" && delete_files {
            let root = profiles_root(&app)?;
            remove_account_folder(&root, &account_root(&root, base, &cli, &account))?;
        }
        Ok(())
    })
    .await
}

/// Replaces a profile's entry list (order, rotation flags, hidden accounts).
#[tauri::command]
pub async fn profile_entries_set(app: AppHandle, profile: Option<String>, entries: Vec<Entry>) -> Result<(), String> {
    crate::blocking(move || {
        let _guard = lock(&STORE_LOCK);
        let base = base_of(&app, profile.as_deref())?;
        let base = base.as_deref();
        let root = profiles_root(&app)?;
        for (i, e) in entries.iter().enumerate() {
            check_cli(&e.cli)?;
            if e.account != "main" && (!valid_account_id(&e.account) || !account_root(&root, base, &e.cli, &e.account).is_dir()) {
                return Err(format!("unknown account: {}", e.account));
            }
            if entries[..i].iter().any(|o| o.cli == e.cli && o.account == e.account) {
                return Err("duplicate account".to_string());
            }
        }
        let mut store = load(&app);
        let mut entries: Vec<Entry> = entries.into_iter().map(|e| Entry { hidden: false, ..e }).collect();
        // Clients never send hidden mains: keep the stored ones the list omits.
        if let Some(old) = store_entries(&store, base) {
            let keep: Vec<Entry> = old
                .iter()
                .filter(|o| o.hidden && o.account == "main" && !entries.iter().any(|e| e.cli == o.cli && e.account == o.account))
                .cloned()
                .collect();
            entries.extend(keep);
        }
        *store_entries_mut(&mut store, base)? = entries;
        save(&app, &store)
    })
    .await
}

#[tauri::command]
pub async fn profile_for_path(app: AppHandle, path: String) -> Result<Option<String>, String> {
    crate::blocking(move || {
        let store = load(&app);
        let key = norm_key(&path);
        Ok(best_match(&store.project_defaults, &key, sep(), |id| {
            store.profiles.iter().any(|p| p.id == id)
        }))
    })
    .await
}

/// How long a CLI's logout command may run.
const LOGOUT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Signs `cli` out of profile `id` (a profile ref; `None` = the default one's
/// main account). Only that true default main account may touch the OS keyring
/// (`id.is_none()`): extra accounts of it run with the keyring off. Claude Code and
/// Codex have a logout command, run under the profile's folders; Vibe has
/// none, so its API key is removed from where `has_api_key` finds it.
#[tauri::command]
pub async fn profile_logout(app: AppHandle, id: Option<String>, cli: String) -> Result<(), String> {
    crate::blocking(move || {
        let id = id.as_deref();
        let d = dirs(&app, id).ok_or_else(|| "profile not found".to_string())?;
        crate::provider_auth_keys::clear(&app, &cli, id)?;
        let command = match cli.as_str() {
            "claude" => "claude auth logout",
            "codex" => "codex logout",
            "vibe" => return crate::vibe::remove_api_key(&d.vibe, id.is_none()),
            "gemini" => return crate::gemini::logout(&d.gemini),
            "opencode" => return crate::opencode::logout(&env_for(&app, id), id.is_some(), LOGOUT_TIMEOUT),
            "cline" => return crate::cline::logout(&d.cline),
            _ => return Err(format!("unknown CLI: {cli}")),
        };
        let out = crate::homectx::run_command(command, &env_for(&app, id), LOGOUT_TIMEOUT, None)
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() { format!("`{command}` failed") } else { err })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_of_a_headless_host_gets_the_folders_of_its_own_home() {
        let base = std::env::temp_dir().join(format!("flowcode-profiles-home-{}", std::process::id()));
        let (home, other) = (base.join("max"), base.join("pal"));
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let dirs = crate::homectx::run(Some(home.clone()), || default_dirs().unwrap());
        assert_eq!(dirs.claude, home.join(".claude"));
        assert_eq!(dirs.codex, home.join(".codex"));
        assert_eq!(dirs.cline, home.join(".cline"));
        assert_eq!(dirs.opencode_db, home.join(".local/share/opencode/opencode.db"));
        // A folder that leaves the home is not read through.
        let mut astray = dirs.clone();
        astray.codex = other.clone();
        let held = crate::homectx::run(Some(home.clone()), || held(astray));
        assert_eq!(held.codex, home.join(".flowcode-unreachable"));
        assert_eq!(held.claude, home.join(".claude"));
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn key_hint_masks() {
        assert_eq!(key_hint("short"), None);
        assert_eq!(key_hint("sk-abcdefghijkl1234").as_deref(), Some("…1234"));
        assert_eq!(key_hint("  \"sk-abcdefghijkl1234\" ").as_deref(), Some("…1234"));
    }

    #[test]
    fn env_value_lookup() {
        let env = "# c\nexport FOO = \"bar\"\nMISTRAL_API_KEY='abc'\nEMPTY=\n";
        assert_eq!(env_value(env, "FOO").as_deref(), Some("bar"));
        assert_eq!(env_value(env, "MISTRAL_API_KEY").as_deref(), Some("abc"));
        assert_eq!(env_value(env, "EMPTY"), None);
        assert_eq!(env_value(env, "NOPE"), None);
    }

    #[test]
    fn claude_ident_cases() {
        let v = serde_json::json!({"oauthAccount": {"emailAddress": "a@b.c", "organizationName": "Org"}});
        let i = claude_ident(&v).unwrap();
        assert_eq!((i.kind, i.label.as_deref(), i.detail.as_deref()), ("account", Some("a@b.c"), Some("Org")));
        let v = serde_json::json!({"primaryApiKey": "sk-ant-abcdefghijkl9876"});
        let i = claude_ident(&v).unwrap();
        assert_eq!((i.kind, i.label.as_deref(), i.detail), ("apiKey", Some("…9876"), None));
        assert!(claude_ident(&serde_json::json!({})).is_none());
        assert!(claude_ident(&serde_json::json!({"oauthAccount": {"emailAddress": ""}, "primaryApiKey": ""})).is_none());
    }

    #[test]
    fn codex_ident_cases() {
        use base64::Engine;
        let payload = r#"{"email":"a@b.c","https://api.openai.com/auth":{"chatgpt_plan_type":"plus"}}"#;
        let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload);
        let v = serde_json::json!({"tokens": {"id_token": format!("e30.{enc}.sig")}});
        let i = codex_ident(&v).unwrap();
        assert_eq!((i.kind, i.label.as_deref(), i.detail.as_deref()), ("account", Some("a@b.c"), Some("ChatGPT Plus")));
        let v = serde_json::json!({"OPENAI_API_KEY": "sk-abcdefghijkl5555"});
        let i = codex_ident(&v).unwrap();
        assert_eq!((i.kind, i.label.as_deref()), ("apiKey", Some("…5555")));
        assert!(codex_ident(&serde_json::json!({})).is_none());
    }

    #[test]
    fn cline_ident_cases() {
        let v = serde_json::json!({"lastUsedProvider": "cline", "providers": {"cline": {"settings": {"auth": {"accessToken": "workos:x", "metadata": {"userInfo": {"email": "a@b.c"}}}}}}});
        let i = cline_ident(&v).unwrap();
        assert_eq!((i.kind, i.label.as_deref(), i.detail), ("account", Some("a@b.c"), None));
        let v = serde_json::json!({"lastUsedProvider": "openrouter", "providers": {"openrouter": {"settings": {"apiKey": "sk-or-abcdefghijkl1234"}}}});
        let i = cline_ident(&v).unwrap();
        assert_eq!((i.kind, i.label.as_deref()), ("apiKey", Some("…1234")));
        assert!(cline_ident(&serde_json::json!({})).is_none());
        assert!(cline_ident(&serde_json::json!({"providers": {"cline": {"settings": {"auth": {"metadata": {"userInfo": {"email": ""}}}}}}})).is_none());
    }

    #[test]
    fn vibe_plan_first_non_empty() {
        let v = serde_json::json!({"h1": {"payload": {"plan_name": ""}}, "h2": {"payload": {"plan_name": "Pro"}}});
        assert_eq!(vibe_plan(&v).as_deref(), Some("Pro"));
        assert_eq!(vibe_plan(&serde_json::json!({})), None);
    }

    #[test]
    fn slug_rules() {
        assert_eq!(slug("Work Account!"), "work-account");
        assert_eq!(slug("  --  "), "profile");
        assert_eq!(slug("àèì"), "profile");
        assert_eq!(slug("abcdefghijklmnopqrstuvwxyz").len(), 20);
        assert!(!slug("a very long profile name indeed").ends_with('-'));
    }

    #[test]
    fn color_validation() {
        assert!(valid_color("#4f8cff"));
        assert!(valid_color("#ABCDEF"));
        assert!(!valid_color("4f8cff"));
        assert!(!valid_color("#4f8cf"));
        assert!(!valid_color("#4f8cfg"));
        assert!(!valid_color("#4f8cffa"));
    }

    #[test]
    fn norm_key_trims_and_folds() {
        if cfg!(windows) {
            assert_eq!(norm_key("C:/Users/Me/Repo/"), "c:\\users\\me\\repo");
            assert_eq!(norm_key("C:\\Users\\Me\\Repo\\\\"), "c:\\users\\me\\repo");
        } else {
            assert_eq!(norm_key("/home/Me/repo/"), "/home/Me/repo");
        }
    }

    #[test]
    fn longest_prefix_wins() {
        let mut d = HashMap::new();
        d.insert("/a/repo".to_string(), "one".to_string());
        d.insert("/a/repo/sub".to_string(), "two".to_string());
        d.insert("/a/gone".to_string(), "dead".to_string());
        let alive = |id: &str| id != "dead";
        assert_eq!(best_match(&d, "/a/repo", '/', alive), Some("one".into()));
        assert_eq!(best_match(&d, "/a/repo/x/y", '/', alive), Some("one".into()));
        assert_eq!(best_match(&d, "/a/repo/sub/z", '/', alive), Some("two".into()));
        // A sibling sharing a name prefix is not inside the folder.
        assert_eq!(best_match(&d, "/a/repository", '/', alive), None);
        assert_eq!(best_match(&d, "/a/gone/x", '/', alive), None);
        assert_eq!(best_match(&d, "/b", '/', alive), None);
    }

    #[test]
    fn ref_round_trip() {
        assert_eq!(parse_ref(None), (None, None));
        assert_eq!(parse_ref(Some("work-1a2b3c")), (Some("work-1a2b3c"), None));
        let r = make_ref(Some("work-1a2b3c"), "codex", "a12");
        assert_eq!(r, "work-1a2b3c@codex.a12");
        assert_eq!(parse_ref(Some(&r)), (Some("work-1a2b3c"), Some(("codex", "a12"))));
        let r = make_ref(None, "claude", "a2");
        assert_eq!(r, "@claude.a2");
        assert_eq!(parse_ref(Some(&r)), (None, Some(("claude", "a2"))));
        // Bad suffixes stay a plain (then unknown) id.
        for bad in ["x@claude", "x@nope.a2", "x@claude.main", "x@claude.a", "x@claude.a1234", "x@claude.a2x"] {
            assert_eq!(parse_ref(Some(bad)), (Some(bad), None), "{bad}");
        }
    }

    #[test]
    fn next_account_id_skips_taken() {
        let e = |cli: &str, a: &str| Entry { cli: cli.into(), account: a.into(), rotate: true, hidden: false };
        let entries = vec![e("claude", "main"), e("claude", "a2"), e("codex", "a2"), e("claude", "a4")];
        assert_eq!(next_account_id(&entries, "claude", |_| false), "a3");
        assert_eq!(next_account_id(&entries, "codex", |_| false), "a3");
        assert_eq!(next_account_id(&entries, "gemini", |_| false), "a2");
        // An orphan folder also blocks an id.
        assert_eq!(next_account_id(&entries, "gemini", |id| id == "a2"), "a3");
    }

    #[test]
    fn merge_entries_rules() {
        let e = |cli: &str, a: &str, rotate: bool| Entry { cli: cli.into(), account: a.into(), rotate, hidden: false };
        // Empty store: signed-in CLIs in the fixed order.
        let out = merge_entries(&[], |_| true, |c| c == "cline" || c == "claude" || c == "gemini");
        let names: Vec<_> = out.iter().map(|x| x.cli.as_str()).collect();
        assert_eq!(names, ["claude", "gemini", "cline"]);
        assert!(out.iter().all(|x| x.account == "main" && x.rotate));
        // Stored order kept, missing extra folder dropped, signed-in main appended.
        let stored = vec![e("codex", "a2", false), e("claude", "main", true), e("claude", "a3", true), e("codex", "main", true)];
        let out = merge_entries(&stored, |x| x.account != "a3", |c| c == "claude" || c == "vibe");
        let got: Vec<_> = out.iter().map(|x| (x.cli.as_str(), x.account.as_str(), x.rotate)).collect();
        assert_eq!(got, [("codex", "a2", false), ("claude", "main", true), ("codex", "main", true), ("vibe", "main", true)]);
        // A hidden main counts as present: not re-appended, but kept.
        let hidden = Entry { hidden: true, ..e("claude", "main", true) };
        let out = merge_entries(&[hidden.clone()], |_| true, |c| c == "claude");
        assert_eq!(out, [hidden]);
    }

    #[test]
    fn entry_serde_defaults() {
        let e: Entry = serde_json::from_str(r#"{"cli":"claude","account":"main"}"#).unwrap();
        assert!(e.rotate);
        assert!(!e.hidden);
        assert!(!serde_json::to_string(&e).unwrap().contains("hidden"));
        let h: Entry = serde_json::from_str(r#"{"cli":"claude","account":"main","hidden":true}"#).unwrap();
        assert!(h.hidden);
        let old: Profile = serde_json::from_str(r##"{"id":"a-1","name":"A","color":"#000000"}"##).unwrap();
        assert!(old.entries.is_empty());
        let json = serde_json::to_string(&old).unwrap();
        assert!(!json.contains("entries"));
    }

    struct Tmp(PathBuf);
    impl Tmp {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("flowcode-profiles-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            if let Ok(read) = std::fs::read_dir(&self.0) {
                drop(read);
            }
            strip_links(&self.0);
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn account_links_share_history_and_removal_spares_main() {
        let tmp = Tmp::new();
        let root = tmp.0.join("profiles");
        let main = profile_dirs(&root, "work-1a2b3c");
        std::fs::create_dir_all(main.claude.join("projects").join("p1")).unwrap();
        std::fs::write(main.claude.join("projects").join("p1").join("s.jsonl"), "history").unwrap();
        std::fs::write(main.claude.join("settings.json"), "{\"a\":1}").unwrap();
        std::fs::write(main.claude.join(".credentials.json"), "main-secret").unwrap();
        std::fs::write(main.claude.join(".claude.json"), "{}").unwrap();

        let folder = account_root(&root, Some("work-1a2b3c"), "claude", "a2");
        let acc = account_dirs(&folder, "claude", main.clone());
        std::fs::create_dir_all(&folder).unwrap();
        ensure_account_links(&main, &acc, "claude");
        // Second run is a no-op.
        ensure_account_links(&main, &acc, "claude");

        // Reads and writes through the link land in main.
        assert_eq!(std::fs::read_to_string(acc.claude.join("projects").join("p1").join("s.jsonl")).unwrap(), "history");
        std::fs::write(acc.claude.join("projects").join("new.jsonl"), "from-account").unwrap();
        assert_eq!(std::fs::read_to_string(main.claude.join("projects").join("new.jsonl")).unwrap(), "from-account");
        // Settings shared, credentials and identity not.
        assert_eq!(std::fs::read_to_string(acc.claude.join("settings.json")).unwrap(), "{\"a\":1}");
        assert!(!acc.claude.join(".credentials.json").exists());
        assert!(!acc.claude.join(".claude.json").exists());
        // The account's own login does not leak into main.
        std::fs::write(acc.claude.join(".credentials.json"), "acc-secret").unwrap();
        assert_eq!(std::fs::read_to_string(main.claude.join(".credentials.json")).unwrap(), "main-secret");

        remove_account_folder(&root, &folder).unwrap();
        assert!(!folder.exists());
        assert_eq!(std::fs::read_to_string(main.claude.join("projects").join("p1").join("s.jsonl")).unwrap(), "history");
        assert_eq!(std::fs::read_to_string(main.claude.join("projects").join("new.jsonl")).unwrap(), "from-account");
        assert_eq!(std::fs::read_to_string(main.claude.join("settings.json")).unwrap(), "{\"a\":1}");
        assert_eq!(std::fs::read_to_string(main.claude.join(".credentials.json")).unwrap(), "main-secret");
    }

    #[test]
    fn opencode_config_link_and_own_db() {
        let tmp = Tmp::new();
        let root = tmp.0.join("profiles");
        let main = profile_dirs(&root, "w-1");
        std::fs::create_dir_all(&main.opencode_config).unwrap();
        std::fs::write(main.opencode_config.join("opencode.json"), "{}").unwrap();
        let folder = account_root(&root, Some("w-1"), "opencode", "a2");
        std::fs::create_dir_all(&folder).unwrap();
        let acc = account_dirs(&folder, "opencode", main.clone());
        assert_eq!(acc.opencode_db, folder.join("opencode.db"));
        ensure_account_links(&main, &acc, "opencode");
        assert!(acc.opencode_config.join("opencode.json").exists());
        remove_account_folder(&root, &folder).unwrap();
        assert!(main.opencode_config.join("opencode.json").exists());
    }

    #[test]
    fn remove_refuses_folders_outside_root() {
        let tmp = Tmp::new();
        let root = tmp.0.join("profiles");
        let outside = tmp.0.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("keep"), "x").unwrap();
        assert!(remove_account_folder(&root, &outside).is_err());
        assert!(remove_account_folder(&root, &root).is_err());
        assert!(outside.join("keep").exists());
    }
}
