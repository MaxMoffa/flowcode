//! The desktop UI in a browser: the headless host's HTTP server (see `mcp`) also serves the web build as
//! static files, a WebSocket at `/ws` that speaks the remote protocol (`remote::web`), `POST /upload` for
//! chat attachments and `/t/...` for the preview tunnels (a dev server's port, a chat's files, a browser
//! page's files).
//!
//! Everything but the UI's own files and `/auth/*` needs an account's session (`authapi`; the space key counts as the
//! first administrator). The host is still meant for a tailnet or a LAN. What the guards below defend against is a
//! *browser* being used as the way in from elsewhere: a `Host` that isn't this machine's
//! (DNS rebinding) and a cross-site `Origin` on the socket and on anything that changes state.

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use flowcode_remote_proto::{PreviewTarget, UPLOAD_MAX_BYTES};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::header::{
    HeaderMap, HeaderValue, ALLOW, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE, HOST, LOCATION, ORIGIN,
    REFERER, UPGRADE, X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tauri::{AppHandle, Manager};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::WebSocketStream;

use super::config;
use crate::remote::{WebBody, WS_MAX_MESSAGE};

pub(super) type Body = WebBody;

const DEFAULT_DIR: &str = "/usr/share/flowcode/web";
/// Web sockets open at once (each is a terminal/chat session of its own); more get 503.
const MAX_WEB_SOCKETS: usize = 16;
static WEB_SOCKETS: AtomicUsize = AtomicUsize::new(0);

/// Holds one of the `MAX_WEB_SOCKETS` places until dropped.
struct SocketSlot;

impl SocketSlot {
    fn take() -> Option<SocketSlot> {
        WEB_SOCKETS.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < MAX_WEB_SOCKETS).then_some(n + 1)).ok().map(|_| SocketSlot)
    }
}

