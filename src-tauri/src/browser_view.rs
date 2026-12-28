//! Native child webviews for the in-app browser panel (`kind: "url"` pages).
//!
//! Each page gets its own `Window::add_child` webview positioned over the
//! panel's viewport rectangle (Tauri multi-webview, cargo feature `unstable`).
//! The frontend half is src/browser/nativeView.ts.
//!
//! # Security: web content here has ZERO Tauri IPC access
//!
//! The pages loaded in these children are untrusted. Evidence for the setup:
//!
//! * A capability listing a window under `windows` is enabled on ALL webviews
//!   of that window, children included (tauri-utils-2.10.1 acl/capability.rs:
//!   "the capability will be enabled on all the webviews of that window").
//!   `RuntimeAuthority::resolve_access` accepts a command when either the
//!   webview label OR the window label matches (tauri-2.11.5
//!   src/ipc/authority.rs ~349-352, 458-460). So capabilities/default.json
//!   lists the labels under `webviews` (not `windows`): the main webview of a
//!   `WebviewWindow` has the same label as its window ("main", "win-<uuid>",
//!   see windows.rs window_open), while children are labelled `fcb-*` and so
//!   match no capability at all ("If a webview or its window is not matching
//!   any capability then it has no access to the IPC layer").
//! * Even a matching capability only applies to its `local` context: pages
//!   outside the app URL are `Origin::Remote`, and src/webview/mod.rs
//!   ~1823 rejects any invoke with `invoke.acl.is_none()` when `!is_local`,
//!   "so remote content can never reach custom commands unless an explicit
//!   `remote` capability has been configured". We have no `remote` capability.
//! * The origins that ARE local are the dev server (`devUrl`, `is_local_url`
//!   -> `get_app_url().make_relative`) and the custom schemes
//!   (`http://flowcode-preview.localhost` on Windows). `validate_url` refuses
//!   those, for explicit URLs and for in-page navigations/redirects
//!   (`on_navigation`), so a child can never reach a local origin. Only
//!   http(s) is accepted.
//! * `window.open` is denied (`on_new_window`) and forwarded to the frontend.
//!
//! # A window with a child is no longer a `WebviewWindow`
//!
//! Tauri counts a window as a `WebviewWindow` only while every webview in it
//! carries the window's own label (`Window::is_webview_window`). Once a
//! `fcb-*` child exists, commands taking a `tauri::WebviewWindow` argument
//! fail with "current webview is not a WebviewWindow", and
//! `get_webview_window` / `webview_windows` stop returning that window. So
//! commands take `tauri::Window` and liveness checks use `get_window` /
//! `windows` - never the `WebviewWindow` variants.
//!
//! # Profile
//!
//! Children use `data_directory(<app local data>/browser-profile)`, a separate
//! WebView2 user-data folder / WebKitGTK context, so test logins never mix
//! with the app's own storage. wry keeps one WebContext per data directory
//! (tauri-runtime-wry WebContextStore) and WebView2 creates one environment
//! per folder. macOS ignores `data_directory` (WKWebView data store): there the
//! children get their own store through `data_store_identifier` (macOS 14+).
//! Without it they would share `defaultDataStore` with the app itself, and
//! "clear data" would wipe the app's own storage, so `browser_view_clear_data`
//! refuses on macOS < 14.
//!
//! # DevTools
//!
//! Needs tauri's `devtools` feature in release builds, which turns devtools on
//! by default for every webview. The app windows therefore opt out explicitly
//! (`devtools(cfg!(debug_assertions))` in windows.rs and the config patch in
//! lib.rs); only these children set `devtools(true)`.
//!
//! # Threading
//!
//! `Window::add_child` blocks on the main thread, so every command here is
//! `async` (sync commands run on the main thread and would deadlock).

use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::Color;
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, State, Url, WebviewUrl, Window,
};

/// The app theme's surface colour (`browser_view_theme`): painted by a child
/// while a page loads, so a navigation or a new view never flashes white over
/// a dark theme. Pages get the white a browser gives them once they loaded
/// (a page without its own background must stay readable).
static THEME_BG: Mutex<Option<Color>> = Mutex::new(None);
const LOADED_BG: Color = Color(255, 255, 255, 255);

fn theme_bg() -> Option<Color> {
    *lock(&THEME_BG)
}

/// `#rrggbb` → opaque colour.
fn parse_hex_color(s: &str) -> Option<Color> {
    let h = s.strip_prefix('#')?;
    if h.len() != 6 || !h.is_ascii() {
        return None;
    }
    let c = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok();
    Some(Color(c(0)?, c(2)?, c(4)?, 255))
}

/// Sets the colour children paint while loading (see `THEME_BG`).
#[tauri::command]
pub async fn browser_view_theme(color: String) -> Result<(), String> {
    let c = parse_hex_color(&color).ok_or_else(|| format!("bad colour {color}"))?;
    *lock(&THEME_BG) = Some(c);
    Ok(())
}

/// WKWebsiteDataStore identifier of the browser children (macOS 14+).
#[cfg(target_os = "macos")]
pub(crate) const MAC_STORE_ID: [u8; 16] = *b"flowcode-browser";

/// Live children kept per window; the least recently shown is destroyed past this.
const MAX_LIVE: usize = 4;
/// Live children over all windows; the least recently shown goes first.
const MAX_LIVE_TOTAL: usize = 12;

const RESERVED_HOSTS: [&str; 5] = [
    "tauri.localhost",
    "ipc.localhost",
    "asset.localhost",
    "flowcode-plugin.localhost",
    "flowcode-preview.localhost",
];

/// Labels of children currently hidden (not polled for their URL).
static HIDDEN: std::sync::LazyLock<Mutex<std::collections::HashSet<String>>> = std::sync::LazyLock::new(Default::default);

/// The hidden children, for `mem_relief`.
#[cfg(windows)]
pub(crate) fn hidden_labels() -> Vec<String> {
    lock(&HIDDEN).iter().cloned().collect()
}

static TICK: AtomicU64 = AtomicU64::new(1);

/// Label -> generation of the URL poller that owns it (see `build_child`).
static POLLERS: std::sync::LazyLock<Mutex<HashMap<String, u64>>> = std::sync::LazyLock::new(Default::default);
static POLL_GEN: AtomicU64 = AtomicU64::new(1);

/// `build_child` progress, shared with the caller that may time out first.
const BUILD_RUNNING: u8 = 0;
const BUILD_DONE: u8 = 1;
const BUILD_CANCELLED: u8 = 2;

struct Entry {
    page_id: String,
    label: String,
    last_used: u64,
}

/// Window label -> its live browser children.
#[derive(Default)]
pub struct BrowserViews(Mutex<HashMap<String, Vec<Entry>>>);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// A webview label (alphanumeric, `-`, `_`) unique per (window, page id).
fn view_label(window: &str, page_id: &str) -> String {
    let clean: String = page_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
        .take(40)
        .collect();
    // FNV-1a of the raw id keeps ids that sanitise alike apart.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in page_id.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("fcb-{window}-{clean}-{h:016x}")
}

/// Only http(s) pages of the open web / the user's own servers. Refuses every
/// origin Tauri would treat as local (see the module doc).
pub(crate) fn validate_url(raw: &str) -> Result<Url, String> {
    let url: Url = raw.trim().parse().map_err(|e| format!("invalid url: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http(s) urls can be opened".into());
    }
    let host = url.host_str().ok_or("url has no host")?.to_ascii_lowercase();
    if RESERVED_HOSTS.contains(&host.as_str()) {
        return Err("reserved app host".into());
    }
    if tauri::is_dev() {
        // The dev server is the app's local origin: never let a child load it.
        let (dev_host, dev_port) = match DEV_ORIGIN.get() {
            Some(Some((h, p))) => (Some(h.as_str()), *p),
            _ => (None, 1420),
        };
        if is_dev_origin(&host, url.port_or_known_default(), dev_host, dev_port) {
            return Err("the app's own dev server cannot be opened".into());
        }
    }
    Ok(url)
}

/// `devUrl` of tauri.conf.json as (host, port), read once from the app config.
static DEV_ORIGIN: std::sync::OnceLock<Option<(String, u16)>> = std::sync::OnceLock::new();

fn init_dev_origin(app: &AppHandle) {
    DEV_ORIGIN.get_or_init(|| {
        let u = app.config().build.dev_url.as_ref()?;
        Some((u.host_str()?.to_ascii_lowercase(), u.port_or_known_default()?))
    });
}

/// Whether `host:port` is the dev server: any spelling of loopback / the
/// unspecified address on its port, or its configured host.
fn is_dev_origin(host: &str, port: Option<u16>, dev_host: Option<&str>, dev_port: u16) -> bool {
    if port != Some(dev_port) {
        return false;
    }
    let bare = host.trim_matches(|c| c == '[' || c == ']');
    let local = is_local_host(bare, true);
    local || dev_host.is_some_and(|d| d.trim_matches(|c| c == '[' || c == ']') == bare)
}

/// What `on_navigation` does with a URL.
#[derive(Debug, PartialEq, Eq)]
enum NavVerdict {
    /// Let it through and tell the address bar.
    AllowNote,
    /// Let it through silently.
    Allow,
    /// Refuse silently.
    Block,
    /// Refuse and show the "blocked" page.
    BlockError,
}

