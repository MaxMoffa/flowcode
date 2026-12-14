//! "Page under the interface" (browser parity plan, phase 3 variant C) for
//! macOS and Linux: the in-app browser's native child (`fcb-*`, see
//! browser_view.rs) is stacked BELOW the window's own webview instead of above
//! it. The app webview is transparent (tauri.conf.json `transparent`), and the
//! frontend (src/browser/useUnderlay.ts) paints nothing over the viewport, so
//! the live page shows through while every DOM element drawn over it (menus,
//! dropdowns, dialogs, shadows) stays on top. Input in the viewport goes to the
//! page through a "pass-through region" the frontend sends: the viewport rect
//! minus the boxes of the DOM overlays over it.
//!
//! * Linux: browser_view.rs `linux_float` builds `GtkOverlay { main webview,
//!   GtkFixed(children) }`. In underlay mode the overlay becomes
//!   `GtkOverlay { empty GtkBox, [GtkFixed(children), main webview] }`: the
//!   children's layer under the main webview (an empty base child, so the
//!   GtkFixed's child extents never become the window's minimum size). The main
//!   webview is a pass-through overlay child whose own GdkWindow gets an input
//!   shape (full window minus the region): GDK's client-side event delivery
//!   then hands those points to the window below (the page).
//! * macOS: the child NSView is re-stacked right below the main WKWebView in
//!   their common superview (`sortSubviewsUsingFunction:context:`, a reorder
//!   without removing the views), and `hitTest:` of the main webview's class is
//!   overridden at runtime: inside the region it answers nil, so the superview's
//!   hit test goes on to the sibling below (the page).
//! * Windows: nothing here (WebView2 children cannot sit under a transparent
//!   WebView2); the commands reject, the frontend keeps freeze frame + holes.
//!
//! Mode is per window (`browser_view_set_underlay`), off by default: with it off
//! nothing in this module runs and browser_view.rs behaves as before.

use serde::Deserialize;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::collections::HashSet;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::sync::Mutex;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::time::Duration;
use tauri::Window;

/// A box in CSS px of the app window's page (clientX/clientY space); same shape as
/// browser_view.rs `Hole` / the frontend's `HoleRect`. `r` (corner radius) is ignored
/// for input.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct PassRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    #[serde(default)]
    #[allow(dead_code)]
    r: f64,
}

/// A rectangle as (left, top, right, bottom).
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
struct Edges {
    l: f64,
    t: f64,
    r: f64,
    b: f64,
}

#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
impl Edges {
    fn of(p: &PassRect) -> Option<Edges> {
        let ok = [p.x, p.y, p.w, p.h].iter().all(|v| v.is_finite());
        (ok && p.w > 0.0 && p.h > 0.0).then_some(Edges { l: p.x, t: p.y, r: p.x + p.w, b: p.y + p.h })
    }
    fn intersect(&self, o: &Edges) -> Option<Edges> {
        let e = Edges { l: self.l.max(o.l), t: self.t.max(o.t), r: self.r.min(o.r), b: self.b.min(o.b) };
        (e.r > e.l && e.b > e.t).then_some(e)
    }
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.l && x < self.r && y >= self.t && y < self.b
    }
    /// Integer (x, y, w, h). `grow` rounds outwards (an overlay keeps every pixel it
    /// touches), otherwise to the nearest pixel.
    fn to_int(self, grow: bool) -> (i32, i32, i32, i32) {
        let (l, t, r, b) = if grow {
            (self.l.floor(), self.t.floor(), self.r.ceil(), self.b.ceil())
        } else {
            (self.l.round(), self.t.round(), self.r.round(), self.b.round())
        };
        (l as i32, t as i32, (r - l).max(0.0) as i32, (b - t).max(0.0) as i32)
    }
}

/// Where input goes to the page: inside `pass`, outside every `exclude` box. In the
/// app webview's own coordinates (CSS px = AppKit points = GDK logical px at zoom 1).
#[derive(Clone, Debug, Default, PartialEq)]
#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
struct Region {
    pass: Option<Edges>,
    exclude: Vec<Edges>,
}