impl Drop for SocketSlot {
    fn drop(&mut self) {
        WEB_SOCKETS.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Without `allow-same-origin`: a script in a tunnelled file is an opaque origin, so it cannot open `/ws`.
const FILES_CSP: &str = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

/// The whole body of an upload has to arrive within this.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// What the web UI needs from the environment, read once at start.
pub(super) struct Web {
    pub(super) enabled: bool,
    pub(super) dir: PathBuf,
    /// Extra host names allowed in `Host` (`FLOWCODE_WEB_HOSTS`, comma separated; lower case).
    pub(super) hosts: Vec<String>,
}

impl Web {
    /// `FLOWCODE_WEB=0` (or `headless.json` `"web": false`) turns it off; `FLOWCODE_WEB_DIR` is where the
    /// build is; `FLOWCODE_WEB_HOSTS` adds names a `Host` may carry (a reverse proxy's, a custom DNS name).
    pub(super) fn load(app: &AppHandle) -> Web {
        let enabled = match std::env::var("FLOWCODE_WEB").ok().map(|v| v.trim().to_ascii_lowercase()) {
            Some(v) if !v.is_empty() => !matches!(v.as_str(), "0" | "false" | "off" | "no"),
            _ => config::load(app).web.unwrap_or(true),
        };
        let dir = std::env::var("FLOWCODE_WEB_DIR").ok().filter(|d| !d.trim().is_empty()).unwrap_or_else(|| DEFAULT_DIR.to_string());
        let hosts = std::env::var("FLOWCODE_WEB_HOSTS").map(|v| parse_hosts(&v)).unwrap_or_default();
        Web { enabled, dir: PathBuf::from(dir), hosts }
    }
}

fn parse_hosts(list: &str) -> Vec<String> {
    list.split(',').map(|h| h.trim().trim_end_matches('.').to_ascii_lowercase()).filter(|h| !h.is_empty()).collect()
}

// ---- responses ---------------------------------------------------------------------------------------------

pub(super) fn body_of(bytes: impl Into<Bytes>) -> Body {
    Full::new(bytes.into()).map_err(|never| match never {}).boxed_unsync()
}

pub(super) fn text(status: StatusCode, message: &'static str) -> Response<Body> {
    let mut res = Response::new(body_of(Bytes::from_static(message.as_bytes())));
    *res.status_mut() = status;
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

pub(super) fn json(status: StatusCode, value: serde_json::Value) -> Response<Body> {
    let mut res = Response::new(body_of(value.to_string()));
    *res.status_mut() = status;
    res.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

// ---- the guards --------------------------------------------------------------------------------------------

/// The name in a `Host` header or an authority: lower case, no port, no brackets, no trailing dot.
fn host_name(authority: &str) -> String {
    let authority = authority.trim();
    let name = if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().unwrap_or(rest)
    } else if authority.matches(':').count() == 1 {
        authority.split(':').next().unwrap_or(authority)
    } else {
        // A bare IPv6 address, or no port.
        authority
    };
    name.trim_end_matches('.').to_ascii_lowercase()
}

/// Whether a `Host` names this machine the way a person or a tailnet would, and not a name an attacker
/// can point at it (DNS rebinding): an IP address, `localhost`, a single-label name (a LAN or Docker
/// host), a `*.ts.net` name, or one listed in `FLOWCODE_WEB_HOSTS`.
pub(super) fn host_allowed(host: Option<&str>, extra: &[String]) -> bool {
    let Some(host) = host else { return false };
    let name = host_name(host);
    if name.is_empty() {
        return false;
    }
    name.parse::<IpAddr>().is_ok()
        || name == "localhost"
        || !name.contains('.')
        || name.ends_with(".ts.net")
        || extra.iter().any(|h| *h == name || *h == host.trim().to_ascii_lowercase())
}

/// Whether the `Origin` of a request, when there is one, is the page's own server: the same host and port
/// as `Host`. A page of another site (or `null`) cannot open the socket or post an upload.
pub(super) fn origin_allowed(origin: Option<&str>, host: &str) -> bool {
    let Some(origin) = origin else { return true };
    let authority = origin.trim().strip_prefix("http://").or_else(|| origin.trim().strip_prefix("https://"));
    let Some(authority) = authority else { return false };
    let authority = authority.trim_end_matches('/');
    !authority.is_empty() && !authority.contains('/') && authority.eq_ignore_ascii_case(host.trim())
}

/// The Host and Origin defences of a request: `None` when the Host is refused, otherwise whether the request is
/// same-origin (what `/ws`, `/upload` and unsafe methods on tunnels require). A request with the space key
/// (`bearer`) passes both: a page that cannot read the key cannot forge it, and Flow's proxy may reach this
/// host by any name and sends no usable Origin. Without the key (cookie, or no auth) nothing changes.
pub(super) fn guards(bearer: bool, host: Option<&str>, origin: Option<&str>, extra: &[String]) -> Option<bool> {
    if bearer {
        return Some(true);
    }
    if !host_allowed(host, extra) {
        return None;
    }
    Some(origin_allowed(origin, host.unwrap_or_default()))
}

fn header<'a>(headers: &'a HeaderMap, name: hyper::header::HeaderName) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

// ---- tunnel paths ------------------------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
pub(super) struct TunnelRoute {
    pub(super) target: PreviewTarget,
    /// `/t/port/3000`: what the page's own relative URLs resolve under.
    pub(super) prefix: String,
    /// The path inside the target, starting with `/`; `None` when the URL ended right after the id
    /// (it gets a redirect to the same with a `/`, or the page's relative URLs would miss the prefix).
    pub(super) rest: Option<String>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// `/t/port/<port>/<rest>`, `/t/chat/<chatId>/<rest>` or `/t/page/<pageId>/<rest>` (`path` without its query).
pub(super) fn parse_tunnel_path(path: &str) -> Option<TunnelRoute> {
    let after = path.strip_prefix("/t/")?;
    let (kind, after) = after.split_once('/')?;
    let (id, rest) = match after.find('/') {
        Some(at) => (&after[..at], Some(after[at..].to_string())),
        None => (after, None),
    };
    let target = match kind {
        "port" => PreviewTarget::Port(id.parse::<u16>().ok().filter(|p| *p != 0)?),
        "chat" if valid_id(id) => PreviewTarget::ChatFiles(id.to_string()),
        "page" if valid_id(id) => PreviewTarget::BrowserPage(id.to_string()),
        _ => return None,
    };
    Some(TunnelRoute { target, prefix: format!("/t/{kind}/{id}"), rest })
}

/// The tunnel a page was loaded through, from its `Referer`: a dev server's page asks for root-absolute
/// URLs (`/src/main.js`) that mean "in the same tunnel". Only a referer on this very server counts.
pub(super) fn referer_tunnel(referer: Option<&str>, host: &str) -> Option<TunnelRoute> {
    let referer = referer?.trim();
    let rest = referer.strip_prefix("http://").or_else(|| referer.strip_prefix("https://"))?;
    let (authority, path) = rest.split_once('/').map_or((rest, ""), |(a, p)| (a, p));
    if !authority.eq_ignore_ascii_case(host.trim()) {
        return None;
    }
    let path = format!("/{}", path.split(['?', '#']).next().unwrap_or_default());
    parse_tunnel_path(&path).filter(|route| route.rest.is_some())
}

/// Root-relative paths served through a tunnel (`/assets/index.js` -> `/t/chat/c1`), so what such a file
/// imports in turn (Referer `/assets/index.js`) finds its tunnel even where no cookie is sent (a sandboxed
/// page). Bounded, and entries expire.
struct Chain(HashMap<String, (String, Instant)>);

const CHAIN_MAX: usize = 1024;
const CHAIN_TTL: Duration = Duration::from_secs(30 * 60);

static CHAIN: LazyLock<Mutex<Chain>> = LazyLock::new(|| Mutex::new(Chain(HashMap::new())));

impl Chain {
    fn get(&self, path: &str, now: Instant) -> Option<String> {
        let (prefix, at) = self.0.get(path)?;
        (now.duration_since(*at) < CHAIN_TTL).then(|| prefix.clone())
    }

    fn insert(&mut self, path: &str, prefix: &str, now: Instant) {
        if self.0.len() >= CHAIN_MAX && !self.0.contains_key(path) {
            self.0.retain(|_, (_, at)| now.duration_since(*at) < CHAIN_TTL);
            if self.0.len() >= CHAIN_MAX {
                // Still full: drop the oldest.
                if let Some(oldest) = self.0.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) {
                    self.0.remove(&oldest);
                }
            }
        }
        self.0.insert(path.to_string(), (prefix.to_string(), now));
    }
}

/// The path (no query) of a `Referer` on this very server.
fn referer_path(referer: Option<&str>, host: &str) -> Option<String> {
    let rest = referer?.trim().strip_prefix("http://").or_else(|| referer?.trim().strip_prefix("https://"))?;
    let (authority, path) = rest.split_once('/').map_or((rest, ""), |(a, p)| (a, p));
    authority.eq_ignore_ascii_case(host.trim()).then(|| format!("/{}", path.split(['?', '#']).next().unwrap_or_default()))
}

fn route_of_prefix(prefix: &str) -> Option<TunnelRoute> {
    parse_tunnel_path(&format!("{prefix}/")).filter(|route| route.rest.is_some())
}

/// Cookie naming the tunnel (`/t/port/5173`) of the last HTML page loaded through one.
const TUNNEL_COOKIE: &str = "fc_tunnel";

/// The tunnel named by the `TUNNEL_COOKIE` cookie, if any.
pub(super) fn cookie_tunnel(headers: &hyper::HeaderMap) -> Option<TunnelRoute> {
    let value = headers.get_all(hyper::header::COOKIE).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(';')).find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == TUNNEL_COOKIE).then(|| value.trim().to_string())
    })?;
    parse_tunnel_path(&format!("{value}/")).filter(|route| route.rest.is_some())
}

