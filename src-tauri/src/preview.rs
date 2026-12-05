//! Backend of the in-app browser panel: the `flowcode-preview` URI scheme, and
//! the few commands the panel needs that a webview can't do for itself.
//!
//! Why a host page exists: the app CSP's `frame-src` deliberately allows only
//! the plugin and preview schemes, so an agent-view plugin iframe can't
//! navigate itself to an outside site to exfiltrate data. Rather than widening
//! the app CSP to `http: https:`, the panel frames a host page served here
//! (preview scheme). Web pages themselves live in native views now, so both
//! host pages may frame preview-scheme URLs only; artifacts use a host whose
//! CSP permits only preview-file URLs, including when a script navigates its
//! own iframe.
//! The host only obeys `postMessage`s whose
//! `event.source === window.parent`, so a sibling plugin frame can't use it as
//! a proxy, and it ignores its query string, so a URL can't be smuggled in
//! through navigation either.
//!
//! Files of a previewed folder are served too, from a root the frontend
//! registered first. A response CSP confines artifact resources to that root;
//! the iframe sandbox also keeps them away from the app's origin.

use std::collections::HashMap;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use tauri::http::{Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};

use crate::util::lock;
use crate::view_plugins::{content_type, percent_decode, sanitize_path};

const HOST_HTML: &str = include_str!("preview_host/index.html");
const HOST_JS: &str = include_str!("preview_host/host.js");

/// Sent with the host page only. Scripts come from the page's own files (no
/// inline), and it may frame preview files and nothing else.
const HOST_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; \
frame-src http://flowcode-preview.localhost/ flowcode-preview:; base-uri 'none'; form-action 'none'; object-src 'none'";
/// The parent policy also blocks an artifact's own navigations, which its connect-src cannot cover.
const ARTIFACT_HOST_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; \
frame-src http://flowcode-preview.localhost/f/ flowcode-preview://localhost/f/; \
base-uri 'none'; form-action 'none'; object-src 'none'";

const FRAME_CHECK_USER_AGENT: &str = "Mozilla/5.0 (compatible; Flowcode browser panel)";
const FRAME_CHECK_TIMEOUT: Duration = Duration::from_secs(3);
const FRAME_CHECK_REDIRECTS: u32 = 5;
const PDF_TIMEOUT: Duration = Duration::from_secs(30);
const PDF_MAX_BYTES: u64 = 100 * 1024 * 1024;
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);

/// Folders the frontend asked to serve, by the random token that appears in
/// their URLs. The token is what keeps one page from reading another folder
/// by guessing a path.
#[derive(Default)]
pub struct PreviewRoots(Mutex<HashMap<String, PathBuf>>);

