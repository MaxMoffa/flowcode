//! Taking an agent's saved chats along with a project that moves to another computer (Claude and Codex only).
//!
//! Chats are not in the project folder: Claude keeps `<claude>/projects/<encode_cwd(cwd)>/<id>.jsonl` (+ `<id>/`
//! and `file-history/<id>`), Codex `<codex>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl` (+ a line in
//! `session_index.jsonl`). Both name the folder they ran in (`cwd`), so a chat only shows up for the project at
//! its new place if the path inside is rewritten.
//!
//! `export` reads what belongs to a folder into one bounded archive (zstd-compressed JSON); `import` writes an
//! archive into another home for the folder's new path. Both work on plain directories (`Dirs`): on a host with
//! accounts they run in a child process started as the account (see `remote::project_move`), so the host never
//! touches an account's files itself.
//!
//! Rewriting is done per JSON line, on the `cwd` and `payload.cwd` fields only - never a blind text replace - and
//! understands both path forms (`C:\Users\me\app` and `/home/me/app`). A chat id that already exists in the
//! target is never overwritten. Everything an archive names (ids, folders, file names) is validated before it
//! becomes a path.

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use base64::Engine;
use serde::{Deserialize, Serialize};

use super::claude_history::encode_cwd;
use super::is_safe_session_id;

/// The largest archive (compressed) an export may make.
pub(crate) const MAX_ARCHIVE_BYTES: usize = 32 * 1024 * 1024;
/// Most raw bytes an export reads in total, and most an import will inflate.
const MAX_RAW_BYTES: u64 = 256 * 1024 * 1024;
const MAX_SESSIONS: usize = 5000;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXTRA_DEPTH: usize = 8;
const FIRST_LINE_BYTES: u64 = 1024 * 1024;

/// Where an account's agents keep their chats.
#[derive(Clone, Debug)]
pub(crate) struct Dirs {
    pub claude: PathBuf,
    pub codex: PathBuf,
}