/// Passes a request through a tunnel. The files of a chat or a browser page are sandboxed (see `FILES_CSP`):
/// they are served on the UI's own origin and may hold a hostile script. A dev server's port (`/t/port`)
/// is NOT: its root-relative module URLs need the page to keep its origin (the `fc_tunnel` cookie), so a
/// malicious page of a dev server the user opens keeps same-origin access to `/ws`. That is the accepted
/// residual risk of previewing a dev server through this origin; the host is meant for a trusted network.
async fn tunnelled(app: &AppHandle, target: PreviewTarget, req: Request<Incoming>, path_and_query: &str, user: Option<&str>) -> Response<Body> {
    let files = !matches!(target, PreviewTarget::Port(_));
    // The sandboxed page asks with `Origin: null`, and module scripts / fetches are CORS requests:
    // without this a built app (`<script type="module" crossorigin>`) would not load.
    let opaque = files && header(req.headers(), ORIGIN) == Some("null");
    let mut res = crate::remote::tunnel(app, target, req, path_and_query, user).await;
    if files {
        res.headers_mut().insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(FILES_CSP));
    }
    if opaque {
        res.headers_mut().insert(hyper::header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("null"));
    }
    res
}

// ---- routing -----------------------------------------------------------------------------------------------

/// Answers a request that isn't `/mcp`. Everything here is the web UI: 404 when it is turned off.
///
/// `bearer`: the request carried the space key (Flow's frame proxy, which drops the page's Origin and cookies).
/// The key itself is the proof the caller is Flow, so the Host and Origin defences, which only stand in for
/// "who is this browser", do not apply (see `guards`).
pub(super) async fn handle(web: &Web, app: &AppHandle, req: Request<Incoming>, bearer: bool, peer: IpAddr, space_trusted: bool) -> Response<Body> {
    if !web.enabled {
        return text(StatusCode::NOT_FOUND, "not found");
    }
    let host = header(req.headers(), HOST).map(str::to_string);
    let Some(same_origin) = guards(bearer, host.as_deref(), header(req.headers(), ORIGIN), &web.hosts) else {
        return text(StatusCode::FORBIDDEN, "host not allowed (set FLOWCODE_WEB_HOSTS to allow this name)");
    };
    let host = host.unwrap_or_default();
    let path = req.uri().path().to_string();
    // Accounts: who this is. The space key (bearer, or the cookie it started) stands for the first administrator.
    let enforced = super::users_mode();
    let principal = if enforced { super::authapi::principal(req.headers(), bearer || space_trusted) } else { None };
    let who: Option<(String, Option<String>)> = principal.as_ref().map(|p| (p.user.name.clone(), p.session.clone()));
    let user = who.as_ref().map(|w| w.0.clone());
    let signed_out = enforced && principal.is_none();
    if path == "/auth" || path.starts_with("/auth/") {
        return super::authapi::handle(app, req, peer, same_origin, bearer || space_trusted).await;
    }
    match path.as_str() {
        "/ws" => {
            if !same_origin {
                return text(StatusCode::FORBIDDEN, "cross-site request refused");
            }
            if signed_out {
                return text(StatusCode::UNAUTHORIZED, "login required");
            }
            return websocket(app, req, who);
        }
        "/upload" => {
            if !same_origin {
                return text(StatusCode::FORBIDDEN, "cross-site request refused");
            }
            if signed_out {
                return text(StatusCode::UNAUTHORIZED, "login required");
            }
            return upload(app, req, user.as_deref()).await;
        }
        _ => {}
    }
    let safe_method = matches!(*req.method(), Method::GET | Method::HEAD);
    let query = req.uri().query().map(str::to_string);
    let with_query = |rest: &str| match &query {
        Some(q) => format!("{rest}?{q}"),
        None => rest.to_string(),
    };
    if path.starts_with("/t/") {
        if signed_out {
            return text(StatusCode::UNAUTHORIZED, "login required");
        }
        let Some(route) = parse_tunnel_path(&path) else { return text(StatusCode::NOT_FOUND, "not found") };
        if !safe_method && !same_origin {
            return text(StatusCode::FORBIDDEN, "cross-site request refused");
        }
        let Some(rest) = &route.rest else {
            let mut res = text(StatusCode::PERMANENT_REDIRECT, "");
            if let Ok(to) = HeaderValue::from_str(&with_query(&format!("{}/", route.prefix))) {
                res.headers_mut().insert(LOCATION, to);
            }
            return res;
        };
        let mut res = tunnelled(app, route.target, req, &with_query(rest), user.as_deref()).await;
        // A page remembers its tunnel: modules it imports name root-absolute URLs whose `Referer` is
        // another module (`/src/main.ts`), not the page under `/t/`.
        let html = res.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("text/html"));
        if html {
            if let Ok(cookie) = HeaderValue::from_str(&format!("{TUNNEL_COOKIE}={}; Path=/; SameSite=Strict; HttpOnly", route.prefix)) {
                res.headers_mut().append(hyper::header::SET_COOKIE, cookie);
            }
        }
        return res;
    }
    // A root-absolute URL of a tunnelled page goes where the page came from; one imported by a module
    // that was itself fetched that way (Referer `/assets/index.js`) goes where that module went.
    let referer = header(req.headers(), REFERER);
    let chained = || referer_path(referer, &host).and_then(|p| CHAIN.lock().ok()?.get(&p, Instant::now())).and_then(|prefix| route_of_prefix(&prefix));
    if let Some(route) = referer_tunnel(referer, &host).or_else(chained) {
        if signed_out {
            return text(StatusCode::UNAUTHORIZED, "login required");
        }
        if !safe_method && !same_origin {
            return text(StatusCode::FORBIDDEN, "cross-site request refused");
        }
        if let Ok(mut chain) = CHAIN.lock() {
            chain.insert(&path, &route.prefix, Instant::now());
        }
        return tunnelled(app, route.target, req, &with_query(&path), user.as_deref()).await;
    }
    // Neither the UI's own file nor a page route of it: the last tunnelled page's (see `TUNNEL_COOKIE`).
    if path != "/" && resolve_static(&web.dir, &path).is_none() {
        if let Some(route) = cookie_tunnel(req.headers()) {
            if signed_out {
                return text(StatusCode::UNAUTHORIZED, "login required");
            }
            if !safe_method && !same_origin {
                return text(StatusCode::FORBIDDEN, "cross-site request refused");
            }
            return tunnelled(app, route.target, req, &with_query(&path), user.as_deref()).await;
        }
    }
    serve_static(web, req).await
}

