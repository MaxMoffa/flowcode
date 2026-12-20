//! Copying a project folder between computers (`ClientMsg::Move`, capability `projectMove`).
//!
//! The folder travels as a tar archive, compressed with zstd and cut into frames (see `Frames`), on its own QUIC
//! stream: `projectpack <token>` reads a folder, `projectunpack <token>` writes one. The same code serves the
//! host (called from `dispatch.rs` / `preview.rs`) and this PC's own side of a copy (`remote_client`), so a copy
//! between two computers is "pack stream of one into unpack stream of the other" (`relay_frames`).
//!
//! Safety rules, all enforced by the receiver whatever the sender sends: only files, folders and relative
//! in-tree symlinks are made; `..`, absolute paths, drive prefixes, hard links and device nodes are refused;
//! setuid/setgid bits are dropped; nothing is ever written through a symlink; everything lands in
//! `<dest>.flowcode-incoming/` and is renamed into place only after the manifest hash matched.
//!
//! On a host with accounts the walking, extracting and renaming run in a child process started as the
//! account (`flowcode --project-move-child <mode> <json>`, see `run_child_if_requested`), so the kernel
//! enforces what the account may touch and the files belong to it from the first byte.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant, UNIX_EPOCH};

use flowcode_remote_proto::{MoveOp, MoveResult, ServerMsg};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::headless::confine::{self, RunAs};

// ---- limits -------------------------------------------------------------------------------------------------

/// Largest transfer a host accepts unless `FLOWCODE_MOVE_MAX_BYTES` says otherwise (raw, uncompressed bytes).
const DEFAULT_MAX_BYTES: u64 = 50 * 1024 * 1024 * 1024;
/// Most entries (files, folders, links) one transfer may hold.
const MAX_ENTRIES: u64 = 5_000_000;
/// A job nobody finished is dropped (and its staging folder deleted) after this.
const JOB_TTL: Duration = Duration::from_secs(6 * 60 * 60);
/// Deepest folder nesting walked or accepted.
const MAX_DEPTH: usize = 200;
/// How many example paths an estimate lists per kind of issue.
const ISSUE_EXAMPLES: usize = 50;
/// Suffix of the folder a copy is extracted into before it is renamed into place.
pub(crate) const STAGING_SUFFIX: &str = ".flowcode-incoming";
/// Folders skipped by name when the project is not a git repository (regenerable output).
const REGENERABLE: &[&str] = &["node_modules", "target", "dist", "build", ".next", "venv", ".venv", "__pycache__"];

fn max_bytes() -> u64 {
    std::env::var("FLOWCODE_MOVE_MAX_BYTES").ok().and_then(|v| v.trim().parse().ok()).filter(|v| *v > 0).unwrap_or(DEFAULT_MAX_BYTES)
}

// ---- names --------------------------------------------------------------------------------------------------

/// Why Windows cannot hold a file called `name` (a single path component), if it cannot.
pub(crate) fn windows_name_issue(name: &str) -> Option<&'static str> {
    if name.is_empty() {
        return Some("empty name");
    }
    if name.chars().any(|c| c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '\\' | '/')) {
        return Some("characters Windows does not allow");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("ends with a dot or a space");
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit() && stem.as_bytes()[3] != b'0');
    reserved.then_some("reserved device name")
}

/// Whether a symlink at `rel_dir_depth` folders below the root may point at `target`: relative, no drive, and
/// `..` only as a leading run that stays inside the tree (a `..` after a normal part would resolve differently
/// through other symlinks, so it is refused outright).
pub(crate) fn symlink_target_ok(target: &str, rel_dir_depth: usize) -> bool {
    if target.is_empty() || target.contains('\0') || target.starts_with('/') || target.contains('\\') {
        return false;
    }
    let mut up = 0usize;
    let mut seen_normal = false;
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if seen_normal {
                    return false;
                }
                up += 1;
                if up > rel_dir_depth {
                    return false;
                }
            }
            p => {
                // A drive prefix such as `C:` is a Windows absolute path.
                if p.len() >= 2 && p.as_bytes()[1] == b':' && p.as_bytes()[0].is_ascii_alphabetic() {
                    return false;
                }
                seen_normal = true;
            }
        }
    }
    true
}

/// A name a user typed for the new folder: one component, nothing odd.
pub(crate) fn valid_dest_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    let bad = name.is_empty()
        || name.len() > 120
        || name == "."
        || name == ".."
        || name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\'))
        || name.ends_with('.')
        || name.ends_with(STAGING_SUFFIX)
        || (cfg!(windows) && windows_name_issue(name).is_some());
    if bad {
        return Err(tr("Nome della cartella non valido", "Invalid folder name"));
    }
    Ok(name.to_string())
}

fn tr(it: &'static str, en: &'static str) -> String {
    flowcode_shared::i18n::tr(it, en).to_string()
}

/// `name`, else `name (2)`, `name (3)`... the first that neither exists in `parent` nor has a staging folder there.
pub(crate) fn unique_dest(parent: &Path, name: &str) -> (String, PathBuf) {
    let taken = |n: &str| {
        let p = parent.join(n);
        p.symlink_metadata().is_ok() || parent.join(format!("{n}{STAGING_SUFFIX}")).symlink_metadata().is_ok()
    };
    if !taken(name) {
        return (name.to_string(), parent.join(name));
    }
    for n in 2u32.. {
        let candidate = format!("{name} ({n})");
        if !taken(&candidate) {
            let path = parent.join(&candidate);
            return (candidate, path);
        }
    }
    unreachable!()
}

/// `\\?\` form of an absolute Windows path so the 260-character limit does not apply; anything else unchanged.
pub(crate) fn long_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if path.is_absolute() && !text.starts_with(r"\\?\") && !text.starts_with(r"\\.\") {
            return PathBuf::from(format!(r"\\?\{}", text.replace('/', "\\")));
        }
    }
    path.to_path_buf()
}

/// The path without the `\\?\` prefix, for showing and comparing.
fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => path.to_path_buf(),
    }
}

// ---- frames -------------------------------------------------------------------------------------------------
//
// The body of a pack / unpack stream is a sequence of frames `[kind u8][len u32 BE][payload]`:
//   0 data      a piece of the zstd-compressed tar (up to 64 KiB)
//   1 progress  raw bytes and files read so far, two u64 BE (the unpacker ignores it, the client shows it)
//   2 trailer   the manifest hash, 64 hex digits; always the last frame of a good transfer
//   3 error     UTF-8 text: the packer gave up

const KIND_DATA: u8 = 0;
const KIND_PROGRESS: u8 = 1;
const KIND_TRAILER: u8 = 2;
const KIND_ERROR: u8 = 3;
const FRAME_MAX: usize = 1 << 20;
const DATA_FRAME: usize = 64 * 1024;

struct FrameState<W: Write> {
    inner: W,
    buf: Vec<u8>,
}

/// Writes frames; clones share one output so the compressor and the progress / trailer writers interleave.
struct Frames<W: Write>(Rc<RefCell<FrameState<W>>>);

impl<W: Write> Clone for Frames<W> {
    fn clone(&self) -> Self {
        Frames(Rc::clone(&self.0))
    }
}

impl<W: Write> Frames<W> {
    fn new(inner: W) -> Self {
        Frames(Rc::new(RefCell::new(FrameState { inner, buf: Vec::with_capacity(DATA_FRAME * 2) })))
    }

    fn put(state: &mut FrameState<W>, kind: u8, payload: &[u8]) -> io::Result<()> {
        let mut head = [0u8; 5];
        head[0] = kind;
        head[1..].copy_from_slice(&(payload.len() as u32).to_be_bytes());
        state.inner.write_all(&head)?;
        state.inner.write_all(payload)
    }

    fn flush_data(&self) -> io::Result<()> {
        let mut s = self.0.borrow_mut();
        let data = std::mem::take(&mut s.buf);
        for chunk in data.chunks(DATA_FRAME) {
            Self::put(&mut s, KIND_DATA, chunk)?;
        }
        Ok(())
    }

    fn progress(&self, bytes: u64, files: u64) -> io::Result<()> {
        let mut payload = [0u8; 16];
        payload[..8].copy_from_slice(&bytes.to_be_bytes());
        payload[8..].copy_from_slice(&files.to_be_bytes());
        Self::put(&mut self.0.borrow_mut(), KIND_PROGRESS, &payload)
    }

    fn trailer(&self, hash: &str) -> io::Result<()> {
        self.flush_data()?;
        let mut s = self.0.borrow_mut();
        Self::put(&mut s, KIND_TRAILER, hash.as_bytes())?;
        s.inner.flush()
    }

    fn error(&self, message: &str) {
        let _ = self.flush_data();
        let mut s = self.0.borrow_mut();
        let text: String = message.chars().take(2000).collect();
        let _ = Self::put(&mut s, KIND_ERROR, text.as_bytes());
        let _ = s.inner.flush();
    }
}

impl<W: Write> Write for Frames<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let mut s = self.0.borrow_mut();
        s.buf.extend_from_slice(data);
        while s.buf.len() >= DATA_FRAME {
            let rest = s.buf.split_off(DATA_FRAME);
            let full = std::mem::replace(&mut s.buf, rest);
            Self::put(&mut s, KIND_DATA, &full)?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Reads the data frames back as one byte stream; the trailer lands in `trailer`.
struct FrameReader<R: Read> {
    inner: R,
    left: usize,
    done: bool,
    trailer: Rc<RefCell<Option<String>>>,
}

fn interrupted() -> io::Error {
    io::Error::new(io::ErrorKind::UnexpectedEof, "the transfer was interrupted")
}

impl<R: Read> Read for FrameReader<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.done || out.is_empty() {
                return Ok(0);
            }
            if self.left > 0 {
                let n = out.len().min(self.left);
                let got = self.inner.read(&mut out[..n])?;
                if got == 0 {
                    return Err(interrupted());
                }
                self.left -= got;
                return Ok(got);
            }
            let mut head = [0u8; 5];
            self.inner.read_exact(&mut head).map_err(|e| if e.kind() == io::ErrorKind::UnexpectedEof { interrupted() } else { e })?;
            let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
            if len > FRAME_MAX {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
            }
            match head[0] {
                KIND_DATA => self.left = len,
                KIND_PROGRESS => {
                    let mut skip = vec![0u8; len];
                    self.inner.read_exact(&mut skip).map_err(|_| interrupted())?;
                }
                KIND_TRAILER => {
                    let mut text = vec![0u8; len];
                    self.inner.read_exact(&mut text).map_err(|_| interrupted())?;
                    *self.trailer.borrow_mut() = Some(String::from_utf8_lossy(&text).into_owned());
                    self.done = true;
                }
                KIND_ERROR => {
                    let mut text = vec![0u8; len];
                    self.inner.read_exact(&mut text).map_err(|_| interrupted())?;
                    return Err(io::Error::other(String::from_utf8_lossy(&text).into_owned()));
                }
                _ => return Err(io::Error::new(io::ErrorKind::InvalidData, "unknown frame")),
            }
        }
    }
}

/// Why `relay_frames` stopped.
#[derive(Debug)]
pub(crate) enum RelayError {
    /// The sender: it gave up (its message), or its stream broke.
    Source(String),
    /// The receiver stopped taking bytes; its own answer says why.
    Sink(String),
}

/// A frame that tells the receiver the sender gave up; for what cannot be reported inside `pack`.
pub(crate) fn error_frame(message: &str) -> Vec<u8> {
    let text: String = message.chars().take(2000).collect();
    let mut out = vec![KIND_ERROR];
    out.extend_from_slice(&(text.len() as u32).to_be_bytes());
    out.extend_from_slice(text.as_bytes());
    out
}