/// Policy of `on_navigation`.
///
/// Windows (`main_frame_only`): WebView2's NavigationStarting is main frame
/// only, so every URL here is the page itself. macOS (wry `navigation_policy`)
/// and Linux (wry `connect_decide_policy`) call the handler for SUBFRAME loads
/// too and give no way to tell them apart, so there: an iframe's own URLs
/// (`about:srcdoc`, `data:`, `blob:`, `javascript:`) pass, a subframe URL must
/// never reach the address bar (`AllowNote` only on Windows; on_page_load and
/// the URL poll keep the bar honest), and a blocked local origin shows the
/// error page only on the very first load (`initial`, nothing loaded yet):
/// later it might just be an iframe, which then simply stays empty.
fn nav_verdict(raw: &str, main_frame_only: bool, initial: bool) -> NavVerdict {
    if raw == "about:blank" {
        return NavVerdict::Allow;
    }
    if !main_frame_only {
        let l = raw.get(..16).unwrap_or(raw).to_ascii_lowercase();
        if l.starts_with("about:srcdoc") || l.starts_with("data:") || l.starts_with("blob:") || l.starts_with("javascript:") {
            return NavVerdict::Allow;
        }
    }
    if validate_url(raw).is_ok() {
        if main_frame_only { NavVerdict::AllowNote } else { NavVerdict::Allow }
    } else if main_frame_only || initial {
        NavVerdict::BlockError
    } else {
        NavVerdict::Block
    }
}

fn emit<S: Serialize + Clone>(app: &AppHandle, window: &str, event: &str, payload: S) {
    let _ = app.emit_to(EventTarget::webview_window(window), event, payload);
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UrlPayload<'a> {
    page_id: &'a str,
    url: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LoadPayload<'a> {
    page_id: &'a str,
    state: &'a str,
    url: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TitlePayload<'a> {
    page_id: &'a str,
    title: &'a str,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ErrorPayload<'a> {
    page_id: &'a str,
    kind: &'a str,
    code: &'a str,
    url: &'a str,
}

pub(crate) fn emit_error(app: &AppHandle, window: &str, page_id: &str, kind: &str, code: &str, url: &str) {
    emit(app, window, "browser-view-error", ErrorPayload { page_id, kind, code, url });
}

/// Error `kind` of the `browser-view-error` contract for a WebView2
/// `COREWEBVIEW2_WEB_ERROR_STATUS` name (prefix stripped). `None` = not an
/// error worth a page (the user or a login prompt interrupted the load).
#[cfg_attr(not(windows), allow(dead_code))]
fn kind_for_web_error(code: &str) -> Option<&'static str> {
    match code {
        "OPERATION_CANCELED" | "VALID_AUTHENTICATION_CREDENTIALS_REQUIRED" | "VALID_PROXY_AUTHENTICATION_REQUIRED" => None,
        "CONNECTION_REFUSED" | "CONNECTION_ABORTED" | "CONNECTION_RESET" | "CANNOT_CONNECT" => Some("refused"),
        "HOST_NAME_NOT_RESOLVED" => Some("dns"),
        "DISCONNECTED" => Some("offline"),
        "TIMEOUT" => Some("timeout"),
        c if c.starts_with("CERTIFICATE_") || c.starts_with("CLIENT_CERTIFICATE_") => Some("cert"),
        _ => Some("other"),
    }
}

/// Same mapping from a GLib/WebKit error message (Linux has no status enum).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn kind_for_message(msg: &str) -> &'static str {
    let m = msg.to_ascii_lowercase();
    if m.contains("connection refused") {
        "refused"
    } else if m.contains("resolve") || m.contains("name or service") {
        "dns"
    } else if m.contains("timed out") {
        "timeout"
    } else {
        "other"
    }
}

/// Loopback hosts only: `localhost`, 127.0.0.0/8, `::1`.
fn is_loopback_host(host: &str) -> bool {
    is_local_host(host, false)
}

/// `localhost` or a loopback IP; with `unspecified`, also 0.0.0.0 / `::`.
/// Single source for the loopback checks (probe: strict; dev origin and
/// favicon: unspecified counts as local too).
fn is_local_host(host: &str, unspecified: bool) -> bool {
    let h = host.trim_matches(|c| c == '[' || c == ']');
    h.eq_ignore_ascii_case("localhost")
        || h.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback() || (unspecified && ip.is_unspecified()))
}

/// True when a TCP connect to the loopback `host:port` of `raw` succeeds within
/// 700 ms. Anything not loopback is an error, so this can never scan other hosts.
fn probe_loopback(raw: &str) -> Result<bool, String> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
    let url: Url = raw.trim().parse().map_err(|e| format!("invalid url: {e}"))?;
    let host = url.host_str().ok_or("url has no host")?;
    if !is_loopback_host(host) {
        return Err("only loopback hosts can be probed".into());
    }
    let port = url.port_or_known_default().ok_or("url has no port")?;
    let ips: Vec<IpAddr> = match host.trim_matches(|c| c == '[' || c == ']').parse::<IpAddr>() {
        Ok(ip) => vec![ip],
        Err(_) => vec![Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()],
    };
    let deadline = std::time::Instant::now() + Duration::from_millis(700);
    for ip in ips {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            break;
        }
        if TcpStream::connect_timeout(&SocketAddr::new(ip, port), left).is_ok() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Whether a loopback `url` accepts TCP connections: the "server down" page
/// polls this to reload by itself when the dev server comes back.
#[tauri::command]
pub async fn browser_probe_local(clients: tauri::State<'_, std::sync::Arc<crate::remote_client::RemoteClients>>, url: String) -> Result<bool, String> {
    // This end of a tunnel to another PC always accepts: ask that PC about its server instead.
    if let Some(port) = url.trim().parse::<Url>().ok().filter(|u| u.host_str().is_some_and(is_loopback_host)).and_then(|u| u.port_or_known_default()) {
        if let Some(up) = crate::remote_client::tunnel::probe_tunnelled(&clients, port).await {
            return Ok(up);
        }
    }
    tauri::async_runtime::spawn_blocking(move || probe_loopback(&url)).await.map_err(|e| e.to_string())?
}

#[cfg(not(target_os = "linux"))]
fn rect(x: f64, y: f64, w: f64, h: f64) -> tauri::Rect {
    tauri::Rect {
        position: LogicalPosition::new(x, y).into(),
        size: LogicalSize::new(w.max(1.0), h.max(1.0)).into(),
    }
}

/// Puts a child webview at a window-relative logical rectangle.
#[cfg(not(target_os = "linux"))]
fn place(wv: &tauri::Webview, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    wv.set_bounds(rect(x, y, w, h)).map_err(|e| e.to_string())
}

/// Linux: tauri-runtime-wry builds a child with `build_gtk(default_vbox)`, and wry
/// `pack_start`s it into that GtkBox (wry-0.55 webkitgtk/mod.rs `add_to_container`).
/// A GtkBox stacks, so the page lands below the app and `set_bounds` (which only
/// acts for a GtkFixed parent) does nothing. So the first child turns the box's
/// main webview into `GtkOverlay { main, GtkFixed }` and every child lives in that
/// GtkFixed, moved / sized here. The overlay is pass-through: clicks outside a
/// child reach the main webview.
#[cfg(target_os = "linux")]
fn place(wv: &tauri::Webview, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    use gtk::prelude::*;
    wv.with_webview(move |pw| linux_float(pw.inner().upcast(), x.round() as i32, y.round() as i32, w.max(1.0).round() as i32, h.max(1.0).round() as i32))
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "linux")]
fn linux_float(child: gtk::Widget, x: i32, y: i32, w: i32, h: i32) {
    use gtk::prelude::*;
    const FIXED: &str = "flowcode-browser-fixed";
    const OVERLAY: &str = "flowcode-browser-overlay";
    const CHILD: &str = "flowcode-browser-child";

    child.set_widget_name(CHILD);
    child.set_size_request(w, h);
    let Some(parent) = child.parent() else { return };
    if let Some(fixed) = parent.downcast_ref::<gtk::Fixed>() {
        fixed.move_(&child, x, y);
        return;
    }
    let Some(vbox) = parent.downcast_ref::<gtk::Box>() else { return };

    let existing = vbox.children().into_iter().find(|c| c.widget_name() == OVERLAY);
    let overlay = match existing {
        Some(o) => o,
        None => {
            // The window's own webview: the one packed child that is not ours.
            let Some(main) = vbox
                .children()
                .into_iter()
                .find(|c| c.widget_name() != CHILD && c.is::<webkit2gtk::WebView>())
            else {
                return;
            };
            let overlay = gtk::Overlay::new();
            overlay.set_widget_name(OVERLAY);
            let fixed = gtk::Fixed::new();
            fixed.set_widget_name(FIXED);
            fixed.set_halign(gtk::Align::Fill);
            fixed.set_valign(gtk::Align::Fill);
            vbox.remove(&main);
            overlay.add(&main);
            overlay.add_overlay(&fixed);
            overlay.set_overlay_pass_through(&fixed, true);
            vbox.pack_start(&overlay, true, true, 0);
            overlay.show_all();
            overlay.upcast()
        }
    };
    let Some(fixed) = overlay
        .downcast_ref::<gtk::Overlay>()
        .and_then(|o| o.children().into_iter().find(|c| c.widget_name() == FIXED))
        .and_then(|f| f.downcast::<gtk::Fixed>().ok())
    else {
        return;
    };
    vbox.remove(&child);
    fixed.put(&child, x, y);
}