// ---- the socket --------------------------------------------------------------------------------------------

fn websocket(app: &AppHandle, mut req: Request<Incoming>, who: Option<(String, Option<String>)>) -> Response<Body> {
    if req.method() != Method::GET {
        let mut res = text(StatusCode::METHOD_NOT_ALLOWED, "GET only");
        res.headers_mut().insert(ALLOW, HeaderValue::from_static("GET"));
        return res;
    }
    let headers = req.headers();
    let upgrade = header(headers, UPGRADE).is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let connection = headers.get_all(CONNECTION).iter().filter_map(|v| v.to_str().ok()).any(|v| v.split(',').any(|t| t.trim().eq_ignore_ascii_case("upgrade")));
    let version = header(headers, hyper::header::SEC_WEBSOCKET_VERSION) == Some("13");
    let Some(key) = header(headers, hyper::header::SEC_WEBSOCKET_KEY).filter(|k| !k.is_empty()) else {
        return text(StatusCode::BAD_REQUEST, "not a WebSocket request");
    };
    if !(upgrade && connection && version) {
        return text(StatusCode::BAD_REQUEST, "not a WebSocket request");
    }
    let Some(slot) = SocketSlot::take() else { return text(StatusCode::SERVICE_UNAVAILABLE, "too many open sockets") };
    let accept = derive_accept_key(key.as_bytes());
    let upgraded = hyper::upgrade::on(&mut req);
    let app = app.clone();
    tokio::spawn(async move {
        let _slot = slot;
        let Ok(upgraded) = upgraded.await else { return };
        let config = WebSocketConfig::default().max_message_size(Some(WS_MAX_MESSAGE)).max_frame_size(Some(WS_MAX_MESSAGE));
        let ws = WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config)).await;
        crate::remote::serve_web_socket(&app, ws, who).await;
    });
    let mut res = Response::new(body_of(Bytes::new()));
    *res.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let headers = res.headers_mut();
    headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
    headers.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
    if let Ok(accept) = HeaderValue::from_str(&accept) {
        headers.insert(hyper::header::SEC_WEBSOCKET_ACCEPT, accept);
    }
    res
}