impl Dirs {
    /// The default folders of the account whose home is `home`.
    pub(crate) fn of_home(home: &Path) -> Dirs {
        Dirs { claude: home.join(".claude"), codex: home.join(".codex") }
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Archive {
    version: u32,
    /// The folder the chats belonged to.
    source_cwd: String,
    claude: Vec<ClaudeSession>,
    codex: Vec<CodexSession>,
}

#[derive(Serialize, Deserialize)]
struct ClaudeSession {
    id: String,
    /// The folder this chat ran in (inside the project; it is where the project moved that decides the new place).
    cwd: String,
    transcript: String,
    extras: Vec<Extra>,
}

/// A file next to a Claude transcript: `area` `session` is below `<project folder>/<id>/`, `history` below
/// `file-history/<id>/`.
#[derive(Serialize, Deserialize)]
struct Extra {
    area: String,
    rel: String,
    /// base64
    data: String,
}

#[derive(Serialize, Deserialize)]
struct CodexSession {
    id: String,
    /// `2026/11/26`: the day folders below `sessions`.
    day: String,
    file: String,
    text: String,
    /// Its lines of `session_index.jsonl`.
    index: Vec<String>,
}

pub(crate) struct Exported {
    pub bytes: Vec<u8>,
    pub sessions: u64,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ImportReport {
    pub imported: u64,
    pub skipped: u64,
}

// ---- paths ------------------------------------------------------------------------------------------------

/// A Windows path (`C:\x`, `C:/x`, `\\server\share`), whatever the system this runs on.
fn is_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') || p.starts_with("\\\\")
}

/// What follows `root` in `cwd` (with `/` separators, empty when they are the same folder), or `None` when `cwd` is not
/// inside `root`. Separators and a trailing one do not matter; Windows paths ignore case.
fn strip_root(cwd: &str, root: &str) -> Option<String> {
    let flat = |p: &str| p.replace('\\', "/");
    let (cwd_flat, root_flat) = (flat(cwd), flat(root.trim_end_matches(['\\', '/'])));
    if root_flat.is_empty() {
        return None;
    }
    let windows = is_windows_path(root);
    let (a, b) = if windows { (cwd_flat.to_ascii_lowercase(), root_flat.to_ascii_lowercase()) } else { (cwd_flat.clone(), root_flat.clone()) };
    let rest = a.strip_prefix(&b)?;
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.starts_with('/').then(|| cwd_flat[root_flat.len()..].trim_matches('/').to_string())
}

/// `cwd` moved with its project: the part below `from` is put below `to`, with the separators of `to`'s system.
pub(crate) fn rebase(cwd: &str, from: &str, to: &str) -> Option<String> {
    let rest = strip_root(cwd, from)?;
    let base = to.trim_end_matches(['\\', '/']);
    if rest.is_empty() {
        return Some(if base.is_empty() { to.to_string() } else { base.to_string() });
    }
    let sep = if is_windows_path(to) { '\\' } else { '/' };
    Some(format!("{base}{sep}{}", rest.replace('/', &sep.to_string())))
}

/// Rewrites the `cwd` and `payload.cwd` strings of one JSON line that point into `from`. `None`: nothing to change
/// (the line is then kept byte for byte).
fn rewrite_line(line: &str, from: &str, to: &str) -> Option<String> {
    if !line.contains("\"cwd\"") {
        return None;
    }
    let mut value: serde_json::Value = serde_json::from_str(line).ok()?;
    fn fix(slot: Option<&mut serde_json::Value>, from: &str, to: &str) -> bool {
        let Some(slot) = slot else { return false };
        let Some(new) = slot.as_str().and_then(|s| rebase(s, from, to)) else { return false };
        let changed = slot.as_str() != Some(new.as_str());
        if changed {
            *slot = serde_json::Value::String(new);
        }
        changed
    }
    let a = fix(value.get_mut("cwd"), from, to);
    let b = fix(value.get_mut("payload").and_then(|p| p.get_mut("cwd")), from, to);
    (a || b).then(|| value.to_string())
}

/// `rewrite_line` over a whole file's text, line endings kept.
fn rewrite_text(text: &str, from: &str, to: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for chunk in text.split_inclusive('\n') {
        let body = chunk.trim_end_matches(['\n', '\r']);
        match rewrite_line(body, from, to) {
            Some(new) => {
                out.push_str(&new);
                out.push_str(&chunk[body.len()..]);
            }
            None => out.push_str(chunk),
        }
    }
    out
}

/// The first `cwd` a transcript's lines name.
fn first_cwd(text: &str) -> Option<String> {
    text.lines().take(80).filter(|l| l.contains("\"cwd\"")).find_map(|l| {
        let v: serde_json::Value = serde_json::from_str(l).ok()?;
        v.get("cwd").and_then(|c| c.as_str()).filter(|c| !c.is_empty()).map(str::to_string)
    })
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

/// A relative path from an archive as safe components, or `None`.
fn safe_rel(rel: &str) -> Option<Vec<&str>> {
    let parts: Vec<&str> = rel.split('/').collect();
    let ok = !parts.is_empty()
        && parts.len() <= 40
        && parts.iter().all(|p| !p.is_empty() && *p != "." && *p != ".." && p.len() <= 255 && !p.contains(['\\', ':', '\0']));
    ok.then_some(parts)
}

fn io(e: std::io::Error) -> String {
    e.to_string()
}

// ---- export -----------------------------------------------------------------------------------------------

struct Budget {
    left: u64,
}

impl Budget {
    fn take(&mut self, n: u64) -> bool {
        if n > self.left {
            return false;
        }
        self.left -= n;
        true
    }
}

fn file_len(path: &Path) -> Option<u64> {
    let meta = path.symlink_metadata().ok()?;
    (meta.is_file() && meta.len() <= MAX_FILE_BYTES).then_some(meta.len())
}

/// Every plain file below `dir` as (relative path with `/`, absolute path); links are not followed.
fn files_below(dir: &Path) -> Vec<(String, PathBuf)> {
    fn walk(dir: &Path, rel: &str, depth: usize, out: &mut Vec<(String, PathBuf)>) {
        if depth > MAX_EXTRA_DEPTH {
            return;
        }
        let Ok(read) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = read.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let Some(name) = e.file_name().to_str().map(str::to_string) else { continue };
            let Ok(kind) = e.file_type() else { continue };
            let child = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if kind.is_dir() {
                walk(&e.path(), &child, depth + 1, out);
            } else if kind.is_file() {
                out.push((child, e.path()));
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, "", 0, &mut out);
    out
}

fn extras_of(dir: &Path, area: &str, budget: &mut Budget, out: &mut Vec<Extra>) {
    for (rel, path) in files_below(dir) {
        let Some(len) = file_len(&path) else { continue };
        if !budget.take(len) {
            return;
        }
        if let Ok(bytes) = std::fs::read(&path) {
            out.push(Extra { area: area.to_string(), rel, data: b64().encode(bytes) });
        }
    }
}

fn export_claude(dirs: &Dirs, root: &str, budget: &mut Budget) -> Vec<ClaudeSession> {
    let projects = dirs.claude.join("projects");
    let enc = encode_cwd(root.trim_end_matches(['\\', '/']));
    let mut out = Vec::new();
    let Ok(read) = std::fs::read_dir(&projects) else { return out };
    let mut folders: Vec<_> = read.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).collect();
    folders.sort_by_key(|e| e.file_name());
    for folder in folders {
        let name = folder.file_name().to_string_lossy().into_owned();
        // The folder name is lossy (`a/b-c` and `a/b/c` collide): it only narrows the search, the cwd inside decides.
        if name != enc && !name.starts_with(&format!("{enc}-")) {
            continue;
        }
        let Ok(files) = std::fs::read_dir(folder.path()) else { continue };
        let mut files: Vec<_> = files.flatten().collect();
        files.sort_by_key(|e| e.file_name());
        for file in files {
            if out.len() >= MAX_SESSIONS {
                return out;
            }
            let fname = file.file_name().to_string_lossy().into_owned();
            let Some(id) = fname.strip_suffix(".jsonl").filter(|id| is_safe_session_id(id)) else { continue };
            let Some(len) = file_len(&file.path()) else { continue };
            let Ok(text) = std::fs::read_to_string(file.path()) else { continue };
            let cwd = first_cwd(&text);
            let belongs = match &cwd {
                Some(c) => strip_root(c, root).is_some(),
                None => name == enc,
            };
            if !belongs || !budget.take(len) {
                continue;
            }
            let mut extras = Vec::new();
            extras_of(&folder.path().join(id), "session", budget, &mut extras);
            extras_of(&dirs.claude.join("file-history").join(id), "history", budget, &mut extras);
            out.push(ClaudeSession { id: id.to_string(), cwd: cwd.unwrap_or_else(|| root.to_string()), transcript: text, extras });
        }
    }
    out
}

/// The `(id, cwd)` a Codex rollout's first line names.
fn rollout_head(path: &Path) -> Option<(String, String)> {
    let file = std::fs::File::open(path).ok()?;
    let line = BufReader::new(file.take(FIRST_LINE_BYTES)).lines().next()?.ok()?;
    let v: serde_json::Value = serde_json::from_str(&line).ok()?;
    let payload = v.get("payload")?;
    Some((payload.get("id")?.as_str()?.to_string(), payload.get("cwd")?.as_str()?.to_string()))
}

fn index_lines(codex: &Path) -> Vec<(String, String)> {
    let Ok(raw) = std::fs::read_to_string(codex.join("session_index.jsonl")) else { return Vec::new() };
    raw.lines()
        .filter_map(|l| {
            let v: serde_json::Value = serde_json::from_str(l).ok()?;
            Some((v.get("id")?.as_str()?.to_string(), l.to_string()))
        })
        .collect()
}

fn export_codex(dirs: &Dirs, root: &str, budget: &mut Budget) -> Vec<CodexSession> {
    let sessions = dirs.codex.join("sessions");
    let index = index_lines(&dirs.codex);
    let mut out = Vec::new();
    for (rel, path) in files_below(&sessions) {
        if out.len() >= MAX_SESSIONS {
            break;
        }
        let parts: Vec<&str> = rel.split('/').collect();
        let Some((file, day)) = parts.split_last() else { continue };
        if !(file.starts_with("rollout-") && file.ends_with(".jsonl")) || day.is_empty() {
            continue;
        }
        let Some((id, cwd)) = rollout_head(&path) else { continue };
        if !is_safe_session_id(&id) || strip_root(&cwd, root).is_none() {
            continue;
        }
        let Some(len) = file_len(&path) else { continue };
        if !budget.take(len) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let lines = index.iter().filter(|(i, _)| *i == id).map(|(_, l)| l.clone()).collect();
        out.push(CodexSession { id, day: day.join("/"), file: file.to_string(), text, index: lines });
    }
    out
}

fn pack(archive: &Archive) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(archive).map_err(|e| e.to_string())?;
    zstd::stream::encode_all(&json[..], 3).map_err(io)
}

/// The Claude and Codex chats that ran in `cwd` (or below it), as one archive. Chats' side files (sub-agent
/// transcripts, file history) go along unless the archive would pass `MAX_ARCHIVE_BYTES` with them.
pub(crate) fn export(dirs: &Dirs, cwd: &str) -> Result<Exported, String> {
    let mut budget = Budget { left: MAX_RAW_BYTES };
    let mut archive = Archive { version: 1, source_cwd: cwd.to_string(), claude: export_claude(dirs, cwd, &mut budget), codex: export_codex(dirs, cwd, &mut budget) };
    let sessions = (archive.claude.len() + archive.codex.len()) as u64;
    let mut bytes = pack(&archive)?;
    if bytes.len() > MAX_ARCHIVE_BYTES {
        for s in &mut archive.claude {
            s.extras.clear();
        }
        bytes = pack(&archive)?;
    }
    if bytes.len() > MAX_ARCHIVE_BYTES {
        return Err("the chats are too big to move".to_string());
    }
    Ok(Exported { bytes, sessions })
}

// ---- import -----------------------------------------------------------------------------------------------

fn claude_has(projects: &Path, id: &str) -> bool {
    std::fs::read_dir(projects).is_ok_and(|read| read.flatten().any(|e| e.path().join(format!("{id}.jsonl")).symlink_metadata().is_ok()))
}

/// Writes `bytes` to a new file `path` (never over an existing one).
fn write_new(path: &Path, bytes: &[u8]) -> Result<bool, String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(io)?;
    }
    let tmp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).map_err(io)?;
    let written = file.write_all(bytes).and_then(|()| file.flush());
    drop(file);
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    // The name is taken between the check and now: the newcomer yields.
    if path.symlink_metadata().is_ok() {
        let _ = std::fs::remove_file(&tmp);
        return Ok(false);
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(true)
}