#[cfg_attr(not(any(target_os = "linux", target_os = "macos")), allow(dead_code))]
impl Region {
    /// An empty / invalid rect means no pass-through; exclude boxes are clipped to it.
    fn from_css(rect: Option<&PassRect>, exclude: &[PassRect]) -> Region {
        let Some(pass) = rect.and_then(Edges::of) else { return Region::default() };
        let exclude = exclude.iter().filter_map(Edges::of).filter_map(|e| e.intersect(&pass)).collect();
        Region { pass: Some(pass), exclude }
    }
    fn contains(&self, x: f64, y: f64) -> bool {
        self.pass.is_some_and(|p| p.contains(x, y)) && !self.exclude.iter().any(|e| e.contains(x, y))
    }
}

/// AppKit point in the main webview's own coordinates → CSS px (top-left origin).
/// A non-flipped view counts y from the bottom.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn css_point(x: f64, y: f64, origin: (f64, f64), height: f64, flipped: bool) -> (f64, f64) {
    let (lx, ly) = (x - origin.0, y - origin.1);
    (lx, if flipped { ly } else { height - ly })
}

/// The new back-to-front order of a superview's subviews: `children` (those present)
/// right below `main` (`below`) or right above it, everything else in place.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn restack(current: &[usize], main: usize, children: &[usize], below: bool) -> Vec<usize> {
    if !current.contains(&main) {
        return current.to_vec();
    }
    let moving: Vec<usize> = current.iter().copied().filter(|v| children.contains(v) && *v != main).collect();
    let mut out: Vec<usize> = current.iter().copied().filter(|v| !moving.contains(v)).collect();
    let at = out.iter().position(|v| *v == main).unwrap_or(0) + usize::from(!below);
    out.splice(at..at, moving);
    out
}

/// Windows whose browser children are stacked under the app webview.
#[cfg(any(target_os = "linux", target_os = "macos"))]
static ON: std::sync::LazyLock<Mutex<HashSet<String>>> = std::sync::LazyLock::new(Default::default);

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
const REPLY_TIMEOUT: Duration = Duration::from_secs(3);

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn is_on(window: &str) -> bool {
    lock(&ON).contains(window)
}

/// Hook for browser_view.rs `build_child`, after the child is placed: in underlay
/// mode it goes under the app webview right away. Fire and forget.
pub(crate) fn child_built(window: &Window) {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if is_on(window.label()) {
        // A failed arrange used to vanish here: tell the frontend so it falls back to the freeze frame.
        let w = window.clone();
        let rx = sync(window, true);
        tauri::async_runtime::spawn(async move {
            use tauri::Emitter;
            let failed = match rx {
                Ok(rx) => !matches!(tokio::time::timeout(REPLY_TIMEOUT, rx).await, Ok(Ok(Ok(())))),
                Err(_) => true,
            };
            if failed {
                let _ = w.emit("browser-underlay-broken", ());
            }
        });
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let _ = window;
}

/// Switches underlay mode for the calling window. Rejects where unsupported (Windows,
/// or a Linux webview without its own GdkWindow): the frontend then keeps the
/// freeze frame for the session.
#[tauri::command]
pub async fn browser_view_set_underlay(window: Window, on: bool) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let label = window.label().to_string();
        if on {
            lock(&ON).insert(label.clone());
        } else {
            lock(&ON).remove(&label);
        }
        let rx = sync(&window, on)?;
        let answer = match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
            Ok(Ok(a)) => a,
            Ok(Err(_)) => Err("underlay request dropped".to_string()),
            Err(_) => Err("the window did not answer in time".to_string()),
        };
        if answer.is_err() && on {
            lock(&ON).remove(&label);
            let _ = sync(&window, false);
        }
        answer
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = window;
        if on {
            Err("unsupported on this platform".into())
        } else {
            Ok(())
        }
    }
}

