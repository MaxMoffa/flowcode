//! Sandboxes: direct subdirectories of one root, and the file access confined to them.

use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const MAX_ID: usize = 48;
const CLONE_TIMEOUT: Duration = Duration::from_secs(300);
pub const DEFAULT_READ_BYTES: usize = 200_000;
const MAX_ENTRIES: usize = 500;

/// The folder holding the sandboxes: `FLOWCODE_SANDBOX_ROOT`, else `/work` (`<home>/flowcode-sandboxes` where
/// there is no such convention). Created when missing.
pub fn root(app: &AppHandle) -> Result<PathBuf, String> {
    let root = location(app)?;
    std::fs::create_dir_all(&root).map_err(|e| format!("cannot create the sandbox root {}: {e}", root.display()))?;
    root.canonicalize().map_err(|e| e.to_string())
}

/// Where the sandbox root is, without making it.
fn location(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(match std::env::var("FLOWCODE_SANDBOX_ROOT").ok().filter(|v| !v.trim().is_empty()) {
        Some(root) => PathBuf::from(root),
        // With accounts the sandboxes are the first administrator's (the MCP server acts for them).
        None if crate::headless::users_mode() => match super::super::users::get().and_then(|u| u.first_admin()) {
            Some(admin) => admin.home().join("progetti").join("mcp-sandboxes"),
            None => return Err("no administrator yet: create one in the web UI first".into()),
        },
        None if cfg!(unix) => PathBuf::from("/work"),
        None => app.path().home_dir().map_err(|e| e.to_string())?.join("flowcode-sandboxes"),
    })
}

/// A sandbox id: 1-48 characters of `a-z 0-9 -`.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// A name as an id: lowercase letters and digits, runs of anything else becoming one `-`, at most 48 characters.
/// A name with nothing usable in it gives `sandbox`.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.truncate(MAX_ID - 5);
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "sandbox".to_string() } else { out }
}

fn random_suffix() -> String {
    let mut buf = [0u8; 2];
    let _ = getrandom::fill(&mut buf);
    format!("{:02x}{:02x}", buf[0], buf[1])
}

/// An id for a new sandbox under `root`: the name's slug, or that plus a short random suffix when taken.
pub fn unique_id(root: &Path, name: Option<&str>) -> String {
    let base = name.map_or_else(|| "sandbox".to_string(), slug);
    let mut id = if name.is_some() { base.clone() } else { format!("{base}-{}", random_suffix()) };
    while std::fs::symlink_metadata(root.join(&id)).is_ok() {
        id = format!("{base}-{}", random_suffix());
    }
    id
}

/// The sandbox `id`: its canonical path, once the id is valid, the folder exists, is no symlink and is a
/// direct child of the root.
pub fn dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(format!("invalid sandbox id `{id}`: use 1-{MAX_ID} characters of a-z, 0-9 and -"));
    }
    let path = root.join(id);
    let meta = std::fs::symlink_metadata(&path).map_err(|_| format!("unknown sandbox `{id}`"))?;
    if !meta.is_dir() {
        return Err(format!("unknown sandbox `{id}`"));
    }
    let canonical = path.canonicalize().map_err(|e| e.to_string())?;
    if canonical.parent() != Some(root) {
        return Err(format!("unknown sandbox `{id}`"));
    }
    Ok(canonical)
}

/// A relative path as a path inside `base` (a canonical sandbox folder), or why it is refused: no absolute
/// paths, no `..`, and no way out through a symlink - the deepest part that exists is resolved and must be
/// inside `base`. The path may not exist yet (a file about to be written).
pub fn confine(base: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.contains(['\0', '\\']) {
        return Err("invalid path: use `/` as the separator".into());
    }
    let rel_path = Path::new(rel);
    if rel.starts_with('/') || rel_path.is_absolute() {
        return Err(format!("`{rel}` is absolute: use a path relative to the sandbox"));
    }
    let mut clean = PathBuf::new();
    for part in rel_path.components() {
        match part {
            Component::Normal(p) => clean.push(p),
            Component::CurDir => {}
            _ => return Err(format!("`{rel}` leaves the sandbox: no `..` or drive prefixes")),
        }
    }
    let joined = base.join(&clean);
    // The deepest ancestor that exists (a dangling symlink counts as existing, and fails to resolve).
    let mut existing = joined.as_path();
    while std::fs::symlink_metadata(existing).is_err() {
        existing = existing.parent().ok_or("invalid path")?;
    }
    let resolved = existing.canonicalize().map_err(|_| format!("`{rel}` goes through a broken symlink"))?;
    if !resolved.starts_with(base) {
        return Err(format!("`{rel}` leaves the sandbox (symlink)"));
    }
    let rest = joined.strip_prefix(existing).map_err(|_| "invalid path".to_string())?;
    Ok(if rest.as_os_str().is_empty() { resolved } else { resolved.join(rest) })
}

fn created_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.created().or_else(|_| m.modified()))
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