fn random_token() -> Result<String, String> {
    let mut buf = [0u8; 16];
    getrandom::fill(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// A preview root exposes every file under it to the page's scripts, so the
/// home folder, a drive root and any folder that contains the home folder
/// (`C:\Users`) are refused: an artifact saved there would read AppData and co.
fn root_too_broad(root: &std::path::Path, home: Option<&std::path::Path>) -> bool {
    root.parent().is_none() || home.is_some_and(|h| h.starts_with(root))
}

/// Registers `dir` for serving and returns its token. The same folder always
/// gets the same token, so reopening a preview keeps its URLs stable. Off the
/// main thread: canonicalize on a `\\wsl$` path can hang.
#[tauri::command]
pub async fn preview_register_root(app: AppHandle, dir: String) -> Result<String, String> {
    crate::blocking(move || {
        let root = PathBuf::from(&dir);
        if !crate::fs::is_local_path(&root, false) || !crate::fs::links_stay_local(&root) { return Err("network paths cannot be previewed".into()); }
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        if !root.is_dir() {
            return Err(format!("{dir}: not a directory"));
        }
        if root_too_broad(&root, crate::fs::user_home().and_then(|h| h.canonicalize().ok()).as_deref()) {
            return Err("this folder is too broad to preview".into());
        }
        let state = app.state::<PreviewRoots>();
        let mut roots = lock(&state.0);
        if let Some((token, _)) = roots.iter().find(|(_, path)| **path == root) {
            return Ok(token.clone());
        }
        let token = random_token()?;
        roots.insert(token.clone(), root);
        Ok(token)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameCheck {
    /// The response is a PDF: the panel shows it in its viewer instead of a frame.
    pub pdf: bool,
}

fn local_frame_target(url: &str) -> bool {
    let Ok(url) = tauri::Url::parse(url) else { return false };
    if !matches!(url.scheme(), "http" | "https") { return false; }
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "localhost" || host.ends_with(".localhost") || host.trim_matches(['[', ']']).parse::<IpAddr>()
        .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

fn is_pdf_content_type(value: &str) -> bool {
    value.trim_start().get(..15).is_some_and(|head| head.eq_ignore_ascii_case("application/pdf"))
}

/// Whether an http(s) address serves a PDF, so the panel can open its viewer
/// instead of the native view. Cheap: a HEAD request, or, where HEAD isn't
/// allowed, a GET of the first kilobyte. A network error is not a verdict:
/// the page is shown.
#[tauri::command]
pub async fn preview_frame_check(url: String) -> Result<FrameCheck, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("only http(s) URLs can be checked".to_string());
    }
    if local_frame_target(&url) { return Ok(FrameCheck { pdf: false }); }
    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new()
            .timeout(FRAME_CHECK_TIMEOUT)
            .redirects(FRAME_CHECK_REDIRECTS)
            .resolver(crate::link_preview::PublicOnly)
            .user_agent(FRAME_CHECK_USER_AGENT)
            .build();
        // HEAD answered with a type (even an error page): that is the verdict.
        if let Ok(response) | Err(ureq::Error::Status(_, response)) = agent.head(&url).call() {
            if let Some(kind) = response.header("Content-Type") { return FrameCheck { pdf: is_pdf_content_type(kind) }; }
        }
        // HEAD refused or silent: the first bytes tell.
        let response = match agent.get(&url).set("Range", "bytes=0-1023").call() {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(_) => return FrameCheck { pdf: false },
        };
        if response.header("Content-Type").is_some_and(is_pdf_content_type) { return FrameCheck { pdf: true }; }
        let mut head_bytes = Vec::new();
        let _ = response.into_reader().take(1024).read_to_end(&mut head_bytes);
        FrameCheck { pdf: head_bytes.starts_with(b"%PDF-") }
    })
    .await
    .map_err(|e| e.to_string())
}

fn looks_like_pdf(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(1024)].windows(5).any(|w| w == b"%PDF-")
}

fn has_pdf_extension(path: &str) -> bool {
    path.len() >= 4 && path.as_bytes()[path.len() - 4..].eq_ignore_ascii_case(b".pdf")
}

/// Resolver choice for one hop: `Ok(true)` = must use the public-only resolver.
/// Once a hop has been public, a later local target is refused outright (a
/// public host must not be able to bounce us to loopback).
fn hop_needs_public(went_public: &mut bool, local: bool) -> Result<bool, String> {
    if local {
        if *went_public { return Err("redirect from a public host to a local address".into()); }
        return Ok(false);
    }
    *went_public = true;
    Ok(true)
}

fn fetch_pdf(url: &str) -> Result<Vec<u8>, String> {
    // Redirects are followed by hand so that every hop is classified again:
    // a loopback page may redirect to another loopback URL, but a redirect
    // to an internal address from a public host (or from loopback to a
    // non-loopback host) must go through the public-only resolver.
    let deadline = std::time::Instant::now() + PDF_TIMEOUT;
    let mut current = tauri::Url::parse(url).map_err(|e| e.to_string())?;
    let mut hops = 0;
    let mut went_public = false;
    let response = loop {
        let builder = ureq::AgentBuilder::new().redirects(0).user_agent(FRAME_CHECK_USER_AGENT);
        let agent = if hop_needs_public(&mut went_public, local_frame_target(current.as_str()))? { builder.resolver(crate::link_preview::PublicOnly) } else { builder }.build();
        let left = deadline.checked_duration_since(std::time::Instant::now()).filter(|d| !d.is_zero()).ok_or("timed out")?;
        let response = agent.get(current.as_str()).timeout(left).call().map_err(|e| e.to_string())?;
        if !(300..400).contains(&response.status()) { break response; }
        hops += 1;
        if hops > FRAME_CHECK_REDIRECTS { return Err("too many redirects".into()); }
        let location = response.header("Location").ok_or("redirect without a location")?;
        current = current.join(location).map_err(|e| e.to_string())?;
        if !matches!(current.scheme(), "http" | "https") { return Err("bad redirect".into()); }
    };
    let mut bytes = Vec::new();
    response.into_reader().take(PDF_MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > PDF_MAX_BYTES { return Err("PDF too large".into()); }
    Ok(bytes)
}

fn read_local_pdf(path: &str) -> Result<Vec<u8>, String> {
    if !has_pdf_extension(path) { return Err("not a PDF file".into()); }
    let local = std::path::Path::new(path);
    if !crate::fs::is_local_path(local, false) || !crate::fs::links_stay_local(local) {
        return Err("network paths cannot be previewed".into());
    }
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() { return Err("not a file".into()); }
    if meta.len() > PDF_MAX_BYTES { return Err("PDF too large".into()); }
    std::fs::read(path).map_err(|e| e.to_string())
}

/// The bytes of a PDF, from an http(s) URL or a local path, for the viewer.
/// Fetched here because the app CSP doesn't allow the webview to reach the web.
#[tauri::command]
pub async fn preview_pdf_bytes(source: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = if source.starts_with("http://") || source.starts_with("https://") { fetch_pdf(&source)? } else { read_local_pdf(&source)? };
        if !looks_like_pdf(&bytes) { return Err("not a PDF".to_string()); }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn read_local_image(path: &str) -> Result<Vec<u8>, String> {
    let path = std::path::Path::new(path);
    if crate::chat_images::mime_of(path) == "application/octet-stream" {
        return Err("not an image file".into());
    }
    crate::chat_images::read_file(path)
}

/// The bytes of a local image, with the same locality and size limits as chat images.
#[tauri::command]
pub async fn preview_image_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_local_image(&path).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether something listens on a local port. "localhost" can mean either
/// loopback family (Vite on recent Node binds only `::1`), so both are tried.
#[tauri::command]
pub async fn preview_probe_port(port: u16) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
        let v6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port);
        [v4, v6].iter().any(|addr| TcpStream::connect_timeout(addr, PROBE_TIMEOUT).is_ok())
    })
    .await
    .unwrap_or(false)
}