/// Runs `f` - a call that waits for the main thread (`add_child`, webview and
/// window getters) - on the blocking pool, giving up after `max`. A round trip
/// that never comes back then holds one spare thread instead of an async
/// runtime worker: with every worker held, no `invoke` of the app answers
/// while events still flow (the 2026-11-30 freeze, see `stall_watch`).
pub(crate) async fn off_runtime<T: Send + 'static>(
    max: Duration,
    what: &str,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    match tokio::time::timeout(max, tauri::async_runtime::spawn_blocking(f)).await {
        Ok(Ok(result)) => result,
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(format!("{what} did not finish in time")),
    }
}

/// Keys of main-thread getters that were started and have not returned yet.
static GETTERS_PENDING: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(Default::default);

struct PendingGuard(String);
impl Drop for PendingGuard {
    fn drop(&mut self) {
        lock(&GETTERS_PENDING).remove(&self.0);
    }
}

/// `off_runtime` with an in-flight guard: while a getter under `key` has not
/// returned (even if its caller timed out), no new one is started, so a stalled
/// main thread pins at most one blocking thread per key. `Err("busy")` then.
pub(crate) async fn off_runtime_guarded<T: Send + 'static>(
    key: String,
    max: Duration,
    what: &str,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    if !lock(&GETTERS_PENDING).insert(key.clone()) {
        return Err("busy".to_string());
    }
    let guard = PendingGuard(key);
    off_runtime(max, what, move || {
        let _guard = guard;
        f()
    })
    .await
}

/// How long a new page's webview may take to be created (a cold WebView2
/// environment takes a few seconds).
const BUILD_TIMEOUT: Duration = Duration::from_secs(20);
/// How long a quick getter round trip to the main thread may take.
const GETTER_TIMEOUT: Duration = Duration::from_secs(3);

fn webview_of(app: &AppHandle, label: &str) -> Result<tauri::Webview, String> {
    app.get_webview(label).ok_or_else(|| "browser view not found".to_string())
}

pub(crate) fn find_label(state: &BrowserViews, window: &str, page_id: &str) -> Option<String> {
    lock(&state.0)
        .get(window)?
        .iter()
        .find(|e| e.page_id == page_id)
        .map(|e| e.label.clone())
}

fn build_child(
    app: &AppHandle,
    window: &Window,
    label: &str,
    page_id: &str,
    url: Url,
    bounds: (f64, f64, f64, f64),
    state: &AtomicU8,
) -> Result<(), String> {
    let win = window.label().to_string();
    let last_url = Arc::new(Mutex::new(String::new()));

    // Emits `browser-view-navigated` only when the url really changed.
    let note_url = {
        let (app, win, pid, last) = (app.clone(), win.clone(), page_id.to_string(), last_url.clone());
        move |u: &str| {
            let mut l = lock(&last);
            if *l != u {
                *l = u.to_string();
                emit(&app, &win, "browser-view-navigated", UrlPayload { page_id: &pid, url: u });
            }
        }
    };
    let note_url = Arc::new(note_url);

    let mut builder = WebviewBuilder::new(label, WebviewUrl::External(url));
    builder = builder.devtools(true);
    builder = crate::browser_control::with_init_script(builder);
    if let Some(c) = theme_bg() {
        builder = builder.background_color(c);
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        builder = builder.data_directory(dir.join("browser-profile"));
    }
    // macOS ignores the directory: a fixed store of their own (macOS 14+, wry
    // falls back to the app's default store below that - see clear_data).
    #[cfg(target_os = "macos")]
    {
        builder = builder.data_store_identifier(MAC_STORE_ID);
    }

    let nav_note = note_url.clone();
    let (nav_app, nav_win, nav_pid) = (app.clone(), win.clone(), page_id.to_string());
    let nav_last = last_url.clone();
    builder = builder.on_navigation(move |u| {
        let initial = lock(&nav_last).is_empty();
        match nav_verdict(u.as_str(), cfg!(windows), initial) {
            NavVerdict::Allow => true,
            NavVerdict::AllowNote => {
                nav_note(u.as_str());
                true
            }
            NavVerdict::Block => false,
            NavVerdict::BlockError => {
                emit_error(&nav_app, &nav_win, &nav_pid, "blocked", "BLOCKED_LOCAL_ORIGIN", u.as_str());
                false
            }
        }
    });

    {
        let (app, win, pid, note) = (app.clone(), win.clone(), page_id.to_string(), note_url.clone());
        builder = builder.on_page_load(move |wv, payload| {
            let state = match payload.event() {
                PageLoadEvent::Started => {
                    if let Some(c) = theme_bg() {
                        let _ = wv.set_background_color(Some(c));
                    }
                    "started"
                }
                PageLoadEvent::Finished => {
                    let _ = wv.set_background_color(Some(LOADED_BG));
                    "finished"
                }
            };
            note(payload.url().as_str());
            emit(
                &app,
                &win,
                "browser-view-load",
                LoadPayload { page_id: &pid, state, url: payload.url().as_str() },
            );
        });
    }
    {
        let (app, win, pid) = (app.clone(), win.clone(), page_id.to_string());
        builder = builder.on_document_title_changed(move |_, title| {
            emit(&app, &win, "browser-view-title", TitlePayload { page_id: &pid, title: &title });
        });
    }
    {
        let (app, win, pid) = (app.clone(), win.clone(), page_id.to_string());
        builder = builder.on_new_window(move |url, features| {
            // Popup-like requests (OAuth) become a real window so `window.opener`
            // works; everything else is denied and the frontend opens a new tab.
            if validate_url(url.as_str()).is_ok() {
                if let Some(r) = crate::browser_popup::try_popup(&app, &win, &url, features) {
                    return r;
                }
                emit(&app, &win, "browser-view-new-window", UrlPayload { page_id: &pid, url: url.as_str() });
            }
            NewWindowResponse::Deny
        });
    }
    {
        let (app, win, pid) = (app.clone(), win.clone(), page_id.to_string());
        builder = builder.on_download(move |_, event| {
            match event {
                DownloadEvent::Requested { url, destination } => {
                    crate::browser_downloads::on_requested(&app, &win, &pid, url.as_str(), destination)
                }
                DownloadEvent::Finished { url, path, success } => {
                    crate::browser_downloads::on_finished(&app, url.as_str(), path, success)
                }
                _ => {}
            }
            // The file lands in a private pending folder; the user's answer moves it.
            true
        });
    }

    let (x, y, w, h) = bounds;
    let child = window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(w.max(1.0), h.max(1.0)))
        .map_err(|e| e.to_string())?;
    // Linux: wry packed the child into the window's GtkBox (below the app); lift it out.
    if let Err(e) = place(&child, x, y, w, h) {
        let _ = child.close();
        return Err(e);
    }
    // macOS / Linux "page under the interface" mode: stack it under the app webview.
    crate::browser_underlay::child_built(window);
    // The caller gave up waiting (`BUILD_TIMEOUT`): a child nobody tracks would
    // sit visible over the UI, so it dies here.
    if state.compare_exchange(BUILD_RUNNING, BUILD_DONE, Ordering::AcqRel, Ordering::Acquire).is_err() {
        let _ = child.close();
        return Err("the page took too long to create".into());
    }

    attach_error_handlers(app, &win, label, page_id);
    attach_url_events(app, label, note_url.clone());

    // on_navigation does not fire for history.pushState (SPA routes). Windows
    // and Linux get engine events for that (`attach_url_events`), so the poll is
    // only a slow safety net there; macOS has no such hook and relies on it.
    // One poller per build: a rebuild under the same label supersedes the old one.
    let generation = POLL_GEN.fetch_add(1, Ordering::Relaxed);
    lock(&POLLERS).insert(label.to_string(), generation);
    let (app, label) = (app.clone(), label.to_string());
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(URL_POLL).await;
            if lock(&POLLERS).get(&label) != Some(&generation) {
                break;
            }
            let Some(wv) = app.get_webview(&label) else {
                let mut p = lock(&POLLERS);
                if p.get(&label) == Some(&generation) {
                    p.remove(&label);
                }
                break;
            };
            // A hidden child (another tab is shown) is not polled: `url()` is a
            // synchronous round trip to the webview.
            if lock(&HIDDEN).contains(&label) {
                continue;
            }
            if let Some(u) = current_url(&wv).await {
                if u.scheme() == "http" || u.scheme() == "https" {
                    note_url(u.as_str());
                }
            }
        }
    });
    Ok(())
}

/// URL poll period: the only source of SPA route changes on macOS, a fallback
/// next to the engine events elsewhere.
#[cfg(target_os = "macos")]
const URL_POLL: Duration = Duration::from_millis(800);
#[cfg(not(target_os = "macos"))]
const URL_POLL: Duration = Duration::from_secs(3);