/// A git URL the clone accepts: https, http, ssh, git or scp-style, never an option or a local transport.
pub fn valid_git_url(url: &str) -> bool {
    let url = url.trim();
    if url.is_empty() || url.starts_with('-') || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    ["https://", "http://", "ssh://", "git://"].iter().any(|p| url.starts_with(p)) || (url.contains('@') && url.contains(':') && !url.contains("::"))
}

fn clone(dir: &Path, url: &str, branch: Option<&str>) -> Result<(), String> {
    if !valid_git_url(url) {
        return Err("git_url must be an https://, http://, ssh://, git:// or git@host:path URL".into());
    }
    let mut cmd = std::process::Command::new("git");
    cmd.args(["clone", "--depth", "1"]);
    if let Some(branch) = branch {
        if branch.starts_with('-') || branch.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err("invalid branch".into());
        }
        cmd.arg(format!("--branch={branch}"));
    }
    cmd.args(["--", url.trim(), "."])
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ALLOW_PROTOCOL", "https:http:ssh:git")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("cannot run git: {e}"))?;
    let mut stderr = child.stderr.take();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(s) = stderr.as_mut() {
            let _ = s.take(8192).read_to_string(&mut text);
        }
        text
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status,
            None if started.elapsed() > CLONE_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("git clone took more than 5 minutes and was stopped".into());
            }
            None => std::thread::sleep(Duration::from_millis(100)),
        }
    };
    let text = reader.join().unwrap_or_default();
    if status.success() { Ok(()) } else { Err(format!("git clone failed: {}", text.trim())) }
}

pub fn create(app: &AppHandle, name: Option<&str>, git_url: Option<&str>, branch: Option<&str>) -> Result<Value, String> {
    let root = root(app)?;
    let id = unique_id(&root, name.filter(|n| !n.trim().is_empty()));
    let path = root.join(&id);
    std::fs::create_dir(&path).map_err(|e| format!("cannot create the sandbox: {e}"))?;
    if let Some(url) = git_url.filter(|u| !u.trim().is_empty()) {
        if let Err(e) = clone(&path, url, branch.filter(|b| !b.trim().is_empty())) {
            let _ = std::fs::remove_dir_all(&path);
            return Err(e);
        }
    }
    hand_over(&root, &path);
    Ok(json!({ "id": id, "path": path.to_string_lossy() }))
}

/// Every sandbox: id, path, creation time.
pub fn list(app: &AppHandle) -> Result<Vec<Value>, String> {
    list_in(&root(app)?)
}

/// The same for a page that only looks: no root folder is made (in an administrator's home it would be the
/// host's, not theirs, until a sandbox is created).
pub fn list_existing(app: &AppHandle) -> Result<Vec<Value>, String> {
    let root = location(app)?;
    if !root.is_dir() {
        return Ok(Vec::new());
    }
    list_in(&root.canonicalize().map_err(|e| e.to_string())?)
}

fn list_in(root: &Path) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(root).map_err(|e| e.to_string())?.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if valid_id(&id) && dir(root, &id).is_ok() {
            out.push(json!({ "id": id, "path": entry.path().to_string_lossy(), "created": created_ms(&entry.path()) }));
        }
    }
    out.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(out)
}

/// Removes the sandbox folder (the caller has closed its tasks). Never the root, never anything but a direct child.
pub fn destroy(app: &AppHandle, id: &str) -> Result<(), String> {
    let root = root(app)?;
    let path = dir(&root, id)?;
    if path == root {
        return Err("refusing to remove the root".into());
    }
    std::fs::remove_dir_all(&path).map_err(|e| format!("cannot remove the sandbox: {e}"))
}

pub fn read_file(base: &Path, rel: &str, max_bytes: Option<usize>) -> Result<Value, String> {
    let path = confine(base, rel)?;
    let meta = std::fs::metadata(&path).map_err(|_| format!("`{rel}` not found"))?;
    if !meta.is_file() {
        return Err(format!("`{rel}` is not a file"));
    }
    let max = max_bytes.unwrap_or(DEFAULT_READ_BYTES).clamp(1, 5_000_000);
    let mut bytes = Vec::new();
    std::fs::File::open(&path).and_then(|f| f.take(max as u64).read_to_end(&mut bytes)).map_err(|e| e.to_string())?;
    let truncated = meta.len() > bytes.len() as u64;
    Ok(json!({ "path": rel, "size": meta.len(), "truncated": truncated, "content": String::from_utf8_lossy(&bytes) }))
}

pub fn write_file(base: &Path, rel: &str, content: &str) -> Result<Value, String> {
    if rel.trim().is_empty() {
        return Err("path is empty".into());
    }
    let path = confine(base, rel)?;
    if path == base {
        return Err("path names the sandbox itself".into());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        // Created folders can't have escaped (no symlinks were followed), but the file's own place is rechecked.
        confine(base, rel)?;
    }
    std::fs::write(&path, content).map_err(|e| e.to_string())?;
    Ok(json!({ "path": rel, "bytes": content.len() }))
}

pub fn list_files(base: &Path, rel: Option<&str>, depth: Option<usize>) -> Result<Value, String> {
    let start = confine(base, rel.unwrap_or(""))?;
    if !start.is_dir() {
        return Err(format!("`{}` is not a folder", rel.unwrap_or("")));
    }
    let depth = depth.unwrap_or(2).clamp(1, 10);
    let mut entries = Vec::new();
    let mut truncated = false;
    walk(base, &start, depth, &mut entries, &mut truncated);
    Ok(json!({ "entries": entries, "truncated": truncated }))
}