fn import_claude(dirs: &Dirs, archive: &Archive, new_cwd: &str, report: &mut ImportReport) -> Result<(), String> {
    let projects = dirs.claude.join("projects");
    for s in &archive.claude {
        if !is_safe_session_id(&s.id) {
            return Err("the archive holds an invalid chat id".to_string());
        }
        if claude_has(&projects, &s.id) {
            report.skipped += 1;
            continue;
        }
        let target_cwd = rebase(&s.cwd, &archive.source_cwd, new_cwd).unwrap_or_else(|| new_cwd.to_string());
        let folder = projects.join(encode_cwd(&target_cwd));
        for extra in &s.extras {
            let base = match extra.area.as_str() {
                "session" => folder.join(&s.id),
                "history" => dirs.claude.join("file-history").join(&s.id),
                _ => continue,
            };
            let Some(parts) = safe_rel(&extra.rel) else { return Err("the archive holds an invalid file name".to_string()) };
            let path = parts.iter().fold(base, |p, part| p.join(part));
            let Ok(bytes) = b64().decode(&extra.data) else { return Err("the archive is damaged".to_string()) };
            let bytes = match (extra.area.as_str(), extra.rel.ends_with(".jsonl"), std::str::from_utf8(&bytes)) {
                ("session", true, Ok(text)) => rewrite_text(text, &archive.source_cwd, new_cwd).into_bytes(),
                _ => bytes,
            };
            write_new(&path, &bytes)?;
        }
        // The transcript goes last: a chat that is there is a whole one.
        let text = rewrite_text(&s.transcript, &archive.source_cwd, new_cwd);
        if write_new(&folder.join(format!("{}.jsonl", s.id)), text.as_bytes())? {
            report.imported += 1;
        } else {
            report.skipped += 1;
        }
    }
    Ok(())
}

