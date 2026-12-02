//! Images of a chat, kept on disk instead of in the event log.
//!
//! An agent sends pictures as base64 inside its updates (tool results,
//! replayed history), and a user attaches some. Left in the log they would eat
//! its byte budget and overflow the phones' 1 MiB frames, so each is written
//! once to a content-addressed file and the event carries its id instead
//! (`flowcodeImageId`); the UI fetches the bytes on demand. Pictures an agent
//! only mentions by path (markdown `![](path)`) are read from where they are,
//! see `resolve_file`.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Largest image file read from disk, bytes.
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// Stored images older than this are deleted at startup.
const MAX_AGE: Duration = Duration::from_secs(3 * 24 * 60 * 60);
/// The store is trimmed (oldest first) to this size at startup.
const MAX_TOTAL_BYTES: u64 = 500 * 1024 * 1024;
/// Extensions served as images (lowercase).
const EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "avif", "ico"];

static STORE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Points the store at the app's private cache folder (set once at startup).
/// Without it (tests) the shared temp folder is used. The cache is disposable
/// on purpose: replayed history stores the images again.
pub(crate) fn init(dir: PathBuf) {
    let _ = STORE_DIR.set(dir);
}

fn dir() -> PathBuf {
    STORE_DIR.get().cloned().unwrap_or_else(|| std::env::temp_dir().join("flowcode-chat-images"))
}

/// The app's private folder next to the image store (the cache folder): other
/// chat files that must not be world readable live under it. Before `init`
/// (tests) it is a folder of this process inside temp, never the shared temp
/// root itself (on Linux /tmp belongs to root, so nothing in it is "ours").
pub(crate) fn private_base() -> PathBuf {
    match STORE_DIR.get().and_then(|store| store.parent()) {
        Some(base) => base.to_path_buf(),
        None => std::env::temp_dir().join(format!("flowcode-private-{}", std::process::id())),
    }
}

/// Creates `dir` (and parents), mode 0700 on unix.
pub(crate) fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)
    }
}

