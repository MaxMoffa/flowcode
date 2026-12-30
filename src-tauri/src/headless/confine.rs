//! What keeps one account of the headless host out of another's: the Linux user a session's children run as
//! (`setpriv`, see `RunAs`), the root every path a remote client names must stay under, and the account's
//! home on the volume. The rules are plain functions (tested on any OS); the parts that need Linux - making
//! the account, handing files over - are `cfg(unix)` and kept small.

use std::path::{Component, Path, PathBuf};

use super::users::{self, User};

/// The account whose uid a child process runs as.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunAs {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    pub home: PathBuf,
}

impl RunAs {
    pub fn of(user: &User) -> RunAs {
        // The group of an account has its uid as id (see `ensure_account`).
        RunAs { name: user.name.clone(), uid: user.uid, gid: user.uid, home: user.home() }
    }

    /// Where a new terminal or chat of this account starts when it names no folder.
    pub fn projects(&self) -> PathBuf {
        self.home.join("progetti")
    }
}

/// The account name in `/home/<name>[/...]`, textually (no `..`).
pub fn home_owner(path: &str) -> Option<String> {
    let rest = path.strip_prefix(users::HOME_ROOT)?.strip_prefix('/')?;
    let mut parts = rest.split('/');
    let name = parts.next().filter(|n| users::valid_name(n))?;
    if parts.any(|p| p == "..") || path.contains('\0') {
        return None;
    }
    Some(name.to_string())
}

// ---- children -------------------------------------------------------------------------------------------