/// Copies frames from `from` to `to` untouched until the trailer; returns the sender's manifest hash. `on_progress`
/// gets the raw bytes / files the sender reports. An error frame (the sender gave up) becomes the error.
pub(crate) async fn relay_frames<R, W>(from: &mut R, to: &mut W, mut on_progress: impl FnMut(u64, u64)) -> Result<String, RelayError>
where
    R: AsyncRead + Unpin + ?Sized,
    W: AsyncWrite + Unpin + ?Sized,
{
    let cut = || RelayError::Source(tr("Trasferimento interrotto", "The transfer was interrupted"));
    let sink = |e: io::Error| RelayError::Sink(e.to_string());
    let mut payload: Vec<u8> = Vec::with_capacity(DATA_FRAME);
    loop {
        let mut head = [0u8; 5];
        from.read_exact(&mut head).await.map_err(|_| cut())?;
        let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
        if len > FRAME_MAX {
            return Err(RelayError::Source("invalid frame".into()));
        }
        payload.resize(len, 0);
        from.read_exact(&mut payload).await.map_err(|_| cut())?;
        match head[0] {
            KIND_DATA => {
                to.write_all(&head).await.map_err(sink)?;
                to.write_all(&payload).await.map_err(sink)?;
            }
            KIND_PROGRESS if len == 16 => {
                let bytes = u64::from_be_bytes(payload[..8].try_into().unwrap_or_default());
                let files = u64::from_be_bytes(payload[8..].try_into().unwrap_or_default());
                on_progress(bytes, files);
            }
            KIND_PROGRESS => {}
            KIND_TRAILER => {
                to.write_all(&head).await.map_err(sink)?;
                to.write_all(&payload).await.map_err(sink)?;
                to.flush().await.map_err(sink)?;
                return Ok(String::from_utf8_lossy(&payload).into_owned());
            }
            KIND_ERROR => return Err(RelayError::Source(String::from_utf8_lossy(&payload).into_owned())),
            _ => return Err(RelayError::Source("invalid frame".into())),
        }
    }
}

// ---- manifest -----------------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Dir,
    File,
    Link,
}

/// Folds one entry into the manifest hash: both ends do this for the same entries in the same order.
fn manifest_add(h: &mut blake3::Hasher, kind: Kind, path: &str, size: u64, digest: &[u8; 32]) {
    h.update(&[match kind {
        Kind::Dir => b'D',
        Kind::File => b'F',
        Kind::Link => b'L',
    }]);
    h.update(&(path.len() as u64).to_le_bytes());
    h.update(path.as_bytes());
    h.update(&size.to_le_bytes());
    h.update(digest);
}

/// Reads through while hashing and counting.
struct HashingReader<'p, 'a, R: Read> {
    inner: R,
    hasher: blake3::Hasher,
    count: u64,
    prog: &'p Progress<'a>,
}

impl<R: Read> Read for HashingReader<'_, '_, R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if self.prog.cancelled() {
            return Err(io::Error::other("cancelled"));
        }
        let n = self.inner.read(out)?;
        self.hasher.update(&out[..n]);
        self.count += n as u64;
        self.prog.add_bytes(n as u64);
        Ok(n)
    }
}

// ---- progress -----------------------------------------------------------------------------------------------

/// Counts raw bytes and files and reports them (at most four times a second) to a callback.
struct Progress<'a> {
    bytes: Cell<u64>,
    files: Cell<u64>,
    last: Cell<Instant>,
    report: RefCell<&'a mut dyn FnMut(u64, u64)>,
    cancel: &'a AtomicBool,
}

impl<'a> Progress<'a> {
    fn new(report: &'a mut dyn FnMut(u64, u64), cancel: &'a AtomicBool) -> Self {
        Progress { bytes: Cell::new(0), files: Cell::new(0), last: Cell::new(Instant::now()), report: RefCell::new(report), cancel }
    }
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
    fn add_bytes(&self, n: u64) {
        self.bytes.set(self.bytes.get() + n);
        self.tick(false);
    }
    fn add_file(&self) {
        self.files.set(self.files.get() + 1);
        self.tick(false);
    }
    fn tick(&self, force: bool) {
        if force || self.last.get().elapsed() >= Duration::from_millis(250) {
            self.last.set(Instant::now());
            (self.report.borrow_mut())(self.bytes.get(), self.files.get());
        }
    }
}

// ---- walking a folder ---------------------------------------------------------------------------------------

struct Entry {
    rel: String,
    abs: PathBuf,
    kind: Kind,
    size: u64,
    mode: u32,
    mtime: u64,
    /// The modification time in nanoseconds: what "nothing changed since" is judged by.
    stamp: u128,
    target: Option<String>,
}

#[derive(Clone, Copy)]
struct ScanOpts {
    exclude: bool,
    windows_target: bool,
}

#[derive(Default, Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct Estimate {
    files: u64,
    bytes: u64,
    has_git: bool,
    dirty: bool,
    symlink_issues: Vec<String>,
    name_issues: Vec<String>,
    excluded_files: u64,
    /// Sockets, pipes and devices: never copied, so a move must not delete the folder that holds one.
    #[serde(default)]
    special: u64,
    /// Hash of every copied entry's path, size and modification time: `delete_source` compares it.
    #[serde(default)]
    fingerprint: String,
}

fn push_example(list: &mut Vec<String>, text: String) {
    if list.len() < ISSUE_EXAMPLES {
        list.push(text);
    }
}

fn git_command(root: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    cmd.arg("-C").arg(root).env("LC_ALL", "C").env("GIT_OPTIONAL_LOCKS", "0").stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, flowcode_shared::CREATE_NO_WINDOW);
    cmd
}

/// The git-ignored paths of the repository at `root` (files and collapsed folders), or `None` when `root` is not a
/// repository or git is not there.
fn git_ignored(root: &Path) -> Option<HashSet<String>> {
    if root.join(".git").symlink_metadata().is_err() {
        return None;
    }
    let out = git_command(root).args(["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"]).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(out.stdout.split(|b| *b == 0).filter(|p| !p.is_empty()).filter_map(|p| std::str::from_utf8(p).ok()).map(|p| p.trim_end_matches('/').to_string()).collect())
}

fn git_dirty(root: &Path) -> bool {
    if root.join(".git").symlink_metadata().is_err() {
        return false;
    }
    git_command(root).args(["status", "--porcelain"]).output().ok().is_some_and(|o| o.status.success() && !o.stdout.is_empty())
}

#[cfg(windows)]
fn is_reparse_point(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
fn is_reparse_point(_meta: &std::fs::Metadata) -> bool {
    false
}

fn meta_mode(meta: &std::fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o777
    }
    #[cfg(not(unix))]
    {
        if meta.is_dir() { 0o755 } else { 0o644 }
    }
}

fn meta_mtime(meta: &std::fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs())
}

fn meta_stamp(meta: &std::fs::Metadata) -> u128 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos())
}

/// How many files a folder holds (links and special files not followed): what the exclusions left out.
fn count_files(dir: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&d) else { continue };
        for entry in read.flatten() {
            match entry.file_type() {
                Ok(t) if t.is_dir() => stack.push(entry.path()),
                Ok(t) if t.is_file() => total += 1,
                _ => {}
            }
        }
    }
    total
}

struct Walker<'a> {
    opts: ScanOpts,
    ignored: Option<HashSet<String>>,
    count_excluded: bool,
    cancel: &'a AtomicBool,
    est: Estimate,
}

impl Walker<'_> {
    fn excluded(&self, rel: &str, name: &str, is_dir: bool) -> bool {
        if !self.opts.exclude || name == ".git" {
            return false;
        }
        match &self.ignored {
            Some(set) => set.contains(rel),
            None => is_dir && REGENERABLE.contains(&name),
        }
    }

    fn walk(&mut self, abs: &Path, rel: &str, depth: usize, visit: &mut dyn FnMut(&Entry) -> Result<(), String>) -> Result<(), String> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        if depth > MAX_DEPTH {
            return Err(tr("Cartelle troppo annidate", "Folders nested too deeply"));
        }
        let mut names: Vec<std::ffi::OsString> = std::fs::read_dir(abs).map_err(|e| format!("{}: {e}", plain_path(abs).display()))?.filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
        names.sort();
        let mut seen_lower: HashSet<String> = HashSet::new();
        for os_name in names {
            let child_abs = abs.join(&os_name);
            let Some(name) = os_name.to_str() else {
                push_example(&mut self.est.name_issues, format!("{rel}/{} (not UTF-8)", os_name.to_string_lossy()));
                continue;
            };
            let child_rel = if rel.is_empty() { name.to_string() } else { format!("{rel}/{name}") };
            let Ok(meta) = child_abs.symlink_metadata() else { continue };
            if self.excluded(&child_rel, name, meta.is_dir()) {
                if self.count_excluded {
                    self.est.excluded_files += if meta.is_dir() { count_files(&child_abs) } else { 1 };
                }
                continue;
            }
            if self.opts.windows_target {
                let issue = windows_name_issue(name);
                let clash = !seen_lower.insert(name.to_lowercase());
                if issue.is_some() || clash {
                    push_example(&mut self.est.name_issues, format!("{child_rel} ({})", issue.unwrap_or("same name as another file, ignoring case")));
                    continue;
                }
            }
            let ft = meta.file_type();
            if ft.is_symlink() {
                let target = std::fs::read_link(&child_abs).ok().and_then(|t| t.to_str().map(|s| s.replace('\\', "/")));
                match target {
                    Some(target) if symlink_target_ok(&target, depth) => {
                        self.est.files += 1;
                        visit(&Entry { rel: child_rel, abs: child_abs, kind: Kind::Link, size: 0, mode: 0o777, mtime: meta_mtime(&meta), stamp: meta_stamp(&meta), target: Some(target) })?;
                    }
                    _ => push_example(&mut self.est.symlink_issues, child_rel),
                }
            } else if is_reparse_point(&meta) {
                push_example(&mut self.est.symlink_issues, child_rel);
            } else if ft.is_dir() {
                visit(&Entry { rel: child_rel.clone(), abs: child_abs.clone(), kind: Kind::Dir, size: 0, mode: meta_mode(&meta), mtime: meta_mtime(&meta), stamp: 0, target: None })?;
                self.walk(&child_abs, &child_rel, depth + 1, visit)?;
            } else if ft.is_file() {
                self.est.files += 1;
                self.est.bytes += meta.len();
                visit(&Entry { rel: child_rel, abs: child_abs, kind: Kind::File, size: meta.len(), mode: meta_mode(&meta), mtime: meta_mtime(&meta), stamp: meta_stamp(&meta), target: None })?;
            } else {
                // Sockets, pipes and devices are not copied.
                self.est.special += 1;
            }
        }
        Ok(())
    }
}

fn scan(root: &Path, opts: ScanOpts, count_excluded: bool, cancel: &AtomicBool, visit: &mut dyn FnMut(&Entry) -> Result<(), String>) -> Result<Estimate, String> {
    let meta = root.symlink_metadata().map_err(|e| format!("{}: {e}", root.display()))?;
    if !meta.is_dir() {
        return Err(tr("Non è una cartella", "Not a folder"));
    }
    let has_git = root.join(".git").symlink_metadata().is_ok();
    let ignored = if opts.exclude && has_git { git_ignored(root) } else { None };
    let mut walker = Walker { opts, ignored, count_excluded, cancel, est: Estimate { has_git, ..Estimate::default() } };
    walker.walk(&long_path(root), "", 0, visit)?;
    Ok(walker.est)
}

/// Folds what makes an entry "the same file" - its path, size and modification time - into `h`.
fn fingerprint_add(h: &mut blake3::Hasher, e: &Entry) {
    let (tag, size, stamp): (u8, u64, u128) = match e.kind {
        // A folder's own time moves whenever something in it is made or removed; the entries say that already.
        Kind::Dir => (b'D', 0, 0),
        Kind::File => (b'F', e.size, e.stamp),
        Kind::Link => (b'L', 0, e.stamp),
    };
    h.update(&[tag]);
    h.update(&(e.rel.len() as u64).to_le_bytes());
    h.update(e.rel.as_bytes());
    h.update(&size.to_le_bytes());
    h.update(&stamp.to_le_bytes());
    if let Some(target) = &e.target {
        h.update(blake3::hash(target.as_bytes()).as_bytes());
    }
}

/// `scan` that also returns the fingerprint of what it walked.
fn scan_fingerprint(root: &Path, opts: ScanOpts, count_excluded: bool, cancel: &AtomicBool) -> Result<Estimate, String> {
    let mut h = blake3::Hasher::new();
    let mut est = scan(root, opts, count_excluded, cancel, &mut |e| {
        fingerprint_add(&mut h, e);
        Ok(())
    })?;
    est.fingerprint = h.finalize().to_hex().to_string();
    Ok(est)
}