/// Writes `bytes` to the store (nothing if they are there already) and returns
/// their id: the lowercase hex SHA-256. The file appears whole or not at all.
pub(crate) fn store(bytes: &[u8]) -> Result<String, String> {
    use std::fmt::Write;
    let mut id = String::with_capacity(64);
    for b in Sha256::digest(bytes) {
        let _ = write!(id, "{b:02x}");
    }
    let dir = dir();
    let target = dir.join(&id);
    if target.exists() {
        // A hit counts as use: saved previews still point at the picture, so the purge must not take it.
        touch(&target);
        return Ok(id);
    }
    create_private_dir(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    let temp = dir.join(format!(".{id}.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&temp, bytes).map_err(|e| format!("could not write {}: {e}", temp.display()))?;
    if let Err(e) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        // Another thread storing the same picture may have got there first.
        if !target.exists() {
            return Err(format!("could not save {}: {e}", target.display()));
        }
    }
    Ok(id)
}

/// Replaces the base64 `data` of every ACP `image` block inside `value` with a
/// `flowcodeImageId` (the block keeps its `mimeType`, `uri`, ...). An image
/// that can't be decoded or saved just loses its data.
pub(crate) fn stash_images(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(stash_images),
        Value::Object(map) => {
            if map.get("type").and_then(Value::as_str) == Some("image") {
                // Inline bytes come as `data` or as a `data:` uri; either way they go to disk.
                let uri_is_data = map.get("uri").and_then(Value::as_str).is_some_and(|u| u.trim_start().get(..5).is_some_and(|p| p.eq_ignore_ascii_case("data:")));
                let mut payload: Option<(String, Option<String>)> = None;
                if let Some(Value::String(data)) = map.get("data") {
                    payload = Some((data.clone(), None));
                }
                if uri_is_data {
                    // A data uri that is not base64 (percent-encoded SVG) stays as it is.
                    let from_uri = map.get("uri").and_then(Value::as_str).and_then(data_uri_payload);
                    if from_uri.is_some() {
                        map.remove("uri");
                        if payload.is_none() {
                            payload = from_uri;
                        }
                    }
                }
                if let Some((data, mime)) = payload {
                    map.remove("data");
                    if let (Some(mime), false) = (mime, map.get("mimeType").is_some_and(Value::is_string)) {
                        map.insert("mimeType".into(), Value::String(mime));
                    }
                    let clean: String = data.chars().filter(|c| !c.is_whitespace()).collect();
                    let stored = base64::engine::general_purpose::STANDARD
                        .decode(clean)
                        .map_err(|e| format!("bad base64: {e}"))
                        .and_then(|bytes| store(&bytes));
                    match stored {
                        Ok(id) => {
                            map.insert("flowcodeImageId".into(), Value::String(id));
                        }
                        Err(e) => eprintln!("chat image dropped: {e}"),
                    }
                }
            } else {
                map.values_mut().for_each(stash_images);
            }
        }
        _ => {}
    }
}

/// The base64 body and MIME type of a `data:<mime>;base64,<body>` uri (None for
/// any other form, e.g. percent-encoded text such as inline SVG).
fn data_uri_payload(uri: &str) -> Option<(String, Option<String>)> {
    let rest = uri.trim_start().get(5..)?;
    let (meta, body) = rest.split_once(',')?;
    let mut parts = meta.split(';');
    let mime = parts.next().unwrap_or("").trim();
    if !parts.any(|p| p.trim().eq_ignore_ascii_case("base64")) {
        return None;
    }
    Some((body.to_string(), (!mime.is_empty()).then(|| mime.to_string())))
}

/// Whether `id` has the shape of a stored image's: 64 lowercase hex digits
/// (so it can never name another path).
pub(crate) fn is_image_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The file of a stored image, if the id is valid and the file exists.
pub(crate) fn path_of(id: &str) -> Option<PathBuf> {
    if !is_image_id(id) {
        return None;
    }
    Some(dir().join(id)).filter(|p| p.is_file())
}

/// The bytes of a stored image.
pub(crate) fn read(id: &str) -> Result<Vec<u8>, String> {
    let path = path_of(id).ok_or_else(|| "missing".to_string())?;
    std::fs::read(&path).map_err(|e| format!("could not read {}: {e}", path.display()))
}

/// Decodes `%XX` escapes (invalid ones stay as they are).
pub(crate) fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A Linux path as Windows sees it: `/mnt/c/a` -> `C:\a`, anything else lives
/// in the distro (`\\wsl.localhost\<distro>\...`). `distro` empty: unknown.
pub(crate) fn from_wsl_path(posix: &str, distro: &str) -> Result<String, String> {
    if let Some(rest) = posix.strip_prefix("/mnt/") {
        let (drive, tail) = rest.split_once('/').unwrap_or((rest, ""));
        if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() {
            return Ok(format!("{}:\\{}", drive.to_ascii_uppercase(), tail.replace('/', "\\")));
        }
    }
    if distro.is_empty() {
        return Err("unknown WSL distro".into());
    }
    Ok(format!("\\\\wsl.localhost\\{distro}{}", posix.replace('/', "\\")))
}

/// Whether `path` is already a Windows path (drive or UNC).
fn is_windows_absolute(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with("\\\\") || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
}

/// The file an image reference of a chat points at. `path` is a plain path or
/// a `file://` URL; a relative one is joined to the chat's `cwd`. For a chat
/// running in WSL (`wsl_distro` is `Some`; `""` when the distro is unknown)
/// the paths are Linux ones and are mapped to what Windows can open.
pub(crate) fn resolve_file(path: &str, cwd: Option<&str>, wsl_distro: Option<&str>) -> Result<PathBuf, String> {
    let mut path = match path.strip_prefix("file://") {
        Some(url) => {
            let decoded = percent_decode(url);
            let b = decoded.as_bytes();
            // `file:///C:/x`: the slash before the drive is not part of the path.
            if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
                decoded[1..].to_string()
            } else {
                decoded
            }
        }
        None => path.to_string(),
    };
    let ext = Path::new(&path).extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    if !ext.is_some_and(|e| EXTENSIONS.contains(&e.as_str())) {
        return Err("not an image".into());
    }
    let distro = wsl_distro.unwrap_or("");
    let linux = |p: &str| wsl_distro.is_some() && p.starts_with('/');
    if linux(&path) {
        path = from_wsl_path(&path, distro)?;
    } else if !is_windows_absolute(&path) && !path.starts_with('/') {
        let cwd = cwd.ok_or_else(|| "relative path without a folder".to_string())?;
        let base = if linux(cwd) { from_wsl_path(cwd, distro)? } else { cwd.to_string() };
        if is_windows_absolute(&base) {
            // WSL targets and Windows paths keep Windows separators even in
            // cross-platform tests; native POSIX paths must keep their own.
            path = format!("{}\\{}", base.trim_end_matches(['\\', '/']), path.replace('/', "\\"));
        } else {
            return Ok(Path::new(&base).join(path));
        }
    }
    Ok(PathBuf::from(path))
}