/// Sets where input in the calling window goes to the page under it: `rect` (the
/// browser viewport, client CSS px; none / empty = nowhere) minus `exclude` (the
/// DOM overlays over it). Ignored while the window is not in underlay mode.
#[tauri::command]
pub async fn browser_view_set_passthrough(
    window: Window,
    webview: tauri::Webview,
    rect: Option<PassRect>,
    exclude: Vec<PassRect>,
) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        // Only the window's own webview (children have no IPC at all, see browser_view.rs).
        if webview.label() != window.label() {
            return Err("not the window's webview".into());
        }
        let region = if is_on(window.label()) { Region::from_css(rect.as_ref(), &exclude) } else { Region::default() };
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        webview
            .with_webview(move |pw| {
                let _ = tx.send(platform::set_region(pw, region));
            })
            .map_err(|e| e.to_string())?;
        match tokio::time::timeout(REPLY_TIMEOUT, rx).await {
            Ok(answer) => answer.map_err(|_| "pass-through request dropped".to_string())?,
            Err(_) => Err("the window did not apply the pass-through in time".to_string()),
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (window, webview, rect, exclude);
        Err("unsupported on this platform".into())
    }
}

/// Puts the window's browser children under (`on`) or back over its app webview.
/// Runs on the main thread; the receiver gets the outcome.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn sync(window: &Window, on: bool) -> Result<tokio::sync::oneshot::Receiver<Result<(), String>>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let webviews = window.webviews();
    let main = webviews.iter().find(|w| w.label() == window.label()).ok_or("the window has no webview")?;
    #[cfg(target_os = "linux")]
    {
        main.with_webview(move |pw| {
            let _ = tx.send(platform::arrange(pw, on));
        })
        .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        use std::sync::Arc;
        // `with_webview` closures run on the main thread in the order they were
        // queued: the children's pointers are collected before the last one restacks.
        let children: Arc<Mutex<Vec<usize>>> = Arc::default();
        for c in webviews.iter().filter(|w| w.label().starts_with("fcb-")) {
            let list = children.clone();
            let _ = c.with_webview(move |pw| lock(&list).push(pw.inner() as usize));
        }
        main.with_webview(move |pw| {
            let list = lock(&children).clone();
            let _ = tx.send(platform::arrange(pw, on, &list));
        })
        .map_err(|e| e.to_string())?;
    }
    Ok(rx)
}

#[cfg(target_os = "linux")]
mod platform {
    use super::Region;
    use gtk::prelude::*;

    // Widget names given by browser_view.rs `linux_float` (kept in step by hand).
    const FIXED: &str = "flowcode-browser-fixed";
    const OVERLAY: &str = "flowcode-browser-overlay";
    /// Our empty base child of the overlay in underlay mode.
    const BASE: &str = "flowcode-browser-underlay-base";
    /// Bigger than any window: the input shape's "everything".
    const ALL: i32 = 1 << 20;

    fn our_overlay(main: &gtk::Widget) -> Option<gtk::Overlay> {
        main.parent()
            .and_then(|p| p.downcast::<gtk::Overlay>().ok())
            .filter(|o| o.widget_name() == OVERLAY)
    }

    /// Main thread. Before the first page the main webview still sits in the window's
    /// GtkBox (no overlay yet): `child_built` arranges once `linux_float` made it.
    pub(super) fn arrange(pw: tauri::webview::PlatformWebview, on: bool) -> Result<(), String> {
        let main: gtk::Widget = pw.inner().upcast();
        // The input shape needs the webview's own GdkWindow; without one GTK would
        // shape the parent's (possibly the whole toplevel).
        if on && !main.has_window() {
            return Err("the app webview has no window of its own".into());
        }
        let Some(overlay) = our_overlay(&main) else { return Ok(()) };
        let fixed = overlay.children().into_iter().find(|c| c.widget_name() == FIXED);
        let base = overlay.child();
        let main_is_base = base.as_ref() == Some(&main);
        if on && main_is_base {
            overlay.remove(&main);
            let filler = gtk::Box::new(gtk::Orientation::Vertical, 0);
            filler.set_widget_name(BASE);
            overlay.add(&filler);
            main.set_halign(gtk::Align::Fill);
            main.set_valign(gtk::Align::Fill);
            overlay.add_overlay(&main);
            // Pass-through: the overlay's own child window lets events reach what is
            // below; the webview's GdkWindow still takes them, except outside its input shape.
            overlay.set_overlay_pass_through(&main, true);
            if let Some(f) = &fixed {
                overlay.reorder_overlay(f, 0);
            }
            filler.show();
            main.show();
            main.grab_focus();
        } else if !on && !main_is_base {
            main.input_shape_combine_region(None);
            overlay.remove(&main);
            if let Some(b) = base {
                overlay.remove(&b);
            }
            overlay.add(&main);
            main.show();
            main.grab_focus();
        }
        Ok(())
    }

