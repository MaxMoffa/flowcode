//! macOS side of the browser children (`browser_view.rs`): freeze-frame
//! snapshot and engine-level load/crash errors that wry does not report.
//!
//! Everything platform-specific lives in `imp` (macOS only, typed against
//! objc2 0.6.4, objc2-web-kit / objc2-app-kit / objc2-foundation 0.3.2,
//! block2 0.6.2, wry 0.55.1 - not compiled on the Windows dev machine).
//! The NSError -> `browser-view-error` kind mapping is plain code so it is
//! unit tested everywhere.

/// `kind` of the `browser-view-error` contract (same strings as
/// `kind_for_web_error` / `kind_for_message`) for an NSError. `None` = not an
/// error worth a page (cancelled load, a download took over the frame, a login
/// prompt was dismissed).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn kind_for_ns_error(domain: &str, code: i64) -> Option<&'static str> {
    match domain {
        "NSURLErrorDomain" => match code {
            // NSURLErrorCancelled, UserCancelledAuthentication, UserAuthenticationRequired.
            -999 | -1012 | -1013 => None,
            // CannotFindHost, DNSLookupFailed.
            -1003 | -1006 => Some("dns"),
            // CannotConnectToHost, NetworkConnectionLost.
            -1004 | -1005 => Some("refused"),
            // NotConnectedToInternet.
            -1009 => Some("offline"),
            // TimedOut.
            -1001 => Some("timeout"),
            // SecureConnectionFailed .. ClientCertificateRequired.
            -1206..=-1200 => Some("cert"),
            _ => Some("other"),
        },
        // WebKitErrorFrameLoadInterruptedByPolicyChange (102): downloads and
        // other policy decisions that replace the load.
        "WebKitErrorDomain" => match code {
            102 => None,
            _ => Some("other"),
        },
        _ => Some("other"),
    }
}

#[cfg(target_os = "macos")]
pub(crate) use imp::{attach, forget, snapshot_jpeg, snapshot_jpeg_async};