/// Engine URL-change events (fire for pushState/replaceState/fragment too),
/// feeding the same deduplicating `note` as the poll. Handlers run on the UI
/// thread (WebView2 / GTK main) and live as long as the view: the tokens are
/// dropped on purpose, the engine releases them when the view is destroyed.
/// macOS: nothing, the poll reads WKWebView's URL itself.
fn attach_url_events<F: Fn(&str) + Send + Sync + 'static>(app: &AppHandle, label: &str, note: Arc<F>) {
    let Some(wv) = app.get_webview(label) else { return };
    #[cfg(windows)]
    let _ = wv.with_webview(move |pw| unsafe {
        use webview2_com::take_pwstr;
        use webview2_com::SourceChangedEventHandler;
        use windows::core::PWSTR;

        let Ok(core) = pw.controller().CoreWebView2() else { return };
        let handler = SourceChangedEventHandler::create(Box::new(move |sender, _| {
            let Some(sender) = sender else { return Ok(()) };
            let mut src = PWSTR::null();
            if sender.Source(&mut src).is_ok() {
                let url = take_pwstr(src);
                if url.starts_with("http://") || url.starts_with("https://") {
                    note(&url);
                }
            }
            Ok(())
        }));
        let mut token = Default::default();
        let _ = core.add_SourceChanged(&handler, &mut token);
    });
    #[cfg(target_os = "linux")]
    let _ = wv.with_webview(move |pw| {
        use webkit2gtk::WebViewExt;
        pw.inner().connect_uri_notify(move |view| {
            if let Some(u) = view.uri() {
                if u.starts_with("http://") || u.starts_with("https://") {
                    note(u.as_str());
                }
            }
        });
    });
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = (wv, note);
}

/// The page's current URL, `None` when it has none.
///
/// macOS: not `Webview::url()`. wry unwraps WKWebView's `URL`, which is nil
/// before a first load commits or after the web process died, and that panic
/// on the main thread killed the app (issue #4). The URL is read here instead.
async fn current_url(wv: &tauri::Webview) -> Option<tauri::Url> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
        wv.with_webview(move |pw| {
            use objc2_web_kit::WKWebView;
            // SAFETY: on macOS `inner()` is the live WKWebView, and this runs on the main thread.
            let url = unsafe { (pw.inner() as *const WKWebView).as_ref() }
                .and_then(|view| unsafe { view.URL() })
                .and_then(|u| u.absoluteString())
                .map(|s| s.to_string());
            let _ = tx.send(url);
        })
        .ok()?;
        rx.await.ok().flatten().and_then(|s| tauri::Url::parse(&s).ok())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let wv = wv.clone();
        off_runtime_guarded(format!("url:{}", wv.label()), GETTER_TIMEOUT, "reading the url", move || wv.url().map_err(|e| e.to_string())).await.ok()
    }
}

/// Engine-level load failures -> `browser-view-error` (wry only reports
/// started/finished). macOS: nothing yet. WKWebView's navigation delegate
/// belongs to wry (a second one would replace wry's policy/download hooks), so
/// `didFail*` and `webViewWebContentProcessDidTerminate` stay unhandled.
fn attach_error_handlers(app: &AppHandle, window: &str, label: &str, page_id: &str) {
    let Some(wv) = app.get_webview(label) else { return };
    let (app, window, page_id) = (app.clone(), window.to_string(), page_id.to_string());
    #[cfg(windows)]
    let _ = wv.with_webview(move |pw| unsafe { attach_webview2_errors(pw, app, window, page_id) });
    #[cfg(target_os = "linux")]
    let _ = wv.with_webview(move |pw| attach_webkit_errors(pw, app, window, page_id));
    #[cfg(target_os = "macos")]
    {
        let label = label.to_string();
        let _ = wv.with_webview(move |pw| crate::browser_view_mac::attach(pw, app, window, page_id, label));
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let _ = (wv, app, window, page_id);
}

#[cfg(windows)]
unsafe fn attach_webview2_errors(pw: tauri::webview::PlatformWebview, app: AppHandle, window: String, page_id: String) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{take_pwstr, NavigationCompletedEventHandler, ProcessFailedEventHandler};
    use windows::core::Interface;
    use windows::core::PWSTR;
    use windows::core::BOOL;

    let Ok(core) = pw.controller().CoreWebView2() else { return };

    fn status_name(s: COREWEBVIEW2_WEB_ERROR_STATUS) -> &'static str {
        match s {
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_COMMON_NAME_IS_INCORRECT => "CERTIFICATE_COMMON_NAME_IS_INCORRECT",
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_EXPIRED => "CERTIFICATE_EXPIRED",
            COREWEBVIEW2_WEB_ERROR_STATUS_CLIENT_CERTIFICATE_CONTAINS_ERRORS => "CLIENT_CERTIFICATE_CONTAINS_ERRORS",
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_REVOKED => "CERTIFICATE_REVOKED",
            COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID => "CERTIFICATE_IS_INVALID",
            COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE => "SERVER_UNREACHABLE",
            COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT => "TIMEOUT",
            COREWEBVIEW2_WEB_ERROR_STATUS_ERROR_HTTP_INVALID_SERVER_RESPONSE => "ERROR_HTTP_INVALID_SERVER_RESPONSE",
            COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED => "CONNECTION_ABORTED",
            COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET => "CONNECTION_RESET",
            COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED => "DISCONNECTED",
            COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT => "CANNOT_CONNECT",
            COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED => "HOST_NAME_NOT_RESOLVED",
            COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED => "OPERATION_CANCELED",
            COREWEBVIEW2_WEB_ERROR_STATUS_REDIRECT_FAILED => "REDIRECT_FAILED",
            COREWEBVIEW2_WEB_ERROR_STATUS_UNEXPECTED_ERROR => "UNEXPECTED_ERROR",
            COREWEBVIEW2_WEB_ERROR_STATUS_VALID_AUTHENTICATION_CREDENTIALS_REQUIRED => "VALID_AUTHENTICATION_CREDENTIALS_REQUIRED",
            COREWEBVIEW2_WEB_ERROR_STATUS_VALID_PROXY_AUTHENTICATION_REQUIRED => "VALID_PROXY_AUTHENTICATION_REQUIRED",
            _ => "UNKNOWN",
        }
    }

    // NavigationCompleted only fires for the main document (frames have their own event).
    let (a, w, p) = (app.clone(), window.clone(), page_id.clone());
    let nav = NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
        let (Some(args), Some(sender)) = (args, sender) else { return Ok(()) };
        let mut ok = BOOL(1);
        let mut status = COREWEBVIEW2_WEB_ERROR_STATUS(0);
        if args.IsSuccess(&mut ok).is_err() || ok.as_bool() || args.WebErrorStatus(&mut status).is_err() {
            return Ok(());
        }
        let code = status_name(status);
        if let Some(kind) = kind_for_web_error(code) {
            let mut src = PWSTR::null();
            let url = if sender.Source(&mut src).is_ok() { take_pwstr(src) } else { String::new() };
            // UNKNOWN covers every net error WebView2 has no status for (ERR_ABORTED by a
            // superseding load, ERR_BLOCKED_*, an HTTP error with an empty body...): when
            // the response had an HTTP status, it was a real answer, not an error.
            let mut http = 0i32;
            let has_http = args
                .cast::<ICoreWebView2NavigationCompletedEventArgs2>()
                .is_ok_and(|a2| a2.HttpStatusCode(&mut http).is_ok() && http > 0);
            // A server that answered (a dev server's 4xx/5xx debug page) is not a
            // load failure: the page itself is what the user wants to see.
            if has_http {
                return Ok(());
            }
            emit_error(&a, &w, &p, kind, code, &url);
        }
        Ok(())
    }));
    // The tokens are dropped on purpose: the handlers live as long as the view.
    let mut token = Default::default();
    let _ = core.add_NavigationCompleted(&nav, &mut token);

    let proc = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
        let (Some(args), Some(sender)) = (args, sender) else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
        if args.ProcessFailedKind(&mut kind).is_err() {
            return Ok(());
        }
        // FRAME_RENDER_PROCESS_EXITED only kills an iframe: the page itself still works.
        let code = match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "RENDER_PROCESS_EXITED",
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "RENDER_PROCESS_UNRESPONSIVE",
            _ => return Ok(()),
        };
        let mut src = PWSTR::null();
        let url = if sender.Source(&mut src).is_ok() { take_pwstr(src) } else { String::new() };
        emit_error(&app, &window, &page_id, "crash", code, &url);
        Ok(())
    }));
    let mut token = Default::default();
    let _ = core.add_ProcessFailed(&proc, &mut token);
}

/// WebKitGTK: `load-failed` (network), `load-failed-with-tls-errors` and a dead
/// web process. Load handlers return `false` so WebKit's default handling runs.
/// Not compiled on the Windows dev machine: typed against webkit2gtk 2.0.2.
#[cfg(target_os = "linux")]
fn attach_webkit_errors(pw: tauri::webview::PlatformWebview, app: AppHandle, window: String, page_id: String) {
    use webkit2gtk::{NetworkError, WebViewExt};

    let wv = pw.inner();
    {
        let (app, window, page_id) = (app.clone(), window.clone(), page_id.clone());
        wv.connect_load_failed(move |_, _, uri, err| {
            if !err.matches(NetworkError::Cancelled) {
                emit_error(&app, &window, &page_id, kind_for_message(err.message()), err.message(), uri);
            }
            false
        });
    }
    {
        let (app, window, page_id) = (app.clone(), window.clone(), page_id.clone());
        wv.connect_load_failed_with_tls_errors(move |_, uri, _, flags| {
            emit_error(&app, &window, &page_id, "cert", &format!("{flags:?}"), uri);
            false
        });
    }
    wv.connect_web_process_terminated(move |view, reason| {
        let url = view.uri().map(|u| u.to_string()).unwrap_or_default();
        emit_error(&app, &window, &page_id, "crash", &format!("{reason:?}"), &url);
    });
}