/// What a copy of `root` would send.
fn estimate(root: &Path, opts: ScanOpts, cancel: &AtomicBool) -> Result<Estimate, String> {
    let mut est = scan_fingerprint(root, opts, true, cancel)?;
    est.dirty = est.has_git && git_dirty(root);
    Ok(est)
}

/// A folder a move must never delete: a filesystem root, the account's home, a folder that holds it (`/home`,
/// `C:\Users`) or its `~/progetti`.
fn protected_root(root: &Path, home: Option<&Path>, projects: Option<&Path>) -> Result<(), String> {
    let plain = plain_path(root);
    let same = |a: &Path, b: &Path| plain_path(a) == plain_path(b) || a.canonicalize().ok().zip(b.canonicalize().ok()).is_some_and(|(x, y)| x == y);
    let bad = plain.parent().is_none()
        || plain.file_name().is_none()
        || home.is_some_and(|h| same(&plain, h) || h.starts_with(&plain))
        || projects.is_some_and(|p| same(&plain, p));
    if bad {
        return Err(tr("Questa cartella non può essere eliminata", "This folder cannot be deleted"));
    }
    Ok(())
}

/// Deletes the source folder of a move, but only if it is exactly what was packed: walked again with the same
/// options, it must give the same fingerprint, and nothing may have been left out of the copy.
fn delete_source(root: &Path, opts: ScanOpts, expect: &str, home: Option<&Path>, projects: Option<&Path>) -> Result<(), String> {
    protected_root(root, home, projects)?;
    // Files left out of the copy (git-ignored: .env, node_modules...) would be lost with the folder.
    if opts.exclude {
        return Err(tr(
            "Alcuni file (ignorati da git) non sono stati copiati: la cartella originale resta dov'è",
            "Some files (ignored by git) were not copied: the original folder is left where it is",
        ));
    }
    let est = scan_fingerprint(root, opts, false, &AtomicBool::new(false))?;
    if !est.symlink_issues.is_empty() || !est.name_issues.is_empty() || est.special > 0 {
        return Err(tr(
            "Alcuni elementi non sono stati copiati (collegamenti, nomi non validi o file speciali): la cartella originale resta dov'è",
            "Some items were not copied (links, invalid names or special files): the original folder is left where it is",
        ));
    }
    if expect.is_empty() || est.fingerprint != expect {
        return Err(tr(
            "Dei file sono cambiati dopo l'inizio della copia: la cartella originale resta dov'è",
            "Files changed after the copy started: the original folder is left where it is",
        ));
    }
    std::fs::remove_dir_all(long_path(root)).map_err(|e| e.to_string())
}

// ---- packing ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct PackSummary {
    pub files: u64,
    pub bytes: u64,
    pub hash: String,
}

fn tar_header(kind: tar::EntryType, mode: u32, mtime: u64, size: u64) -> tar::Header {
    let mut h = tar::Header::new_gnu();
    h.set_entry_type(kind);
    h.set_mode(mode & 0o777);
    h.set_mtime(mtime);
    h.set_size(size);
    h.set_uid(0);
    h.set_gid(0);
    h
}

/// Writes the folder `root` as framed tar+zstd to `out`, ending with the trailer. On failure an error frame is
/// written (best effort) and the error returned.
fn pack<W: Write>(root: &Path, opts: ScanOpts, out: W, report: &mut dyn FnMut(u64, u64), cancel: &AtomicBool) -> Result<PackSummary, String> {
    let frames = Frames::new(out);
    let result = pack_inner(root, opts, &frames, report, cancel);
    if let Err(e) = &result {
        frames.error(e);
    }
    result
}

fn pack_inner<W: Write>(root: &Path, opts: ScanOpts, frames: &Frames<W>, report: &mut dyn FnMut(u64, u64), cancel: &AtomicBool) -> Result<PackSummary, String> {
    let encoder = zstd::stream::write::Encoder::new(frames.clone(), 3).map_err(|e| e.to_string())?;
    let mut builder = tar::Builder::new(encoder);
    let mut manifest = blake3::Hasher::new();
    let (mut files, mut bytes) = (0u64, 0u64);
    let frames_for_progress = frames.clone();
    let mut report_both = move |b: u64, f: u64| {
        let _ = frames_for_progress.progress(b, f);
        report(b, f);
    };
    let prog = Progress::new(&mut report_both, cancel);
    scan(root, opts, false, cancel, &mut |e: &Entry| {
        match e.kind {
            Kind::Dir => {
                let mut h = tar_header(tar::EntryType::Directory, e.mode, e.mtime, 0);
                builder.append_data(&mut h, format!("{}/", e.rel), io::empty()).map_err(|er| format!("{}: {er}", e.rel))?;
                manifest_add(&mut manifest, Kind::Dir, &e.rel, 0, &[0u8; 32]);
            }
            Kind::Link => {
                let target = e.target.as_deref().unwrap_or_default();
                let mut h = tar_header(tar::EntryType::Symlink, 0o777, e.mtime, 0);
                builder.append_link(&mut h, &e.rel, target).map_err(|er| format!("{}: {er}", e.rel))?;
                manifest_add(&mut manifest, Kind::Link, &e.rel, 0, blake3::hash(target.as_bytes()).as_bytes());
                files += 1;
                prog.add_file();
            }
            Kind::File => {
                let file = std::fs::File::open(&e.abs).map_err(|er| format!("{}: {er}", e.rel))?;
                let mut reader = HashingReader { inner: io::Read::take(file, e.size), hasher: blake3::Hasher::new(), count: 0, prog: &prog };
                let mut h = tar_header(tar::EntryType::Regular, e.mode, e.mtime, e.size);
                builder.append_data(&mut h, &e.rel, &mut reader).map_err(|er| if prog.cancelled() { "cancelled".to_string() } else { format!("{}: {er}", e.rel) })?;
                if reader.count != e.size {
                    return Err(format!("{}: {}", e.rel, tr("il file è cambiato durante la copia", "the file changed while it was being copied")));
                }
                manifest_add(&mut manifest, Kind::File, &e.rel, e.size, reader.hasher.finalize().as_bytes());
                files += 1;
                bytes += e.size;
                prog.add_file();
            }
        }
        Ok(())
    })?;
    builder.finish().map_err(|e| e.to_string())?;
    let encoder = builder.into_inner().map_err(|e| e.to_string())?;
    encoder.finish().map_err(|e| e.to_string())?;
    prog.tick(true);
    let hash = manifest.finalize().to_hex().to_string();
    frames.trailer(&hash).map_err(|e| e.to_string())?;
    Ok(PackSummary { files, bytes, hash })
}

// ---- unpacking ----------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct UnpackSummary {
    pub files: u64,
    pub bytes: u64,
    /// The manifest hash of what was written.
    pub hash: String,
    /// The hash the sender ended its stream with.
    pub trailer: String,
}

#[derive(Clone, Copy)]
struct UnpackOpts {
    /// The target is Windows: names Windows cannot hold are refused.
    windows_target: bool,
    max_bytes: u64,
}

/// Splits a path from an archive into safe components, or says why not.
fn clean_rel(raw: &[u8], windows_target: bool) -> Result<Vec<String>, String> {
    let text = std::str::from_utf8(raw).map_err(|_| "a name that is not valid UTF-8".to_string())?;
    let text = text.trim_end_matches('/');
    if text.is_empty() || text.contains('\0') || text.starts_with('/') {
        return Err(format!("unsafe path {text:?}"));
    }
    let mut parts = Vec::new();
    for part in text.split('/') {
        let bad = part.is_empty()
            || part == "."
            || part == ".."
            || (windows_target && (windows_name_issue(part).is_some() || part.contains('\\')))
            // A Windows drive prefix is an absolute path whatever the host.
            || (part.len() >= 2 && part.as_bytes()[1] == b':' && part.as_bytes()[0].is_ascii_alphabetic() && windows_target);
        if bad {
            return Err(format!("unsafe path {text:?}"));
        }
        parts.push(part.to_string());
    }
    if parts.len() > MAX_DEPTH {
        return Err("path nested too deeply".into());
    }
    Ok(parts)
}

#[cfg(unix)]
fn set_file_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    // Setuid / setgid / sticky are dropped; the owner can always read and write what it just received.
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode((mode & 0o777) | 0o600));
}
#[cfg(not(unix))]
fn set_file_mode(_path: &Path, _mode: u32) {}

#[cfg(unix)]
fn set_dir_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode((mode & 0o777) | 0o700));
}
#[cfg(not(unix))]
fn set_dir_mode(_path: &Path, _mode: u32) {}

#[cfg(unix)]
fn make_symlink(target: &str, at: &Path) -> io::Result<bool> {
    std::os::unix::fs::symlink(target, at).map(|_| true)
}
/// Windows needs a privilege to make links: they are counted in the manifest but not made.
#[cfg(not(unix))]
fn make_symlink(_target: &str, _at: &Path) -> io::Result<bool> {
    Ok(false)
}

/// Extracts the framed archive read from `input` into the new folder `staging` (made here, removed again on any
/// failure). Returns what was written and both manifest hashes; the caller compares them.
fn unpack<R: Read>(input: R, staging: &Path, opts: UnpackOpts, report: &mut dyn FnMut(u64, u64), cancel: &AtomicBool) -> Result<UnpackSummary, String> {
    if let Some(parent) = staging.parent() {
        std::fs::create_dir_all(long_path(parent)).map_err(|e| format!("{}: {e}", plain_path(parent).display()))?;
    }
    let root = long_path(staging);
    std::fs::create_dir(&root).map_err(|e| format!("{}: {e}", plain_path(staging).display()))?;
    let result = unpack_into(input, &root, opts, report, cancel);
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&root);
    }
    result
}

fn unpack_into<R: Read>(input: R, root: &Path, opts: UnpackOpts, report: &mut dyn FnMut(u64, u64), cancel: &AtomicBool) -> Result<UnpackSummary, String> {
    let trailer = Rc::new(RefCell::new(None));
    let reader = FrameReader { inner: input, left: 0, done: false, trailer: Rc::clone(&trailer) };
    let decoder = zstd::stream::read::Decoder::new(reader).map_err(|e| e.to_string())?;
    let mut archive = tar::Archive::new(decoder);
    let mut manifest = blake3::Hasher::new();
    let prog = Progress::new(report, cancel);
    let mut links: HashSet<String> = HashSet::new();
    let (mut entries, mut files, mut bytes) = (0u64, 0u64, 0u64);
    let io_err = |e: io::Error| if cancel.load(Ordering::Relaxed) { "cancelled".to_string() } else { e.to_string() };
    for entry in archive.entries().map_err(io_err)? {
        let mut entry = entry.map_err(io_err)?;
        if cancel.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        entries += 1;
        if entries > MAX_ENTRIES {
            return Err(tr("Troppi file", "Too many files"));
        }
        let kind = entry.header().entry_type();
        let parts = clean_rel(&entry.path_bytes(), opts.windows_target)?;
        let rel = parts.join("/");
        // Nothing is ever created below a link: a later entry cannot be steered out of the folder through one.
        let mut ancestor = String::new();
        for part in &parts[..parts.len() - 1] {
            if !ancestor.is_empty() {
                ancestor.push('/');
            }
            ancestor.push_str(part);
            if links.contains(&ancestor) {
                return Err(format!("unsafe path {rel:?}"));
            }
        }
        let mut dest = root.to_path_buf();
        for part in &parts {
            dest.push(part);
        }
        let mode = entry.header().mode().unwrap_or(0o644);
        let mtime = entry.header().mtime().unwrap_or(0);
        match kind {
            tar::EntryType::Directory => {
                std::fs::create_dir_all(&dest).map_err(|e| format!("{rel}: {e}"))?;
                set_dir_mode(&dest, mode);
                manifest_add(&mut manifest, Kind::Dir, &rel, 0, &[0u8; 32]);
            }
            tar::EntryType::Regular | tar::EntryType::Continuous => {
                let size = entry.header().size().map_err(|e| e.to_string())?;
                if bytes.saturating_add(size) > opts.max_bytes {
                    return Err(tr("Il trasferimento supera il limite consentito", "The transfer is over the allowed size"));
                }
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("{rel}: {e}"))?;
                }
                let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&dest).map_err(|e| format!("{rel}: {e}"))?;
                let mut hashing = HashingReader { inner: &mut entry, hasher: blake3::Hasher::new(), count: 0, prog: &prog };
                io::copy(&mut hashing, &mut file).map_err(|e| if cancel.load(Ordering::Relaxed) { "cancelled".to_string() } else { format!("{rel}: {e}") })?;
                let (count, digest) = (hashing.count, hashing.hasher.finalize());
                if count != size {
                    return Err(format!("{rel}: {}", tr("file incompleto", "incomplete file")));
                }
                let _ = file.set_modified(UNIX_EPOCH + Duration::from_secs(mtime));
                drop(file);
                set_file_mode(&dest, mode);
                manifest_add(&mut manifest, Kind::File, &rel, size, digest.as_bytes());
                files += 1;
                bytes += size;
                prog.add_file();
            }
            tar::EntryType::Symlink => {
                let target = entry.link_name_bytes().and_then(|t| std::str::from_utf8(&t).ok().map(str::to_string)).ok_or_else(|| format!("unsafe link {rel:?}"))?;
                if !symlink_target_ok(&target, parts.len() - 1) {
                    return Err(format!("unsafe link {rel:?} -> {target:?}"));
                }
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("{rel}: {e}"))?;
                }
                make_symlink(&target, &dest).map_err(|e| format!("{rel}: {e}"))?;
                links.insert(rel.clone());
                manifest_add(&mut manifest, Kind::Link, &rel, 0, blake3::hash(target.as_bytes()).as_bytes());
                files += 1;
                prog.add_file();
            }
            other => return Err(format!("{rel}: entry type {other:?} is not allowed")),
        }
    }
    // The archive ends before the last compressed bytes and the trailer: read on to the end of the stream.
    let mut decoder = archive.into_inner();
    io::copy(&mut decoder, &mut io::sink()).map_err(io_err)?;
    prog.tick(true);
    let trailer = trailer.borrow().clone().ok_or_else(|| tr("Trasferimento interrotto", "The transfer was interrupted"))?;
    Ok(UnpackSummary { files, bytes, hash: manifest.finalize().to_hex().to_string(), trailer })
}