// ---- uploads -----------------------------------------------------------------------------------------------

/// `application/x-www-form-urlencoded` pairs of a query string.
pub(super) fn parse_query(query: &str) -> HashMap<String, String> {
    query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|pair| {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            (percent_decode(k, true), percent_decode(v, true))
        })
        .collect()
}

/// Percent-decoding that never fails: bad escapes stay as they are, invalid UTF-8 becomes U+FFFD.
pub(super) fn percent_decode(text: &str, plus_is_space: bool) -> String {
    let bytes = text.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() && hex(bytes[i + 1]).is_some() && hex(bytes[i + 2]).is_some() => {
                out.push(hex(bytes[i + 1]).unwrap_or(0) * 16 + hex(bytes[i + 2]).unwrap_or(0));
                i += 3;
                continue;
            }
            b'+' if plus_is_space => out.push(b' '),
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `POST /upload?chat=<chatId>&name=<file name>&mime=<type>` with the raw bytes as the body: the HTTP form of
/// the `chatupload` stream. Answers `{"id": ...}`, or `{"error": ...}` with 400 (413 past the size limit).
async fn upload(app: &AppHandle, req: Request<Incoming>, user: Option<&str>) -> Response<Body> {
    if req.method() != Method::POST {
        let mut res = text(StatusCode::METHOD_NOT_ALLOWED, "POST only");
        res.headers_mut().insert(ALLOW, HeaderValue::from_static("POST"));
        return res;
    }
    let query = parse_query(req.uri().query().unwrap_or_default());
    let chat = query.get("chat").map(String::as_str).unwrap_or_default();
    let name = query.get("name").map(String::as_str).unwrap_or_default();
    if chat.is_empty() || name.is_empty() {
        return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "chat and name are required" }));
    }
    let too_large = || json(StatusCode::PAYLOAD_TOO_LARGE, serde_json::json!({ "error": "File exceeds 32 MiB" }));
    if header(req.headers(), CONTENT_LENGTH).and_then(|v| v.parse::<u64>().ok()).is_some_and(|n| n > UPLOAD_MAX_BYTES) {
        return too_large();
    }
    // Cheap checks first: a bad name or a missing chat must not queue for a slot or buffer a body.
    if name.len() > 255 {
        return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "Invalid file name" }));
    }
    if !app.state::<crate::chat::ChatState>().exists(chat) {
        return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "Chat not found" }));
    }
    if super::users_mode() && super::owner_of_chat(chat).as_deref() != user {
        return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "Chat not found" }));
    }
    // The memory a body takes is committed only once a slot is held, as for an upload over iroh.
    let Some(_slot) = crate::remote::upload_slot().await else {
        return json(StatusCode::SERVICE_UNAVAILABLE, serde_json::json!({ "error": "Upload failed" }));
    };
    let body = match tokio::time::timeout(UPLOAD_TIMEOUT, Limited::new(req.into_body(), UPLOAD_MAX_BYTES as usize).collect()).await {
        Ok(Ok(collected)) => collected.to_bytes(),
        Ok(Err(e)) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => return too_large(),
        Ok(Err(_)) => return json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": "Upload interrupted" })),
        Err(_) => return json(StatusCode::REQUEST_TIMEOUT, serde_json::json!({ "error": "Upload timed out" })),
    };
    match crate::remote::web_upload(app, chat, name, body).await {
        Ok(id) => json(StatusCode::OK, serde_json::json!({ "id": id })),
        Err(error) => json(StatusCode::BAD_REQUEST, serde_json::json!({ "error": error })),
    }
}

// ---- static files ------------------------------------------------------------------------------------------

fn content_type(file: &Path) -> &'static str {
    match file.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("webmanifest") => "application/manifest+json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("wasm") => "application/wasm",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// The file a request path names under `root`, and its path relative to it (`/` separated). `None` for a
/// path that climbs (`..`), names a hidden file or a drive, or whose file (symlinks followed) sits outside
/// `root`. A folder, or the empty path, means its `index.html`.
pub(super) fn resolve_static(root: &Path, request_path: &str) -> Option<(PathBuf, String)> {
    let raw = request_path.split(['?', '#']).next().unwrap_or_default();
    let decoded = percent_decode(raw, false);
    if decoded.contains(['\0', '\\']) || decoded.contains('\u{fffd}') {
        return None;
    }
    let mut parts = Vec::new();
    for part in decoded.split('/').filter(|p| !p.is_empty()) {
        if part.starts_with('.') || part.contains(':') {
            return None;
        }
        parts.push(part);
    }
    let rel = if parts.is_empty() { "index.html".to_string() } else { parts.join("/") };
    let root = root.canonicalize().ok()?;
    let mut file = root.join(&rel).canonicalize().ok()?;
    let mut rel = rel;
    if file.is_dir() {
        file = file.join("index.html").canonicalize().ok()?;
        rel = format!("{rel}/index.html");
    }
    (file.starts_with(&root) && file.is_file()).then_some((file, rel))
}

