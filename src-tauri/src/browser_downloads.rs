//! Downloads of the in-app browser's native child webviews.
//!
//! wry's `on_download` is synchronous, so it cannot wait for the user's
//! answer. A requested download therefore starts at once, but into a private
//! folder (`<cache>/downloads-pending/<id>/<name>`); the user's answer (a bar
//! under the browser header) then moves the finished file to the Downloads
//! folder ("Scarica") or deletes it ("Annulla"). Nothing reaches Downloads
//! without consent. wry only reports "requested" and "finished" (no byte
//! counts), so progress is indeterminate and the size is known at the end.
//!
//! The list of items lives here (finished/failed ones are persisted, last 50);
//! the frontend (src/browser/BrowserDownloads.tsx) mirrors it through the
//! `browser-download` event and the `browser_download*` commands.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use crate::util::now_ms;
use std::time::Duration;
use tauri::{AppHandle, Emitter, EventTarget, Manager};

const KEEP: usize = 50;
const ASK_TTL: Duration = Duration::from_secs(120);

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    pub page_id: String,
    pub window: String,
    pub url: String,
    pub host: String,
    pub file_name: String,
    /// `asking` | `downloading` | `done` | `failed`; `cancelled` / `removed` are
    /// only ever emitted (the item is gone from the list).
    pub state: String,
    pub dangerous: bool,
    pub size: Option<u64>,
    /// Epoch milliseconds.
    pub started_at: u64,
    /// While `asking`: the file is already completely downloaded.
    #[serde(default)]
    pub finished: bool,
    /// Final path once `done`.
    #[serde(default)]
    pub path: Option<String>,
}

struct Entry {
    item: Item,
    /// Where the webview writes the file while it is pending.
    pending: PathBuf,
    /// The user said no / cancelled: delete the file when the webview is done with it.
    dropped: bool,
}

#[derive(Default)]
struct Store {
    loaded: bool,
    entries: Vec<Entry>,
}

static STORE: Mutex<Store> = Mutex::new(Store { loaded: false, entries: Vec::new() });
static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn emit(app: &AppHandle, window: &str, item: &Item) {
    let _ = app.emit_to(EventTarget::webview_window(window), "browser-download", item);
}

/// Emits the item with a terminal state so the frontend drops it.
fn emit_gone(app: &AppHandle, item: &Item, state: &str) {
    let mut gone = item.clone();
    gone.state = state.to_string();
    emit(app, &item.window, &gone);
}

fn pending_root(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_cache_dir().ok().map(|d| d.join("downloads-pending"))
}

fn store_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("browser-downloads.json"))
}

/// Startup: leftovers of a previous run are files nobody answered for.
pub fn purge_pending(app: &AppHandle) {
    if let Some(root) = pending_root(app) {
        let _ = std::fs::remove_dir_all(root);
    }
}

fn ensure_loaded(app: &AppHandle, store: &mut Store) {
    if store.loaded {
        return;
    }
    store.loaded = true;
    let Some(file) = store_file(app) else { return };
    let Ok(text) = std::fs::read_to_string(file) else { return };
    let Ok(items) = serde_json::from_str::<Vec<Item>>(&text) else { return };
    for item in items.into_iter().filter(|i| i.state == "done" || i.state == "failed") {
        store.entries.push(Entry { item, pending: PathBuf::new(), dropped: false });
    }
}

/// An address without query and fragment: presigned download links carry their secret there, and the
/// history file has no use for it.
fn scrub_url(url: &str) -> String {
    match url.parse::<tauri::Url>() {
        Ok(mut u) => {
            u.set_query(None);
            u.set_fragment(None);
            u.to_string()
        }
        Err(_) => url.split(['?', '#']).next().unwrap_or("").to_string(),
    }
}