// ---- free space ---------------------------------------------------------------------------------------------

/// Free bytes on the volume that holds `path` (or its nearest existing parent); `None` when unknown.
fn free_space(path: &Path) -> Option<u64> {
    let mut probe = path.to_path_buf();
    let real = loop {
        if let Ok(real) = probe.canonicalize() {
            break plain_path(&real);
        }
        if !probe.pop() {
            return None;
        }
    };
    let disks = sysinfo::Disks::new_with_refreshed_list();
    disks.list().iter().filter(|d| real.starts_with(d.mount_point())).max_by_key(|d| d.mount_point().as_os_str().len()).map(|d| d.available_space())
}

// ---- jobs ---------------------------------------------------------------------------------------------------

enum UState {
    Waiting,
    Running,
    Done(UnpackSummary),
}

enum JobKind {
    Pack { root: PathBuf, opts: ScanOpts, started: bool },
    Unpack { dest: PathBuf, staging: PathBuf, state: UState },
}

struct Job {
    owner: Option<String>,
    created: Instant,
    cancel: Arc<AtomicBool>,
    run_as: Option<RunAs>,
    progress: Option<mpsc::Sender<ServerMsg>>,
    kind: JobKind,
}

static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Mutex::default);

/// What `DeleteSource` needs of a folder that was packed, by the pack job's token. It outlives the pack job (which
/// ends with the stream) until the source is deleted, released (`Cancel`) or too old.
struct Source {
    owner: Option<String>,
    created: Instant,
    run_as: Option<RunAs>,
    root: PathBuf,
    opts: ScanOpts,
    fingerprint: String,
    /// The whole folder was written to the stream.
    packed: bool,
}

static SOURCES: LazyLock<Mutex<HashMap<String, Source>>> = LazyLock::new(Mutex::default);

fn sources() -> MutexGuard<'static, HashMap<String, Source>> {
    SOURCES.lock().unwrap_or_else(|e| e.into_inner())
}

/// An archive of chats being read (`ExportHistory`) or collected (`ImportHistory`), by token.
struct HistoryBuf {
    owner: Option<String>,
    created: Instant,
    data: Vec<u8>,
    /// An upload for this folder; `None` for an export.
    upload_for: Option<String>,
}

static HISTORY: LazyLock<Mutex<HashMap<String, HistoryBuf>>> = LazyLock::new(Mutex::default);

fn history_bufs() -> MutexGuard<'static, HashMap<String, HistoryBuf>> {
    HISTORY.lock().unwrap_or_else(|e| e.into_inner())
}

/// Raw bytes of one `HistoryChunk` (base64 makes it a third bigger: still far below the control frame limit).
const HISTORY_CHUNK: usize = 384 * 1024;

fn jobs() -> MutexGuard<'static, HashMap<String, Job>> {
    JOBS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Drops jobs nobody finished; their staging folders are deleted in the background.
fn prune_jobs() {
    sources().retain(|_, s| s.created.elapsed() <= JOB_TTL);
    history_bufs().retain(|_, h| h.created.elapsed() <= Duration::from_secs(30 * 60));
    let expired: Vec<(Option<RunAs>, PathBuf)> = {
        let mut all = jobs();
        let old: Vec<String> = all.iter().filter(|(_, j)| j.created.elapsed() > JOB_TTL && !matches!(&j.kind, JobKind::Unpack { state: UState::Running, .. })).map(|(k, _)| k.clone()).collect();
        old.into_iter().filter_map(|k| all.remove(&k)).filter_map(|j| match j.kind {
            JobKind::Unpack { staging, .. } => Some((j.run_as, staging)),
            JobKind::Pack { .. } => None,
        }).collect()
    };
    for (run_as, staging) in expired {
        tokio::spawn(async move {
            let _ = remove_staging(run_as.as_ref(), &staging).await;
        });
    }
}

fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

// ---- who is asking ------------------------------------------------------------------------------------------

/// What a caller of the operations is: this PC itself, or one connection of a host.
#[derive(Clone)]
pub(crate) struct Ctx {
    /// Run as this account (a host with accounts); `None`: in this process.
    run_as: Option<RunAs>,
    /// Paths must stay under these (a host with accounts).
    roots: Option<Vec<PathBuf>>,
    /// The account name; jobs belong to it.
    owner: Option<String>,
    /// Where `MoveProgress` goes: the connection that asked.
    progress: Option<mpsc::Sender<ServerMsg>>,
}

impl Ctx {
    /// This PC's own side of a copy.
    pub(crate) fn local() -> Ctx {
        Ctx { run_as: None, roots: None, owner: None, progress: None }
    }

    /// One connection of a host: with accounts, the account's (`user`); without, the host's own.
    pub(crate) fn for_conn(user: Option<&str>, progress: Option<mpsc::Sender<ServerMsg>>) -> Result<Ctx, String> {
        if !crate::headless::users_mode() {
            return Ok(Ctx { run_as: None, roots: None, owner: None, progress });
        }
        let name = user.ok_or_else(|| tr("Accedi con un account", "Sign in with an account"))?;
        let account = crate::headless::users::get().and_then(|u| u.find(name)).ok_or_else(|| tr("Account non trovato", "Account not found"))?;
        Ok(Ctx { run_as: Some(RunAs::of(&account)), roots: Some(confine::roots_of(&account)), owner: Some(name.to_string()), progress })
    }

    fn guard(&self, path: &str) -> Result<PathBuf, String> {
        match &self.roots {
            Some(roots) => confine::guard(roots, path),
            None => {
                let p = PathBuf::from(path);
                if !p.is_absolute() {
                    return Err(tr("Percorso non valido", "Invalid path"));
                }
                Ok(p)
            }
        }
    }
}

fn target_windows(os: Option<&str>) -> bool {
    os.is_some_and(|o| o.to_ascii_lowercase().contains("windows"))
}

// ---- running things as the account --------------------------------------------------------------------------

fn child_command(run_as: &RunAs, mode: &str, args: &serde_json::Value) -> Result<tokio::process::Command, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut plain = std::process::Command::new(exe);
    plain.arg("--project-move-child").arg(mode).arg(args.to_string());
    let wrapped = confine::wrap_std(&plain, run_as);
    let mut cmd = tokio::process::Command::from(wrapped);
    cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    Ok(cmd)
}

/// Runs a child to completion; its stdout is the answer.
async fn child_output(run_as: &RunAs, mode: &str, args: serde_json::Value) -> Result<Vec<u8>, String> {
    let out = child_command(run_as, mode, &args)?.output().await.map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(first_line(&out.stderr))
    }
}

fn first_line(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let line = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("the helper process failed");
    line.chars().take(500).collect()
}

async fn remove_staging(run_as: Option<&RunAs>, staging: &Path) -> Result<(), String> {
    if !staging.to_string_lossy().ends_with(STAGING_SUFFIX) {
        return Err("not a staging folder".into());
    }
    match run_as {
        Some(run_as) => child_output(run_as, "remove", serde_json::json!({ "path": staging })).await.map(|_| ()),
        None => {
            let staging = staging.to_path_buf();
            crate::blocking(move || match std::fs::remove_dir_all(long_path(&staging)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.to_string()),
                _ => Ok(()),
            })
            .await
        }
    }
}

async fn rename_into_place(run_as: Option<&RunAs>, from: &Path, to: &Path) -> Result<(), String> {
    match run_as {
        Some(run_as) => child_output(run_as, "rename", serde_json::json!({ "from": from, "to": to })).await.map(|_| ()),
        None => {
            let (from, to) = (from.to_path_buf(), to.to_path_buf());
            crate::blocking(move || rename_no_replace(&from, &to)).await
        }
    }
}

fn rename_no_replace(from: &Path, to: &Path) -> Result<(), String> {
    if to.symlink_metadata().is_ok() {
        return Err(tr("Esiste già una cartella con questo nome", "A folder with this name already exists"));
    }
    std::fs::rename(long_path(from), long_path(to)).map_err(|e| e.to_string())
}

// ---- the operations -----------------------------------------------------------------------------------------

/// One `MoveOp` of a connection (or of this PC's own side).
pub(crate) async fn handle(ctx: &Ctx, op: MoveOp) -> Result<MoveResult, String> {
    prune_jobs();
    match op {
        MoveOp::Estimate { path, exclude, target_os } => op_estimate(ctx, &path, exclude, target_os.as_deref()).await,
        MoveOp::Prepare { dest_name, bytes, files, dest_dir } => op_prepare(ctx, &dest_name, bytes, files, dest_dir.as_deref()).await,
        MoveOp::Finish { token, manifest_hash } => op_finish(ctx, &token, &manifest_hash).await,
        MoveOp::Cancel { token } => op_cancel(ctx, &token).await,
        MoveOp::DeleteSource { token } => op_delete_source(ctx, &token).await,
        MoveOp::ExportHistory { path } => op_export_history(ctx, &path).await,
        MoveOp::HistoryChunk { token, offset } => op_history_chunk(ctx, &token, offset),
        MoveOp::ImportHistory { new_path, token, data, last } => op_import_history(ctx, &new_path, token, &data, last).await,
    }
}

async fn op_estimate(ctx: &Ctx, path: &str, exclude: bool, target_os: Option<&str>) -> Result<MoveResult, String> {
    let root = ctx.guard(path)?;
    let opts = ScanOpts { exclude, windows_target: target_windows(target_os) };
    let est: Estimate = match &ctx.run_as {
        Some(run_as) => {
            let out = child_output(run_as, "estimate", serde_json::json!({ "root": root, "exclude": exclude, "windowsTarget": opts.windows_target })).await?;
            serde_json::from_slice(&out).map_err(|e| e.to_string())?
        }
        None => {
            let root = root.clone();
            crate::blocking(move || estimate(&root, opts, &AtomicBool::new(false))).await?
        }
    };
    let token = new_token();
    sources().insert(token.clone(), Source { owner: ctx.owner.clone(), created: Instant::now(), run_as: ctx.run_as.clone(), root: root.clone(), opts, fingerprint: est.fingerprint.clone(), packed: false });
    jobs().insert(
        token.clone(),
        Job { owner: ctx.owner.clone(), created: Instant::now(), cancel: Arc::default(), run_as: ctx.run_as.clone(), progress: ctx.progress.clone(), kind: JobKind::Pack { root, opts, started: false } },
    );
    Ok(MoveResult::Estimate {
        token,
        files: est.files,
        bytes: est.bytes,
        has_git: est.has_git,
        dirty: est.dirty,
        symlink_issues: est.symlink_issues,
        name_issues: est.name_issues,
        excluded_files: est.excluded_files,
    })
}