    /// Main thread: input shape of the app webview = everything minus the region.
    pub(super) fn set_region(pw: tauri::webview::PlatformWebview, region: Region) -> Result<(), String> {
        let main: gtk::Widget = pw.inner().upcast();
        let stacked_over = our_overlay(&main).is_some_and(|o| o.child().as_ref() != Some(&main));
        if !main.has_window() {
            return Err("the app webview has no window of its own".into());
        }
        let Some(pass) = region.pass.filter(|_| stacked_over) else {
            main.input_shape_combine_region(None);
            return Ok(());
        };
        let rect = |(x, y, w, h): (i32, i32, i32, i32)| gtk::cairo::RectangleInt::new(x, y, w, h);
        let shape = gtk::cairo::Region::create_rectangle(&rect((0, 0, ALL, ALL)));
        shape.subtract_rectangle(&rect(pass.to_int(false))).map_err(|e| e.to_string())?;
        for e in &region.exclude {
            shape.union_rectangle(&rect(e.to_int(true))).map_err(|e| e.to_string())?;
        }
        main.input_shape_combine_region(Some(&shape));
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{css_point, lock, restack, Region};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{msg_send, sel, Encode, Encoding};
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::Mutex;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Point {
        x: f64,
        y: f64,
    }
    unsafe impl Encode for Point {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Size {
        w: f64,
        h: f64,
    }
    unsafe impl Encode for Size {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Rect {
        origin: Point,
        size: Size,
    }
    unsafe impl Encode for Rect {
        const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
    }

    type HitTest = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, Point) -> *mut AnyObject;

    /// App webview (WKWebView pointer) → (its NSWindow pointer, region). The window
    /// pointer guards against a freed webview whose address got reused.
    static REGIONS: std::sync::LazyLock<Mutex<HashMap<usize, (usize, Region)>>> = std::sync::LazyLock::new(Default::default);
    /// Classes whose `hitTest:` we replaced → the implementation we call through to.
    static ORIGINALS: Mutex<Vec<(usize, Imp)>> = Mutex::new(Vec::new());

    /// Main thread. Installs the hit test override (on) and restacks the children.
    pub(super) fn arrange(pw: tauri::webview::PlatformWebview, on: bool, children: &[usize]) -> Result<(), String> {
        let main = pw.inner() as *mut AnyObject;
        if main.is_null() {
            return Err("no app webview".into());
        }
        unsafe {
            if on {
                install(main)?;
            } else {
                lock(&REGIONS).remove(&(main as usize));
            }
            restack_children(main, children, on);
        }
        Ok(())
    }

    /// Main thread: stores the region the hit test override reads.
    pub(super) fn set_region(pw: tauri::webview::PlatformWebview, region: Region) -> Result<(), String> {
        let main = pw.inner() as usize;
        let mut map = lock(&REGIONS);
        if region.pass.is_some() {
            map.insert(main, (pw.ns_window() as usize, region));
        } else {
            map.remove(&main);
        }
        Ok(())
    }

    /// Replaces `hitTest:` on the app webview's class (wry's WryWebView). `[obj class]`
    /// rather than `object_getClass`: a KVO-observed object reports its real class
    /// there, not the dynamic NSKVONotifying_ subclass.
    unsafe fn install(main: *mut AnyObject) -> Result<(), String> {
        let cls: *const AnyClass = msg_send![main, class];
        if cls.is_null() {
            return Err("no class for the app webview".into());
        }
        let mut originals = lock(&ORIGINALS);
        if originals.iter().any(|(c, _)| *c == cls as usize) {
            return Ok(());
        }
        let sel = sel!(hitTest:);
        let method = objc2::ffi::class_getInstanceMethod(cls, sel);
        if method.is_null() {
            return Err("the app webview has no hitTest:".into());
        }
        let Some(inherited) = objc2::ffi::method_getImplementation(method) else {
            return Err("hitTest: has no implementation".into());
        };
        let types = objc2::ffi::method_getTypeEncoding(method);
        let ours: Imp = std::mem::transmute::<HitTest, Imp>(hit_test);
        // Not defined by the class itself: add ours, calling through to the inherited
        // one (WKWebView's). Defined by it: swap, keeping its implementation.
        let original = if objc2::ffi::class_addMethod(cls as *mut AnyClass, sel, ours, types).as_bool() {
            inherited
        } else {
            objc2::ffi::method_setImplementation(method, ours).unwrap_or(inherited)
        };
        originals.push((cls as usize, original));
        Ok(())
    }

    /// The replaced implementation for `this`'s class (or the nearest superclass we patched).
    unsafe fn original_for(this: *mut AnyObject) -> Option<Imp> {
        let originals = lock(&ORIGINALS);
        let mut cls = objc2::ffi::object_getClass(this);
        while !cls.is_null() {
            if let Some((_, imp)) = originals.iter().find(|(c, _)| *c == cls as usize) {
                return Some(*imp);
            }
            cls = objc2::ffi::class_getSuperclass(cls);
        }
        None
    }

    /// Whether `point` (in `this`'s superview coordinates, as `hitTest:` gets it) lies in
    /// the pass-through region of this app webview.
    unsafe fn passes(this: *mut AnyObject, point: Point) -> bool {
        let entry = lock(&REGIONS).get(&(this as usize)).cloned();
        let Some((window, region)) = entry else { return false };
        let own_window: *mut AnyObject = msg_send![this, window];
        if own_window as usize != window {
            return false;
        }
        let sup: *mut AnyObject = msg_send![this, superview];
        if sup.is_null() {
            return false;
        }
        let local: Point = msg_send![this, convertPoint: point, fromView: sup];
        let bounds: Rect = msg_send![this, bounds];
        let flipped: Bool = msg_send![this, isFlipped];
        let (x, y) = css_point(local.x, local.y, (bounds.origin.x, bounds.origin.y), bounds.size.h, flipped.as_bool());
        region.contains(x, y)
    }

    /// `hitTest:` of the app webview: nil inside the pass-through region, so the
    /// superview's hit test goes on to the page's view stacked below.
    unsafe extern "C-unwind" fn hit_test(this: *mut AnyObject, sel: Sel, point: Point) -> *mut AnyObject {
        if passes(this, point) {
            return std::ptr::null_mut();
        }
        match original_for(this) {
            Some(imp) => {
                let f = std::mem::transmute::<Imp, HitTest>(imp);
                f(this, sel, point)
            }
            None => std::ptr::null_mut(),
        }
    }

    extern "C" fn by_rank(a: *mut AnyObject, b: *mut AnyObject, ctx: *mut c_void) -> isize {
        // SAFETY: `ctx` is the `&Vec<usize>` passed by `restack_children`, alive for the call.
        let order = unsafe { &*(ctx as *const Vec<usize>) };
        let rank = |v: *mut AnyObject| order.iter().position(|o| *o == v as usize).unwrap_or(usize::MAX);
        rank(a).cmp(&rank(b)) as isize
    }

    /// Children right below (`below`) or right above the app webview in their common
    /// superview. A sort reorders without taking the views out of the window.
    unsafe fn restack_children(main: *mut AnyObject, children: &[usize], below: bool) {
        let sup: *mut AnyObject = msg_send![main, superview];
        if sup.is_null() {
            return;
        }
        let subs: *mut AnyObject = msg_send![sup, subviews];
        if subs.is_null() {
            return;
        }
        let n: usize = msg_send![subs, count];
        let mut current = Vec::with_capacity(n);
        for i in 0..n {
            let v: *mut AnyObject = msg_send![subs, objectAtIndex: i];
            current.push(v as usize);
        }
        let wanted = restack(&current, main as usize, children, below);
        if wanted == current {
            return;
        }
        let cmp: extern "C" fn(*mut AnyObject, *mut AnyObject, *mut c_void) -> isize = by_rank;
        let ctx = &wanted as *const Vec<usize> as *mut c_void;
        let _: () = msg_send![sup, sortSubviewsUsingFunction: cmp, context: ctx];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pr(x: f64, y: f64, w: f64, h: f64) -> PassRect {
        PassRect { x, y, w, h, r: 0.0 }
    }

    #[test]
    fn region_from_css() {
        assert_eq!(Region::from_css(None, &[pr(0.0, 0.0, 5.0, 5.0)]), Region::default());
        assert_eq!(Region::from_css(Some(&pr(10.0, 10.0, 0.0, 50.0)), &[]), Region::default());
        assert_eq!(Region::from_css(Some(&pr(f64::NAN, 10.0, 5.0, 50.0)), &[]), Region::default());
        let r = Region::from_css(Some(&pr(100.0, 50.0, 400.0, 300.0)), &[pr(80.0, 40.0, 60.0, 30.0), pr(0.0, 0.0, 10.0, 10.0)]);
        assert_eq!(r.pass, Some(Edges { l: 100.0, t: 50.0, r: 500.0, b: 350.0 }));
        // Clipped to the viewport; the box outside it is dropped.
        assert_eq!(r.exclude, vec![Edges { l: 100.0, t: 50.0, r: 140.0, b: 70.0 }]);
    }

    #[test]
    fn region_contains() {
        let r = Region::from_css(Some(&pr(100.0, 50.0, 400.0, 300.0)), &[pr(120.0, 60.0, 50.0, 50.0)]);
        assert!(r.contains(300.0, 200.0));
        assert!(r.contains(100.0, 50.0));
        assert!(!r.contains(500.0, 200.0));
        assert!(!r.contains(99.9, 200.0));
        assert!(!r.contains(130.0, 70.0));
        assert!(!Region::default().contains(300.0, 200.0));
    }

    #[test]
    fn int_rects() {
        let e = Edges { l: 10.4, t: 20.6, r: 110.5, b: 60.2 };
        assert_eq!(e.to_int(false), (10, 21, 101, 39));
        assert_eq!(e.to_int(true), (10, 20, 101, 41));
    }

    #[test]
    fn appkit_points() {
        // Non-flipped view 600 high: y counts from the bottom.
        assert_eq!(css_point(10.0, 590.0, (0.0, 0.0), 600.0, false), (10.0, 10.0));
        assert_eq!(css_point(10.0, 590.0, (0.0, 0.0), 600.0, true), (10.0, 590.0));
        assert_eq!(css_point(15.0, 25.0, (5.0, 5.0), 600.0, true), (10.0, 20.0));
    }

    #[test]
    fn restack_order() {
        // effect view 1, main 2, children 3 and 4, something else 5 on top.
        let cur = [1, 2, 3, 5, 4];
        assert_eq!(restack(&cur, 2, &[3, 4], true), vec![1, 3, 4, 2, 5]);
        assert_eq!(restack(&[1, 3, 4, 2, 5], 2, &[3, 4], false), vec![1, 2, 3, 4, 5]);
        // Already in place, unknown children, no main: unchanged.
        assert_eq!(restack(&[1, 3, 2], 2, &[3], true), vec![1, 3, 2]);
        assert_eq!(restack(&[1, 2], 2, &[9], true), vec![1, 2]);
        assert_eq!(restack(&[1, 3], 2, &[3], true), vec![1, 3]);
    }
}