/// Variables of the host a child must never see: they open the host's own doors (the MCP bearer, the space key).
pub const HOST_SECRETS: &[&str] = &["FLOWCODE_MCP_HTTP_TOKEN", "FLOW_SPACE_KEY", "FLOW_HOME_URL", "FLOWCODE_PAIR", "FLOWCODE_RELAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

/// The `setpriv` arguments that turn a process of the host (which holds CAP_SETUID/SETGID through the ambient set,
/// see docker/entrypoint.sh) into the account's: its uid, gid and groups, and no capability left for anything it
/// starts (inheritable and ambient emptied, no new privileges). The program and its arguments follow `--`.
pub fn setpriv_args(run_as: &RunAs) -> Vec<String> {
    vec![
        format!("--reuid={}", run_as.uid),
        format!("--regid={}", run_as.gid),
        "--init-groups".into(),
        "--inh-caps=-all".into(),
        "--ambient-caps=-all".into(),
        "--no-new-privs".into(),
        "--".into(),
    ]
}

/// What an account's children get in their environment.
pub fn child_env(run_as: &RunAs) -> Vec<(&'static str, String)> {
    let home = run_as.home.to_string_lossy().into_owned();
    let mut env = vec![("HOME", home), ("USER", run_as.name.clone()), ("LOGNAME", run_as.name.clone()), ("SHELL", "/bin/bash".into())];
    env.extend(agents_env(None));
    env
}

/// The shared agent install (see `agents_prefix`): its `bin` first on PATH - behind `path`, the PATH the caller set
/// for the child, else the host's own - and Claude Code's self-update off, so no account grows its own copy.
fn agents_env(path: Option<std::ffi::OsString>) -> Vec<(&'static str, String)> {
    match super::agents_prefix::child_path(path) {
        Some(path) => vec![("PATH", path.to_string_lossy().into_owned()), ("DISABLE_AUTOUPDATER", "1".into())],
        None => Vec::new(),
    }
}

/// A pty command that starts `program` as the account.
pub fn pty_command(run_as: &RunAs, program: &str) -> portable_pty::CommandBuilder {
    let mut cmd = portable_pty::CommandBuilder::new("setpriv");
    cmd.args(setpriv_args(run_as));
    cmd.arg(program);
    for (k, v) in child_env(run_as) {
        cmd.env(k, v);
    }
    for name in HOST_SECRETS {
        cmd.env_remove(name);
    }
    cmd
}

/// `cmd` (program, arguments, environment, folder) started as the account instead.
pub fn wrap_std(cmd: &std::process::Command, run_as: &RunAs) -> std::process::Command {
    let mut wrapped = std::process::Command::new("setpriv");
    wrapped.args(setpriv_args(run_as)).arg(cmd.get_program()).args(cmd.get_args());
    for (key, value) in cmd.get_envs() {
        match value {
            Some(value) => wrapped.env(key, value),
            None => wrapped.env_remove(key),
        };
    }
    if let Some(dir) = cmd.get_current_dir() {
        wrapped.current_dir(dir);
    }
    for (k, v) in child_env(run_as) {
        wrapped.env(k, v);
    }
    // A PATH the caller gave the command stays the base of the one the child gets.
    let own_path = cmd.get_envs().find(|(k, _)| *k == "PATH").and_then(|(_, v)| v.map(|v| v.to_os_string()));
    if own_path.is_some() {
        for (k, v) in agents_env(own_path) {
            wrapped.env(k, v);
        }
    }
    for name in HOST_SECRETS {
        wrapped.env_remove(name);
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut wrapped, 0);
    wrapped
}

// ---- the path guard -------------------------------------------------------------------------------------

/// The folders an account may touch: its home, and - for the admin that inherited an older host's `/work` - that.
pub fn roots_of(user: &User) -> Vec<PathBuf> {
    let mut roots = vec![user.home()];
    if let Some(legacy) = legacy_root_of(&user.name) {
        roots.push(legacy);
    }
    roots
}

/// `/work`, for the admin it was handed to (`legacy.json`, see `migrate_legacy`).
fn legacy_root_of(name: &str) -> Option<PathBuf> {
    let marker = std::fs::read_to_string(legacy_marker()?).ok()?;
    (marker.trim() == name).then(|| PathBuf::from(LEGACY_WORK))
}

const LEGACY_WORK: &str = "/work";

fn legacy_marker() -> Option<PathBuf> {
    users::get()?.path().parent().map(|d| d.join("legacy-migrated"))
}

/// Resolves `path` as the host would open it - symlinks followed, the part that does not exist yet (a file to create)
/// taken as it is - and says whether the result is inside one of `roots`. `Err` for anything else: a relative path,
/// one with `..` in the part that does not exist, one that leads out through a link.
pub fn guard(roots: &[PathBuf], path: &str) -> Result<PathBuf, String> {
    let refuse = || Err::<PathBuf, String>("path outside your folder".to_string());
    if path.is_empty() || path.len() > 4096 || path.contains('\0') {
        return refuse();
    }
    let raw = Path::new(path);
    if !raw.is_absolute() && !path.starts_with('/') {
        return refuse();
    }
    let resolved = resolve_lenient(raw).ok_or_else(|| "path outside your folder".to_string())?;
    for root in roots {
        let Ok(root) = root.canonicalize() else { continue };
        if resolved.starts_with(&root) {
            return Ok(resolved);
        }
    }
    refuse()
}

/// Canonical form of the longest existing prefix of `path`, with the rest appended; `None` when the rest climbs.
fn resolve_lenient(path: &Path) -> Option<PathBuf> {
    let mut existing = path.to_path_buf();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match existing.canonicalize() {
            Ok(real) => {
                let mut out = real;
                for part in rest.iter().rev() {
                    out.push(part);
                }
                return Some(out);
            }
            Err(_) => {
                let name = existing.file_name()?.to_os_string();
                // `..` or `.` cannot be the name of something that does not exist yet.
                if name == ".." || name == "." {
                    return None;
                }
                if existing.components().any(|c| matches!(c, Component::ParentDir)) {
                    return None;
                }
                rest.push(name);
                if !existing.pop() {
                    return None;
                }
            }
        }
    }
}

// ---- the host's name ------------------------------------------------------------------------------------