async fn op_prepare(ctx: &Ctx, dest_name: &str, bytes: u64, _files: u64, dest_dir: Option<&str>) -> Result<MoveResult, String> {
    let name = valid_dest_name(dest_name)?;
    if bytes > max_bytes() {
        return Err(tr("Il progetto supera il limite di trasferimento di questo computer", "The project is over this computer's transfer limit"));
    }
    // Where the folder goes: a host with accounts always the account's `~/progetti`.
    let parent = match (&ctx.run_as, dest_dir) {
        (Some(run_as), _) => run_as.projects(),
        (None, Some(dir)) if !dir.trim().is_empty() => ctx.guard(dir)?,
        (None, _) => crate::fs::user_home().ok_or_else(|| tr("Cartella utente non trovata", "Home folder not found"))?.join("progetti"),
    };
    if let Some(roots) = &ctx.roots {
        confine::guard(roots, &parent.to_string_lossy())?;
    }
    if let Some(free) = free_space(&parent) {
        // A little room beyond the raw size: file system overhead, files that grew meanwhile.
        if free < bytes.saturating_add(bytes / 20).saturating_add(16 * 1024 * 1024) {
            return Err(tr("Spazio libero insufficiente sul computer di destinazione", "Not enough free space on the destination computer"));
        }
    }
    let (final_name, dest) = unique_dest(&parent, &name);
    let staging = parent.join(format!("{final_name}{STAGING_SUFFIX}"));
    let token = new_token();
    jobs().insert(
        token.clone(),
        Job {
            owner: ctx.owner.clone(),
            created: Instant::now(),
            cancel: Arc::default(),
            run_as: ctx.run_as.clone(),
            progress: ctx.progress.clone(),
            kind: JobKind::Unpack { dest: dest.clone(), staging, state: UState::Waiting },
        },
    );
    Ok(MoveResult::Prepare { token, dest_path: plain_path(&dest).to_string_lossy().into_owned(), dest_name: final_name })
}

async fn op_finish(ctx: &Ctx, token: &str, manifest_hash: &str) -> Result<MoveResult, String> {
    let (dest, staging, summary, run_as) = {
        let all = jobs();
        let job = all.get(token).filter(|j| j.owner == ctx.owner).ok_or_else(|| tr("Trasferimento non trovato", "Transfer not found"))?;
        match &job.kind {
            JobKind::Unpack { dest, staging, state: UState::Done(s) } => (dest.clone(), staging.clone(), s.clone(), job.run_as.clone()),
            _ => return Err(tr("Il trasferimento non è completo", "The transfer is not complete")),
        }
    };
    let verified = summary.hash == summary.trailer && summary.hash == manifest_hash;
    jobs().remove(token);
    if !verified {
        let _ = remove_staging(run_as.as_ref(), &staging).await;
        return Ok(MoveResult::Finish { verified: false, dest_path: String::new(), manifest_hash: summary.hash });
    }
    // The name may have been taken since `Prepare`: take the next free one.
    let parent = dest.parent().map(Path::to_path_buf).unwrap_or_default();
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let final_dest = if dest.symlink_metadata().is_ok() { unique_dest(&parent, &name).1 } else { dest };
    if let Err(e) = rename_into_place(run_as.as_ref(), &staging, &final_dest).await {
        let _ = remove_staging(run_as.as_ref(), &staging).await;
        return Err(e);
    }
    Ok(MoveResult::Finish { verified: true, dest_path: plain_path(&final_dest).to_string_lossy().into_owned(), manifest_hash: summary.hash })
}

async fn op_cancel(ctx: &Ctx, token: &str) -> Result<MoveResult, String> {
    {
        let mut all = sources();
        if all.get(token).is_some_and(|s| s.owner == ctx.owner) {
            all.remove(token);
        }
    }
    let job = {
        let mut all = jobs();
        match all.get(token) {
            Some(j) if j.owner == ctx.owner => all.remove(token),
            _ => None,
        }
    };
    if let Some(job) = job {
        job.cancel.store(true, Ordering::Relaxed);
        if let JobKind::Unpack { staging, state, .. } = &job.kind {
            // A running extraction removes its own staging folder when it sees the flag.
            if !matches!(state, UState::Running) {
                let _ = remove_staging(job.run_as.as_ref(), staging).await;
            }
        }
    }
    Ok(MoveResult::Cancelled)
}

// ---- deleting the source (move) -----------------------------------------------------------------------------

async fn op_delete_source(ctx: &Ctx, token: &str) -> Result<MoveResult, String> {
    let (root, opts, fingerprint, run_as) = {
        let all = sources();
        let source = all.get(token).filter(|s| s.owner == ctx.owner).ok_or_else(|| tr("Trasferimento non trovato", "Transfer not found"))?;
        if !source.packed {
            return Err(tr("La copia non è completa: l'originale non viene eliminato", "The copy is not complete: the original is not deleted"));
        }
        (source.root.clone(), source.opts, source.fingerprint.clone(), source.run_as.clone())
    };
    match &run_as {
        Some(run_as) => {
            let args = serde_json::json!({ "root": root, "exclude": opts.exclude, "windowsTarget": opts.windows_target, "fingerprint": fingerprint, "home": run_as.home });
            child_output(run_as, "deletesource", args).await?;
        }
        None => {
            let home = crate::fs::user_home();
            crate::blocking(move || delete_source(&root, opts, &fingerprint, home.as_deref(), None)).await?;
        }
    }
    sources().remove(token);
    Ok(MoveResult::SourceDeleted)
}

// ---- chats --------------------------------------------------------------------------------------------------

/// Where the agents of this connection's account (or of this PC) keep their chats.
fn history_dirs(ctx: &Ctx) -> Result<crate::agents::history_move::Dirs, String> {
    use crate::agents::history_move::Dirs;
    match &ctx.run_as {
        Some(run_as) => Ok(Dirs::of_home(&run_as.home)),
        None => crate::profiles::default_dirs().map(|d| Dirs { claude: d.claude, codex: d.codex }).ok_or_else(|| tr("Cartella utente non trovata", "Home folder not found")),
    }
}

/// Runs a child to completion with `input` on its stdin; its stdout is the answer.
async fn child_io(run_as: &RunAs, mode: &str, args: serde_json::Value, input: Vec<u8>) -> Result<Vec<u8>, String> {
    let mut cmd = child_command(run_as, mode, &args)?;
    cmd.stdin(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("no input")?;
    let feed = async move {
        let _ = stdin.write_all(&input).await;
        let _ = stdin.shutdown().await;
    };
    let (_, out) = tokio::join!(feed, child.wait_with_output());
    let out = out.map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(out.stdout)
    } else {
        Err(first_line(&out.stderr))
    }
}

async fn op_export_history(ctx: &Ctx, path: &str) -> Result<MoveResult, String> {
    ctx.guard(path)?;
    // What the child (as the account) writes: the number of chats (u64, big endian), then the archive.
    let (sessions, bytes) = match &ctx.run_as {
        Some(run_as) => {
            let out = child_io(run_as, "historyexport", serde_json::json!({ "home": run_as.home, "cwd": path }), Vec::new()).await?;
            if out.len() < 8 {
                return Err(tr("Risposta non valida", "Invalid answer"));
            }
            (u64::from_be_bytes(out[..8].try_into().unwrap_or_default()), out[8..].to_vec())
        }
        None => {
            let (dirs, cwd) = (history_dirs(ctx)?, path.to_string());
            let exported = crate::blocking(move || crate::agents::history_move::export(&dirs, &cwd)).await?;
            (exported.sessions, exported.bytes)
        }
    };
    let token = new_token();
    let len = bytes.len() as u64;
    history_bufs().insert(token.clone(), HistoryBuf { owner: ctx.owner.clone(), created: Instant::now(), data: bytes, upload_for: None });
    Ok(MoveResult::HistoryReady { token, bytes: len, sessions })
}

fn op_history_chunk(ctx: &Ctx, token: &str, offset: u64) -> Result<MoveResult, String> {
    use base64::Engine;
    let mut all = history_bufs();
    let buf = all.get(token).filter(|b| b.owner == ctx.owner && b.upload_for.is_none()).ok_or_else(|| tr("Trasferimento non trovato", "Transfer not found"))?;
    let start = usize::try_from(offset).unwrap_or(usize::MAX).min(buf.data.len());
    let end = (start + HISTORY_CHUNK).min(buf.data.len());
    let data = base64::engine::general_purpose::STANDARD.encode(&buf.data[start..end]);
    let done = end >= buf.data.len();
    if done {
        all.remove(token);
    }
    Ok(MoveResult::HistoryData { data, done })
}

async fn op_import_history(ctx: &Ctx, new_path: &str, token: Option<String>, data: &str, last: bool) -> Result<MoveResult, String> {
    use base64::Engine;
    ctx.guard(new_path)?;
    let piece = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| tr("Dati non validi", "Invalid data"))?;
    let token = token.unwrap_or_else(new_token);
    let bytes = {
        let mut all = history_bufs();
        let buf = all.entry(token.clone()).or_insert_with(|| HistoryBuf { owner: ctx.owner.clone(), created: Instant::now(), data: Vec::new(), upload_for: Some(new_path.to_string()) });
        if buf.owner != ctx.owner || buf.upload_for.as_deref() != Some(new_path) {
            return Err(tr("Trasferimento non trovato", "Transfer not found"));
        }
        if buf.data.len() + piece.len() > crate::agents::history_move::MAX_ARCHIVE_BYTES {
            all.remove(&token);
            return Err(tr("Le chat sono troppo grandi per essere spostate", "The chats are too big to move"));
        }
        buf.data.extend_from_slice(&piece);
        if !last {
            return Ok(MoveResult::HistoryImported { token, done: false, imported: 0, skipped: 0 });
        }
        all.remove(&token).map(|b| b.data).unwrap_or_default()
    };
    let (imported, skipped) = match &ctx.run_as {
        Some(run_as) => {
            let out = child_io(run_as, "historyimport", serde_json::json!({ "home": run_as.home, "newCwd": new_path }), bytes).await?;
            let report: serde_json::Value = serde_json::from_slice(&out).map_err(|e| e.to_string())?;
            (report["imported"].as_u64().unwrap_or(0), report["skipped"].as_u64().unwrap_or(0))
        }
        None => {
            let (dirs, cwd) = (history_dirs(ctx)?, new_path.to_string());
            let report = crate::blocking(move || crate::agents::history_move::import(&dirs, &cwd, &bytes)).await?;
            (report.imported, report.skipped)
        }
    };
    Ok(MoveResult::HistoryImported { token, done: true, imported, skipped })
}

// ---- the streams --------------------------------------------------------------------------------------------

/// Blocking `Write` over an async sink; for the thread that packs.
struct BlockWriter<W> {
    handle: tokio::runtime::Handle,
    inner: W,
}

impl<W: AsyncWrite + Unpin> Write for BlockWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.handle.block_on(self.inner.write(buf))
    }
    fn flush(&mut self) -> io::Result<()> {
        self.handle.block_on(self.inner.flush())
    }
}

/// Blocking `Read` over an async source; for the thread that unpacks.
struct BlockReader<R> {
    handle: tokio::runtime::Handle,
    inner: R,
}

impl<R: AsyncRead + Unpin> Read for BlockReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.handle.block_on(self.inner.read(buf))
    }
}