fn import_codex(dirs: &Dirs, archive: &Archive, new_cwd: &str, report: &mut ImportReport) -> Result<(), String> {
    let sessions = dirs.codex.join("sessions");
    let mut known: Vec<String> = index_lines(&dirs.codex).into_iter().map(|(id, _)| id).collect();
    for s in &archive.codex {
        let day = safe_rel(&s.day).filter(|d| d.len() <= 4 && d.iter().all(|p| p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')));
        let name_ok = s.file.starts_with("rollout-")
            && s.file.ends_with(&format!("-{}.jsonl", s.id))
            && s.file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
        let (true, Some(day)) = (is_safe_session_id(&s.id) && name_ok, day) else { return Err("the archive holds an invalid chat".to_string()) };
        if super::find_codex_rollout(&sessions, &s.id).is_some() {
            report.skipped += 1;
            continue;
        }
        let path = day.iter().fold(sessions.clone(), |p, part| p.join(part)).join(&s.file);
        let text = rewrite_text(&s.text, &archive.source_cwd, new_cwd);
        if !write_new(&path, text.as_bytes())? {
            report.skipped += 1;
            continue;
        }
        report.imported += 1;
        if !known.contains(&s.id) {
            use std::io::Write;
            let mut index = std::fs::OpenOptions::new().create(true).append(true).open(dirs.codex.join("session_index.jsonl")).map_err(io)?;
            for line in &s.index {
                writeln!(index, "{}", line.trim_end()).map_err(io)?;
            }
            known.push(s.id.clone());
        }
    }
    Ok(())
}

/// Writes the chats of `bytes` (from `export`) for the project that is now at `new_cwd`.
pub(crate) fn import(dirs: &Dirs, new_cwd: &str, bytes: &[u8]) -> Result<ImportReport, String> {
    let decoder = zstd::stream::read::Decoder::new(bytes).map_err(io)?;
    let mut json = Vec::new();
    decoder.take(MAX_RAW_BYTES * 2).read_to_end(&mut json).map_err(io)?;
    let archive: Archive = serde_json::from_slice(&json).map_err(|_| "the archive is damaged".to_string())?;
    if archive.version != 1 {
        return Err("the archive is from a newer Flowcode".to_string());
    }
    if new_cwd.trim().is_empty() {
        return Err("no destination folder".to_string());
    }
    let mut report = ImportReport::default();
    import_claude(dirs, &archive, new_cwd, &mut report)?;
    import_codex(dirs, &archive, new_cwd, &mut report)?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new() -> Tmp {
            let dir = std::env::temp_dir().join(format!("fc-history-move-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(&dir).unwrap();
            Tmp(dir)
        }
        fn dirs(&self, name: &str) -> Dirs {
            Dirs::of_home(&self.0.join(name))
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn put(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn claude_line(cwd: &str, text: &str) -> String {
        serde_json::json!({ "type": "user", "cwd": cwd, "message": { "content": text } }).to_string()
    }

    const WIN: &str = r"C:\Users\me\app";
    const LINUX: &str = "/home/u/progetti/app";

    #[test]
    fn cwd_moves_between_windows_and_linux_forms() {
        assert_eq!(rebase(WIN, WIN, LINUX).unwrap(), LINUX);
        assert_eq!(rebase(r"C:\Users\me\app\src\ui", WIN, LINUX).unwrap(), "/home/u/progetti/app/src/ui");
        assert_eq!(rebase(r"c:\users\ME\App\src", WIN, LINUX).unwrap(), "/home/u/progetti/app/src", "Windows ignores case");
        assert_eq!(rebase("/home/u/progetti/app/src/ui", LINUX, WIN).unwrap(), r"C:\Users\me\app\src\ui");
        assert_eq!(rebase("/home/u/progetti/app/", LINUX, r"D:\x\app").unwrap(), r"D:\x\app");
        assert_eq!(rebase("C:/Users/me/app/a", WIN, "/srv/app/").unwrap(), "/srv/app/a");
        // Not inside: left alone. A sibling that shares a prefix is not inside either.
        assert!(rebase(r"C:\Users\me\app2", WIN, LINUX).is_none());
        assert!(rebase("/home/u/progetti/application", LINUX, WIN).is_none());
        assert!(rebase("/home/U/progetti/app", LINUX, WIN).is_none(), "Linux paths are case sensitive");
    }

    #[test]
    fn only_cwd_fields_are_rewritten() {
        let line = serde_json::json!({
            "type": "user",
            "cwd": r"C:\Users\me\app\src",
            "message": { "content": r"look at C:\Users\me\app\main.rs" },
            "toolUseResult": { "cwd": r"C:\Users\me\app" },
        })
        .to_string();
        let out: serde_json::Value = serde_json::from_str(&rewrite_line(&line, WIN, LINUX).unwrap()).unwrap();
        assert_eq!(out["cwd"], "/home/u/progetti/app/src");
        assert_eq!(out["message"]["content"], r"look at C:\Users\me\app\main.rs", "text is not touched");
        assert_eq!(out["toolUseResult"]["cwd"], r"C:\Users\me\app", "only cwd and payload.cwd count");
        let codex = serde_json::json!({ "type": "session_meta", "payload": { "id": "x", "cwd": "/home/u/progetti/app/api" } }).to_string();
        let out: serde_json::Value = serde_json::from_str(&rewrite_line(&codex, LINUX, WIN).unwrap()).unwrap();
        assert_eq!(out["payload"]["cwd"], r"C:\Users\me\app\api");
        // Unchanged lines stay byte for byte, and so do line endings.
        assert!(rewrite_line(r#"{"cwd":"/elsewhere"}"#, LINUX, WIN).is_none());
        assert!(rewrite_line("not json \"cwd\"", LINUX, WIN).is_none());
        assert_eq!(rewrite_text("{ \"a\":1 }\r\nplain\n", LINUX, WIN), "{ \"a\":1 }\r\nplain\n");
    }

    fn fill_source(home: &Dirs) {
        let folder = home.claude.join("projects").join(encode_cwd(WIN));
        put(&folder.join("aaa.jsonl"), &format!("{}\n{}\n", claude_line(WIN, "hi"), claude_line(r"C:\Users\me\app\src", "again")));
        put(&folder.join("aaa").join("subagents").join("agent-1.jsonl"), &format!("{}\n", claude_line(WIN, "sub")));
        put(&home.claude.join("file-history").join("aaa").join("v1"), "backup");
        // Another project, and a sibling that shares the folder-name prefix: neither belongs.
        put(&home.claude.join("projects").join(encode_cwd(r"C:\Users\me\other")).join("bbb.jsonl"), &format!("{}\n", claude_line(r"C:\Users\me\other", "x")));
        put(&home.claude.join("projects").join(encode_cwd(r"C:\Users\me\app-old")).join("ccc.jsonl"), &format!("{}\n", claude_line(r"C:\Users\me\app-old", "x")));
        let day = home.codex.join("sessions").join("2026").join("11").join("26");
        let meta = |id: &str, cwd: &str| serde_json::json!({ "type": "session_meta", "payload": { "id": id, "cwd": cwd } }).to_string();
        put(&day.join("rollout-2026-11-26T10-00-00-ddd.jsonl"), &format!("{}\n{{\"type\":\"event\"}}\n", meta("ddd", r"C:\Users\me\app")));
        put(&day.join("rollout-2026-11-26T11-00-00-eee.jsonl"), &format!("{}\n", meta("eee", r"C:\Users\me\other")));
        put(&home.codex.join("session_index.jsonl"), "{\"id\":\"ddd\",\"thread_name\":\"D\"}\n{\"id\":\"eee\",\"thread_name\":\"E\"}\n");
    }

    #[test]
    fn a_projects_chats_move_to_another_system_with_their_paths() {
        let tmp = Tmp::new();
        let (source, target) = (tmp.dirs("src"), tmp.dirs("dst"));
        fill_source(&source);
        let exported = export(&source, WIN).unwrap();
        assert_eq!(exported.sessions, 2, "one Claude chat and one Codex chat");
        let report = import(&target, LINUX, &exported.bytes).unwrap();
        assert_eq!(report, ImportReport { imported: 2, skipped: 0 });

        let folder = target.claude.join("projects").join("-home-u-progetti-app");
        let moved = std::fs::read_to_string(folder.join("aaa.jsonl")).unwrap();
        let cwds: Vec<String> = moved.lines().map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["cwd"].as_str().unwrap().to_string()).collect();
        assert_eq!(cwds, vec![LINUX.to_string(), "/home/u/progetti/app/src".to_string()]);
        assert!(std::fs::read_to_string(folder.join("aaa").join("subagents").join("agent-1.jsonl")).unwrap().contains("/home/u/progetti/app"));
        assert_eq!(std::fs::read_to_string(target.claude.join("file-history").join("aaa").join("v1")).unwrap(), "backup");
        assert!(!target.claude.join("projects").join("-home-u-progetti-other").exists());
        assert!(!claude_has(&target.claude.join("projects"), "bbb") && !claude_has(&target.claude.join("projects"), "ccc"));

        let rollout = target.codex.join("sessions").join("2026").join("11").join("26").join("rollout-2026-11-26T10-00-00-ddd.jsonl");
        let first: serde_json::Value = serde_json::from_str(std::fs::read_to_string(&rollout).unwrap().lines().next().unwrap()).unwrap();
        assert_eq!(first["payload"]["cwd"], LINUX);
        assert_eq!(std::fs::read_to_string(target.codex.join("session_index.jsonl")).unwrap(), "{\"id\":\"ddd\",\"thread_name\":\"D\"}\n");
    }

    #[test]
    fn linux_chats_come_back_to_windows() {
        let tmp = Tmp::new();
        let (source, target) = (tmp.dirs("src"), tmp.dirs("dst"));
        let folder = source.claude.join("projects").join(encode_cwd(LINUX));
        put(&folder.join("fff.jsonl"), &format!("{}\n", claude_line("/home/u/progetti/app/web", "hi")));
        let exported = export(&source, "/home/u/progetti/app/").unwrap();
        assert_eq!(exported.sessions, 1);
        import(&target, WIN, &exported.bytes).unwrap();
        // The folder follows the chat's own cwd (a sub-folder of the project keeps its own folder).
        let moved = target.claude.join("projects").join(encode_cwd(r"C:\Users\me\app\web")).join("fff.jsonl");
        let line: serde_json::Value = serde_json::from_str(std::fs::read_to_string(moved).unwrap().trim()).unwrap();
        assert_eq!(line["cwd"], r"C:\Users\me\app\web");
    }

    #[test]
    fn an_existing_chat_id_is_never_overwritten() {
        let tmp = Tmp::new();
        let (source, target) = (tmp.dirs("src"), tmp.dirs("dst"));
        fill_source(&source);
        let exported = export(&source, WIN).unwrap();
        // The same ids are already there, under another folder and another day.
        let theirs = target.claude.join("projects").join("-some-other-place").join("aaa.jsonl");
        put(&theirs, "mine\n");
        let codex_theirs = target.codex.join("sessions").join("2026").join("12").join("01").join("rollout-2026-12-01T00-00-00-ddd.jsonl");
        put(&codex_theirs, "mine too\n");
        let report = import(&target, LINUX, &exported.bytes).unwrap();
        assert_eq!(report, ImportReport { imported: 0, skipped: 2 });
        assert_eq!(std::fs::read_to_string(&theirs).unwrap(), "mine\n");
        assert_eq!(std::fs::read_to_string(&codex_theirs).unwrap(), "mine too\n");
        assert!(!target.claude.join("file-history").join("aaa").exists(), "nothing of a skipped chat is written");
        // Importing twice is a no-op the second time.
        let target2 = tmp.dirs("dst2");
        assert_eq!(import(&target2, LINUX, &exported.bytes).unwrap().imported, 2);
        assert_eq!(import(&target2, LINUX, &exported.bytes).unwrap(), ImportReport { imported: 0, skipped: 2 });
    }

    #[test]
    fn a_hostile_archive_cannot_name_paths_outside_the_chat_folders() {
        let tmp = Tmp::new();
        let target = tmp.dirs("dst");
        let make = |archive: &Archive| pack(archive).unwrap();
        let session = |id: &str, rel: &str| ClaudeSession { id: id.into(), cwd: LINUX.into(), transcript: "{}\n".into(), extras: vec![Extra { area: "session".into(), rel: rel.into(), data: b64().encode("x") }] };
        for (id, rel) in [("../x", "a"), ("ok", "../../evil"), ("ok", "/etc/evil"), ("ok", "a//b"), ("ok", "a\\b")] {
            let archive = Archive { version: 1, source_cwd: LINUX.into(), claude: vec![session(id, rel)], codex: vec![] };
            assert!(import(&target, LINUX, &make(&archive)).is_err(), "{id} {rel}");
        }
        for (day, file) in [("../..", "rollout-a-ok.jsonl"), ("2026/11/26", "../rollout-a-ok.jsonl"), ("2026", "rollout-a-other.jsonl"), ("2026", "x.jsonl")] {
            let archive = Archive { version: 1, source_cwd: LINUX.into(), claude: vec![], codex: vec![CodexSession { id: "ok".into(), day: day.into(), file: file.into(), text: "{}".into(), index: vec![] }] };
            assert!(import(&target, LINUX, &make(&archive)).is_err(), "{day} {file}");
        }
        assert!(import(&target, LINUX, b"not zstd").is_err());
        assert!(!tmp.0.join("evil").exists());
        assert!(!tmp.0.join("dst").join("evil").exists());
    }

    #[test]
    fn no_chats_means_an_empty_archive() {
        let tmp = Tmp::new();
        let exported = export(&tmp.dirs("src"), WIN).unwrap();
        assert_eq!(exported.sessions, 0);
        assert_eq!(import(&tmp.dirs("dst"), LINUX, &exported.bytes).unwrap(), ImportReport::default());
    }
}