fn destroy(app: &AppHandle, label: &str) {
    #[cfg(target_os = "macos")]
    crate::browser_view_mac::forget(label);
    lock(&HIDDEN).remove(label);
    lock(&POLLERS).remove(label);
    crate::mem_relief::forget(label);
    if let Some(wv) = app.get_webview(label) {
        let _ = wv.close();
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_view_show(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    init_dev_origin(&app);
    let url = validate_url(&url)?;
    let win = window.label().to_string();
    let label = view_label(&win, &page_id);

    if let Some(wv) = app.get_webview(&label) {
        place(&wv, x, y, width, height)?;
        wv.show().map_err(|e| e.to_string())?;
        lock(&HIDDEN).remove(&label);
        crate::mem_relief::shown(&app, &label);
    } else {
        // A child that finishes after the timeout is picked up by the next show (`get_webview` above).
        let progress = Arc::new(AtomicU8::new(BUILD_RUNNING));
        let (app, window, label, page_id, p) = (app.clone(), window.clone(), label.clone(), page_id.clone(), progress.clone());
        let built = off_runtime(BUILD_TIMEOUT, "creating the page", move || {
            build_child(&app, &window, &label, &page_id, url, (x, y, width, height), &p)
        })
        .await;
        if let Err(e) = built {
            // Still running: tell it to close the child once it finishes. Already
            // done in the meantime (lost the race): the page is fine.
            if progress.compare_exchange(BUILD_RUNNING, BUILD_CANCELLED, Ordering::AcqRel, Ordering::Acquire).is_ok()
                || progress.load(Ordering::Acquire) == BUILD_CANCELLED
            {
                return Err(e);
            }
        }
    }

    let mut doomed = Vec::new();
    {
        let mut map = lock(&state.0);
        let list = map.entry(win).or_default();
        let tick = TICK.fetch_add(1, Ordering::Relaxed);
        match list.iter_mut().find(|e| e.page_id == page_id) {
            Some(e) => e.last_used = tick,
            None => list.push(Entry { page_id: page_id.clone(), label: label.clone(), last_used: tick }),
        }
        // One visible child per window.
        for e in list.iter().filter(|e| e.page_id != page_id) {
            if let Some(wv) = app.get_webview(&e.label) {
                let _ = wv.hide();
                lock(&HIDDEN).insert(e.label.clone());
            }
        }
        while list.len() > MAX_LIVE {
            let oldest = list
                .iter()
                .enumerate()
                .filter(|(_, e)| e.page_id != page_id)
                .min_by_key(|(_, e)| e.last_used)
                .map(|(i, _)| i);
            match oldest {
                Some(i) => doomed.push(list.remove(i).label),
                None => break,
            }
        }
        // And a cap over all windows, so many windows cannot hold many pages.
        let total: usize = map.values().map(Vec::len).sum();
        for _ in MAX_LIVE_TOTAL..total {
            let oldest = map
                .iter()
                .flat_map(|(w, l)| l.iter().enumerate().map(move |(i, e)| (w.clone(), i, e)))
                .filter(|(_, _, e)| e.page_id != page_id)
                .min_by_key(|(_, _, e)| e.last_used)
                .map(|(w, i, _)| (w, i));
            let Some((w, i)) = oldest else { break };
            if let Some(list) = map.get_mut(&w) {
                doomed.push(list.remove(i).label);
            }
        }
    }
    for label in doomed {
        destroy(&app, &label);
    }
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_view_bounds(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let Some(label) = find_label(&state, window.label(), &page_id) else { return Ok(()) };
    place(&webview_of(&app, &label)?, x, y, width, height)
}

/// Hides one page's child, or every child of the calling window when `page_id` is omitted.
#[tauri::command]
pub async fn browser_view_hide(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: Option<String>,
) -> Result<(), String> {
    let labels: Vec<String> = lock(&state.0)
        .get(window.label())
        .map(|l| {
            l.iter()
                .filter(|e| page_id.as_deref().is_none_or(|p| p == e.page_id))
                .map(|e| e.label.clone())
                .collect()
        })
        .unwrap_or_default();
    for label in labels {
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.hide();
            lock(&HIDDEN).insert(label);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_view_navigate(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
    url: String,
) -> Result<(), String> {
    let url = validate_url(&url)?;
    let label = find_label(&state, window.label(), &page_id).ok_or("browser view not found")?;
    webview_of(&app, &label)?.navigate(url).map_err(|e| e.to_string())
}

/// Runs `js` in the live child of (`window`, `page_id`), if it still exists.
pub(crate) fn eval_in_page(app: &AppHandle, window: &str, page_id: &str, js: &str) -> Result<(), String> {
    let state = app.state::<BrowserViews>();
    let label = find_label(&state, window, page_id).ok_or("browser view not found")?;
    webview_of(app, &label)?.eval(js).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_view_back(
    app: AppHandle,
    window: Window,
    _state: State<'_, BrowserViews>,
    page_id: String,
) -> Result<(), String> {
    eval_in_page(&app, window.label(), &page_id, "history.back()")
}

#[tauri::command]
pub async fn browser_view_forward(
    app: AppHandle,
    window: Window,
    _state: State<'_, BrowserViews>,
    page_id: String,
) -> Result<(), String> {
    eval_in_page(&app, window.label(), &page_id, "history.forward()")
}

#[tauri::command]
pub async fn browser_view_reload(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
    ignore_cache: Option<bool>,
) -> Result<(), String> {
    let label = find_label(&state, window.label(), &page_id).ok_or("browser view not found")?;
    let wv = webview_of(&app, &label)?;
    #[cfg(windows)]
    if ignore_cache.unwrap_or(false) {
        // Page.reload{ignoreCache} is the DevTools protocol's hard reload.
        return wv
            .with_webview(|pw| unsafe {
                use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
                use windows::core::HSTRING;
                if let Ok(core) = pw.controller().CoreWebView2() {
                    let _ = core.CallDevToolsProtocolMethod(
                        &HSTRING::from("Page.reload"),
                        &HSTRING::from("{\"ignoreCache\":true}"),
                        &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
                    );
                }
            })
            .map_err(|e| e.to_string());
    }
    #[cfg(not(windows))]
    if ignore_cache.unwrap_or(false) {
        return hard_reload(&wv);
    }
    wv.reload().map_err(|e| e.to_string())
}

/// Reload that revalidates against the origin (WebKit: "reload from origin").
#[cfg(target_os = "linux")]
fn hard_reload(wv: &tauri::Webview) -> Result<(), String> {
    use webkit2gtk::WebViewExt;
    wv.with_webview(|pw| pw.inner().reload_bypass_cache()).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn hard_reload(wv: &tauri::Webview) -> Result<(), String> {
    wv.with_webview(|pw| {
        use objc2_web_kit::WKWebView;
        // SAFETY: on macOS `inner()` is the live WKWebView, and this runs on the main thread.
        if let Some(view) = unsafe { (pw.inner() as *const WKWebView).as_ref() } {
            let _ = unsafe { view.reloadFromOrigin() };
        }
    })
    .map_err(|e| e.to_string())
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn hard_reload(wv: &tauri::Webview) -> Result<(), String> {
    wv.reload().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_view_close(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
) -> Result<(), String> {
    let label = {
        let mut map = lock(&state.0);
        let Some(list) = map.get_mut(window.label()) else { return Ok(()) };
        list.iter().position(|e| e.page_id == page_id).map(|i| list.remove(i).label)
    };
    if let Some(label) = label {
        destroy(&app, &label);
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_view_devtools(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
) -> Result<(), String> {
    let label = find_label(&state, window.label(), &page_id).ok_or("browser view not found")?;
    webview_of(&app, &label)?.open_devtools();
    Ok(())
}

/// Whether this macOS has `WKWebsiteDataStore(forIdentifier:)` (14+), i.e. the
/// children really run on `MAC_STORE_ID` and not on the app's default store.
#[cfg(target_os = "macos")]
fn mac_private_store() -> bool {
    static OK: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *OK.get_or_init(|| {
        std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .and_then(|o| String::from_utf8(o.stdout).ok())
            .and_then(|v| v.trim().split('.').next()?.parse::<u32>().ok())
            .is_some_and(|major| major >= 14)
    })
}

/// Clears cookies/storage of the shared `browser-profile` (all pages' children
/// use the same data directory), through the given page's child.
#[tauri::command]
pub async fn browser_view_clear_data(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
) -> Result<(), String> {
    let label = find_label(&state, window.label(), &page_id).ok_or("browser view not found")?;
    // macOS < 14 has no private data store: the children would share the app's
    // own store, and clearing it would wipe the app's settings.
    #[cfg(target_os = "macos")]
    if !mac_private_store() {
        return Err("clearing browser data needs macOS 14 or newer".into());
    }
    webview_of(&app, &label)?.clear_all_browsing_data().map_err(|e| e.to_string())
}

/// JPEG data URL of what the page currently shows, for the frontend's freeze
/// frame while a DOM overlay must cover the (always on top) native view.
/// Windows (WebView2), Linux (WebKitGTK) and macOS (WKWebView `takeSnapshot`,
/// encoded in `browser_view_mac`).
///
/// The capture starts on the UI thread (`with_webview`) and completes there
/// too, so the command never waits on that thread: the completion handler sends
/// its result through a oneshot channel that this async command awaits
/// (900 ms cap).
#[tauri::command]
pub async fn browser_view_snapshot(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
) -> Result<Option<String>, String> {
    let label = find_label(&state, window.label(), &page_id).ok_or("browser view not found")?;
    let wv = webview_of(&app, &label)?;
    #[cfg(windows)]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<u8>>>();
        if wv.with_webview(move |pw| unsafe { capture_jpeg(pw, tx) }).is_err() {
            return Ok(None);
        }
        Ok(snapshot_data_url(recv_snapshot(rx).await))
    }
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<RawShot>>();
        if wv.with_webview(move |pw| capture_raw_webkit(pw, tx)).is_err() {
            return Ok(None);
        }
        // Only the pixel copy happened on the GTK thread; JPEG encoding is here.
        let Some(shot) = recv_snapshot(rx).await else { return Ok(None) };
        let jpeg = tauri::async_runtime::spawn_blocking(move || shot.encode_jpeg()).await.ok().flatten();
        Ok(snapshot_data_url(jpeg))
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<u8>>>();
        if wv.with_webview(move |pw| crate::browser_view_mac::snapshot_jpeg(pw, tx)).is_err() {
            return Ok(None);
        }
        Ok(snapshot_data_url(recv_snapshot(rx).await))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = wv;
        Ok(None)
    }
}

/// Waits for a capture handler's answer, at most 900 ms.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
async fn recv_snapshot<T>(rx: tokio::sync::oneshot::Receiver<Option<T>>) -> Option<T> {
    match tokio::time::timeout(Duration::from_millis(900), rx).await {
        Ok(Ok(v)) => v,
        _ => None,
    }
}

#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn snapshot_data_url(jpeg: Option<Vec<u8>>) -> Option<String> {
    use base64::Engine;
    jpeg.map(|b| format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(b)))
}

/// Raw pixels of a WebKitGTK snapshot: cairo ARGB32, premultiplied, BGRA bytes
/// on little endian, `stride` bytes per row. `dw`x`dh` is the view's size in
/// CSS px, the size the freeze frame is shown at.
#[cfg(target_os = "linux")]
struct RawShot {
    w: usize,
    h: usize,
    stride: usize,
    data: Vec<u8>,
    dw: usize,
    dh: usize,
}

#[cfg(target_os = "linux")]
impl RawShot {
    fn encode_jpeg(self) -> Option<Vec<u8>> {
        let (dw, dh) = (self.dw.clamp(1, self.w), self.dh.clamp(1, self.h));
        let rgb = bgra_to_rgb_scaled(&self.data, self.w, self.h, self.stride, dw, dh)?;
        let mut out = Vec::new();
        jpeg_encoder::Encoder::new(&mut out, 80)
            .encode(&rgb, u16::try_from(dw).ok()?, u16::try_from(dh).ok()?, jpeg_encoder::ColorType::Rgb)
            .ok()?;
        (!out.is_empty() && out.len() <= 16 * 1024 * 1024).then_some(out)
    }
}

/// BGRA (`stride` bytes per row) -> tightly packed RGB at `dw`x`dh`, box
/// filtered when shrinking. `None` when the buffer does not fit the geometry.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn bgra_to_rgb_scaled(src: &[u8], w: usize, h: usize, stride: usize, dw: usize, dh: usize) -> Option<Vec<u8>> {
    if w == 0 || h == 0 || dw == 0 || dh == 0 || dw > w || dh > h || stride < w * 4 || src.len() < stride * (h - 1) + w * 4 {
        return None;
    }
    let mut out = Vec::with_capacity(dw * dh * 3);
    for dy in 0..dh {
        let (y0, y1) = (dy * h / dh, ((dy + 1) * h / dh).max(dy * h / dh + 1));
        for dx in 0..dw {
            let (x0, x1) = (dx * w / dw, ((dx + 1) * w / dw).max(dx * w / dw + 1));
            let (mut r, mut g, mut b, mut n) = (0u32, 0u32, 0u32, 0u32);
            for y in y0..y1 {
                let row = &src[y * stride..];
                for x in x0..x1 {
                    b += row[x * 4] as u32;
                    g += row[x * 4 + 1] as u32;
                    r += row[x * 4 + 2] as u32;
                    n += 1;
                }
            }
            out.extend_from_slice(&[(r / n) as u8, (g / n) as u8, (b / n) as u8]);
        }
    }
    Some(out)
}

/// WebKitGTK: `webkit_web_view_get_snapshot` of the visible region. Starts on
/// the GTK main thread (`with_webview`); the callback runs there too and only
/// copies the pixels (no PNG/JPEG work on that thread, it froze the UI).
#[cfg(target_os = "linux")]
fn capture_raw_webkit(pw: tauri::webview::PlatformWebview, tx: tokio::sync::oneshot::Sender<Option<RawShot>>) {
    use gtk::prelude::WidgetExt;
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};

    let view = pw.inner();
    let (dw, dh) = (view.allocated_width().max(1) as usize, view.allocated_height().max(1) as usize);
    view.snapshot(SnapshotRegion::Visible, SnapshotOptions::NONE, None::<&gtk::gio::Cancellable>, move |res| {
        let shot = res.ok().and_then(|surface| {
            let image = gtk::cairo::ImageSurface::try_from(surface).ok()?;
            if image.format() != gtk::cairo::Format::ARgb32 {
                return None;
            }
            let (w, h, stride) =
                (usize::try_from(image.width()).ok()?, usize::try_from(image.height()).ok()?, usize::try_from(image.stride()).ok()?);
            if w == 0 || h == 0 || stride.checked_mul(h)? > 128 * 1024 * 1024 {
                return None;
            }
            // `with_data` (not `data()`): it needs no exclusive reference to the surface.
            let mut data = Vec::new();
            image.with_data(|d| data = d.to_vec()).ok()?;
            Some(RawShot { w, h, stride, data, dw, dh })
        });
        let _ = tx.send(shot);
    });
}

/// Linux: a JPEG of what the page shows, for the agent's screenshot tool. Waits (polling, so it works on any thread
/// but never the GTK one) for the capture that `browser_view_snapshot` also uses.
#[cfg(target_os = "linux")]
pub(crate) fn capture_jpeg_blocking(app: &AppHandle, label: &str, timeout: Duration) -> Option<Vec<u8>> {
    let wv = app.get_webview(label)?;
    let (tx, mut rx) = tokio::sync::oneshot::channel::<Option<RawShot>>();
    wv.with_webview(move |pw| capture_raw_webkit(pw, tx)).ok()?;
    let start = std::time::Instant::now();
    let shot = loop {
        match rx.try_recv() {
            Ok(shot) => break shot?,
            Err(tokio::sync::oneshot::error::TryRecvError::Empty) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(15)),
            Err(_) => return None,
        }
    };
    shot.encode_jpeg()
}

/// A DOM overlay's shape in CSS px of the app window's page (clientX/clientY space).
#[derive(serde::Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Hole {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    r: f64,
}

/// Cuts the holes out of the page's native view (Windows): a window region also
/// decides hit-testing, so the DOM overlay under the hole shows and takes the
/// clicks while the rest of the page stays live. An empty list clears the
/// region. Other platforms keep the freeze frame and never call this. The region
/// is not cleared here on park/hide (the frontend sends `[]` then).
#[tauri::command]
pub async fn browser_view_set_holes(
    app: AppHandle,
    window: Window,
    state: State<'_, BrowserViews>,
    page_id: String,
    holes: Vec<Hole>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let Some(label) = find_label(&state, window.label(), &page_id) else { return Ok(()) };
        let wv = webview_of(&app, &label)?;
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        wv.with_webview(move |pw| {
            let _ = tx.send(unsafe { apply_holes(pw, &holes) });
        })
        .map_err(|e| e.to_string())?;
        match tokio::time::timeout(GETTER_TIMEOUT, rx).await {
            Ok(answer) => answer.map_err(|_| "holes request dropped".to_string())?,
            Err(_) => Err("the page did not apply its holes in time".to_string()),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, window, state, page_id, holes);
        Ok(())
    }
}

/// Device-pixel rectangle `(x, y, w, h, corner radius)` of a hole inside its
/// container, whose top-left sits at `origin` in the parent's client pixels.
#[cfg_attr(not(windows), allow(dead_code))]
fn hole_px(h: &Hole, scale: f64, origin: (i32, i32)) -> (i32, i32, i32, i32, i32) {
    (
        (h.x * scale).round() as i32 - origin.0,
        (h.y * scale).round() as i32 - origin.1,
        (h.w * scale).round() as i32,
        (h.h * scale).round() as i32,
        (h.r * scale).round() as i32,
    )
}

/// Runs on the UI thread. The scale is the parent window's own DPI
/// (`GetDpiForWindow` / 96), read here so it is current on multi-monitor setups
/// and needs no round trip to the main thread.
#[cfg(windows)]
unsafe fn apply_holes(pw: tauri::webview::PlatformWebview, holes: &[Hole]) -> Result<(), String> {
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, MapWindowPoints, SetWindowRgn, HGDIOBJ, RGN_DIFF,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, GetParent};

    let mut container = HWND::default();
    pw.controller().ParentWindow(&mut container).map_err(|e| e.to_string())?;
    if container.0.is_null() {
        return Err("no container window".into());
    }
    if holes.is_empty() {
        let _ = SetWindowRgn(container, None, true);
        return Ok(());
    }
    let parent = GetParent(container).map_err(|e| e.to_string())?;
    let scale = match windows::Win32::UI::HiDpi::GetDpiForWindow(parent) {
        0 => 1.0,
        dpi => dpi as f64 / 96.0,
    };
    let mut origin = [POINT { x: 0, y: 0 }];
    MapWindowPoints(Some(container), Some(parent), &mut origin);
    let mut client = RECT::default();
    GetClientRect(container, &mut client).map_err(|e| e.to_string())?;
    let full = CreateRectRgn(0, 0, client.right, client.bottom);
    for h in holes {
        let (px, py, pw_, ph, radius) = hole_px(h, scale, (origin[0].x, origin[0].y));
        let hole = if radius > 0 {
            CreateRoundRectRgn(px, py, px + pw_ + 1, py + ph + 1, 2 * radius, 2 * radius)
        } else {
            CreateRectRgn(px, py, px + pw_, py + ph)
        };
        CombineRgn(Some(full), Some(full), Some(hole), RGN_DIFF);
        let _ = DeleteObject(HGDIOBJ(hole.0));
    }
    // On success the system owns the region; on failure it is ours to free.
    if SetWindowRgn(container, Some(full), true) == 0 {
        let _ = DeleteObject(HGDIOBJ(full.0));
        return Err("SetWindowRgn failed".into());
    }
    Ok(())
}

#[cfg(windows)]
unsafe fn capture_jpeg(pw: tauri::webview::PlatformWebview, tx: tokio::sync::oneshot::Sender<Option<Vec<u8>>>) {
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    unsafe fn read_all(stream: &IStream) -> Option<Vec<u8>> {
        let mut stat = STATSTG::default();
        stream.Stat(&mut stat, STATFLAG_NONAME).ok()?;
        let len = stat.cbSize as usize;
        if len == 0 || len > 16 * 1024 * 1024 {
            return None;
        }
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut buf = vec![0u8; len];
        let mut read = 0u32;
        stream.Read(buf.as_mut_ptr().cast(), len as u32, Some(&mut read)).ok().ok()?;
        buf.truncate(read as usize);
        Some(buf)
    }

    let Ok(core) = pw.controller().CoreWebView2() else { return };
    let Ok(stream) = CreateStreamOnHGlobal(HGLOBAL::default(), true) else { return };
    let keep = stream.clone();
    // `tx` lives in the handler: if the call fails it is dropped and the awaiting command gets None.
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |res| {
        let _ = tx.send(if res.is_ok() { unsafe { read_all(&keep) } } else { None });
        Ok(())
    }));
    let _ = core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG, &stream, &handler);
}