/// A last path segment with a dot is a file request (a missing one is a 404); without one it is a route
/// of the page, which gets `index.html`.
fn has_extension(request_path: &str) -> bool {
    request_path.rsplit('/').next().is_some_and(|last| last.contains('.'))
}

fn file_response(file: &Path, rel: &str, head: bool) -> Response<Body> {
    let Ok(bytes) = std::fs::read(file) else { return text(StatusCode::NOT_FOUND, "not found") };
    let len = bytes.len();
    let mut res = Response::new(body_of(if head { Vec::new() } else { bytes }));
    let headers = res.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(content_type(file)));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    // No other site may frame the UI (clickjacking).
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("frame-ancestors 'self'"));
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
    // Hashed build output never changes; the page that names it must always be fetched again.
    let cache = if rel.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(len));
    res
}

/// The answer for `request_path` from the build in `root` (blocking: reads the file).
pub(super) fn static_answer(root: &Path, request_path: &str, head: bool) -> Response<Body> {
    if !root.is_dir() {
        return text(StatusCode::SERVICE_UNAVAILABLE, "web UI not installed");
    }
    if let Some((file, rel)) = resolve_static(root, request_path) {
        return file_response(&file, &rel, head);
    }
    if has_extension(request_path) {
        return text(StatusCode::NOT_FOUND, "not found");
    }
    match resolve_static(root, "/index.html") {
        Some((file, rel)) => file_response(&file, &rel, head),
        None => text(StatusCode::SERVICE_UNAVAILABLE, "web UI not installed"),
    }
}