/// Whether a host name is a container id (12 or 64 hexadecimal digits): what Docker makes of a name left alone.
pub fn looks_like_container_id(name: &str) -> bool {
    matches!(name.len(), 12 | 64) && name.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The name of the machine: `FLOWCODE_HOST_NAME`, else `headless.json` `"name"`, else the name given at first run,
/// else the system's host name unless that is a container id, else "Flowcode". Blank values are skipped.
pub fn pick_host_name(env: Option<&str>, config: Option<&str>, first_run: Option<&str>, hostname: Option<&str>) -> String {
    let usable = |v: Option<&str>| v.map(|v| users::clean_display(v, "")).filter(|v| !v.is_empty());
    usable(env)
        .or_else(|| usable(config))
        .or_else(|| usable(first_run))
        .or_else(|| usable(hostname).filter(|h| !looks_like_container_id(h)))
        .unwrap_or_else(|| "Flowcode".to_string())
}

// ---- accounts on the machine -----------------------------------------------------------------------------

#[cfg_attr(not(unix), allow(dead_code))]
/// `useradd`'s arguments for the account (its group, made before with the same id, is `-g`).
pub fn useradd_args(user: &User) -> Vec<String> {
    vec![
        "-m".into(),
        "-u".into(),
        user.uid.to_string(),
        "-g".into(),
        user.uid.to_string(),
        "-s".into(),
        "/bin/bash".into(),
        "-d".into(),
        user.home().to_string_lossy().into_owned(),
        user.name.clone(),
    ]
}

/// Makes (or re-makes after a rebuilt image: `/etc/passwd` is not in the volume, the homes are) the Linux account
/// of `user`, with its home private and its `progetti` folder.
#[cfg(unix)]
pub fn ensure_account(user: &User) -> Result<(), String> {
    use std::os::unix::fs::{PermissionsExt, chown};
    let run = |program: &str, args: &[String]| -> Result<(), String> {
        let out = std::process::Command::new(program).args(args).output().map_err(|e| format!("{program}: {e}"))?;
        if out.status.success() {
            Ok(())
        } else {
            Err(format!("{program}: {}", String::from_utf8_lossy(&out.stderr).trim()))
        }
    };
    let (uid, gid) = (user.uid, user.uid);
    if !account_exists(&user.name, uid) {
        // A group of the same id first; one that already exists is fine.
        let _ = run("groupadd", &["-g".into(), gid.to_string(), user.name.clone()]);
        run("useradd", &useradd_args(user))?;
    }
    let home = user.home();
    std::fs::create_dir_all(&home).map_err(|e| format!("{}: {e}", home.display()))?;
    let projects = home.join("progetti");
    std::fs::create_dir_all(&projects).map_err(|e| format!("{}: {e}", projects.display()))?;
    for dir in [&home, &projects] {
        let owned = std::fs::metadata(dir).is_ok_and(|m| std::os::unix::fs::MetadataExt::uid(&m) == uid);
        if !owned {
            chown(dir, Some(uid), Some(gid)).map_err(|e| format!("chown {}: {e}", dir.display()))?;
        }
    }
    std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
pub fn ensure_account(_user: &User) -> Result<(), String> {
    Err("accounts need a Linux host".to_string())
}

/// Whether `/etc/passwd` has `name` with this uid (`getent`, so a name service counts too).
#[cfg(unix)]
fn account_exists(name: &str, uid: u32) -> bool {
    std::process::Command::new("getent")
        .args(["passwd", name])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .is_some_and(|line| line.split(':').nth(2).and_then(|u| u.parse::<u32>().ok()) == Some(uid))
}

/// Takes the Linux account away; the files stay unless `delete_home`.
#[cfg(unix)]
pub fn remove_account(user: &User, delete_home: bool) -> Result<(), String> {
    let out = std::process::Command::new("userdel").arg(&user.name).output().map_err(|e| format!("userdel: {e}"))?;
    if !out.status.success() {
        let text = String::from_utf8_lossy(&out.stderr).trim().to_string();
        // Not there (an image that was rebuilt): nothing to take away.
        if !text.contains("does not exist") {
            return Err(format!("userdel: {text}"));
        }
    }
    if delete_home {
        let home = user.home();
        if home.starts_with(users::HOME_ROOT) && home != Path::new(users::HOME_ROOT) {
            std::fs::remove_dir_all(&home).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn remove_account(_user: &User, _delete_home: bool) -> Result<(), String> {
    Err("accounts need a Linux host".to_string())
}

/// Size of the files in an account's home, in bytes (a walk, counted once; `None` when it cannot be read).
pub fn home_bytes(user: &User) -> Option<u64> {
    fn walk(dir: &Path, depth: u32, total: &mut u64) -> std::io::Result<()> {
        if depth > 32 {
            return Ok(());
        }
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.is_dir() {
                let _ = walk(&entry.path(), depth + 1, total);
            } else {
                *total += meta.len();
            }
        }
        Ok(())
    }
    let mut total = 0;
    walk(&user.home(), 0, &mut total).ok()?;
    Some(total)
}

// ---- an older host's files -------------------------------------------------------------------------------

#[cfg_attr(not(unix), allow(dead_code))]
/// What an older host kept in its one home that belongs to whoever used it: agent sign-ins and their history, git
/// and ssh settings. The host's own config (`.config/com.maxmoffa.flowcode`) and adapters stay where they are.
pub const LEGACY_HOME_ENTRIES: &[&str] = &[
    ".claude",
    ".claude.json",
    ".codex",
    ".gemini",
    ".cline",
    ".vibe",
    ".config/opencode",
    ".local/share/opencode",
    ".ssh",
    ".gitconfig",
    ".git-credentials",
    ".bash_history",
];

/// Hands the files of a host that had no accounts (`/home/flowcode`, `/work`) to the first administrator: the
/// sign-ins and histories move into their home, and every folder of `/work` gets a link in `~/progetti` (the
/// folders stay where they are, so the chats that name `/work/<name>` still find them). Done once (a marker in
/// the config folder says to whom), and only ever adds: nothing existing is overwritten.
#[cfg(unix)]
pub fn migrate_legacy(admin: &User, old_home: &Path) -> Result<Vec<String>, String> {
    let marker = legacy_marker().ok_or("no config folder")?;
    if marker.exists() {
        return Ok(Vec::new());
    }
    let mut done = Vec::new();
    let (uid, gid) = (admin.uid, admin.uid);
    let home = admin.home();
    if old_home != home {
        for rel in LEGACY_HOME_ENTRIES {
            let from = old_home.join(rel);
            let to = home.join(rel);
            if std::fs::symlink_metadata(&from).is_err() || std::fs::symlink_metadata(&to).is_ok() {
                continue;
            }
            if let Some(parent) = to.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
                chown_missing_dirs(parent, &home, uid, gid);
            }
            move_tree(&from, &to).map_err(|e| format!("{rel}: {e}"))?;
            chown_tree(&to, uid, gid);
            done.push(rel.to_string());
        }
    }
    let work = Path::new(LEGACY_WORK);
    if work.is_dir() {
        let projects = home.join("progetti");
        std::fs::create_dir_all(&projects).map_err(|e| e.to_string())?;
        for entry in std::fs::read_dir(work).map_err(|e| e.to_string())?.flatten() {
            let from = entry.path();
            let link = projects.join(entry.file_name());
            if std::fs::symlink_metadata(&link).is_ok() {
                continue;
            }
            chown_tree(&from, uid, gid);
            if std::os::unix::fs::symlink(&from, &link).is_ok() {
                let _ = std::os::unix::fs::lchown(&link, Some(uid), Some(gid));
                done.push(format!("work/{}", entry.file_name().to_string_lossy()));
            }
        }
        // The folder itself, so the account can add to it.
        let _ = std::os::unix::fs::chown(work, Some(uid), Some(gid));
    }
    users::write_private(&marker, admin.name.as_bytes())?;
    Ok(done)
}

#[cfg(not(unix))]
pub fn migrate_legacy(_admin: &User, _old_home: &Path) -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

/// Gives the folders `dir` made on the way down from `home` to the account.
#[cfg(unix)]
fn chown_missing_dirs(dir: &Path, home: &Path, uid: u32, gid: u32) {
    let mut cur = dir.to_path_buf();
    while cur.starts_with(home) && cur != home {
        let _ = std::os::unix::fs::chown(&cur, Some(uid), Some(gid));
        if !cur.pop() {
            break;
        }
    }
}

/// Renames `from` to `to`; across volumes (`EXDEV`) it copies the tree and removes the original.
#[cfg(unix)]
fn move_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    copy_tree(from, to)?;
    if std::fs::symlink_metadata(from)?.is_dir() {
        std::fs::remove_dir_all(from)
    } else {
        std::fs::remove_file(from)
    }
}

#[cfg(unix)]
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.file_type().is_symlink() {
        return std::os::unix::fs::symlink(std::fs::read_link(from)?, to);
    }
    if meta.is_dir() {
        std::fs::create_dir(to)?;
        std::fs::set_permissions(to, meta.permissions())?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(from, to).map(|_| ())
    }
}

/// Hands a tree to the account, links as they are (not what they point to).
#[cfg(unix)]
pub fn chown_tree(path: &Path, uid: u32, gid: u32) {
    let _ = std::os::unix::fs::lchown(path, Some(uid), Some(gid));
    let Ok(meta) = std::fs::symlink_metadata(path) else { return };
    if meta.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                chown_tree(&entry.path(), uid, gid);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flowcode-confine-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn me() -> RunAs {
        RunAs { name: "max".into(), uid: 10_001, gid: 10_001, home: PathBuf::from("/home/max") }
    }

    #[test]
    fn container_ids_are_not_names() {
        assert!(looks_like_container_id("3f2a9c1b7d4e"));
        assert!(looks_like_container_id(&"ab".repeat(32)));
        for no in ["", "nas", "3f2a9c1b7d4", "3f2a9c1b7d4eX", "my-docker-host", "zzzzzzzzzzzz"] {
            assert!(!looks_like_container_id(no), "{no}");
        }
    }

    #[test]
    fn the_host_name_takes_the_first_usable_source() {
        assert_eq!(pick_host_name(Some("From env"), Some("cfg"), Some("first"), Some("box")), "From env");
        assert_eq!(pick_host_name(Some("  "), Some("cfg"), Some("first"), Some("box")), "cfg");
        assert_eq!(pick_host_name(None, None, Some("first"), Some("box")), "first");
        assert_eq!(pick_host_name(None, None, None, Some("box")), "box");
        assert_eq!(pick_host_name(None, None, None, Some("3f2a9c1b7d4e")), "Flowcode");
        assert_eq!(pick_host_name(None, None, None, None), "Flowcode");
        assert_eq!(pick_host_name(None, None, Some("3f2a9c1b7d4e"), Some("x")), "3f2a9c1b7d4e", "a name somebody typed is kept");
    }

    #[test]
    fn homes_name_their_owner_textually() {
        assert_eq!(home_owner("/home/max").as_deref(), Some("max"));
        assert_eq!(home_owner("/home/max/progetti/a").as_deref(), Some("max"));
        for no in ["/home", "/home/", "/home/Max", "/home/max/../pal", "/homes/max", "/work/x", "relative/home/max", "/home/root", "/home/flowcode/x"] {
            assert_eq!(home_owner(no), None, "{no}");
        }
    }

    #[test]
    fn children_are_started_as_the_account_with_no_capabilities() {
        let args = setpriv_args(&me());
        assert_eq!(args[0], "--reuid=10001");
        assert_eq!(args[1], "--regid=10001");
        assert!(args.contains(&"--init-groups".to_string()) && args.contains(&"--no-new-privs".to_string()));
        assert!(args.contains(&"--ambient-caps=-all".to_string()) && args.contains(&"--inh-caps=-all".to_string()));
        assert_eq!(args.last().unwrap(), "--");
        let env: std::collections::HashMap<_, _> = child_env(&me()).into_iter().collect();
        assert_eq!(env["HOME"], "/home/max");
        assert_eq!((env["USER"].as_str(), env["LOGNAME"].as_str()), ("max", "max"));
        let mut original = std::process::Command::new("node");
        original.arg("adapter.js").env("FOO", "bar").env_remove("BAZ").current_dir("/home/max/progetti");
        let wrapped = wrap_std(&original, &me());
        assert_eq!(wrapped.get_program(), "setpriv");
        let argv: Vec<_> = wrapped.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(&argv[argv.len() - 3..], ["--", "node", "adapter.js"]);
        let envs: std::collections::HashMap<_, _> = wrapped.get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect();
        assert_eq!(envs["FOO"].as_deref(), Some("bar"));
        assert_eq!(envs["BAZ"], None);
        assert_eq!(envs["HOME"].as_deref(), Some("/home/max"));
        assert_eq!(envs["FLOW_SPACE_KEY"], None, "the host's keys do not reach the account");
        assert_eq!(wrapped.get_current_dir(), Some(Path::new("/home/max/progetti")));
        let pty = pty_command(&me(), "/bin/bash");
        assert_eq!(pty.get_argv().first().unwrap().to_string_lossy(), "setpriv");
        assert_eq!(pty.get_argv().last().unwrap().to_string_lossy(), "/bin/bash");
    }

    #[test]
    fn useradd_makes_the_home_and_the_group_of_the_uid() {
        let user = User {
            name: "max".into(),
            display: "Max".into(),
            uid: 10_005,
            role: users::Role::User,
            disabled: false,
            password_hash: String::new(),
            must_change_password: false,
            default_agent: None,
            created_at: 0,
            last_login_at: None,
        };
        let args = useradd_args(&user);
        assert_eq!(args.join(" ").replace('\\', "/"), "-m -u 10005 -g 10005 -s /bin/bash -d /home/max max");
        assert_eq!(RunAs::of(&user).gid, 10_005);
        assert!(RunAs::of(&user).projects().ends_with("progetti"));
    }

    #[test]
    fn the_guard_keeps_paths_inside_the_root() {
        let base = scratch("guard");
        let home = base.join("alice");
        let other = base.join("bob");
        std::fs::create_dir_all(home.join("progetti/app")).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("secret"), "x").unwrap();
        std::fs::write(home.join("progetti/app/a.txt"), "x").unwrap();
        let roots = vec![home.clone()];
        let s = |p: &Path| p.to_string_lossy().into_owned();
        // Inside: the root, a folder, a file, and a file that does not exist yet.
        assert!(guard(&roots, &s(&home)).is_ok());
        assert!(guard(&roots, &s(&home.join("progetti/app/a.txt"))).is_ok());
        assert!(guard(&roots, &s(&home.join("progetti/app/new/deeper/file.txt"))).is_ok());
        // Outside: the sibling, the parent, a prefix that is only text-wise the same, and `..` tricks.
        assert!(guard(&roots, &s(&other.join("secret"))).is_err());
        assert!(guard(&roots, &s(&base)).is_err());
        assert!(guard(&roots, &format!("{}-evil", s(&home))).is_err());
        assert!(guard(&roots, &format!("{}/../bob/secret", s(&home))).is_err());
        assert!(guard(&roots, &format!("{}/progetti/missing/../../../../bob/secret", s(&home))).is_err());
        assert!(guard(&roots, "relative/path").is_err());
        assert!(guard(&roots, "").is_err());
        assert!(guard(&roots, "/home/alice\0/x").is_err());
        // A second root opens a second place.
        assert!(guard(&[home.clone(), other.clone()], &s(&other.join("secret"))).is_ok());
        std::fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_that_leads_out_is_refused() {
        let base = scratch("guard-link");
        let home = base.join("alice");
        let other = base.join("bob");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(&other, home.join("door")).unwrap();
        assert!(guard(&[home.clone()], &home.join("door/secret").to_string_lossy()).is_err());
        assert!(guard(&[home.clone()], &home.join("door/newfile").to_string_lossy()).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }
}