#[cfg(target_os = "macos")]
mod imp {
    use std::cell::Cell;
    use std::collections::HashMap;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::sync::{Mutex, MutexGuard, Once, OnceLock};
    use std::time::Duration;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor};
    use objc2_foundation::{NSDictionary, NSError, NSNumber, NSString};
    use objc2_web_kit::WKWebView;
    use tauri::webview::PlatformWebview;
    use tauri::AppHandle;

    use super::kind_for_ns_error;
    use crate::browser_view::emit_error;

    // ---- snapshot ---------------------------------------------------------

    /// Starts a visible-bounds snapshot of the page and JPEG-encodes it in the
    /// completion handler (main thread). Must run on the main thread
    /// (`with_webview`). `tx` gets `None` when anything fails.
    pub(crate) fn snapshot_jpeg(pw: PlatformWebview, tx: tokio::sync::oneshot::Sender<Option<Vec<u8>>>) {
        // SAFETY: on macOS `inner()` is the live WKWebView, and this runs on the main thread.
        let Some(view) = (unsafe { (pw.inner() as *const WKWebView).as_ref() }) else {
            let _ = tx.send(None);
            return;
        };
        let tx = Cell::new(Some(tx));
        let block = RcBlock::new(move |image: *mut NSImage, _error: *mut NSError| {
            if let Some(tx) = tx.take() {
                // SAFETY: WebKit passes a valid NSImage or nil.
                let jpeg = catch_unwind(AssertUnwindSafe(|| unsafe { image.as_ref() }.and_then(encode_jpeg))).ok().flatten();
                let _ = tx.send(jpeg);
            }
        });
        // SAFETY: nil configuration = the visible bounds; the block is retained by WebKit.
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &block) };
    }

    /// NSImage -> TIFF -> NSBitmapImageRep -> JPEG (quality 0.8).
    fn encode_jpeg(image: &NSImage) -> Option<Vec<u8>> {
        let tiff = image.TIFFRepresentation()?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
        let num = NSNumber::new_f64(0.8);
        let value: &AnyObject = &num;
        // SAFETY: a plain extern static of AppKit.
        let key: &NSString = unsafe { NSImageCompressionFactor };
        let props: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_slices(&[key], &[value]);
        // SAFETY: the properties dictionary holds the NSNumber this key expects.
        let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &props) }?;
        Some(data.to_vec())
    }

    /// Async wrapper for callers off the main thread (agent browser control):
    /// runs `snapshot_jpeg` through `with_webview`, waits at most 900 ms.
    pub(crate) async fn snapshot_jpeg_async(wv: &tauri::Webview) -> Option<Vec<u8>> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<u8>>>();
        wv.with_webview(move |pw| snapshot_jpeg(pw, tx)).ok()?;
        tokio::time::timeout(Duration::from_millis(900), rx).await.ok()?.ok().flatten()
    }

    // ---- load errors + web content crash ----------------------------------

    struct Entry {
        app: AppHandle,
        window: String,
        page_id: String,
        label: String,
    }

    /// WKWebView pointer -> its page. Filled at build, cleared on destroy.
    fn pages() -> MutexGuard<'static, HashMap<usize, Entry>> {
        static PAGES: OnceLock<Mutex<HashMap<usize, Entry>>> = OnceLock::new();
        PAGES.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lookup(view: *mut AnyObject) -> Option<(AppHandle, String, String)> {
        pages().get(&(view as usize)).map(|e| (e.app.clone(), e.window.clone(), e.page_id.clone()))
    }

    /// Drops the registry entries of a destroyed child.
    pub(crate) fn forget(label: &str) {
        pages().retain(|_, e| e.label != label);
    }

    /// Registers the child's WKWebView and makes sure wry's navigation
    /// delegate class reports load failures and crashes. Main thread.
    pub(crate) fn attach(pw: PlatformWebview, app: AppHandle, window: String, page_id: String, label: String) {
        let raw = pw.inner();
        // SAFETY: on macOS `inner()` is the live WKWebView, and this runs on the main thread.
        let Some(view) = (unsafe { (raw as *const WKWebView).as_ref() }) else { return };
        // SAFETY: plain property getter.
        let delegate: Option<Retained<AnyObject>> = unsafe { msg_send![view, navigationDelegate] };
        let Some(delegate) = delegate else { return };
        pages().insert(raw as usize, Entry { app, window, page_id, label });
        install_hooks(delegate.class());
        // WebKit decides which delegate methods exist when the delegate is
        // set, so the (same) delegate is set again now that the methods are
        // added; this is idempotent for later children.
        // SAFETY: setter taking the same object.
        let _: () = unsafe { msg_send![view, setNavigationDelegate: &*delegate] };
    }

    type FailFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject);
    type TerminateFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject);

    /// wry's original `webViewWebContentProcessDidTerminate:` IMP.
    static ORIG_TERMINATE: OnceLock<Imp> = OnceLock::new();

    /// Adds `didFailProvisionalNavigation` / `didFailNavigation` to wry's
    /// delegate class (it has neither) and wraps its existing
    /// `webViewWebContentProcessDidTerminate:` (wry only forwards that to
    /// tauri's handler, which reloads). One time per process: the delegate
    /// class is the same for every webview, the registry tells ours apart.
    fn install_hooks(cls: &'static AnyClass) {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            let cls_ptr = cls as *const AnyClass as *mut AnyClass;
            let fail_types = b"v@:@@@\0".as_ptr().cast();
            for (name, imp) in [
                (sel!(webView:didFailProvisionalNavigation:withError:), did_fail as FailFn),
                (sel!(webView:didFailNavigation:withError:), did_fail as FailFn),
            ] {
                if !cls.responds_to(name) {
                    // SAFETY: the IMP has the C signature of the selector (id, SEL, id, id, id).
                    unsafe {
                        objc2::ffi::class_addMethod(cls_ptr, name, std::mem::transmute::<FailFn, Imp>(imp), fail_types);
                    }
                }
            }

            let term = sel!(webViewWebContentProcessDidTerminate:);
            let term_fn: TerminateFn = did_terminate;
            // SAFETY: the IMP has the C signature of the selector (id, SEL, id).
            unsafe {
                let new_imp = std::mem::transmute::<TerminateFn, Imp>(term_fn);
                match cls.instance_method(term) {
                    Some(m) => {
                        let _ = ORIG_TERMINATE.set(m.set_implementation(new_imp));
                    }
                    None => {
                        let types = b"v@:@\0".as_ptr().cast();
                        objc2::ffi::class_addMethod(cls_ptr, term, new_imp, types);
                    }
                }
            }
        });
    }

    unsafe extern "C-unwind" fn did_fail(_this: *mut AnyObject, _cmd: Sel, view: *mut AnyObject, _nav: *mut AnyObject, error: *mut AnyObject) {
        let _ = catch_unwind(AssertUnwindSafe(|| report_failure(view, error)));
    }

    unsafe extern "C-unwind" fn did_terminate(this: *mut AnyObject, cmd: Sel, view: *mut AnyObject) {
        let ours = catch_unwind(AssertUnwindSafe(|| {
            let Some((app, window, page_id)) = lookup(view) else { return false };
            let url = view_url(view).unwrap_or_default();
            emit_error(&app, &window, &page_id, "crash", "WEB_CONTENT_PROCESS_TERMINATED", &url);
            true
        }))
        .unwrap_or(false);
        // Our children show the crash page (like Windows); only other webviews
        // (the app's own UI) keep tauri's reload.
        if !ours {
            if let Some(orig) = ORIG_TERMINATE.get() {
                // SAFETY: the stored IMP is wry's original with this signature.
                let f = unsafe { std::mem::transmute::<Imp, TerminateFn>(*orig) };
                unsafe { f(this, cmd, view) };
            }
        }
    }

    fn report_failure(view: *mut AnyObject, error: *mut AnyObject) {
        let Some((app, window, page_id)) = lookup(view) else { return };
        // SAFETY: WebKit passes a valid NSError.
        let Some(err) = (unsafe { (error as *const NSError).as_ref() }) else { return };
        let domain = err.domain().to_string();
        let code = err.code() as i64;
        let Some(kind) = kind_for_ns_error(&domain, code) else { return };
        let url = failing_url(err).or_else(|| view_url(view)).unwrap_or_default();
        emit_error(&app, &window, &page_id, kind, &format!("{domain}:{code}"), &url);
    }

    /// `NSErrorFailingURLStringKey` of the error's userInfo.
    fn failing_url(err: &NSError) -> Option<String> {
        let info = err.userInfo();
        let obj = info.objectForKey(&NSString::from_str("NSErrorFailingURLStringKey"))?;
        obj.downcast_ref::<NSString>().map(|s| s.to_string())
    }

    fn view_url(view: *mut AnyObject) -> Option<String> {
        // SAFETY: a registered pointer is a live WKWebView (main thread).
        let view = unsafe { (view as *const WKWebView).as_ref() }?;
        unsafe { view.URL() }.and_then(|u| u.absoluteString()).map(|s| s.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::kind_for_ns_error;

    #[test]
    fn maps_network_errors() {
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1003), Some("dns"));
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1004), Some("refused"));
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1009), Some("offline"));
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1001), Some("timeout"));
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1100), Some("other"));
    }

    #[test]
    fn maps_cert_range() {
        for c in -1206..=-1200 {
            assert_eq!(kind_for_ns_error("NSURLErrorDomain", c), Some("cert"));
        }
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1207), Some("other"));
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -1199), Some("other"));
    }

    #[test]
    fn ignores_interruptions() {
        assert_eq!(kind_for_ns_error("NSURLErrorDomain", -999), None);
        assert_eq!(kind_for_ns_error("WebKitErrorDomain", 102), None);
        assert_eq!(kind_for_ns_error("WebKitErrorDomain", 101), Some("other"));
        assert_eq!(kind_for_ns_error("SomethingElse", 5), Some("other"));
    }
}