/// Last modification time of a file in ms since the epoch, for live reload.
/// Polled every 1.5 s, so off the main thread: a stat on a `\\wsl$` path can hang.
#[tauri::command]
pub async fn preview_file_mtime(path: String) -> Option<u64> {
    crate::blocking(move || {
        let local = std::path::Path::new(&path);
        if !crate::fs::is_local_path(local, false) || !crate::fs::links_stay_local(local) {
            return Ok(None);
        }
        let mtime = std::fs::metadata(local).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok());
        Ok(mtime.map(|d| d.as_millis() as u64))
    })
    .await
    .unwrap_or(None)
}

fn host_response(kind: &str, body: &'static str, csp: &'static str) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", kind)
        .header("Content-Security-Policy", csp)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .body(body.as_bytes().to_vec())
        .unwrap_or_default()
}

/// A previewed file. CORS is open because the artifact runs in a sandboxed
/// iframe with an opaque origin, which makes fetching its own sibling files
/// (ES modules included) a cross-origin request.
pub(crate) fn artifact_csp(sources: &str) -> String {
    format!("default-src 'none'; script-src 'unsafe-inline' {sources}; style-src 'unsafe-inline' {sources}; \
connect-src {sources}; img-src {sources} data: blob:; font-src {sources} data:; media-src {sources} blob:; \
worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'")
}

fn file_response(kind: &str, body: Vec<u8>, token: &str) -> Response<Vec<u8>> {
    let sources = format!("http://flowcode-preview.localhost/f/{token}/ flowcode-preview://localhost/f/{token}/");
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", kind)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .header("Accept-Ranges", "bytes")
        .header("Content-Security-Policy", artifact_csp(&sources))
        .header("Referrer-Policy", "no-referrer")
        .body(body)
        .unwrap_or_default()
}

