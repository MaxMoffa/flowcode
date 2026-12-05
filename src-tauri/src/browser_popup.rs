//! OAuth-style popups for the in-app browser.
//!
//! `browser_view` children deny `window.open` and forward the URL to the
//! frontend as a new tab. That breaks "Sign in with GitHub/Google" popups,
//! which need `window.opener` / `postMessage` back to the page. A popup-like
//! request therefore becomes a real, small top-level window (`fcp-N`) created
//! with the same engine objects as the opener (tauri `window_features`):
//!
//! * Windows: same WebView2 environment (`with_environment`),
//! * Linux: related view (`with_related_view`),
//! * macOS: the opener's `WKWebViewConfiguration` (`with_webview_configuration`).
//!
//! The popup shares the browser profile of the children (`browser-profile`
//! directory, macOS data store id), is owned by / transient for the app window
//! (stays above it, dies with it) and closes itself on `window.close()`.
//! It is not an app window (`menu_popup::is_app_window` is false for `fcp-*`),
//! so session save, leader election, memory watch, remote tabs and the
//! Destroyed cleanup all ignore it. Plain `target=_blank` links keep the
//! "new tab" behaviour.

use std::sync::atomic::{AtomicU64, Ordering};

use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

/// Label prefix of popup windows.
pub(crate) const LABEL_PREFIX: &str = "fcp-";

const MIN_SIZE: (f64, f64) = (400.0, 300.0);
const MAX_SIZE: (f64, f64) = (1200.0, 900.0);
/// Size used when only the URL hints at a login popup.
const DEFAULT_SIZE: (f64, f64) = (500.0, 650.0);

static COUNTER: AtomicU64 = AtomicU64::new(1);

/// Hosts that identify an auth page (hint only, used when the request carries no
/// window features). `(host, path prefix)`: a host starting with `*.` matches
/// any subdomain of it. Kept short on purpose.
const AUTH_HOSTS: &[(&str, &str)] = &[
    ("accounts.google.com", ""),
    ("github.com", "/login"),
    ("login.microsoftonline.com", ""),
    ("appleid.apple.com", ""),
    ("*.auth0.com", ""),
    ("*.okta.com", ""),
];

#[derive(Debug, PartialEq)]
pub(crate) enum Decision {
    /// Real popup window of this logical size.
    Popup { width: f64, height: f64 },
    /// Today's behaviour: deny + new tab.
    Tab,
}

fn is_auth_url(url: &Url) -> bool {
    let Some(host) = url.host_str() else { return false };
    let host = host.to_ascii_lowercase();
    AUTH_HOSTS.iter().any(|(h, path)| {
        let host_ok = match h.strip_prefix("*.") {
            Some(base) => host.len() > base.len() && host.ends_with(&format!(".{base}")),
            None => host == *h,
        };
        host_ok && url.path().starts_with(path)
    })
}

/// Clamps a requested content size into the allowed range.
pub(crate) fn clamp_size(width: f64, height: f64) -> (f64, f64) {
    let c = |v: f64, lo: f64, hi: f64| if v.is_finite() { v.clamp(lo, hi) } else { lo };
    (c(width, MIN_SIZE.0, MAX_SIZE.0), c(height, MIN_SIZE.1, MAX_SIZE.1))
}

/// Popup or tab: explicit size features, or a known auth page.
pub(crate) fn decide(url: &Url, size: Option<(f64, f64)>) -> Decision {
    match size {
        Some((w, h)) if w > 0.0 && h > 0.0 => {
            let (width, height) = clamp_size(w, h);
            Decision::Popup { width, height }
        }
        _ if is_auth_url(url) => Decision::Popup { width: DEFAULT_SIZE.0, height: DEFAULT_SIZE.1 },
        _ => Decision::Tab,
    }
}

/// Top-left (logical) that centres a `w x h` (logical) window on the parent
/// given in physical pixels.
fn centered(parent_pos: (i32, i32), parent_size: (u32, u32), scale: f64, w: f64, h: f64) -> (f64, f64) {
    let s = if scale > 0.0 { scale } else { 1.0 };
    let x = (parent_pos.0 as f64 + (parent_size.0 as f64 - w * s) / 2.0) / s;
    let y = (parent_pos.1 as f64 + (parent_size.1 as f64 - h * s) / 2.0) / s;
    (x, y)
}