async fn serve_static(web: &Web, req: Request<Incoming>) -> Response<Body> {
    let head = match *req.method() {
        Method::GET => false,
        Method::HEAD => true,
        _ => {
            let mut res = text(StatusCode::METHOD_NOT_ALLOWED, "GET and HEAD only");
            res.headers_mut().insert(ALLOW, HeaderValue::from_static("GET, HEAD"));
            return res;
        }
    };
    let (root, path) = (web.dir.clone(), req.uri().path().to_string());
    tokio::task::spawn_blocking(move || static_answer(&root, &path, head))
        .await
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "internal error"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flowcode-web-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn site(name: &str) -> PathBuf {
        let root = scratch(name);
        std::fs::create_dir_all(root.join("assets")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("index.html"), "<html>app</html>").unwrap();
        std::fs::write(root.join("assets/app-1a2b.js"), "console.log(1)").unwrap();
        std::fs::write(root.join("docs/index.html"), "<html>docs</html>").unwrap();
        std::fs::write(root.join(".secret"), "no").unwrap();
        // Outside the root, next to it.
        std::fs::write(root.parent().unwrap().join(format!("outside-{}.txt", std::process::id())), "outside").unwrap();
        root
    }

    #[test]
    fn tunnel_cookie_names_the_last_page_tunnel() {
        let mut headers = hyper::HeaderMap::new();
        assert!(cookie_tunnel(&headers).is_none());
        headers.insert(hyper::header::COOKIE, HeaderValue::from_static("a=b; fc_tunnel=/t/port/5173"));
        assert_eq!(cookie_tunnel(&headers).unwrap().target, PreviewTarget::Port(5173));
        headers.insert(hyper::header::COOKIE, HeaderValue::from_static("fc_tunnel=/t/nope/1"));
        assert!(cookie_tunnel(&headers).is_none());
    }

    #[test]
    fn chain_remembers_expires_and_stays_bounded() {
        let t0 = Instant::now();
        let mut chain = Chain(HashMap::new());
        chain.insert("/assets/a.js", "/t/chat/c1", t0);
        assert_eq!(chain.get("/assets/a.js", t0).as_deref(), Some("/t/chat/c1"));
        assert_eq!(chain.get("/assets/b.js", t0), None);
        assert_eq!(chain.get("/assets/a.js", t0 + CHAIN_TTL), None);
        for i in 0..CHAIN_MAX + 50 {
            chain.insert(&format!("/f{i}"), "/t/page/p", t0 + Duration::from_millis(i as u64));
        }
        assert!(chain.0.len() <= CHAIN_MAX);
        assert!(chain.get("/f0", t0).is_none() && chain.get(&format!("/f{}", CHAIN_MAX + 49), t0).is_some());
        // Expired entries go first when full.
        chain.insert("/new", "/t/page/q", t0 + CHAIN_TTL + Duration::from_secs(5));
        assert!(chain.0.len() < CHAIN_MAX);
        assert_eq!(referer_path(Some("http://nas:1/assets/a.js?x=1"), "nas:1").as_deref(), Some("/assets/a.js"));
        assert_eq!(referer_path(Some("http://evil/assets/a.js"), "nas:1"), None);
        assert_eq!(route_of_prefix("/t/chat/c1").unwrap().target, PreviewTarget::ChatFiles("c1".into()));
    }

    #[test]
    fn the_space_bearer_passes_the_host_and_origin_guards_and_nothing_else_does() {
        let none: &[String] = &[];
        // Flow's proxy: any host name, Origin absent or "null": accepted with the key.
        assert_eq!(guards(true, Some("nas.example.com"), None, none), Some(true));
        assert_eq!(guards(true, Some("nas:3070"), Some("null"), none), Some(true));
        assert_eq!(guards(true, None, Some("http://evil.com"), none), Some(true));
        // Without it the defences are as they were.
        assert_eq!(guards(false, Some("nas:3070"), None, none), Some(true));
        assert_eq!(guards(false, Some("nas:3070"), Some("http://nas:3070"), none), Some(true));
        assert_eq!(guards(false, Some("nas:3070"), Some("null"), none), Some(false));
        assert_eq!(guards(false, Some("nas:3070"), Some("http://evil.com"), none), Some(false));
        assert_eq!(guards(false, Some("evil.example.com"), None, none), None);
        assert_eq!(guards(false, None, None, none), None);
    }

    #[test]
    fn host_guard_accepts_machine_names_only() {
        let none: &[String] = &[];
        for ok in ["localhost:7777", "127.0.0.1:7777", "[::1]:7777", "192.168.1.5", "100.64.0.1:7777", "nas:7777", "flowcode", "nas.tail1234.ts.net", "NAS.Tail.TS.NET:7777", "[fd7a:115c::1]:7777", "localhost."] {
            assert!(host_allowed(Some(ok), none), "{ok}");
        }
        for bad in ["evil.example.com", "evil.example.com:7777", "attacker.net", "127.0.0.1.nip.io", "a.b", ""] {
            assert!(!host_allowed(Some(bad), none), "{bad}");
        }
        assert!(!host_allowed(None, none));
        let extra = parse_hosts("Flowcode.Home.Arpa, proxy.example.com:8443 ,");
        assert!(host_allowed(Some("flowcode.home.arpa:7777"), &extra));
        assert!(host_allowed(Some("proxy.example.com:8443"), &extra));
        assert!(!host_allowed(Some("other.example.com"), &extra));
    }

    #[test]
    fn origin_guard_wants_the_same_host_and_port() {
        assert!(origin_allowed(None, "nas:7777"));
        assert!(origin_allowed(Some("http://nas:7777"), "nas:7777"));
        assert!(origin_allowed(Some("https://NAS:7777"), "nas:7777"));
        assert!(origin_allowed(Some("http://localhost"), "localhost"));
        assert!(!origin_allowed(Some("http://nas:7778"), "nas:7777"));
        assert!(!origin_allowed(Some("http://evil.com"), "nas:7777"));
        assert!(!origin_allowed(Some("http://nas:7777.evil.com"), "nas:7777"));
        assert!(!origin_allowed(Some("null"), "nas:7777"));
        assert!(!origin_allowed(Some("file://"), "nas:7777"));
        assert!(!origin_allowed(Some("http://nas:7777/x"), "nas:7777"));
    }

    #[test]
    fn tunnel_paths_name_their_target() {
        let route = parse_tunnel_path("/t/port/5173/src/main.ts").unwrap();
        assert_eq!(route.target, PreviewTarget::Port(5173));
        assert_eq!(route.prefix, "/t/port/5173");
        assert_eq!(route.rest.as_deref(), Some("/src/main.ts"));
        assert_eq!(parse_tunnel_path("/t/chat/abc-1/index.html").unwrap().target, PreviewTarget::ChatFiles("abc-1".into()));
        assert_eq!(parse_tunnel_path("/t/page/p_9/").unwrap().target, PreviewTarget::BrowserPage("p_9".into()));
        assert_eq!(parse_tunnel_path("/t/page/p_9/").unwrap().rest.as_deref(), Some("/"));
        // Ended after the id: a redirect to the slash form is due.
        assert_eq!(parse_tunnel_path("/t/port/3000").unwrap().rest, None);
        for bad in ["/t/port/0/", "/t/port/70000/", "/t/port/abc/", "/t/other/1/", "/t/chat//x", "/t/chat/a b/x", "/t/chat/a%2fb/x", "/t/", "/t", "/x/t/port/80/"] {
            assert_eq!(parse_tunnel_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn referer_routes_root_absolute_urls_into_their_tunnel() {
        let host = "nas:7777";
        let route = referer_tunnel(Some("http://nas:7777/t/port/5173/app/page?x=1#top"), host).unwrap();
        assert_eq!(route.target, PreviewTarget::Port(5173));
        assert!(referer_tunnel(Some("http://nas:7777/t/chat/c1/"), host).is_some());
        // Another site, the UI itself, a tunnel URL without the slash, nothing.
        assert!(referer_tunnel(Some("http://evil.com/t/port/5173/"), host).is_none());
        assert!(referer_tunnel(Some("http://nas:7777/"), host).is_none());
        assert!(referer_tunnel(Some("http://nas:7777"), host).is_none());
        assert!(referer_tunnel(Some("http://nas:7777/t/port/5173"), host).is_none());
        assert!(referer_tunnel(Some("not a url"), host).is_none());
        assert!(referer_tunnel(None, host).is_none());
    }

    #[test]
    fn queries_and_percent_escapes_decode() {
        let q = parse_query("chat=c%201&name=a%2Fb%C3%A8.png&mime=image%2Fpng&x=1+2&bad=%zz&e");
        assert_eq!(q["chat"], "c 1");
        assert_eq!(q["name"], "a/bè.png");
        assert_eq!(q["mime"], "image/png");
        assert_eq!(q["x"], "1 2");
        assert_eq!(q["bad"], "%zz");
        assert_eq!(q["e"], "");
        assert_eq!(percent_decode("a%2", false), "a%2");
        assert_eq!(percent_decode("a+b", false), "a+b");
    }

    #[test]
    fn static_paths_stay_inside_the_root() {
        let root = site("paths");
        let (file, rel) = resolve_static(&root, "/").unwrap();
        assert!(file.ends_with("index.html") && rel == "index.html");
        assert_eq!(resolve_static(&root, "/assets/app-1a2b.js").unwrap().1, "assets/app-1a2b.js");
        assert_eq!(resolve_static(&root, "/assets//app-1a2b.js?v=2").unwrap().1, "assets/app-1a2b.js");
        assert_eq!(resolve_static(&root, "/docs").unwrap().1, "docs/index.html");
        assert_eq!(resolve_static(&root, "/docs/").unwrap().1, "docs/index.html");
        let outside = format!("outside-{}.txt", std::process::id());
        for bad in [
            "/..".to_string(),
            format!("/../{outside}"),
            format!("/assets/../../{outside}"),
            format!("/%2e%2e/{outside}"),
            format!("/assets/%2E%2E/%2e%2e/{outside}"),
            format!("/..%2f{outside}"),
            format!("/assets\\..\\..\\{outside}"),
            "/.secret".to_string(),
            "/%00".to_string(),
            "/C:/Windows/win.ini".to_string(),
            "/missing.js".to_string(),
        ] {
            assert!(resolve_static(&root, &bad).is_none(), "{bad}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_cannot_lead_out_of_the_root() {
        let root = site("link");
        let outside = root.parent().unwrap().join(format!("outside-{}.txt", std::process::id()));
        std::os::unix::fs::symlink(&outside, root.join("assets/link.txt")).unwrap();
        assert!(resolve_static(&root, "/assets/link.txt").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn static_answers_cache_and_fall_back_like_a_single_page_app() {
        let root = site("answers");
        let asset = static_answer(&root, "/assets/app-1a2b.js", false);
        assert_eq!(asset.status(), StatusCode::OK);
        assert_eq!(asset.headers()[CACHE_CONTROL], "public, max-age=31536000, immutable");
        assert_eq!(asset.headers()[CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(asset.headers()[CONTENT_LENGTH], "14");
        let index = static_answer(&root, "/", false);
        assert_eq!(index.headers()[CACHE_CONTROL], "no-cache");
        assert_eq!(index.headers()[CONTENT_TYPE], "text/html; charset=utf-8");
        // A route of the page: the index; a missing file: 404.
        let route = static_answer(&root, "/some/route", false);
        assert_eq!(route.status(), StatusCode::OK);
        assert_eq!(route.headers()[CONTENT_LENGTH], "16");
        assert_eq!(static_answer(&root, "/assets/gone.js", false).status(), StatusCode::NOT_FOUND);
        let head = static_answer(&root, "/", true);
        assert_eq!(head.headers()[CONTENT_LENGTH], "16");
        assert_eq!(static_answer(&root.join("nope"), "/", false).status(), StatusCode::SERVICE_UNAVAILABLE);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn content_types_by_extension() {
        for (name, want) in [
            ("a.html", "text/html; charset=utf-8"),
            ("a.js", "text/javascript; charset=utf-8"),
            ("a.mjs", "text/javascript; charset=utf-8"),
            ("a.css", "text/css; charset=utf-8"),
            ("a.json", "application/json"),
            ("a.svg", "image/svg+xml"),
            ("a.png", "image/png"),
            ("a.JPG", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.webp", "image/webp"),
            ("a.ico", "image/x-icon"),
            ("a.woff2", "font/woff2"),
            ("a.woff", "font/woff"),
            ("a.ttf", "font/ttf"),
            ("a.wasm", "application/wasm"),
            ("a.map", "application/json"),
            ("a.txt", "text/plain; charset=utf-8"),
            ("a.bin", "application/octet-stream"),
            ("noext", "application/octet-stream"),
        ] {
            assert_eq!(content_type(Path::new(name)), want, "{name}");
        }
    }

    #[test]
    fn extension_decides_between_a_missing_file_and_a_route() {
        assert!(has_extension("/assets/x.js"));
        assert!(!has_extension("/settings/profile"));
        assert!(!has_extension("/"));
    }
}