/// The Windows default scrollbar is a chunky light-grey bar; a previewed page
/// gets the app's thin one instead. Translucent grey, so it reads on light and
/// dark pages alike (the app's own colours aren't reachable from the page).
const SCROLLBAR_STYLE: &str = "<style data-flowcode>::-webkit-scrollbar{width:10px;height:10px}\
::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}\
::-webkit-scrollbar-thumb{background-color:rgba(128,128,128,.4);border-radius:5px;border:2px solid transparent;background-clip:padding-box}\
::-webkit-scrollbar-thumb:hover{background-color:rgba(128,128,128,.7)}</style>";

/// Puts `SCROLLBAR_STYLE` right after the opening `<head>` (or `<html>`) tag.
/// Never before a doctype: that would drop the page into quirks mode. A page
/// with neither tag is left as it is.
fn inject_scrollbar_style(mut body: Vec<u8>) -> Vec<u8> {
    let after_open_tag = |body: &[u8], tag: &[u8]| -> Option<usize> {
        // The tag name must end there: `<head` is not `<header>`.
        let start = (0..body.len().saturating_sub(tag.len())).find(|&i| {
            body[i..i + tag.len()].eq_ignore_ascii_case(tag) && matches!(body[i + tag.len()], b'>' | b' ' | b'\t' | b'\r' | b'\n')
        })?;
        let end = body[start..].iter().position(|&b| b == b'>')?;
        Some(start + end + 1)
    };
    let Some(at) = after_open_tag(&body, b"<head").or_else(|| after_open_tag(&body, b"<html")) else {
        return body;
    };
    body.splice(at..at, SCROLLBAR_STYLE.bytes());
    body
}

fn status_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).header("Content-Type", "text/plain").body(Vec::new()).unwrap_or_default()
}

/// `/f/<token>/<rel path>` resolved to a file inside the registered root.
/// Canonicalized and re-checked against the root, so a symlink inside the
/// folder can't lead out of it.
fn resolve_preview_file(app: &AppHandle, decoded_path: &str) -> Option<(String, PathBuf)> {
    let rest = decoded_path.strip_prefix("f/")?;
    let (token, rel) = rest.split_once('/')?;
    let rel = sanitize_path(rel)?;
    if rel.split('/').any(|part| part.starts_with('.')) { return None; }
    let root = lock(&app.state::<PreviewRoots>().0).get(token)?.clone();
    let file = root.join(&rel);
    if !crate::fs::links_stay_local(&file) { return None; }
    let file = file.canonicalize().ok()?;
    (file.starts_with(&root) && file.is_file()).then_some((rel, file))
}

/// Largest file served whole; bigger ones are only served by Range request.
const PREVIEW_MAX_BYTES: u64 = 256 * 1024 * 1024;
/// Most bytes one Range response carries; a longer request gets a shorter 206
/// and the player asks for the rest.
const RANGE_CHUNK: u64 = 8 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
enum RangeRequest {
    /// No (usable) single range: serve the whole file.
    Whole,
    /// Inclusive byte offsets.
    Bytes(u64, u64),
    Unsatisfiable,
}

/// Parses a `Range` header against a file of `len` bytes. Only one `bytes`
/// range is honoured; anything else is answered with the whole file.
fn parse_range(header: Option<&str>, len: u64) -> RangeRequest {
    let Some(spec) = header.and_then(|h| h.trim().strip_prefix("bytes=")) else { return RangeRequest::Whole };
    if spec.contains(',') { return RangeRequest::Whole; }
    let Some((from, to)) = spec.trim().split_once('-') else { return RangeRequest::Whole };
    let (from, to) = (from.trim(), to.trim());
    if from.is_empty() {
        // Suffix: the last `n` bytes.
        let Ok(n) = to.parse::<u64>() else { return RangeRequest::Whole };
        if n == 0 || len == 0 { return RangeRequest::Unsatisfiable; }
        return RangeRequest::Bytes(len.saturating_sub(n), len - 1);
    }
    let Ok(start) = from.parse::<u64>() else { return RangeRequest::Whole };
    let end = if to.is_empty() { u64::MAX } else { match to.parse::<u64>() { Ok(e) => e, Err(_) => return RangeRequest::Whole } };
    if start >= len || end < start { return RangeRequest::Unsatisfiable; }
    RangeRequest::Bytes(start, end.min(len - 1).min(start.saturating_add(RANGE_CHUNK - 1)))
}