/// Writes `text` to `file` whole or not at all (temp file, then rename).
fn write_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    let tmp = file.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let result = std::fs::write(&tmp, text).and_then(|()| std::fs::rename(&tmp, file));
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn persist(app: &AppHandle, store: &mut Store) {
    // A download may have been requested before anything loaded the history: never overwrite it unread.
    ensure_loaded(app, store);
    // Newest first; only finished/failed items, at most KEEP.
    let mut done: Vec<Item> =
        store.entries.iter().map(|e| e.item.clone()).filter(|i| i.state == "done" || i.state == "failed").collect();
    done.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    done.truncate(KEEP);
    let keep: Vec<String> = done.iter().map(|i| i.id.clone()).collect();
    store.entries.retain(|e| !(e.item.state == "done" || e.item.state == "failed") || keep.contains(&e.item.id));
    let Some(file) = store_file(app) else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    for item in &mut done {
        item.url = scrub_url(&item.url);
    }
    if let Ok(text) = serde_json::to_string(&done) {
        let _ = write_atomic(&file, &text);
    }
}

// ---------------------------------------------------------------- file names

/// A name safe to create: no path separators or control characters, no
/// characters Windows forbids, no trailing dot/space, no reserved device name.
/// Empty input falls back to `fallback`.
pub(crate) fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') { '_' } else { c })
        .collect();
    let mut name = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if name.chars().all(|c| c == '_' || c == '.' || c == ' ') {
        name.clear();
    }
    if name.is_empty() {
        return if fallback.is_empty() || fallback == raw { "download".into() } else { sanitize_file_name(fallback, "") };
    }
    if name.chars().count() > 120 {
        // Keep the extension when cutting.
        let (stem, ext) = split_ext(&name);
        let ext: String = ext.chars().take(16).collect();
        let keep = 120usize.saturating_sub(ext.chars().count());
        name = format!("{}{}", stem.chars().take(keep).collect::<String>(), ext);
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.len() == 4) && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        name.insert(0, '_');
    }
    name
}

/// Last path segment of a URL, percent-decoded, for when the webview gave no name.
fn name_from_url(url: &str) -> String {
    let Ok(u) = url.parse::<tauri::Url>() else { return String::new() };
    let seg = u.path_segments().and_then(|mut s| s.next_back()).unwrap_or("");
    percent_decode(seg)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// (`stem`, `.ext`) with `.tar.gz`-style double extensions kept together.
fn split_ext(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 => {
            let (stem, ext) = name.split_at(i);
            if stem.to_ascii_lowercase().ends_with(".tar") && stem.len() > 4 {
                let j = stem.len() - 4;
                (&name[..j], &name[j..])
            } else {
                (stem, ext)
            }
        }
        _ => (name, ""),
    }
}

/// `dir/name`, or `dir/stem (1).ext`, `(2)`... the first one `exists` denies (the naming rule `claim_unique` follows).
#[cfg(test)]
fn unique_path(dir: &Path, name: &str, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let first = dir.join(name);
    if !exists(&first) {
        return first;
    }
    let (stem, ext) = split_ext(name);
    for n in 1..10_000 {
        let p = dir.join(format!("{stem} ({n}){ext}"));
        if !exists(&p) {
            return p;
        }
    }
    dir.join(format!("{stem} ({}){ext}", now_ms()))
}