/// The bytes of a local image file; not directories or files over 32 MiB.
pub(crate) fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    // Images mentioned in agent output load automatically. Check the path
    // before any stat can authenticate to a remote UNC share, including one
    // reached through a local symlink or junction. Local WSL shares remain
    // available under the same policy as other file links.
    if !crate::fs::is_local_path(path, false) || !crate::fs::links_stay_local(path) {
        return Err("not a local file".into());
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("image too large".into());
    }
    std::fs::read(path).map_err(|e| format!("could not read {}: {e}", path.display()))
}

/// The MIME type an image file's extension stands for.
pub(crate) fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        _ => "application/octet-stream",
    }
}

/// Sets the modification time of `path` to now (best effort).
fn touch(path: &Path) {
    if let Ok(file) = std::fs::File::options().append(true).open(path) {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Deletes the stored images not touched for three days, then the oldest ones
/// while the store is over `MAX_TOTAL_BYTES`. Run once at startup.
pub(crate) fn purge_old() {
    purge_dir(&dir(), MAX_AGE, MAX_TOTAL_BYTES);
}

fn purge_dir(dir: &Path, max_age: Duration, max_total: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    let mut kept: Vec<(SystemTime, u64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        let modified = meta.modified().unwrap_or(now);
        let old = now.duration_since(modified).is_ok_and(|age| age > max_age);
        if old {
            let _ = std::fs::remove_file(entry.path());
        } else if meta.is_file() {
            kept.push((modified, meta.len(), entry.path()));
        }
    }
    let mut total: u64 = kept.iter().fold(0, |t, k| t.saturating_add(k.1));
    kept.sort_by_key(|k| k.0);
    for (_, len, path) in kept {
        if total <= max_total { break; }
        if std::fs::remove_file(&path).is_ok() { total = total.saturating_sub(len); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn purge_trims_oldest_first_and_touch_refreshes() {
        let d = std::env::temp_dir().join(format!("flowcode-img-purge-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        let (a, b) = (d.join("a"), d.join("b"));
        std::fs::write(&a, [0u8; 10]).unwrap();
        std::thread::sleep(Duration::from_millis(30));
        std::fs::write(&b, [0u8; 10]).unwrap();
        purge_dir(&d, Duration::from_secs(3600), 15);
        assert!(!a.exists() && b.exists(), "the oldest goes first");
        std::fs::File::options().append(true).open(&b).unwrap().set_modified(SystemTime::now() - Duration::from_secs(7200)).unwrap();
        touch(&b);
        purge_dir(&d, Duration::from_secs(3600), u64::MAX);
        assert!(b.exists(), "a touched file is not old");
        let _ = std::fs::remove_dir_all(&d);
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn stash_replaces_data_with_an_id_and_writes_the_file() {
        let bytes = [1u8, 2, 3, 250, 251, 7, 7, 42];
        let mut v = json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "image", "mimeType": "image/png", "data": b64(&bytes), "uri": "x" } });
        stash_images(&mut v);
        let content = &v["content"];
        assert!(content.get("data").is_none());
        assert_eq!((content["mimeType"].as_str(), content["uri"].as_str()), (Some("image/png"), Some("x")));
        let id = content["flowcodeImageId"].as_str().unwrap();
        assert!(is_image_id(id));
        assert_eq!(read(id).unwrap(), bytes);
        assert!(path_of(id).is_some());
    }

    #[test]
    fn nested_tool_content_is_stashed_and_whitespace_tolerated() {
        let bytes = [9u8, 8, 7, 6, 5, 4, 3, 2, 1, 99];
        let encoded = b64(&bytes);
        let spaced = format!("{}\n{}", &encoded[..4], &encoded[4..]);
        let mut v = json!({ "sessionUpdate": "tool_call_update", "content": [{ "type": "content", "content": { "type": "image", "mimeType": "image/jpeg", "data": spaced } }] });
        stash_images(&mut v);
        let id = v["content"][0]["content"]["flowcodeImageId"].as_str().unwrap().to_string();
        assert_eq!(read(&id).unwrap(), bytes);
    }

    #[test]
    fn data_uri_is_stashed_and_the_uri_removed() {
        let bytes = [5u8, 4, 3, 2, 1, 200, 201];
        let mut v = json!({ "content": [{ "type": "image", "uri": format!("data:image/webp;base64,{}", b64(&bytes)) }] });
        stash_images(&mut v);
        let block = &v["content"][0];
        assert!(block.get("uri").is_none() && block.get("data").is_none());
        assert_eq!(block["mimeType"], "image/webp");
        assert_eq!(read(block["flowcodeImageId"].as_str().unwrap()).unwrap(), bytes);
    }

    #[test]
    fn data_uri_next_to_data_keeps_the_given_mime_and_drops_both() {
        let bytes = [11u8, 12, 13, 14, 15, 16];
        let mut v = json!({ "type": "image", "mimeType": "image/png", "data": b64(&bytes), "uri": format!("DATA:image/jpeg;base64,{}", b64(&bytes)) });
        stash_images(&mut v);
        assert!(v.get("uri").is_none() && v.get("data").is_none());
        assert_eq!(v["mimeType"], "image/png");
        assert_eq!(read(v["flowcodeImageId"].as_str().unwrap()).unwrap(), bytes);
    }

    #[test]
    fn plain_uris_and_non_base64_data_uris_stay() {
        for uri in ["https://x.test/a.png", "file:///a.png", "data:image/svg+xml,%3Csvg%2F%3E"] {
            let original = json!({ "type": "image", "mimeType": "image/png", "uri": uri });
            let mut v = original.clone();
            stash_images(&mut v);
            assert_eq!(v, original, "{uri}");
        }
    }

    #[test]
    fn invalid_base64_drops_the_data_without_an_id() {
        let mut v = json!({ "type": "image", "mimeType": "image/png", "data": "***not base64***" });
        stash_images(&mut v);
        assert_eq!(v, json!({ "type": "image", "mimeType": "image/png" }));
    }

    #[test]
    fn values_without_images_are_untouched() {
        let original = json!({ "a": [1, "x", { "type": "text", "data": "abc" }], "type": "image", "uri": "u" });
        let mut v = original.clone();
        stash_images(&mut v);
        assert_eq!(v, original);
    }

    #[test]
    fn image_ids_are_64_lowercase_hex() {
        assert!(is_image_id(&"a0".repeat(32)));
        assert!(!is_image_id(&"A0".repeat(32)));
        assert!(!is_image_id(&"a0".repeat(31)));
        assert!(!is_image_id(&format!("{}..", "a".repeat(62))));
        assert!(path_of("../x").is_none());
    }

    #[test]
    fn file_references_resolve_to_windows_paths() {
        let p = |path: &str, cwd: Option<&str>, wsl: Option<&str>| resolve_file(path, cwd, wsl).map(|p| p.to_string_lossy().into_owned());
        assert_eq!(p("/mnt/c/x.png", None, Some("Ubuntu")).unwrap(), r"C:\x.png");
        assert_eq!(p("/home/me/a/B.PNG", None, Some("Ubuntu")).unwrap(), r"\\wsl.localhost\Ubuntu\home\me\a\B.PNG");
        assert!(p("/home/me/a.png", None, Some("")).is_err());
        assert_eq!(p("/mnt/d/a/b.jpg", None, Some("")).unwrap(), r"D:\a\b.jpg");
        assert_eq!(p("shots/a.png", Some(r"C:\proj"), None).unwrap(), r"C:\proj\shots\a.png");
        assert_eq!(p("a.png", Some("/home/me"), Some("Debian")).unwrap(), r"\\wsl.localhost\Debian\home\me\a.png");
        assert!(p("a.png", None, None).is_err());
        assert_eq!(p(r"C:\a\b.gif", None, None).unwrap(), r"C:\a\b.gif");
        assert_eq!(p("file:///C:/my%20dir/x.webp", None, None).unwrap(), "C:/my dir/x.webp");
        assert_eq!(p("file:///mnt/c/x.png", None, Some("Ubuntu")).unwrap(), r"C:\x.png");
        assert_eq!(p("notes.txt", Some(r"C:\proj"), None), Err("not an image".into()));
    }

    #[cfg(unix)]
    #[test]
    fn native_file_references_keep_posix_separators() {
        assert_eq!(resolve_file("shots/a.png", Some("/home/me"), None).unwrap(), Path::new("/home/me/shots/a.png"));
        assert_eq!(resolve_file("shots/a.png", Some("/home/me/"), None).unwrap(), Path::new("/home/me/shots/a.png"));
        assert_eq!(resolve_file("file:///home/me/my%20shots/a.png", None, None).unwrap(), Path::new("/home/me/my shots/a.png"));
    }

    #[test]
    fn local_image_files_can_be_read() {
        let dir = std::env::temp_dir().join(format!("flowcode-image-read-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let image = dir.join("image.png");
        std::fs::write(&image, [1u8, 2, 3]).unwrap();
        assert_eq!(read_file(&image).unwrap(), [1u8, 2, 3]);
        assert_eq!(read_file(&dir), Err("not a file".into()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn image_files_refuse_network_and_device_paths_before_reading() {
        for path in [
            r"\\attacker.invalid\share\image.png",
            "//attacker.invalid/share/image.png",
            r"\\?\UNC\attacker.invalid\share\image.png",
            r"\\.\pipe\image.png",
            r"\\?\GLOBALROOT\Device\image.png",
        ] {
            assert_eq!(read_file(Path::new(path)), Err("not a local file".into()), "{path:?}");
        }
        // The allowlist is lexical: these checks never access WSL itself.
        assert!(crate::fs::is_local_path(Path::new(r"\\wsl.localhost\Ubuntu\image.png"), false));
        assert!(crate::fs::is_local_path(Path::new(r"\\wsl$\Ubuntu\image.png"), false));
    }

    #[cfg(windows)]
    #[test]
    fn image_files_refuse_symlinks_to_network_shares() {
        let dir = std::env::temp_dir().join(format!("flowcode-image-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let link = dir.join("image.png");
        // Creating a symlink requires Developer Mode or extra privileges on
        // Windows. The direct UNC test always runs, regardless of that grant.
        if std::os::windows::fs::symlink_file(r"\\attacker.invalid\share\image.png", &link).is_ok() {
            assert_eq!(read_file(&link), Err("not a local file".into()));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn image_files_can_follow_local_symlinks_but_refuse_cycles() {
        let dir = std::env::temp_dir().join(format!("flowcode-image-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let image = dir.join("image.png");
        let link = dir.join("link.png");
        let cycle = dir.join("cycle.png");
        std::fs::write(&image, [4u8, 5, 6]).unwrap();
        std::os::unix::fs::symlink("image.png", &link).unwrap();
        std::os::unix::fs::symlink("cycle.png", &cycle).unwrap();
        assert_eq!(read_file(&link).unwrap(), [4u8, 5, 6]);
        assert_eq!(read_file(&cycle), Err("not a local file".into()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn mime_follows_the_extension() {
        assert_eq!(mime_of(Path::new("a.SVG")), "image/svg+xml");
        assert_eq!(mime_of(Path::new("a.jpeg")), "image/jpeg");
        assert_eq!(mime_of(Path::new("a.ico")), "image/x-icon");
    }
}