fn read_slice(file: &std::path::Path, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Seek, SeekFrom};
    let mut f = std::fs::File::open(file)?;
    f.seek(SeekFrom::Start(start))?;
    let mut body = Vec::new();
    f.take(end - start + 1).read_to_end(&mut body)?;
    Ok(body)
}

/// `Ok(None)` when the file is over the cap.
fn read_capped(file: &std::path::Path) -> std::io::Result<Option<Vec<u8>>> {
    if std::fs::metadata(file)?.len() > PREVIEW_MAX_BYTES { return Ok(None); }
    std::fs::read(file).map(Some)
}

/// Handler of the `flowcode-preview` URI scheme. The frontend builds URLs with
/// `convertFileSrc("host", "flowcode-preview")`, which is
/// `http://flowcode-preview.localhost/host` on Windows and
/// `flowcode-preview://localhost/host` elsewhere.
pub fn serve(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() != Method::GET {
        return status_response(StatusCode::METHOD_NOT_ALLOWED);
    }
    let Some(path) = percent_decode(request.uri().path().trim_start_matches('/')) else {
        return status_response(StatusCode::NOT_FOUND);
    };
    match path.as_str() {
        "host/index.html" => host_response("text/html; charset=utf-8", HOST_HTML, HOST_CSP),
        "host/artifact.html" => host_response("text/html; charset=utf-8", HOST_HTML, ARTIFACT_HOST_CSP),
        "host/host.js" => host_response("text/javascript; charset=utf-8", HOST_JS, HOST_CSP),
        _ => {
            let Some((rel, file)) = resolve_preview_file(app, &path) else { return status_response(StatusCode::NOT_FOUND) };
            let token = path.strip_prefix("f/").and_then(|p| p.split('/').next()).unwrap_or_default();
            let Ok(len) = std::fs::metadata(&file).map(|m| m.len()) else { return status_response(StatusCode::NOT_FOUND) };
            let range = request.headers().get("Range").and_then(|v| v.to_str().ok());
            match parse_range(range, len) {
                RangeRequest::Unsatisfiable => {
                    let mut response = status_response(StatusCode::RANGE_NOT_SATISFIABLE);
                    if let Ok(v) = format!("bytes */{len}").parse() { response.headers_mut().insert("Content-Range", v); }
                    response
                }
                RangeRequest::Bytes(start, end) => match read_slice(&file, start, end) {
                    Ok(body) => {
                        let mut response = file_response(content_type(&rel), body, token);
                        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
                        if let Ok(v) = format!("bytes {start}-{end}/{len}").parse() { response.headers_mut().insert("Content-Range", v); }
                        response
                    }
                    Err(_) => status_response(StatusCode::NOT_FOUND),
                },
                RangeRequest::Whole => match read_capped(&file) {
                    Ok(Some(body)) => {
                        let kind = content_type(&rel);
                        let body = if kind.starts_with("text/html") { inject_scrollbar_style(body) } else { body };
                        file_response(kind, body, token)
                    }
                    Ok(None) => status_response(StatusCode::PAYLOAD_TOO_LARGE),
                    Err(_) => status_response(StatusCode::NOT_FOUND),
                },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirect_hops_never_go_back_to_local_after_a_public_one() {
        let mut public = false;
        assert_eq!(hop_needs_public(&mut public, true), Ok(false));
        assert_eq!(hop_needs_public(&mut public, false), Ok(true));
        assert!(hop_needs_public(&mut public, true).is_err());
        assert_eq!(hop_needs_public(&mut public, false), Ok(true));
    }

    #[test]
    fn artifact_host_refuses_outside_navigation_and_web_host_frames_only_preview() {
        let artifact = host_response("text/html", HOST_HTML, ARTIFACT_HOST_CSP);
        let csp = artifact.headers()["Content-Security-Policy"].to_str().unwrap();
        let frames = csp.split(';').find(|part| part.trim_start().starts_with("frame-src ")).unwrap();
        assert_eq!(frames.trim(), "frame-src http://flowcode-preview.localhost/f/ flowcode-preview://localhost/f/");
        assert!(!HOST_CSP.contains("https:"));
        assert!(HOST_CSP.contains("frame-src http://flowcode-preview.localhost/ flowcode-preview:"));
        assert!(!csp.contains("allow-same-origin"));
    }

    #[test]
    fn only_loopback_and_localhost_targets_skip_the_network_frame_check() {
        for url in ["http://localhost:3000", "https://dev.localhost/", "http://localhost./", "http://127.0.0.2/", "http://[::1]/", "http://0.0.0.0/"] {
            assert!(local_frame_target(url), "{url}");
        }
        for url in ["https://example.com/", "http://169.254.169.254/", "http://192.168.1.1/", "http://localhost.attacker.test/", "http://localhost@attacker.test/", "file://localhost/a"] {
            assert!(!local_frame_target(url), "{url}");
        }
    }

    #[test]
    fn pdf_signature_is_found_in_the_first_kilobyte() {
        assert!(looks_like_pdf(b"%PDF-1.7\n..."));
        assert!(looks_like_pdf(b"junk\n%PDF-1.4"));
        assert!(!looks_like_pdf(b"<html></html>"));
        assert!(!looks_like_pdf(b""));
        let mut late = vec![b' '; 1100];
        late.extend_from_slice(b"%PDF-");
        assert!(!looks_like_pdf(&late));
    }

    #[test]
    fn pdf_extension_is_case_insensitive() {
        assert!(has_pdf_extension(r"C:\a\b.PDF"));
        assert!(has_pdf_extension("/a/b.pdf"));
        assert!(!has_pdf_extension("/a/b.pdf.txt"));
        assert!(!has_pdf_extension("pdf"));
    }

    #[test]
    fn image_preview_rejects_other_extensions_before_reading_files() {
        for path in ["missing.txt", "missing.png.exe", "missing", "https://example.com/image"] {
            assert_eq!(read_local_image(path).unwrap_err(), "not an image file");
        }
    }

    #[test]
    fn range_headers_are_parsed_against_the_file_length() {
        assert_eq!(parse_range(None, 100), RangeRequest::Whole);
        assert_eq!(parse_range(Some("bytes=0-9"), 100), RangeRequest::Bytes(0, 9));
        assert_eq!(parse_range(Some("bytes=10-"), 100), RangeRequest::Bytes(10, 99));
        assert_eq!(parse_range(Some("bytes=90-500"), 100), RangeRequest::Bytes(90, 99));
        assert_eq!(parse_range(Some("bytes=-20"), 100), RangeRequest::Bytes(80, 99));
        assert_eq!(parse_range(Some("bytes=-500"), 100), RangeRequest::Bytes(0, 99));
        assert_eq!(parse_range(Some("bytes=100-"), 100), RangeRequest::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=5-2"), 100), RangeRequest::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), RangeRequest::Whole);
        assert_eq!(parse_range(Some("items=0-1"), 100), RangeRequest::Whole);
        assert_eq!(parse_range(Some("bytes=a-b"), 100), RangeRequest::Whole);
        let big = 100 * RANGE_CHUNK;
        assert_eq!(parse_range(Some("bytes=0-"), big), RangeRequest::Bytes(0, RANGE_CHUNK - 1));
    }

    #[test]
    fn slices_are_read_by_seeking() {
        let dir = std::env::temp_dir().join(format!("fc-range-{}", random_token().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.bin");
        std::fs::write(&file, b"0123456789").unwrap();
        assert_eq!(read_slice(&file, 3, 5).unwrap(), b"345");
        assert_eq!(read_slice(&file, 8, 9).unwrap(), b"89");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn broad_preview_roots_are_refused() {
        use std::path::Path;
        let home = Path::new("/users/me");
        assert!(root_too_broad(Path::new("/"), Some(home)));
        assert!(root_too_broad(Path::new("/users"), Some(home)));
        assert!(root_too_broad(Path::new("/users/me"), Some(home)));
        assert!(!root_too_broad(Path::new("/users/me/project"), Some(home)));
        assert!(!root_too_broad(Path::new("/work/site"), Some(home)));
        assert!(!root_too_broad(Path::new("/work/site"), None));
    }

    #[test]
    fn pdf_content_types_are_recognised() {
        assert!(is_pdf_content_type("application/pdf"));
        assert!(is_pdf_content_type(" Application/PDF; charset=x"));
        assert!(!is_pdf_content_type("text/html"));
    }

    #[test]
    fn tokens_are_random_hex() {
        let a = random_token().unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, random_token().unwrap());
    }
}