/// Resolves when `flag` is set.
async fn wait_flag(flag: &AtomicBool) {
    while !flag.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

fn send_progress(job: &Option<mpsc::Sender<ServerMsg>>, token: &str, bytes: u64, files: u64) {
    if let Some(tx) = job {
        // try_send: a client that stopped reading must not slow the copy.
        let _ = tx.try_send(ServerMsg::MoveProgress { token: token.to_string(), bytes, files });
    }
}

/// Serves a pack job: writes the folder's frames to `out`. The job is single-use.
pub(crate) async fn pack_to<W: AsyncWrite + Unpin + Send>(ctx: &Ctx, token: &str, out: &mut W) -> Result<(), String> {
    let (root, opts, cancel, run_as, progress) = {
        let mut all = jobs();
        let job = all.get_mut(token).filter(|j| j.owner == ctx.owner).ok_or_else(|| tr("Trasferimento non trovato", "Transfer not found"))?;
        let JobKind::Pack { root, opts, started } = &mut job.kind else { return Err(tr("Trasferimento non valido", "Invalid transfer")) };
        if std::mem::replace(started, true) {
            return Err(tr("Trasferimento già avviato", "Transfer already started"));
        }
        (root.clone(), *opts, Arc::clone(&job.cancel), job.run_as.clone(), job.progress.clone())
    };
    let result = match run_as {
        Some(run_as) => pack_as_user(&run_as, &root, opts, &cancel, out).await,
        None => {
            let (mut reader, writer) = tokio::io::duplex(256 * 1024);
            let (flag, token_owned) = (Arc::clone(&cancel), token.to_string());
            let handle = tokio::runtime::Handle::current();
            let task = tokio::task::spawn_blocking(move || {
                let mut report = |b: u64, f: u64| send_progress(&progress, &token_owned, b, f);
                pack(&root, opts, BlockWriter { handle, inner: writer }, &mut report, &flag)
            });
            let copied = tokio::io::copy(&mut reader, out).await;
            if copied.is_err() {
                // The receiver went away: stop reading the folder.
                cancel.store(true, Ordering::Relaxed);
            }
            drop(reader);
            match task.await {
                Ok(Ok(_)) => copied.map(|_| ()).map_err(|e| e.to_string()),
                Ok(Err(e)) => Err(e),
                Err(e) => Err(e.to_string()),
            }
        }
    };
    jobs().remove(token);
    if result.is_ok() {
        if let Some(source) = sources().get_mut(token) {
            source.packed = true;
        }
    }
    result
}

async fn pack_as_user<W: AsyncWrite + Unpin + Send>(run_as: &RunAs, root: &Path, opts: ScanOpts, cancel: &AtomicBool, out: &mut W) -> Result<(), String> {
    let mut child = child_command(run_as, "pack", &serde_json::json!({ "root": root, "exclude": opts.exclude, "windowsTarget": opts.windows_target }))?.spawn().map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no output")?;
    let mut stderr = child.stderr.take().ok_or("no output")?;
    let copy = tokio::io::copy(&mut stdout, out);
    let copied = tokio::select! {
        r = copy => r.map_err(|e| e.to_string()),
        _ = wait_flag(cancel) => Err("cancelled".to_string()),
    };
    if copied.is_err() {
        let _ = child.kill().await;
    }
    let mut text = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(2), stderr.read_to_end(&mut text)).await;
    let status = child.wait().await.map_err(|e| e.to_string())?;
    copied?;
    if status.success() {
        Ok(())
    } else {
        Err(first_line(&text))
    }
}

/// Serves an unpack job: reads frames from `input` into the staging folder. Returns what was written; the caller
/// answers the client and `Finish` compares the hashes.
pub(crate) async fn unpack_from<R: AsyncRead + Unpin + Send>(ctx: &Ctx, token: &str, input: &mut R) -> Result<UnpackSummary, String> {
    let (staging, cancel, run_as, progress) = {
        let mut all = jobs();
        let job = all.get_mut(token).filter(|j| j.owner == ctx.owner).ok_or_else(|| tr("Trasferimento non trovato", "Transfer not found"))?;
        let JobKind::Unpack { staging, state, .. } = &mut job.kind else { return Err(tr("Trasferimento non valido", "Invalid transfer")) };
        if !matches!(state, UState::Waiting) {
            return Err(tr("Trasferimento già avviato", "Transfer already started"));
        }
        *state = UState::Running;
        (staging.clone(), Arc::clone(&job.cancel), job.run_as.clone(), job.progress.clone())
    };
    let windows_target = cfg!(windows);
    let result = match run_as {
        Some(run_as) => unpack_as_user(&run_as, &staging, &cancel, input).await,
        None => {
            let (reader, mut writer) = tokio::io::duplex(256 * 1024);
            let handle = tokio::runtime::Handle::current();
            let (flag, token_owned) = (Arc::clone(&cancel), token.to_string());
            let opts = UnpackOpts { windows_target, max_bytes: max_bytes() };
            let task = tokio::task::spawn_blocking(move || {
                let mut report = |b: u64, f: u64| send_progress(&progress, &token_owned, b, f);
                unpack(BlockReader { handle, inner: reader }, &staging, opts, &mut report, &flag)
            });
            // Bytes in, until the sender ends the stream or the extractor stops (its end of the pipe closes). The
            // extractor can be done (trailer read) while the sender still waits for the answer, so it is not joined.
            let feed = async {
                let _ = tokio::io::copy(input, &mut writer).await;
                let _ = writer.shutdown().await;
            };
            let mut task = Box::pin(async { task.await.map_err(|e| e.to_string()).and_then(|r| r) });
            tokio::select! {
                r = &mut task => r,
                _ = feed => task.await,
            }
        }
    };
    let mut all = jobs();
    match (&result, all.get_mut(token)) {
        (Ok(summary), Some(job)) => {
            if let JobKind::Unpack { state, .. } = &mut job.kind {
                *state = UState::Done(summary.clone());
            }
        }
        _ => {
            all.remove(token);
        }
    }
    result
}

async fn unpack_as_user<R: AsyncRead + Unpin + Send>(run_as: &RunAs, staging: &Path, cancel: &AtomicBool, input: &mut R) -> Result<UnpackSummary, String> {
    let args = serde_json::json!({ "staging": staging, "maxBytes": max_bytes(), "windowsTarget": false });
    let mut cmd = child_command(run_as, "unpack", &args)?;
    cmd.stdin(std::process::Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("no input")?;
    let mut stdout = child.stdout.take().ok_or("no output")?;
    let mut stderr = child.stderr.take().ok_or("no output")?;
    let feed = async {
        let _ = tokio::io::copy(input, &mut stdin).await;
        let _ = stdin.shutdown().await;
    };
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let collect = async {
        let _ = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
    };
    // The helper exits at the trailer while the sender may still wait for the answer: the feed is not joined.
    let cancelled = {
        tokio::pin!(feed, collect);
        tokio::select! {
            _ = &mut collect => false,
            _ = &mut feed => {
                (&mut collect).await;
                false
            }
            _ = wait_flag(cancel) => true,
        }
    };
    if cancelled {
        let _ = child.kill().await;
        let _ = child.wait().await;
        let _ = remove_staging(Some(run_as), staging).await;
        return Err("cancelled".into());
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(first_line(&err));
    }
    serde_json::from_slice(&out).map_err(|e| e.to_string())
}

// ---- the helper process -------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChildArgs {
    #[serde(default)]
    root: PathBuf,
    #[serde(default)]
    exclude: bool,
    #[serde(default)]
    windows_target: bool,
    #[serde(default)]
    staging: PathBuf,
    #[serde(default)]
    max_bytes: u64,
    #[serde(default)]
    from: PathBuf,
    #[serde(default)]
    to: PathBuf,
    #[serde(default)]
    path: PathBuf,
    #[serde(default)]
    fingerprint: String,
    #[serde(default)]
    home: PathBuf,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    new_cwd: String,
}

/// `flowcode --project-move-child <mode> <json>`: one filesystem step of a copy, run as the account the host
/// started it as. Does nothing (returns) for any other command line.
pub fn run_child_if_requested() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("--project-move-child") {
        return;
    }
    let code = match child_main(args.get(2).map(String::as_str).unwrap_or(""), args.get(3).map(String::as_str).unwrap_or("{}")) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    };
    std::process::exit(code);
}

fn child_main(mode: &str, json: &str) -> Result<(), String> {
    let args: ChildArgs = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let cancel = AtomicBool::new(false);
    let mut nothing = |_: u64, _: u64| {};
    match mode {
        "estimate" => {
            let est = estimate(&args.root, ScanOpts { exclude: args.exclude, windows_target: args.windows_target }, &cancel)?;
            println!("{}", serde_json::to_string(&est).map_err(|e| e.to_string())?);
            Ok(())
        }
        "pack" => {
            let out = io::stdout().lock();
            pack(&args.root, ScanOpts { exclude: args.exclude, windows_target: args.windows_target }, out, &mut nothing, &cancel).map(|_| ())
        }
        "unpack" => {
            let summary = unpack(io::stdin().lock(), &args.staging, UnpackOpts { windows_target: args.windows_target, max_bytes: args.max_bytes.max(1) }, &mut nothing, &cancel)?;
            println!("{}", serde_json::to_string(&summary).map_err(|e| e.to_string())?);
            Ok(())
        }
        "rename" => rename_no_replace(&args.from, &args.to),
        "deletesource" => {
            let projects = args.home.join("progetti");
            delete_source(&args.root, ScanOpts { exclude: args.exclude, windows_target: args.windows_target }, &args.fingerprint, Some(&args.home), Some(&projects))
        }
        "historyexport" => {
            use crate::agents::history_move as hm;
            let exported = hm::export(&hm::Dirs::of_home(&args.home), &args.cwd)?;
            let mut out = io::stdout().lock();
            out.write_all(&exported.sessions.to_be_bytes()).and_then(|()| out.write_all(&exported.bytes)).and_then(|()| out.flush()).map_err(|e| e.to_string())
        }
        "historyimport" => {
            use crate::agents::history_move as hm;
            let mut archive = Vec::new();
            io::stdin().lock().read_to_end(&mut archive).map_err(|e| e.to_string())?;
            let report = hm::import(&hm::Dirs::of_home(&args.home), &args.new_cwd, &archive)?;
            println!("{}", serde_json::json!({ "imported": report.imported, "skipped": report.skipped }));
            Ok(())
        }
        "remove" => {
            if !args.path.to_string_lossy().ends_with(STAGING_SUFFIX) {
                return Err("not a staging folder".into());
            }
            match std::fs::remove_dir_all(&args.path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.to_string()),
                _ => Ok(()),
            }
        }
        _ => Err("unknown mode".into()),
    }
}