/// Per origin: the icon (`None` = none) and, for a miss that may be transient
/// (timeout, DNS, 5xx), when to try again.
static FAVICONS: Mutex<Option<HashMap<String, (Option<String>, Option<std::time::Instant>)>>> = Mutex::new(None);
const FAVICON_MAX: u64 = 64 * 1024;
const FAVICON_RETRY: Duration = Duration::from_secs(300);
/// How much of a page is read looking for `<link rel="icon">`.
const FAVICON_HTML_MAX: u64 = 128 * 1024;

/// Origins whose icon is being fetched right now: a second request for the
/// same origin waits for the first and then reads the cache.
static FAVICON_GATES: std::sync::LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    std::sync::LazyLock::new(Default::default);

fn cached_favicon(origin: &str) -> Option<Option<String>> {
    let guard = lock(&FAVICONS);
    let (icon, retry_at) = guard.as_ref()?.get(origin)?;
    retry_at.is_none_or(|at| std::time::Instant::now() < at).then(|| icon.clone())
}

/// (icon, definitive): a 4xx, a non-image answer or a refused address is final,
/// a transport error or a 5xx may be gone in a minute.
type IconAnswer = (Option<String>, bool);

fn fetch_icon(agent: &ureq::Agent, target: &str) -> IconAnswer {
    use base64::Engine;
    use std::io::Read;
    let response = match agent.get(target).call() {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return (None, code < 500 || code == 501),
        // The resolver refuses a private/local address for good.
        Err(ureq::Error::Transport(t)) => return (None, t.to_string().contains("address not allowed")),
    };
    let mime = response.content_type().to_ascii_lowercase();
    if mime.starts_with("text/") || mime.contains("json") {
        return (None, true);
    }
    let mime = if mime.starts_with("image/") { mime } else { "image/x-icon".to_string() };
    let mut bytes = Vec::new();
    if response.into_reader().take(FAVICON_MAX + 1).read_to_end(&mut bytes).is_err() {
        return (None, false);
    }
    if bytes.is_empty() || bytes.len() as u64 > FAVICON_MAX {
        return (None, true);
    }
    (Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))), true)
}