/// Called by the browser child's `on_new_window` on the UI thread. `Some` when
/// the request became a popup window; `None` means "use the tab path".
pub(crate) fn try_popup(
    app: &AppHandle,
    parent_label: &str,
    url: &Url,
    features: NewWindowFeatures,
) -> Option<NewWindowResponse<tauri::Wry>> {
    let size = features.size().map(|s| (s.width, s.height));
    let Decision::Popup { width, height } = decide(url, size) else { return None };
    // `get_window`, not `get_webview_window`: a window with browser children is no WebviewWindow.
    let parent = app.get_window(parent_label)?;
    let label = format!("{LABEL_PREFIX}{}", COUNTER.fetch_add(1, Ordering::Relaxed));
    let title = url.host_str().unwrap_or("Flowcode").to_string();

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External("about:blank".parse().ok()?))
        // Per OS: environment / related view / webview configuration of the opener.
        .window_features(features)
        .title(title)
        .inner_size(width, height)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .devtools(false)
        .on_navigation(popup_navigation_allowed)
        // Downloads are not supported in a popup.
        .on_download(|_, _| false)
        .on_document_title_changed(|w, t| {
            if !t.trim().is_empty() {
                let _ = w.set_title(&t);
            }
        });
    if let Ok(dir) = app.path().app_local_data_dir() {
        builder = builder.data_directory(dir.join("browser-profile"));
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.data_store_identifier(crate::browser_view::MAC_STORE_ID);
    }
    if let (Ok(p), Ok(sz), Ok(sc)) = (parent.outer_position(), parent.outer_size(), parent.scale_factor()) {
        let (x, y) = centered((p.x, p.y), (sz.width, sz.height), sc, width, height);
        builder = builder.position(x, y);
    } else {
        builder = builder.center();
    }
    // Owner / parent as raw handles (never `&WebviewWindow` of an app window).
    #[cfg(windows)]
    if let Ok(h) = parent.hwnd() {
        builder = builder.owner_raw(windows::Win32::Foundation::HWND(h.0 as *mut std::ffi::c_void));
    }
    #[cfg(target_os = "macos")]
    if let Ok(ns) = parent.ns_window() {
        builder = builder.parent_raw(ns);
    }
    #[cfg(any(target_os = "linux", target_os = "freebsd", target_os = "dragonfly", target_os = "netbsd", target_os = "openbsd"))]
    if let Ok(g) = parent.gtk_window() {
        builder = builder.transient_for_raw(&g);
    }

    match builder.build() {
        Ok(window) => Some(NewWindowResponse::Create { window }),
        Err(e) => {
            eprintln!("[browser_popup] could not create the popup: {e}");
            None
        }
    }
}

/// Same policy as the browser children: http(s) pages of the open web only
/// (never the app's own origins). `about:blank` is where a popup starts.
fn popup_navigation_allowed(u: &Url) -> bool {
    let raw = u.as_str();
    if raw == "about:blank" {
        return true;
    }
    // Subframe loads reach this handler on macOS/Linux.
    if !cfg!(windows) {
        let l = raw.get(..16).unwrap_or(raw).to_ascii_lowercase();
        if l.starts_with("about:srcdoc") || l.starts_with("data:") || l.starts_with("blob:") || l.starts_with("javascript:") {
            return true;
        }
    }
    crate::browser_view::validate_url(raw).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        s.parse().unwrap()
    }

    #[test]
    fn size_features_make_a_popup() {
        assert_eq!(
            decide(&u("https://example.com/x"), Some((500.0, 600.0))),
            Decision::Popup { width: 500.0, height: 600.0 }
        );
    }

    #[test]
    fn plain_link_is_a_tab() {
        assert_eq!(decide(&u("https://example.com/x"), None), Decision::Tab);
        assert_eq!(decide(&u("https://github.com/rust-lang/rust"), None), Decision::Tab);
        assert_eq!(decide(&u("https://example.com/x"), Some((0.0, 0.0))), Decision::Tab);
    }

    #[test]
    fn auth_hosts_hint_a_popup() {
        for s in [
            "https://accounts.google.com/o/oauth2/auth",
            "https://github.com/login/oauth/authorize",
            "https://login.microsoftonline.com/common/oauth2",
            "https://appleid.apple.com/auth/authorize",
            "https://acme.auth0.com/authorize",
            "https://acme.okta.com/oauth2/v1/authorize",
        ] {
            assert!(matches!(decide(&u(s), None), Decision::Popup { .. }), "{s}");
        }
        assert_eq!(decide(&u("https://notauth0.com/"), None), Decision::Tab);
        assert_eq!(decide(&u("https://evil-okta.com/"), None), Decision::Tab);
    }

    #[test]
    fn size_is_clamped() {
        assert_eq!(clamp_size(10.0, 10.0), (400.0, 300.0));
        assert_eq!(clamp_size(5000.0, 5000.0), (1200.0, 900.0));
        assert_eq!(clamp_size(600.0, 500.0), (600.0, 500.0));
        assert_eq!(clamp_size(f64::NAN, 500.0), (400.0, 500.0));
        assert_eq!(
            decide(&u("https://example.com"), Some((9999.0, 1.0))),
            Decision::Popup { width: 1200.0, height: 300.0 }
        );
    }

    #[test]
    fn centering() {
        let (x, y) = centered((100, 50), (1000, 800), 1.0, 400.0, 300.0);
        assert_eq!((x, y), (400.0, 300.0));
        let (x, y) = centered((200, 100), (2000, 1600), 2.0, 400.0, 300.0);
        assert_eq!((x, y), (400.0, 300.0));
    }

    #[test]
    fn popup_is_not_an_app_window() {
        assert!(!crate::menu_popup::is_app_window("fcp-1"));
    }
}