fn walk(base: &Path, dir: &Path, depth: usize, out: &mut Vec<Value>, truncated: &mut bool) {
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut items: Vec<_> = read.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for item in items {
        if out.len() >= MAX_ENTRIES {
            *truncated = true;
            return;
        }
        let path = item.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        let kind = if meta.is_symlink() { "symlink" } else if meta.is_dir() { "dir" } else { "file" };
        let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        out.push(json!({ "path": rel, "type": kind, "size": if kind == "file" { meta.len() } else { 0 } }));
        if kind == "dir" && depth > 1 && item.file_name() != ".git" {
            walk(base, &path, depth - 1, out, truncated);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fc-sandbox-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn slugs_are_ids() {
        assert_eq!(slug("My Demo Project!"), "my-demo-project");
        assert_eq!(slug("  --x--  "), "x");
        assert_eq!(slug("???"), "sandbox");
        assert_eq!(slug("Ünï/../etc"), "n-etc");
        assert!(slug(&"a".repeat(200)).len() <= MAX_ID);
        assert!(valid_id(&slug("Hello World")));
        assert!(valid_id("abc-1") && !valid_id("") && !valid_id("A") && !valid_id("a/b") && !valid_id("..") && !valid_id(&"a".repeat(49)));
    }

    #[test]
    fn unique_ids_avoid_existing_folders() {
        let root = tmp("unique");
        std::fs::create_dir(root.join("demo")).unwrap();
        let id = unique_id(&root, Some("demo"));
        assert!(id.starts_with("demo-") && valid_id(&id));
        assert_eq!(unique_id(&root, Some("fresh")), "fresh");
        assert!(valid_id(&unique_id(&root, None)));
    }

    #[test]
    fn paths_stay_inside_the_sandbox() {
        let base = tmp("confine");
        assert_eq!(confine(&base, "a/b.txt").unwrap(), base.join("a").join("b.txt"));
        assert_eq!(confine(&base, "./a/./b").unwrap(), base.join("a").join("b"));
        assert_eq!(confine(&base, "").unwrap(), base);
        for bad in ["/etc/passwd", "\\windows", "../x", "a/../../x", "a/..", "..", "C:\\x", "a\0b"] {
            assert!(confine(&base, bad).is_err(), "{bad} was accepted");
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_lead_out() {
        let base = tmp("symlink");
        let outside = tmp("outside");
        std::fs::write(outside.join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(&outside, base.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.join("secret"), base.join("file-link")).unwrap();
        std::os::unix::fs::symlink(outside.join("missing"), base.join("dangling")).unwrap();
        assert!(confine(&base, "link").is_err());
        assert!(confine(&base, "link/secret").is_err());
        assert!(confine(&base, "link/new/file").is_err());
        assert!(confine(&base, "file-link").is_err());
        assert!(confine(&base, "dangling").is_err());
        assert!(read_file(&base, "link/secret", None).is_err());
        assert!(write_file(&base, "link/new.txt", "x").is_err());
        assert!(!outside.join("new.txt").exists());
    }

    #[test]
    fn files_are_written_read_and_listed() {
        let base = tmp("files");
        write_file(&base, "src/main.txt", "hello").unwrap();
        let read = read_file(&base, "src/main.txt", None).unwrap();
        assert_eq!(read["content"], "hello");
        assert_eq!(read["truncated"], false);
        assert_eq!(read_file(&base, "src/main.txt", Some(2)).unwrap()["truncated"], true);
        assert!(read_file(&base, "src", None).is_err() && read_file(&base, "nope", None).is_err());
        assert!(write_file(&base, "../out.txt", "x").is_err() && write_file(&base, "", "x").is_err());
        let list = list_files(&base, None, None).unwrap();
        let paths: Vec<_> = list["entries"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap().to_string()).collect();
        assert_eq!(paths, ["src", "src/main.txt"]);
        assert_eq!(list_files(&base, None, Some(1)).unwrap()["entries"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn git_urls_are_filtered() {
        assert!(valid_git_url("https://github.com/a/b.git") && valid_git_url("git@github.com:a/b.git") && valid_git_url("ssh://git@x/y"));
        for bad in ["--upload-pack=x", "ext::sh -c id", "file:///etc", "/local/repo", "", "https://a b"] {
            assert!(!valid_git_url(bad), "{bad}");
        }
    }
}

/// With accounts the agents of a sandbox run as the first administrator: what the host made is handed to them.
#[allow(unused_variables)]
fn hand_over(root: &Path, path: &Path) {
    #[cfg(unix)]
    if let Some(admin) = super::super::users::get().and_then(|u| u.first_admin()).filter(|_| crate::headless::users_mode()) {
        let (uid, gid) = (admin.uid, admin.uid);
        let _ = std::os::unix::fs::chown(root, Some(uid), Some(gid));
        crate::headless::confine::chown_tree(path, uid, gid);
    }
}