/// `href` of the first `<link rel="icon">` (or `shortcut icon`) of an HTML page.
fn find_icon_href(html: &str) -> Option<String> {
    fn attr(tag: &str, name: &str) -> Option<String> {
        let lower = tag.to_ascii_lowercase();
        let mut from = 0;
        while let Some(i) = lower[from..].find(name) {
            let start = from + i;
            from = start + name.len();
            let before_ok = start > 0 && lower.as_bytes()[start - 1].is_ascii_whitespace();
            let rest = tag[from..].trim_start();
            let Some(rest) = rest.strip_prefix('=') else { continue };
            if !before_ok {
                continue;
            }
            let rest = rest.trim_start();
            let value = match rest.chars().next()? {
                q @ ('"' | '\'') => rest[1..].split(q).next()?,
                _ => rest.split(|c: char| c.is_whitespace() || c == '>').next()?,
            };
            return Some(value.to_string());
        }
        None
    }
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(i) = lower[pos..].find("<link") {
        let start = pos + i;
        let end = lower[start..].find('>').map_or(lower.len(), |e| start + e);
        let tag = &html[start..end];
        pos = end.max(start + 5);
        let is_icon = attr(tag, "rel").is_some_and(|r| r.to_ascii_lowercase().split_whitespace().any(|t| t == "icon"));
        if is_icon {
            if let Some(href) = attr(tag, "href").filter(|h| !h.trim().is_empty()) {
                return Some(href.trim().to_string());
            }
        }
    }
    None
}

/// The page's icon: `/favicon.ico`, else the `<link rel="icon">` of its home page.
fn fetch_site_icon(origin: &str) -> IconAnswer {
    use std::io::Read;
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .redirects(3)
        .resolver(crate::link_preview::PublicOnly)
        .build();
    let first = fetch_icon(&agent, &format!("{origin}/favicon.ico"));
    if first.0.is_some() || !first.1 {
        return first;
    }
    let home = format!("{origin}/");
    let response = match agent.get(&home).call() {
        Ok(r) => r,
        Err(ureq::Error::Status(code, _)) => return (None, code < 500 || code == 501),
        Err(_) => return (None, false),
    };
    if !response.content_type().to_ascii_lowercase().contains("html") {
        return (None, true);
    }
    let mut body = Vec::new();
    if response.into_reader().take(FAVICON_HTML_MAX).read_to_end(&mut body).is_err() {
        return (None, false);
    }
    let Some(href) = find_icon_href(&String::from_utf8_lossy(&body)) else { return (None, true) };
    let Some(target) = Url::parse(&home).ok().and_then(|b| b.join(&href).ok()).filter(|u| matches!(u.scheme(), "http" | "https")) else {
        return (None, true);
    };
    if target.as_str() == format!("{origin}/favicon.ico") {
        return (None, true);
    }
    fetch_icon(&agent, target.as_str())
}

/// The site's icon of a public site as a data URL (null when absent), cached per
/// origin. Only open-web hosts: the resolver refuses private ranges.
#[tauri::command]
pub async fn browser_favicon(url: String) -> Result<Option<String>, String> {
    let url = validate_url(&url)?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if is_local_host(&host, true) || host.ends_with(".localhost") {
        return Ok(None);
    }
    let origin = url.origin().ascii_serialization();
    if let Some(icon) = cached_favicon(&origin) {
        return Ok(icon);
    }
    let gate = lock(&FAVICON_GATES).entry(origin.clone()).or_default().clone();
    let _turn = gate.lock().await;
    let icon = match cached_favicon(&origin) {
        Some(icon) => icon,
        None => {
            let target = origin.clone();
            let (icon, definitive) =
                tauri::async_runtime::spawn_blocking(move || fetch_site_icon(&target)).await.map_err(|e| e.to_string())?;
            let retry_at = (!definitive).then(|| std::time::Instant::now() + FAVICON_RETRY);
            crate::util::insert_bounded(lock(&FAVICONS).get_or_insert_with(HashMap::new), origin.clone(), (icon.clone(), retry_at));
            icon
        }
    };
    drop(_turn);
    let mut gates = lock(&FAVICON_GATES);
    if gates.get(&origin).is_some_and(|g| Arc::strong_count(g) <= 2) {
        gates.remove(&origin);
    }
    Ok(icon)
}