// ---- tests --------------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new() -> Tmp {
            let dir = std::env::temp_dir().join(format!("fc-project-move-{}", uuid::Uuid::new_v4().simple()));
            std::fs::create_dir_all(&dir).unwrap();
            Tmp(dir)
        }
        fn path(&self, rel: &str) -> PathBuf {
            self.0.join(rel)
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(long_path(&self.0));
        }
    }

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn read_all(root: &Path, rel: &str) -> String {
        std::fs::read_to_string(root.join(rel)).unwrap()
    }

    fn opts(exclude: bool) -> ScanOpts {
        ScanOpts { exclude, windows_target: false }
    }

    fn pack_to_vec(root: &Path, exclude: bool) -> (Vec<u8>, PackSummary) {
        let mut bytes = Vec::new();
        let summary = pack(root, opts(exclude), &mut bytes, &mut |_, _| {}, &AtomicBool::new(false)).unwrap();
        (bytes, summary)
    }

    fn unpack_bytes(bytes: &[u8], staging: &Path) -> Result<UnpackSummary, String> {
        unpack(bytes, staging, UnpackOpts { windows_target: false, max_bytes: 1 << 30 }, &mut |_, _| {}, &AtomicBool::new(false))
    }

    /// A framed zstd tar with whatever entries `fill` adds (raw headers, so unsafe names can be written).
    fn crafted(fill: impl FnOnce(&mut tar::Builder<zstd::stream::write::Encoder<'static, Frames<&mut Vec<u8>>>>)) -> Vec<u8> {
        let mut out = Vec::new();
        {
            let frames = Frames::new(&mut out);
            let encoder = zstd::stream::write::Encoder::new(frames.clone(), 3).unwrap();
            let mut builder = tar::Builder::new(encoder);
            fill(&mut builder);
            builder.finish().unwrap();
            builder.into_inner().unwrap().finish().unwrap();
            frames.trailer("00").unwrap();
        }
        out
    }

    fn raw_entry<W: Write>(b: &mut tar::Builder<W>, name: &[u8], kind: tar::EntryType, link: Option<&[u8]>, data: &[u8]) {
        let mut h = tar::Header::new_gnu();
        h.as_gnu_mut().unwrap().name[..name.len()].copy_from_slice(name);
        if let Some(link) = link {
            h.as_gnu_mut().unwrap().linkname[..link.len()].copy_from_slice(link);
        }
        h.set_entry_type(kind);
        h.set_mode(0o644);
        h.set_size(data.len() as u64);
        h.set_cksum();
        b.append(&h, data).unwrap();
    }

    fn sample_project(root: &Path) {
        write(&root.join("src/main.rs"), "fn main() {}");
        write(&root.join("README.md"), "hello");
        write(&root.join("node_modules/dep/index.js"), "x");
        write(&root.join("target/debug/out.bin"), "y");
        std::fs::create_dir_all(root.join("empty")).unwrap();
        write(&root.join(".git/HEAD"), "ref: refs/heads/main");
    }

    #[test]
    fn pack_then_unpack_round_trips_and_hashes_agree() {
        let tmp = Tmp::new();
        let src = tmp.path("src-project");
        sample_project(&src);
        let (bytes, packed) = pack_to_vec(&src, false);
        let dest = tmp.path("copy");
        let unpacked = unpack_bytes(&bytes, &dest).unwrap();
        assert_eq!(unpacked.hash, packed.hash);
        assert_eq!(unpacked.trailer, packed.hash);
        assert_eq!(unpacked.files, packed.files);
        assert_eq!(read_all(&dest, "src/main.rs"), "fn main() {}");
        assert_eq!(read_all(&dest, "node_modules/dep/index.js"), "x");
        assert_eq!(read_all(&dest, ".git/HEAD"), "ref: refs/heads/main");
        assert!(dest.join("empty").is_dir());
    }

    #[test]
    fn default_exclusions_skip_regenerable_folders_but_never_git() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        sample_project(&src);
        let (bytes, _) = pack_to_vec(&src, true);
        let dest = tmp.path("copy");
        unpack_bytes(&bytes, &dest).unwrap();
        assert!(dest.join("src/main.rs").exists());
        assert!(!dest.join("node_modules").exists());
        assert!(!dest.join("target").exists());
        assert!(dest.join(".git/HEAD").exists());
        let est = estimate(&src, opts(true), &AtomicBool::new(false)).unwrap();
        assert_eq!(est.excluded_files, 2);
        assert!(est.has_git);
        let all = estimate(&src, opts(false), &AtomicBool::new(false)).unwrap();
        assert_eq!(all.files, est.files + 2);
    }

    #[test]
    fn git_ignored_files_are_left_out_when_the_folder_is_a_repository() {
        let tmp = Tmp::new();
        let src = tmp.path("repo");
        write(&src.join("keep.txt"), "k");
        write(&src.join("secret.log"), "s");
        write(&src.join(".gitignore"), "*.log\n");
        let init = git_command(&src).args(["init", "-q"]).status();
        if !init.is_ok_and(|s| s.success()) {
            return; // no git here
        }
        let (bytes, _) = pack_to_vec(&src, true);
        let dest = tmp.path("copy");
        unpack_bytes(&bytes, &dest).unwrap();
        assert!(dest.join("keep.txt").exists());
        assert!(!dest.join("secret.log").exists());
        let (bytes, _) = pack_to_vec(&src, false);
        let all = tmp.path("copy-all");
        unpack_bytes(&bytes, &all).unwrap();
        assert!(all.join("secret.log").exists());
    }

    #[test]
    fn a_changed_manifest_is_detected() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("a.txt"), "one");
        let (bytes, packed) = pack_to_vec(&src, false);
        let again = tmp.path("again");
        let summary = unpack_bytes(&bytes, &again).unwrap();
        assert_eq!(summary.hash, packed.hash);
        write(&src.join("a.txt"), "two");
        let (_, changed) = pack_to_vec(&src, false);
        assert_ne!(changed.hash, packed.hash);
    }

    #[test]
    fn traversal_and_absolute_paths_are_refused_and_nothing_is_left_behind() {
        for name in [&b"../evil.txt"[..], b"a/../../evil.txt", b"/etc/evil.txt", b"C:/evil.txt", b"a/./b", b"a//b"] {
            let tmp = Tmp::new();
            let bytes = crafted(|b| raw_entry(b, name, tar::EntryType::Regular, None, b"x"));
            let dest = tmp.path("copy");
            let result = unpack(&bytes[..], &dest, UnpackOpts { windows_target: true, max_bytes: 1 << 30 }, &mut |_, _| {}, &AtomicBool::new(false));
            assert!(result.is_err(), "{}", String::from_utf8_lossy(name));
            assert!(!dest.exists(), "staging removed after a refusal");
            assert!(!tmp.0.join("evil.txt").exists());
        }
        // `..` is refused on every target, a drive prefix only matters on Windows.
        let tmp = Tmp::new();
        let bytes = crafted(|b| raw_entry(b, b"../evil.txt", tar::EntryType::Regular, None, b"x"));
        assert!(unpack_bytes(&bytes, &tmp.path("copy")).is_err());
    }

    #[test]
    fn symlinks_may_not_leave_the_tree_or_be_written_through() {
        for (link, target) in [("a", "../../outside"), ("a", "/etc"), ("a", "x/../.."), ("d/a", "../../x"), ("a", "C:/x"), ("a", "..\\x")] {
            let tmp = Tmp::new();
            let bytes = crafted(|b| raw_entry(b, link.as_bytes(), tar::EntryType::Symlink, Some(target.as_bytes()), b""));
            assert!(unpack_bytes(&bytes, &tmp.path("copy")).is_err(), "{link} -> {target}");
        }
        assert!(symlink_target_ok("../x", 1));
        assert!(symlink_target_ok("sub/file", 0));
        assert!(!symlink_target_ok("../x", 0));
        assert!(!symlink_target_ok("a/../b", 3));
        // A later entry below a link is refused, so nothing is written through it.
        let tmp = Tmp::new();
        let bytes = crafted(|b| {
            raw_entry(b, b"dir", tar::EntryType::Directory, None, b"");
            raw_entry(b, b"dir/link", tar::EntryType::Symlink, Some(b".."), b"");
            raw_entry(b, b"dir/link/evil.txt", tar::EntryType::Regular, None, b"x");
        });
        assert!(unpack_bytes(&bytes, &tmp.path("copy")).is_err());
        assert!(!tmp.path("copy").exists());
    }

    #[test]
    fn devices_hard_links_and_duplicates_are_refused() {
        for kind in [tar::EntryType::Char, tar::EntryType::Block, tar::EntryType::Fifo, tar::EntryType::Link] {
            let tmp = Tmp::new();
            let bytes = crafted(|b| raw_entry(b, b"node", kind, Some(b"target"), b""));
            let err = unpack_bytes(&bytes, &tmp.path("copy")).unwrap_err();
            assert!(err.contains("not allowed"), "{kind:?}: {err}");
        }
        let tmp = Tmp::new();
        let bytes = crafted(|b| {
            raw_entry(b, b"same.txt", tar::EntryType::Regular, None, b"1");
            raw_entry(b, b"same.txt", tar::EntryType::Regular, None, b"2");
        });
        assert!(unpack_bytes(&bytes, &tmp.path("copy")).is_err());
    }

    #[test]
    fn an_interrupted_stream_or_a_missing_trailer_fails() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("a.txt"), &"data ".repeat(5000));
        let (bytes, _) = pack_to_vec(&src, false);
        assert!(unpack_bytes(&bytes[..bytes.len() / 2], &tmp.path("cut")).is_err());
        assert!(!tmp.path("cut").exists());
        // The packer gave up: its message comes through.
        let mut failed = Vec::new();
        Frames::new(&mut failed).error("disk on fire");
        let err = unpack_bytes(&failed, &tmp.path("err")).unwrap_err();
        assert!(err.contains("disk on fire"), "{err}");
    }

    #[test]
    fn the_size_limit_stops_a_too_big_archive() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("big.bin"), &"x".repeat(10_000));
        let (bytes, _) = pack_to_vec(&src, false);
        let err = unpack(&bytes[..], &tmp.path("copy"), UnpackOpts { windows_target: false, max_bytes: 100 }, &mut |_, _| {}, &AtomicBool::new(false)).unwrap_err();
        assert!(!err.is_empty());
        assert!(!tmp.path("copy").exists());
    }

    #[test]
    fn a_cancelled_unpack_leaves_no_staging_folder() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("a.txt"), "x");
        let (bytes, _) = pack_to_vec(&src, false);
        let err = unpack(&bytes[..], &tmp.path("copy"), UnpackOpts { windows_target: false, max_bytes: 1 << 30 }, &mut |_, _| {}, &AtomicBool::new(true)).unwrap_err();
        assert_eq!(err, "cancelled");
        assert!(!tmp.path("copy").exists());
    }

    #[test]
    fn destination_names_get_a_number_when_taken() {
        let tmp = Tmp::new();
        assert_eq!(unique_dest(&tmp.0, "app").0, "app");
        std::fs::create_dir(tmp.path("app")).unwrap();
        assert_eq!(unique_dest(&tmp.0, "app").0, "app (2)");
        std::fs::create_dir(tmp.path("app (2)")).unwrap();
        // A staging folder of an unfinished copy also holds the name.
        std::fs::create_dir(tmp.path(&format!("app (3){STAGING_SUFFIX}"))).unwrap();
        let (name, path) = unique_dest(&tmp.0, "app");
        assert_eq!(name, "app (4)");
        assert_eq!(path, tmp.path("app (4)"));
        assert!(valid_dest_name("../x").is_err());
        assert!(valid_dest_name("a/b").is_err());
        assert!(valid_dest_name("  ").is_err());
        assert!(valid_dest_name("..").is_err());
        assert_eq!(valid_dest_name(" my app ").unwrap(), "my app");
    }

    #[test]
    fn windows_names_are_checked() {
        for bad in ["con", "NUL.txt", "Com1", "lpt9.log", "a:b", "x?", "trail.", "trail ", "q\"", "pipe|", ""] {
            assert!(windows_name_issue(bad).is_some(), "{bad}");
        }
        for ok in ["main.rs", "console", "com0", "com10", "a b", ".gitignore", "node_modules", "ünï.txt"] {
            assert!(windows_name_issue(ok).is_none(), "{ok}");
        }
    }

    #[test]
    fn a_windows_target_skips_names_it_cannot_hold_and_case_clashes() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("ok.txt"), "1");
        write(&src.join("aux.txt"), "2");
        write(&src.join("Readme.md"), "3");
        // Case clashes need a case-sensitive volume; skip the half that cannot be built on Windows/macOS.
        let _ = std::fs::write(src.join("README.md"), "4");
        let est = estimate(&src, ScanOpts { exclude: false, windows_target: true }, &AtomicBool::new(false)).unwrap();
        assert!(est.name_issues.iter().any(|i| i.starts_with("aux.txt")), "{:?}", est.name_issues);
        let mut bytes = Vec::new();
        pack(&src, ScanOpts { exclude: false, windows_target: true }, &mut bytes, &mut |_, _| {}, &AtomicBool::new(false)).unwrap();
        let dest = tmp.path("copy");
        unpack(&bytes[..], &dest, UnpackOpts { windows_target: true, max_bytes: 1 << 30 }, &mut |_, _| {}, &AtomicBool::new(false)).unwrap();
        assert!(dest.join("ok.txt").exists());
        assert!(!dest.join("aux.txt").exists());
    }

    #[test]
    fn frames_survive_uneven_reads_and_relay_finds_the_trailer() {
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("a.txt"), &"abc".repeat(100_000));
        let (bytes, packed) = pack_to_vec(&src, false);
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let (hash, copy, progress_seen) = rt.block_on(async {
            let mut from = &bytes[..];
            let mut to: Vec<u8> = Vec::new();
            let mut seen = 0u64;
            let hash = relay_frames(&mut from, &mut to, |b, _| seen = seen.max(b)).await.unwrap();
            (hash, to, seen)
        });
        assert_eq!(hash, packed.hash);
        assert!(progress_seen > 0);
        // What was relayed still unpacks (progress frames are dropped, the rest is verbatim).
        let again = tmp.path("again");
        assert_eq!(unpack_bytes(&copy, &again).unwrap().hash, packed.hash);
        assert_eq!(read_all(&again, "a.txt").len(), 300_000);
    }

    #[test]
    fn a_whole_local_copy_goes_estimate_prepare_streams_finish() {
        let tmp = Tmp::new();
        let src = tmp.path("project");
        sample_project(&src);
        let parent = tmp.path("dest-parent");
        std::fs::create_dir_all(&parent).unwrap();
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        rt.block_on(async {
            let ctx = Ctx::local();
            for round in 0..2 {
                let MoveResult::Estimate { token: pack_token, bytes, files, .. } =
                    handle(&ctx, MoveOp::Estimate { path: src.to_string_lossy().into_owned(), exclude: true, target_os: None }).await.unwrap()
                else {
                    panic!("estimate")
                };
                let MoveResult::Prepare { token: unpack_token, dest_path, dest_name } =
                    handle(&ctx, MoveOp::Prepare { dest_name: "copy".into(), bytes, files, dest_dir: Some(parent.to_string_lossy().into_owned()) }).await.unwrap()
                else {
                    panic!("prepare")
                };
                // The same name is made unique the second time round.
                assert_eq!(dest_name, if round == 0 { "copy" } else { "copy (2)" });
                let (mut reader, mut writer) = tokio::io::duplex(64 * 1024);
                let pack_ctx = ctx.clone();
                let pack_task = tokio::spawn(async move { pack_to(&pack_ctx, &pack_token, &mut writer).await });
                let summary = unpack_from(&ctx, &unpack_token, &mut reader).await.unwrap();
                pack_task.await.unwrap().unwrap();
                // Not complete until it is verified: the staging folder is not the project yet.
                assert!(!Path::new(&dest_path).exists());
                let hash = if round == 0 { summary.hash.clone() } else { "0".repeat(64) };
                let MoveResult::Finish { verified, dest_path: final_path, .. } = handle(&ctx, MoveOp::Finish { token: unpack_token, manifest_hash: hash }).await.unwrap() else { panic!("finish") };
                if round == 0 {
                    assert!(verified);
                    assert_eq!(PathBuf::from(&final_path), PathBuf::from(&dest_path));
                    assert_eq!(read_all(Path::new(&final_path), "src/main.rs"), "fn main() {}");
                    assert!(!Path::new(&final_path).join("node_modules").exists());
                } else {
                    // A hash that does not match discards the copy.
                    assert!(!verified);
                    assert!(!Path::new(&dest_path).exists());
                    assert!(!parent.join(format!("copy (2){STAGING_SUFFIX}")).exists());
                }
            }
            // A job is single-use and cancelling one leaves nothing behind.
            let MoveResult::Estimate { token, .. } = handle(&ctx, MoveOp::Estimate { path: src.to_string_lossy().into_owned(), exclude: true, target_os: None }).await.unwrap() else { panic!() };
            let (_r, mut w) = tokio::io::duplex(1024 * 1024);
            let _ = pack_to(&ctx, &token, &mut w).await;
            assert!(pack_to(&ctx, &token, &mut w).await.is_err());
            let MoveResult::Prepare { token, .. } =
                handle(&ctx, MoveOp::Prepare { dest_name: "later".into(), bytes: 1, files: 1, dest_dir: Some(parent.to_string_lossy().into_owned()) }).await.unwrap()
            else {
                panic!()
            };
            assert!(matches!(handle(&ctx, MoveOp::Cancel { token: token.clone() }).await, Ok(MoveResult::Cancelled)));
            assert!(handle(&ctx, MoveOp::Finish { token, manifest_hash: String::new() }).await.is_err());
        });
    }

    fn touch_later(path: &Path) {
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(std::time::SystemTime::now() + Duration::from_secs(60)).unwrap();
    }

    #[test]
    fn the_source_is_deleted_only_when_it_is_exactly_what_was_estimated() {
        let tmp = Tmp::new();
        let src = tmp.path("project");
        sample_project(&src);
        let fingerprint = |exclude: bool| estimate(&src, opts(exclude), &AtomicBool::new(false)).unwrap().fingerprint;
        let before = fingerprint(false);
        assert_eq!(before, fingerprint(false), "the same folder gives the same fingerprint");

        // A file that grew, one that only got a newer time, a new file, a removed one: all refuse.
        write(&src.join("README.md"), "hello world, and more");
        assert!(delete_source(&src, opts(false), &before, None, None).is_err());
        let before = fingerprint(false);
        touch_later(&src.join("src/main.rs"));
        assert!(delete_source(&src, opts(false), &before, None, None).is_err());
        let before = fingerprint(false);
        write(&src.join("src/new.rs"), "x");
        assert!(delete_source(&src, opts(false), &before, None, None).is_err());
        let before = fingerprint(false);
        std::fs::remove_file(src.join("README.md")).unwrap();
        assert!(delete_source(&src, opts(false), &before, None, None).is_err());
        assert!(delete_source(&src, opts(false), "", None, None).is_err(), "no fingerprint, no deletion");
        assert!(src.join("src/main.rs").exists(), "nothing was deleted by a refusal");

        // A copy that left ignored files out never allows the delete, whatever the fingerprint says.
        let before = fingerprint(true);
        assert!(delete_source(&src, opts(true), &before, None, None).is_err());
        assert!(src.join("node_modules/dep/index.js").exists());

        // Everything copied and untouched since the estimate.
        let before = fingerprint(false);
        delete_source(&src, opts(false), &before, None, None).unwrap();
        assert!(!src.exists());
    }

    #[test]
    fn a_folder_that_must_not_go_is_never_deleted() {
        let tmp = Tmp::new();
        let home = tmp.path("home");
        let project = home.join("progetti").join("app");
        write(&project.join("a.txt"), "1");
        let fp = |p: &Path| estimate(p, opts(false), &AtomicBool::new(false)).unwrap().fingerprint;
        // The home, the folder that holds it, and `~/progetti` itself.
        for root in [home.clone(), tmp.0.clone(), home.join("progetti")] {
            let err = delete_source(&root, opts(false), &fp(&root), Some(&home), Some(&home.join("progetti")));
            assert!(err.is_err(), "{}", root.display());
            assert!(project.join("a.txt").exists());
        }
        delete_source(&project, opts(false), &fp(&project), Some(&home), Some(&home.join("progetti"))).unwrap();
        assert!(!project.exists() && home.join("progetti").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_with_things_that_were_not_copied_is_kept() {
        let tmp = Tmp::new();
        let src = tmp.path("project");
        write(&src.join("a.txt"), "1");
        std::os::unix::fs::symlink("/etc/passwd", src.join("outside")).unwrap();
        let est = estimate(&src, opts(false), &AtomicBool::new(false)).unwrap();
        assert_eq!(est.symlink_issues.len(), 1);
        assert!(delete_source(&src, opts(false), &est.fingerprint, None, None).is_err());
        assert!(src.join("a.txt").exists());
    }

    #[test]
    fn delete_source_needs_a_finished_pack_of_the_same_owner() {
        let tmp = Tmp::new();
        let src = tmp.path("project");
        sample_project(&src);
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        rt.block_on(async {
            let ctx = Ctx::local();
            let path = src.to_string_lossy().into_owned();
            let MoveResult::Estimate { token, .. } = handle(&ctx, MoveOp::Estimate { path, exclude: false, target_os: None }).await.unwrap() else { panic!("estimate") };
            // Packing has not happened: the original stays.
            assert!(handle(&ctx, MoveOp::DeleteSource { token: token.clone() }).await.is_err());
            assert!(src.exists());
            let (_r, mut w) = tokio::io::duplex(4 * 1024 * 1024);
            pack_to(&ctx, &token, &mut w).await.unwrap();
            // Somebody else's job (another account) is not found.
            let other = Ctx { run_as: None, roots: None, owner: Some("someone".into()), progress: None };
            assert!(handle(&other, MoveOp::DeleteSource { token: token.clone() }).await.is_err());
            assert!(src.exists());
            // A file that changed after the estimate keeps the folder.
            touch_later(&src.join("README.md"));
            let err = handle(&ctx, MoveOp::DeleteSource { token: token.clone() }).await.unwrap_err();
            assert!(!err.is_empty() && src.exists());
            // Released (or cancelled): the token is gone.
            assert!(matches!(handle(&ctx, MoveOp::Cancel { token: token.clone() }).await, Ok(MoveResult::Cancelled)));
            assert!(handle(&ctx, MoveOp::DeleteSource { token }).await.is_err());
            // A pack that left ignored files out can never delete the original.
            let MoveResult::Estimate { token, .. } = handle(&ctx, MoveOp::Estimate { path: src.to_string_lossy().into_owned(), exclude: true, target_os: None }).await.unwrap() else { panic!("estimate") };
            let (_r3, mut w3) = tokio::io::duplex(4 * 1024 * 1024);
            pack_to(&ctx, &token, &mut w3).await.unwrap();
            assert!(handle(&ctx, MoveOp::DeleteSource { token }).await.is_err());
            assert!(src.join("node_modules/dep/index.js").exists());
            // A clean run: estimate, pack, delete.
            let MoveResult::Estimate { token, .. } = handle(&ctx, MoveOp::Estimate { path: src.to_string_lossy().into_owned(), exclude: false, target_os: None }).await.unwrap() else { panic!("estimate") };
            let (_r2, mut w2) = tokio::io::duplex(4 * 1024 * 1024);
            pack_to(&ctx, &token, &mut w2).await.unwrap();
            assert!(matches!(handle(&ctx, MoveOp::DeleteSource { token: token.clone() }).await, Ok(MoveResult::SourceDeleted)));
            assert!(!src.exists());
            assert!(handle(&ctx, MoveOp::DeleteSource { token }).await.is_err());
        });
    }

    #[test]
    fn a_history_archive_is_read_back_in_pieces_and_only_by_its_owner() {
        let data: Vec<u8> = (0..(HISTORY_CHUNK * 2 + 17)).map(|i| (i % 251) as u8).collect();
        history_bufs().insert("t-hist".into(), HistoryBuf { owner: None, created: Instant::now(), data: data.clone(), upload_for: None });
        let stranger = Ctx { run_as: None, roots: None, owner: Some("x".into()), progress: None };
        assert!(op_history_chunk(&stranger, "t-hist", 0).is_err());
        let ctx = Ctx::local();
        let mut got = Vec::new();
        let mut offset = 0u64;
        loop {
            let Ok(MoveResult::HistoryData { data: piece, done }) = op_history_chunk(&ctx, "t-hist", offset) else { panic!("chunk") };
            use base64::Engine;
            let raw = base64::engine::general_purpose::STANDARD.decode(piece).unwrap();
            offset += raw.len() as u64;
            got.extend(raw);
            if done {
                break;
            }
        }
        assert_eq!(got, data);
        assert!(op_history_chunk(&ctx, "t-hist", 0).is_err(), "gone after the last piece");
    }

    #[cfg(unix)]
    #[test]
    fn unix_modes_symlinks_and_setuid_bits() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = Tmp::new();
        let src = tmp.path("p");
        write(&src.join("run.sh"), "#!/bin/sh");
        std::fs::set_permissions(src.join("run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("run.sh", src.join("link")).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", src.join("abs")).unwrap();
        let est = estimate(&src, opts(false), &AtomicBool::new(false)).unwrap();
        assert_eq!(est.symlink_issues, vec!["abs".to_string()]);
        let (bytes, packed) = pack_to_vec(&src, false);
        let dest = tmp.path("copy");
        assert_eq!(unpack_bytes(&bytes, &dest).unwrap().hash, packed.hash);
        assert_eq!(std::fs::metadata(dest.join("run.sh")).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(std::fs::read_link(dest.join("link")).unwrap(), PathBuf::from("run.sh"));
        assert!(!dest.join("abs").exists());
        // A setuid file from a hostile archive loses the bit.
        let bytes = crafted(|b| {
            let mut h = tar::Header::new_gnu();
            h.set_path("suid").unwrap();
            h.set_mode(0o4755);
            h.set_size(1);
            h.set_cksum();
            b.append(&h, &b"x"[..]).unwrap();
        });
        let dest = tmp.path("copy2");
        unpack_bytes(&bytes, &dest).unwrap();
        assert_eq!(std::fs::metadata(dest.join("suid")).unwrap().permissions().mode() & 0o7777, 0o755);
    }
}