/// Creates `dir/name` (or `dir/stem (n).ext`) as an empty file nobody else holds: `create_new` is the
/// claim, so two downloads of the same name finishing together never pick the same path.
pub(crate) fn claim_unique(dir: &Path, name: &str) -> std::io::Result<PathBuf> {
    let claim = |path: &Path| std::fs::OpenOptions::new().write(true).create_new(true).open(path).map(|_| ());
    let first = dir.join(name);
    match claim(&first) {
        Ok(()) => return Ok(first),
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
        Err(_) => {}
    }
    let (stem, ext) = split_ext(name);
    for n in 1..10_000 {
        let p = dir.join(format!("{stem} ({n}){ext}"));
        match claim(&p) {
            Ok(()) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    let p = dir.join(format!("{stem} ({}){ext}", now_ms()));
    claim(&p).map(|()| p)
}

fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    std::fs::copy(from, to)?;
    let _ = std::fs::remove_file(from);
    Ok(())
}

fn remove_pending(pending: &Path) {
    let _ = std::fs::remove_file(pending);
    if let Some(dir) = pending.parent() {
        // Only the per-download folder (`downloads-pending/<id>`), never deeper or higher.
        if dir.parent().and_then(|p| p.file_name()).is_some_and(|n| n == "downloads-pending") {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

// ------------------------------------------------------------ wry callbacks

/// `Requested`: the webview is about to download `url`; redirect it to the pending folder.
pub fn on_requested(app: &AppHandle, window: &str, page_id: &str, url: &str, destination: &mut PathBuf) {
    let Some(root) = pending_root(app) else { return };
    let id = format!("dl{}-{}", now_ms(), COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let asked = destination.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let file_name = sanitize_file_name(&asked, &name_from_url(url));
    let dir = root.join(&id);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let pending = dir.join(&file_name);
    *destination = pending.clone();
    let host = url.parse::<tauri::Url>().ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let item = Item {
        id: id.clone(),
        page_id: page_id.to_string(),
        window: window.to_string(),
        url: url.to_string(),
        host,
        dangerous: crate::system::is_executable_name(&file_name),
        file_name,
        state: "asking".into(),
        size: None,
        started_at: now_ms(),
        finished: false,
        path: None,
    };
    {
        // The saved history is read later (`persist`, the list command), not on the webview's thread.
        lock(&STORE).entries.push(Entry { item: item.clone(), pending, dropped: false });
    }
    emit(app, window, &item);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(ASK_TTL).await;
        let still_asking = lock(&STORE).entries.iter().any(|e| e.item.id == id && e.item.state == "asking");
        if still_asking {
            let _ = answer(&app, &id, false, "expired");
        }
    });
}

/// Among the downloads of one address (index, "its pending file exists"), the one a path-less
/// `Finished` most likely refers to: a success has its file on disk, a failure usually hasn't;
/// otherwise the oldest.
fn pick_by_url(candidates: &[(usize, bool)], success: bool) -> Option<usize> {
    candidates.iter().find(|(_, exists)| *exists == success).or_else(|| candidates.first()).map(|(i, _)| *i)
}

/// `Finished`: the webview is done (or gave up) writing the pending file.
/// Called on the main thread by the webview: everything that touches the disk
/// (size, move, persist, deleting the pending file) runs on the blocking pool.
pub fn on_finished(app: &AppHandle, url: &str, path: Option<PathBuf>, success: bool) {
    let (app, url) = (app.clone(), url.to_string());
    tauri::async_runtime::spawn_blocking(move || on_finished_blocking(&app, &url, path, success));
}

fn on_finished_blocking(app: &AppHandle, url: &str, path: Option<PathBuf>, success: bool) {
    let mut st = lock(&STORE);
    let candidate = |e: &Entry| {
        let active = e.item.state == "asking" && !e.item.finished || e.item.state == "downloading";
        (active || e.dropped) && !e.pending.as_os_str().is_empty()
    };
    let idx = match path.as_deref() {
        // The webview named the file: that is the download.
        Some(done) => st.entries.iter().position(|e| candidate(e) && e.pending == done),
        // No path: same address; with several of them the file on disk tells which one ended.
        None => {
            let same_url: Vec<(usize, bool)> = st.entries.iter().enumerate()
                .filter(|(_, e)| candidate(e) && e.item.url == url)
                .map(|(i, e)| (i, e.pending.is_file()))
                .collect();
            pick_by_url(&same_url, success)
        }
    };
    let Some(i) = idx else { return };
    if st.entries[i].dropped {
        let e = st.entries.remove(i);
        drop(st);
        remove_pending(&e.pending);
        return;
    }
    if !success {
        let e = &mut st.entries[i];
        e.item.state = "failed".into();
        e.item.finished = true;
        let (item, pending) = (e.item.clone(), e.pending.clone());
        persist(app, &mut st);
        drop(st);
        remove_pending(&pending);
        emit(app, &item.window, &item);
        return;
    }
    let size = std::fs::metadata(&st.entries[i].pending).ok().map(|m| m.len());
    st.entries[i].item.size = size;
    st.entries[i].item.finished = true;
    if st.entries[i].item.state == "downloading" {
        // Accepted while it was still downloading.
        let id = st.entries[i].item.id.clone();
        drop(st);
        finalize(app, &id);
    } else {
        let item = st.entries[i].item.clone();
        drop(st);
        emit(app, &item.window, &item);
    }
}

/// Moves an accepted, completely downloaded file to the Downloads folder.
fn finalize(app: &AppHandle, id: &str) {
    let (pending, name) = {
        let st = lock(&STORE);
        match st.entries.iter().find(|e| e.item.id == id) {
            Some(e) => (e.pending.clone(), e.item.file_name.clone()),
            None => return,
        }
    };
    let result = app
        .path()
        .download_dir()
        .map_err(|e| e.to_string())
        .and_then(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            let to = claim_unique(&dir, &name).map_err(|e| e.to_string())?;
            // The claimed empty file is replaced by the download; a failed move gives the claim back.
            match move_file(&pending, &to) {
                Ok(()) => Ok(to),
                Err(e) => {
                    let _ = std::fs::remove_file(&to);
                    Err(e.to_string())
                }
            }
        });
    let mut st = lock(&STORE);
    let Some(e) = st.entries.iter_mut().find(|e| e.item.id == id) else { return };
    match result {
        Ok(path) => {
            e.item.state = "done".into();
            e.item.size = std::fs::metadata(&path).ok().map(|m| m.len()).or(e.item.size);
            e.item.file_name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(name);
            e.item.path = Some(path.to_string_lossy().into_owned());
        }
        Err(_) => e.item.state = "failed".into(),
    }
    let item = e.item.clone();
    persist(app, &mut st);
    drop(st);
    remove_pending(&pending);
    emit(app, &item.window, &item);
}

/// The user's answer (or the expiry: `gone_state` is what the frontend is told on rejection).
fn answer(app: &AppHandle, id: &str, accept: bool, gone_state: &str) -> Result<(), String> {
    let mut st = lock(&STORE);
    let i = st
        .entries
        .iter()
        .position(|e| e.item.id == id && e.item.state == "asking")
        .ok_or("download is not waiting for an answer")?;
    if accept {
        st.entries[i].item.state = "downloading".into();
        let finished = st.entries[i].item.finished;
        let item = st.entries[i].item.clone();
        drop(st);
        if finished {
            finalize(app, id);
        } else {
            emit(app, &item.window, &item);
        }
        return Ok(());
    }
    if st.entries[i].item.finished {
        let e = st.entries.remove(i);
        drop(st);
        remove_pending(&e.pending);
        emit_gone(app, &e.item, gone_state);
    } else {
        st.entries[i].dropped = true;
        let item = st.entries[i].item.clone();
        drop(st);
        emit_gone(app, &item, gone_state);
    }
    Ok(())
}

// ----------------------------------------------------------------- commands

fn sorted(entries: &[Entry], window: &str) -> Vec<Item> {
    let mut v: Vec<Item> = entries
        .iter()
        .filter(|e| !e.dropped)
        .filter(|e| e.item.state == "done" || e.item.state == "failed" || e.item.window == window)
        .map(|e| e.item.clone())
        .collect();
    v.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    v
}

#[tauri::command]
pub async fn browser_downloads_list(app: AppHandle, window: tauri::Window) -> Result<Vec<Item>, String> {
    let label = window.label().to_string();
    crate::blocking(move || {
        let mut st = lock(&STORE);
        ensure_loaded(&app, &mut st);
        Ok(sorted(&st.entries, &label))
    })
    .await
}

/// Async: accepting moves the file into place, possibly a cross-volume copy.
#[tauri::command]
pub async fn browser_download_answer(app: AppHandle, id: String, accept: bool) -> Result<(), String> {
    crate::blocking(move || answer(&app, &id, accept, "removed")).await
}

#[tauri::command]
pub async fn browser_download_cancel(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking(move || cancel_download(app, id)).await
}

fn cancel_download(app: AppHandle, id: String) -> Result<(), String> {
    let mut st = lock(&STORE);
    let i = st
        .entries
        .iter()
        .position(|e| e.item.id == id && (e.item.state == "downloading" || e.item.state == "asking"))
        .ok_or("download is not in progress")?;
    if st.entries[i].item.finished {
        let e = st.entries.remove(i);
        drop(st);
        remove_pending(&e.pending);
        emit_gone(&app, &e.item, "cancelled");
    } else {
        st.entries[i].dropped = true;
        let item = st.entries[i].item.clone();
        drop(st);
        emit_gone(&app, &item, "cancelled");
    }
    Ok(())
}

fn done_item(id: &str) -> Result<Item, String> {
    lock(&STORE)
        .entries
        .iter()
        .find(|e| e.item.id == id && e.item.state == "done")
        .map(|e| e.item.clone())
        .ok_or_else(|| "download not found".to_string())
}

#[tauri::command]
pub async fn browser_download_open(id: String) -> Result<(), String> {
    let item = crate::blocking(move || done_item(&id)).await?;
    if item.dangerous {
        return Err("dangerous files are not opened".into());
    }
    // Re-checks the real path (extension, links, exec bit) before opening.
    crate::system::open_with_default_app(item.path.ok_or("no path")?).await
}

pub(crate) fn reveal_path(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if path.exists() {
            return std::process::Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", path.display()))
                .spawn()
                .map(|_| ())
                .map_err(|e| e.to_string());
        }
    }
    #[cfg(target_os = "macos")]
    {
        if path.exists() {
            return std::process::Command::new("open").arg("-R").arg(path).spawn().map_err(|e| e.to_string()).map(|mut child| {
                // Reaped on a short thread, or the finished `open` stays a zombie.
                std::thread::spawn(move || { let _ = child.wait(); });
            });
        }
    }
    let dir = if path.is_dir() { path } else { path.parent().ok_or("no folder")? };
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_download_reveal(id: String) -> Result<(), String> {
    crate::blocking(move || {
        let item = done_item(&id)?;
        reveal_path(Path::new(&item.path.ok_or("no path")?))
    })
    .await
}

/// "Apri cartella": the user's Downloads folder.
#[tauri::command]
pub async fn browser_downloads_open_folder(app: AppHandle) -> Result<(), String> {
    crate::blocking(move || {
        let dir = app.path().download_dir().map_err(|e| e.to_string())?;
        reveal_path(&dir)
    })
    .await
}

/// Drops a finished or failed item from the list; the downloaded file stays.
#[tauri::command]
pub async fn browser_download_remove(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking(move || remove_item(&app, &id)).await
}

fn remove_item(app: &AppHandle, id: &str) -> Result<(), String> {
    let mut st = lock(&STORE);
    let i = st
        .entries
        .iter()
        .position(|e| e.item.id == id && (e.item.state == "done" || e.item.state == "failed"))
        .ok_or("download not found")?;
    let e = st.entries.remove(i);
    persist(app, &mut st);
    drop(st);
    emit_gone(app, &e.item, "removed");
    Ok(())
}

/// Empties the list of everything that is not active; downloaded files stay.
#[tauri::command]
pub async fn browser_downloads_clear(app: AppHandle) -> Result<(), String> {
    crate::blocking(move || {
        clear_finished(&app);
        Ok(())
    })
    .await
}

fn clear_finished(app: &AppHandle) {
    let app = app.clone();
    let mut st = lock(&STORE);
    ensure_loaded(&app, &mut st);
    let mut gone = Vec::new();
    st.entries.retain(|e| {
        let finished = e.item.state == "done" || e.item.state == "failed";
        if finished {
            gone.push(e.item.clone());
        }
        !finished
    });
    persist(&app, &mut st);
    drop(st);
    for item in gone {
        emit_gone(&app, &item, "removed");
    }
}

/// Asks the item's page to download its URL again (an `<a download>` click).
#[tauri::command]
pub async fn browser_download_retry(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking(move || retry_download(&app, id)).await
}

fn retry_download(app: &AppHandle, id: String) -> Result<(), String> {
    let item = lock(&STORE)
        .entries
        .iter()
        .find(|e| e.item.id == id && e.item.state == "failed")
        .map(|e| e.item.clone())
        .ok_or("download not found")?;
    // Only a web address is clicked again: never a javascript:/data: link run in the page.
    let lower = item.url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("this download can't be retried".into());
    }
    let url = serde_json::to_string(&item.url).map_err(|e| e.to_string())?;
    let js = format!(
        "(()=>{{const a=document.createElement('a');a.href={url};a.download='';a.style.display='none';document.body.appendChild(a);a.click();a.remove();}})()"
    );
    crate::browser_view::eval_in_page(app, &item.window, &item.page_id, &js)
        .map_err(|_| "the page this file came from is closed".to_string())?;
    remove_item(app, &id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_names() {
        assert_eq!(sanitize_file_name("a/b\\c.zip", ""), "a_b_c.zip");
        assert_eq!(sanitize_file_name("..\\..\\evil.exe", ""), ".._.._evil.exe");
        assert_eq!(sanitize_file_name("rep\u{0}ort\n.pdf", ""), "rep_ort_.pdf");
        assert_eq!(sanitize_file_name("name.", ""), "name");
        assert_eq!(sanitize_file_name("   ", "from-url.zip"), "from-url.zip");
        assert_eq!(sanitize_file_name("", ""), "download");
        assert_eq!(sanitize_file_name("???", ""), "download");
        assert_eq!(sanitize_file_name("CON.txt", ""), "_CON.txt");
        assert_eq!(sanitize_file_name("com1", ""), "_com1");
        assert_eq!(sanitize_file_name("a:b.txt", ""), "a_b.txt");
        let long = format!("{}.tar.gz", "x".repeat(300));
        let out = sanitize_file_name(&long, "");
        assert!(out.chars().count() <= 120 && out.ends_with(".gz"));
    }

    #[test]
    fn url_names_decode() {
        assert_eq!(name_from_url("https://a.example/x/my%20file.zip?q=1"), "my file.zip");
        assert_eq!(name_from_url("https://a.example/"), "");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz%41"), "%zzA");
    }

    #[test]
    fn unique_names() {
        let dir = Path::new("d");
        let taken = |names: &'static [&'static str]| move |p: &Path| names.iter().any(|n| p == dir.join(n));
        assert_eq!(unique_path(dir, "a.zip", taken(&[])), dir.join("a.zip"));
        assert_eq!(unique_path(dir, "a.zip", taken(&["a.zip"])), dir.join("a (1).zip"));
        assert_eq!(unique_path(dir, "a.zip", taken(&["a.zip", "a (1).zip"])), dir.join("a (2).zip"));
        assert_eq!(unique_path(dir, "a.tar.gz", taken(&["a.tar.gz"])), dir.join("a (1).tar.gz"));
        assert_eq!(unique_path(dir, "noext", taken(&["noext"])), dir.join("noext (1)"));
        assert_eq!(unique_path(dir, ".hidden", taken(&[".hidden"])), dir.join(".hidden (1)"));
    }

    #[test]
    fn claiming_a_name_never_hands_out_the_same_path_twice() {
        let dir = std::env::temp_dir().join(format!("fc-claim-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = claim_unique(&dir, "a.zip").unwrap();
        let b = claim_unique(&dir, "a.zip").unwrap();
        let c = claim_unique(&dir, "a.zip").unwrap();
        assert_eq!(a, dir.join("a.zip"));
        assert_eq!(b, dir.join("a (1).zip"));
        assert_eq!(c, dir.join("a (2).zip"));
        // A claim is replaced by the moved download, not skipped over.
        let src = dir.join("src.tmp");
        std::fs::write(&src, "data").unwrap();
        move_file(&src, &b).unwrap();
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "data");
        assert_eq!(claim_unique(&dir, "a.zip").unwrap(), dir.join("a (3).zip"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn same_address_downloads_are_told_apart_by_their_file() {
        assert_eq!(pick_by_url(&[], true), None);
        assert_eq!(pick_by_url(&[(4, false), (7, true)], true), Some(7));
        assert_eq!(pick_by_url(&[(4, true), (7, false)], false), Some(7));
        assert_eq!(pick_by_url(&[(4, false), (7, false)], true), Some(4));
    }

    #[test]
    fn stored_addresses_lose_query_and_fragment() {
        assert_eq!(scrub_url("https://a.example/f.zip?X-Amz-Signature=secret#x"), "https://a.example/f.zip");
        assert_eq!(scrub_url("https://a.example/f.zip"), "https://a.example/f.zip");
        assert_eq!(scrub_url("not a url?token=1"), "not a url");
    }

    #[test]
    fn history_is_written_atomically() {
        let dir = std::env::temp_dir().join(format!("fc-atomic-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("h.json");
        write_atomic(&file, "[1]").unwrap();
        write_atomic(&file, "[2]").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "[2]");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn dangerous_names() {
        assert!(crate::system::is_executable_name("setup.exe"));
        assert!(crate::system::is_executable_name("run.BAT"));
        assert!(!crate::system::is_executable_name("report.pdf"));
        assert!(!crate::system::is_executable_name("pics.zip"));
    }
}