/// The window is gone: its children died with it; drop the bookkeeping.
pub fn forget_window(app: &AppHandle, window: &str) {
    let gone = lock(&app.state::<BrowserViews>().0).remove(window).unwrap_or_default();
    for e in gone {
        lock(&HIDDEN).remove(&e.label);
        lock(&POLLERS).remove(&e.label);
        crate::mem_relief::forget(&e.label);
    }
}

/// The window stays but its page is reloaded: the children would outlive the page that placed them.
pub fn close_window(app: &AppHandle, window: &str) {
    let gone = lock(&app.state::<BrowserViews>().0).remove(window).unwrap_or_default();
    for e in gone {
        destroy(app, &e.label);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn hex_colours() {
        assert!(matches!(super::parse_hex_color("#1a2B3c"), Some(tauri::window::Color(0x1a, 0x2b, 0x3c, 255))));
        assert!(super::parse_hex_color("1a2b3c").is_none());
        assert!(super::parse_hex_color("#fff").is_none());
        assert!(super::parse_hex_color("#gg0000").is_none());
    }

    use super::*;

    #[test]
    fn web_error_kinds() {
        assert_eq!(kind_for_web_error("CANNOT_CONNECT"), Some("refused"));
        assert_eq!(kind_for_web_error("CONNECTION_RESET"), Some("refused"));
        assert_eq!(kind_for_web_error("HOST_NAME_NOT_RESOLVED"), Some("dns"));
        assert_eq!(kind_for_web_error("DISCONNECTED"), Some("offline"));
        assert_eq!(kind_for_web_error("TIMEOUT"), Some("timeout"));
        assert_eq!(kind_for_web_error("CERTIFICATE_EXPIRED"), Some("cert"));
        assert_eq!(kind_for_web_error("CLIENT_CERTIFICATE_CONTAINS_ERRORS"), Some("cert"));
        assert_eq!(kind_for_web_error("REDIRECT_FAILED"), Some("other"));
        assert_eq!(kind_for_web_error("OPERATION_CANCELED"), None);
        assert_eq!(kind_for_web_error("VALID_PROXY_AUTHENTICATION_REQUIRED"), None);
    }

    #[test]
    fn message_kinds() {
        assert_eq!(kind_for_message("Could not connect: Connection refused"), "refused");
        assert_eq!(kind_for_message("Name or service not known"), "dns");
        assert_eq!(kind_for_message("Could not resolve hostname"), "dns");
        assert_eq!(kind_for_message("Operation timed out"), "timeout");
        assert_eq!(kind_for_message("boom"), "other");
    }

    #[test]
    fn validate_url_gate() {
        assert!(validate_url("https://example.com/a?b=1").is_ok());
        assert!(validate_url("  http://localhost:3000/x ").is_ok());
        assert!(validate_url("http://192.168.1.5:8080").is_ok());
        for bad in ["file:///C:/x", "javascript:alert(1)", "data:text/html,hi", "ftp://a.b", "about:blank", "nope", "http://", "flowcode-preview://x"] {
            assert!(validate_url(bad).is_err(), "{bad}");
        }
        for host in RESERVED_HOSTS {
            assert!(validate_url(&format!("http://{host}/x")).is_err(), "{host}");
            assert!(validate_url(&format!("https://{}/", host.to_ascii_uppercase())).is_err(), "{host}");
        }
    }

    #[test]
    fn dev_origin_match() {
        assert!(is_dev_origin("localhost", Some(1420), None, 1420));
        assert!(is_dev_origin("127.0.0.1", Some(1420), None, 1420));
        assert!(is_dev_origin("127.0.0.2", Some(1420), None, 1420));
        assert!(is_dev_origin("[::1]", Some(1420), None, 1420));
        assert!(is_dev_origin("0.0.0.0", Some(1420), None, 1420));
        assert!(is_dev_origin("localhost", Some(5173), None, 5173));
        assert!(!is_dev_origin("localhost", Some(3000), None, 1420));
        assert!(!is_dev_origin("example.com", Some(1420), None, 1420));
        assert!(is_dev_origin("dev.lan", Some(1420), Some("dev.lan"), 1420));
        assert!(!is_dev_origin("dev.lan", None, Some("dev.lan"), 1420));
    }

    #[test]
    fn view_labels() {
        let a = view_label("main", "page-1");
        assert!(a.starts_with("fcb-main-page-1-"));
        assert_eq!(a, view_label("main", "page-1"));
        assert_ne!(a, view_label("win-2", "page-1"));
        // Ids that sanitise alike stay apart; the label is webview-safe.
        let (b, c) = (view_label("main", "a b"), view_label("main", "a_b"));
        assert_ne!(b, c);
        assert!(b.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'));
        assert!(view_label("main", &"x".repeat(500)).len() < 100);
    }

    #[test]
    fn navigation_policy() {
        use NavVerdict::*;
        // Windows: main frame only, so every url is the page.
        assert_eq!(nav_verdict("https://a.com/x", true, false), AllowNote);
        assert_eq!(nav_verdict("about:blank", true, false), Allow);
        assert_eq!(nav_verdict("http://tauri.localhost/", true, false), BlockError);
        assert_eq!(nav_verdict("data:text/html,x", true, false), BlockError);
        // macOS / Linux: subframes pass through the same handler.
        for sub in ["about:srcdoc", "data:text/html,x", "blob:https://a.com/uuid", "javascript:void(0)", "DATA:text/html,x"] {
            assert_eq!(nav_verdict(sub, false, false), Allow, "{sub}");
        }
        assert_eq!(nav_verdict("https://a.com/x", false, false), Allow);
        // A blocked origin only shows the error page for the very first load.
        assert_eq!(nav_verdict("http://ipc.localhost/", false, false), Block);
        assert_eq!(nav_verdict("http://ipc.localhost/", false, true), BlockError);
        assert_eq!(nav_verdict("file:///etc/passwd", false, false), Block);
    }

    #[test]
    fn hole_math() {
        let h = Hole { x: 10.4, y: 20.0, w: 100.5, h: 50.0, r: 6.0 };
        assert_eq!(hole_px(&h, 1.0, (0, 0)), (10, 20, 101, 50, 6));
        assert_eq!(hole_px(&h, 1.5, (5, 10)), (11, 20, 151, 75, 9));
        assert_eq!(hole_px(&h, 2.0, (0, 0)), (21, 40, 201, 100, 12));
    }

    #[test]
    fn bgra_downscale() {
        // 2x2, stride 12 (padding): white, red / blue, black.
        let src = [
            255, 255, 255, 255, 0, 0, 255, 255, 9, 9, 9, 9, //
            255, 0, 0, 255, 0, 0, 0, 255, 9, 9, 9, 9,
        ];
        assert_eq!(bgra_to_rgb_scaled(&src, 2, 2, 12, 2, 2).unwrap(), vec![255, 255, 255, 255, 0, 0, 0, 0, 255, 0, 0, 0]);
        // Box average of all four: r=(255+255+0+0)/4, g=(255+0+0+0)/4, b=(255+0+255+0)/4.
        assert_eq!(bgra_to_rgb_scaled(&src, 2, 2, 12, 1, 1).unwrap(), vec![127, 63, 127]);
        assert!(bgra_to_rgb_scaled(&src, 2, 2, 12, 3, 1).is_none());
        assert!(bgra_to_rgb_scaled(&src[..10], 2, 2, 12, 1, 1).is_none());
        assert!(bgra_to_rgb_scaled(&src, 2, 2, 7, 1, 1).is_none());
    }

    #[test]
    fn icon_links() {
        assert_eq!(find_icon_href(r#"<html><head><link rel="icon" href="/vite.svg" type="image/svg+xml">"#).as_deref(), Some("/vite.svg"));
        assert_eq!(find_icon_href("<LINK HREF='a.png' REL='Shortcut Icon'>").as_deref(), Some("a.png"));
        assert_eq!(
            find_icon_href(r#"<link rel="stylesheet" href="s.css"><link rel="apple-touch-icon" href="t.png"><link rel=icon href=/f.ico>"#).as_deref(),
            Some("/f.ico")
        );
        assert_eq!(find_icon_href(r#"<link rel="apple-touch-icon" href="t.png"><link data-href="x" rel="icon">"#), None);
        assert_eq!(find_icon_href("<p>no links</p>"), None);
    }

    #[test]
    fn probe_accepts_only_loopback() {
        for u in ["http://example.com:80", "http://192.168.1.10:3000", "http://10.0.0.1", "http://localhost.evil.com:80"] {
            assert!(probe_loopback(u).is_err(), "{u}");
        }
        assert!(probe_loopback("nope").is_err());
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert_eq!(probe_loopback(&format!("http://127.0.0.1:{port}")), Ok(true));
        assert_eq!(probe_loopback(&format!("http://localhost:{port}/x")), Ok(true));
        drop(l);
        assert_eq!(probe_loopback(&format!("http://127.0.0.1:{port}")), Ok(false));
        assert!(probe_loopback("http://[::1]:1").is_ok());
        assert!(probe_loopback("http://127.9.9.9:1").is_ok());
    }
}
