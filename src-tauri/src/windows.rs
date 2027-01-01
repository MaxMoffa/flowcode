//! Extra Flowcode windows - opened by dragging a tab out of one (or by
//! session restore bringing back more than one) - and the cursor hit-testing
//! that tells a tab drop which window it landed on.

use std::collections::HashMap;
use std::sync::Mutex;

use flowcode_shared::i18n::tr;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::pty::PtyState;
use crate::util::lock;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window};

/// What each new window starts with, keyed by its label - taken once by the
/// window itself when its frontend boots (`window_take_init`): the tab
/// dragged into it, or the tabs a restored session (or a revival, see
/// webview_health.rs) gives it.
#[derive(Default)]
pub struct WindowInits(Mutex<HashMap<String, Value>>);

impl WindowInits {
    /// What the window's next page load starts with (see webview_health.rs).
    pub fn set(&self, label: &str, init: Value) {
        lock(&self.0).insert(label.to_string(), init);
    }

    pub fn forget(&self, label: &str) {
        lock(&self.0).remove(label);
    }

    /// The `tabs` of a revival the window's page never took (it died first).
    pub fn pending_tabs(&self, label: &str) -> Option<Value> {
        lock(&self.0).get(label).and_then(|init| init.get("tabs")).cloned()
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Placement {
    /// Where a dragged-out tab was dropped, sized like the window it left.
    AtCursor,
    /// A restored window's saved outer bounds, in physical pixels.
    Bounds { x: i32, y: i32, width: u32, height: u32 },
}

const GETTER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Where a window has to sit for the cursor to land on its first tab, as if
/// the tab had been carried there. `None` when the cursor cannot be read in time.
async fn under_cursor(app: &AppHandle, scale: f64) -> Option<PhysicalPosition<i32>> {
    let app = app.clone();
    let cursor = crate::browser_view::off_runtime_guarded("cursor".into(), GETTER_TIMEOUT, "reading the cursor", move || {
        app.cursor_position().map_err(|e| e.to_string())
    })
    .await
    .ok()?;
    Some(spot_for(cursor, scale))
}

fn spot_for(cursor: PhysicalPosition<f64>, scale: f64) -> PhysicalPosition<i32> {
    PhysicalPosition::new((cursor.x - 110.0 * scale).round() as i32, (cursor.y - 18.0 * scale).round() as i32)
}

/// Whether any monitor still shows the point - saved bounds from a monitor
/// unplugged since would otherwise open a window nobody can see. On a timeout
/// the saved position is trusted.
async fn on_some_monitor(app: &AppHandle, x: i32, y: i32) -> bool {
    let app = app.clone();
    let monitors = crate::browser_view::off_runtime_guarded("monitors".into(), GETTER_TIMEOUT, "listing monitors", move || {
        app.available_monitors().map_err(|e| e.to_string())
    })
    .await;
    match monitors {
        Ok(monitors) => monitors.iter().any(|m| {
            let (p, s) = (m.position(), m.size());
            x >= p.x && y >= p.y && x < p.x + s.width as i32 && y < p.y + s.height as i32
        }),
        Err(_) => true,
    }
}

/// Builds the app window `label`, hidden until it is placed. `main` is the one
/// declared in tauri.conf.json.
pub(crate) fn build_app_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let builder = if label == "main" {
        let config = app.config().app.windows.first().ok_or("tauri.conf.json declares no window")?;
        WebviewWindowBuilder::from_config(app, config).map_err(|e| e.to_string())?
    } else {
        WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
            .title("Flowcode")
            .inner_size(1100.0, 700.0)
            // Same floor as tauri.conf.json: the narrow layout is designed for it.
            .min_inner_size(380.0, 480.0)
            .transparent(true)
            .decorations(false)
            .shadow(false)
            // The `devtools` cargo feature (browser_view.rs) would otherwise turn
            // devtools on in release for the app's own windows.
            .devtools(cfg!(debug_assertions))
    };
    let window = builder.visible(false).build().map_err(|e| e.to_string())?;
    // The `unstable` tauri feature (needed for the native browser child
    // webviews) builds every window's own webview as a "child" one, and Tauri
    // then skips attaching the invisible resize borders undecorated windows
    // need on Windows: the window could not be resized from its edges.
    // Re-setting `resizable` attaches them.
    #[cfg(target_os = "windows")]
    let _ = window.set_resizable(true);
    Ok(window)
}

/// Puts a window at saved outer bounds, or centres it when no monitor shows them.
async fn place_at(app: &AppHandle, window: &WebviewWindow, x: i32, y: i32, width: u32, height: u32) {
    let _ = window.set_size(PhysicalSize::new(width, height));
    if on_some_monitor(app, x + 40, y + 20).await {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    } else {
        let _ = window.center();
    }
}

/// Where a window was before it is built again (webview_health.rs).
#[cfg(windows)]
pub(crate) struct Placed {
    bounds: Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>,
    maximized: bool,
    minimized: bool,
}

/// Reads `window`'s place. It is about to be destroyed, so it is restored first
/// to know the bounds under a minimized or maximized state. Not for the main thread.
#[cfg(windows)]
pub(crate) fn placed_of(window: &Window) -> Placed {
    let minimized = window.is_minimized().unwrap_or(false);
    if minimized {
        let _ = window.unminimize();
    }
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized {
        let _ = window.unmaximize();
    }
    let bounds = window.outer_position().ok().zip(window.inner_size().ok());
    Placed { bounds, maximized, minimized }
}

/// Places and shows a rebuilt window. Not for the main thread or the runtime.
#[cfg(windows)]
pub(crate) fn show_at(app: &AppHandle, window: &WebviewWindow, placed: &Placed) {
    if let Some((position, size)) = placed.bounds {
        tauri::async_runtime::block_on(place_at(app, window, position.x, position.y, size.width, size.height));
    }
    if placed.maximized {
        let _ = window.maximize();
    }
    flowcode_shared::apply_window_chrome(&window.as_ref().window());
    let _ = window.show();
    if placed.minimized {
        let _ = window.minimize();
    }
}

#[tauri::command]
pub async fn window_open(
    app: AppHandle,
    window: Window,
    inits: State<'_, WindowInits>,
    init: Value,
    placement: Placement,
) -> Result<String, String> {
    let label = format!("win-{}", uuid::Uuid::new_v4().simple());
    lock(&inits.0).insert(label.clone(), init);
    let new = build_app_window(&app, &label).map_err(|e| {
        inits.forget(&label);
        e
    })?;
    match placement {
        Placement::AtCursor => {
            let w = window.clone();
            let size = crate::browser_view::off_runtime_guarded(
                format!("outer:{}", window.label()),
                GETTER_TIMEOUT,
                "reading the window size",
                move || w.outer_size().map_err(|e| e.to_string()),
            )
            .await;
            if let Ok(size) = size {
                let _ = new.set_size(size);
            }
            let w = window.clone();
            let scale = crate::browser_view::off_runtime_guarded(
                format!("scale-open:{}", window.label()),
                GETTER_TIMEOUT,
                "reading the scale",
                move || w.scale_factor().map_err(|e| e.to_string()),
            )
            .await
            .unwrap_or(1.0);
            if let Some(pos) = under_cursor(&app, scale).await {
                let _ = new.set_position(pos);
            }
        }
        Placement::Bounds { x, y, width, height } => place_at(&app, &new, x, y, width, height).await,
    }
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    flowcode_shared::apply_window_chrome(&new.as_ref().window());
    let _ = new.show();
    let _ = new.set_focus();
    Ok(label)
}

/// The calling window's starting content, if it was opened by `window_open` or
/// its page is starting again after a crash. A revival also gets what is still
/// running for the window, as of now.
#[tauri::command]
pub fn window_take_init(app: AppHandle, window: Window, inits: State<'_, WindowInits>) -> Option<Value> {
    let label = window.label();
    let mut init = lock(&inits.0).remove(label)?;
    if init.get("revive").and_then(Value::as_bool) == Some(true) {
        init["live"] = json!({
            "terminals": app.state::<PtyState>().owned_by(label),
            "chats": app.state::<crate::chat::ChatState>().live_of(label),
        });
    }
    Some(init)
}

/// Ends the terminals and chats a revived page has no place for. Only the
/// calling window's own.
#[tauri::command]
pub async fn window_release_live(app: AppHandle, window: Window, pty_ids: Vec<String>, chat_ids: Vec<String>) -> Result<(), String> {
    let label = window.label().to_string();
    crate::blocking(move || {
        app.state::<PtyState>().kill_owned(&label, &pty_ids);
        app.state::<crate::chat::ChatState>().release(&app, &label, &chat_ids);
        Ok(())
    })
    .await
}

/// Moves the calling window under the cursor - dragging a window's only tab
/// out of it just carries the whole window along.
#[tauri::command]
pub fn window_move_to_cursor(app: AppHandle, window: Window) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    // Sync command: runs on the main thread, where the getter answers directly.
    let pos = app
        .cursor_position()
        .map(|c| spot_for(c, scale))
        .map_err(|_| tr("posizione del cursore non disponibile", "cursor position unavailable"))?;
    window.set_position(pos).map_err(|e| e.to_string())
}

/// The Flowcode window under the cursor right now, and where the cursor is
/// inside it (CSS pixels, relative to its page) - so a dropped tab can land in
/// the right window, at the right spot in its tab strip.
#[derive(Serialize)]
pub struct CursorTarget {
    label: Option<String>,
    x: f64,
    y: f64,
}

#[tauri::command]
pub fn window_at_cursor(app: AppHandle) -> Result<CursorTarget, String> {
    let cursor = app.cursor_position().map_err(|e| e.to_string())?;
    // A menu popup is not a drop target.
    let windows: HashMap<String, Window> = app.windows().into_iter().filter(|(l, _)| crate::menu_popup::is_app_window(l)).collect();
    let hit = topmost_at(&windows, cursor);
    let Some(window) = hit else {
        return Ok(CursorTarget { label: None, x: 0.0, y: 0.0 });
    };
    let inner = window.inner_position().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    Ok(CursorTarget {
        label: Some(window.label().to_string()),
        x: (cursor.x - inner.x as f64) / scale,
        y: (cursor.y - inner.y as f64) / scale,
    })
}

/// Windows: asks the OS which top-level window is really under the point,
/// so overlapping Flowcode windows resolve to the one actually on top.
#[cfg(target_os = "windows")]
fn topmost_at(windows: &HashMap<String, Window>, cursor: PhysicalPosition<f64>) -> Option<&Window> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};

    let point = POINT { x: cursor.x.round() as i32, y: cursor.y.round() as i32 };
    // SAFETY: plain Win32 queries on a point/handle, no pointers kept.
    let root = unsafe {
        let hwnd = WindowFromPoint(point);
        if hwnd.is_null() {
            return None;
        }
        GetAncestor(hwnd, GA_ROOT)
    };
    windows
        .values()
        .find(|w| w.hwnd().is_ok_and(|h| h.0 as isize == root as isize))
}

/// Elsewhere: the visible, non-minimized window whose bounds contain the
/// point - the focused one first when several overlap.
#[cfg(not(target_os = "windows"))]
fn topmost_at<'a>(windows: &'a HashMap<String, Window>, cursor: PhysicalPosition<f64>) -> Option<&'a Window> {
    let contains = |w: &Window| {
        if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
            return false;
        }
        let (Ok(p), Ok(s)) = (w.outer_position(), w.outer_size()) else { return false };
        cursor.x >= p.x as f64
            && cursor.y >= p.y as f64
            && cursor.x < (p.x + s.width as i32) as f64
            && cursor.y < (p.y + s.height as i32) as f64
    };
    let mut hits: Vec<&Window> = windows.values().filter(|w| contains(w)).collect();
    hits.sort_by_key(|w| !w.is_focused().unwrap_or(false));
    hits.into_iter().next()
}

/// One terminal tab as its window reports it (`window_report_tabs`) - lets
/// the Agents panel of any window name, and jump to, an agent running in a
/// tab of another window.
#[derive(Deserialize, Serialize, Clone)]
pub struct TabInfo {
    /// `None` until the tab's shell has spawned.
    pub pty_id: Option<String>,
    pub tab_id: String,
    pub label: String,
    pub cwd: String,
    /// Position in the window's strip, terminals and chats together.
    #[serde(default)]
    pub index: Option<u32>,
    /// `Some(false)` when the tab's agent notifications are muted.
    #[serde(default)]
    pub notify: Option<bool>,
    /// The tab's answer to messages from other agents (`always`, `ask`, `never`); `None`: the global default.
    #[serde(default)]
    pub accept: Option<String>,
    /// The tab's colour name (`red`...`grey`); `None`: none.
    #[serde(default)]
    pub color: Option<String>,
    /// The tab's group, with the group's own name, colour and collapsed state.
    #[serde(default)]
    pub group: Option<TabGroupInfo>,
}

/// A tab group as a window reports it: the same shape a phone receives.
pub type TabGroupInfo = flowcode_remote_proto::TabGroupWire;

/// One chat tab as its window reports it: the remote access server joins it
/// with the running chat that has the same agent session (see chat.rs).
#[derive(Deserialize, Serialize, Clone)]
pub struct ChatTabInfo {
    pub tab_id: String,
    pub label: String,
    pub session_id: String,
    /// As `TabInfo::notify`.
    #[serde(default)]
    pub notify: Option<bool>,
    /// Position in the window's strip, terminals and chats together.
    #[serde(default)]
    pub index: Option<u32>,
    /// As `TabInfo::accept`.
    #[serde(default)]
    pub accept: Option<String>,
    /// The chat's account switches, as the phone draws them (`ChatInfo::rotations`).
    #[serde(default)]
    pub rotations: Option<Value>,
    /// As `TabInfo::color`.
    #[serde(default)]
    pub color: Option<String>,
    /// As `TabInfo::group`.
    #[serde(default)]
    pub group: Option<TabGroupInfo>,
    /// The conversations running behind the one shown.
    #[serde(default)]
    pub parked: Vec<ParkedChat>,
    /// As `ChatInfo::project_cwd`.
    #[serde(default)]
    pub project_cwd: Option<String>,
}

/// A conversation parked in a chat tab, as its window reports it.
#[derive(Deserialize, Serialize, Clone)]
pub struct ParkedChat {
    pub session_id: String,
    pub label: String,
}

/// Window label -> its terminal tabs, as last reported.
#[derive(Default)]
pub struct WindowTabs {
    terminals: Mutex<HashMap<String, Vec<TabInfo>>>,
    chats: Mutex<HashMap<String, Vec<ChatTabInfo>>>,
}

impl WindowTabs {
    /// The terminal tabs window `label` last reported.
    pub fn terminals_of(&self, label: &str) -> Vec<TabInfo> {
        lock(&self.terminals).get(label).cloned().unwrap_or_default()
    }

    pub fn forget(&self, label: &str) {
        lock(&self.terminals).remove(label);
        lock(&self.chats).remove(label);
    }

    /// Replaces what window `label` reports - the frontend's `window_report_tabs`,
    /// and the headless host, which has no frontend to report for it.
    pub fn set_window(&self, label: &str, tabs: Vec<TabInfo>, chats: Vec<ChatTabInfo>) {
        lock(&self.terminals).insert(label.to_string(), tabs);
        lock(&self.chats).insert(label.to_string(), chats);
    }

    /// Every reported chat tab (that has a session) as (window label, tab),
    /// ordered like `list`.
    pub fn list_chats(&self) -> Vec<(String, ChatTabInfo)> {
        let windows = lock(&self.chats);
        let mut labels: Vec<&String> = windows.keys().collect();
        labels.sort();
        labels
            .into_iter()
            .flat_map(|label| windows[label].iter().map(move |t| (label.clone(), t.clone())))
            .collect()
    }

    /// Every reported tab as (window label, tab), windows in label order and
    /// tabs in the order their window reported them - a stable listing for
    /// the remote client (see remote.rs).
    pub fn list(&self) -> Vec<(String, TabInfo)> {
        let windows = lock(&self.terminals);
        let mut labels: Vec<&String> = windows.keys().collect();
        labels.sort();
        labels
            .into_iter()
            .flat_map(|label| windows[label].iter().map(move |t| (label.clone(), t.clone())))
            .collect()
    }

    /// Pty session id -> (window label, tab).
    pub fn by_pty(&self) -> HashMap<String, (String, TabInfo)> {
        let windows = lock(&self.terminals);
        windows
            .iter()
            .flat_map(|(label, tabs)| {
                tabs.iter()
                    .filter_map(move |t| t.pty_id.clone().map(|id| (id, (label.clone(), t.clone()))))
            })
            .collect()
    }

    /// The working folder of the tab showing a pty session, if any.
    pub fn cwd_of(&self, pty_id: &str) -> Option<String> {
        let windows = lock(&self.terminals);
        windows.values().flatten().find(|t| t.pty_id.as_deref() == Some(pty_id)).map(|t| t.cwd.clone())
    }
}

#[tauri::command]
pub fn window_report_tabs(
    window: Window,
    state: State<'_, WindowTabs>,
    remote: State<'_, crate::remote::RemoteState>,
    tabs: Vec<TabInfo>,
    chats: Option<Vec<ChatTabInfo>>,
) {
    state.set_window(window.label(), tabs, chats.unwrap_or_default());
    // Phones see a tab opened or closed without waiting for the next refresh.
    remote.tabs_reported();
}

/// Brings window `label` to the front with tab `tab_id` selected - a
/// double-click on an agent the Agents panel lists from another window.
pub fn window_focus_tab(app: AppHandle, label: String, tab_id: String) -> Result<(), String> {
    use tauri::Emitter;
    let window = app.get_window(&label).ok_or(tr("finestra non trovata", "window not found"))?;
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    window.emit_to(label.as_str(), "tab:focus", tab_id).map_err(|e| e.to_string())
}

/// Hides the WebView2 controller while its window is minimized and shows it
/// again on restore - what Microsoft asks hosts to do, and what wry leaves
/// out. Without it a transparent window sometimes comes back from the
/// taskbar with nothing but its acrylic backdrop: the webview never draws a
/// frame again until it's resized. Called on every resize; acts only when
/// the minimized state flips.
#[cfg(target_os = "windows")]
static MINIMIZED: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

/// Browser child webviews hidden by `sync_webview_visibility` on minimize.
#[cfg(target_os = "windows")]
static HIDDEN_CHILDREN: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);

/// Drops a closed window's entry from the minimized set.
#[cfg(target_os = "windows")]
pub fn forget_minimized(label: &str) {
    if let Some(set) = lock(&MINIMIZED).as_mut() {
        set.remove(label);
    }
    let prefix = format!("fcb-{label}-");
    if let Some(hidden) = lock(&HIDDEN_CHILDREN).as_mut() {
        hidden.retain(|l| !l.starts_with(&prefix));
    }
}

#[cfg(target_os = "windows")]
pub fn sync_webview_visibility(window: &tauri::Window) {
    use std::collections::HashSet;
    let minimized = window.is_minimized().unwrap_or(false);
    let label = window.label().to_string();
    let changed = {
        let mut set = lock(&MINIMIZED);
        let set = set.get_or_insert_with(HashSet::new);
        if minimized { set.insert(label.clone()) } else { set.remove(&label) }
    };
    if !changed {
        return;
    }
    // The main webview, plus the native browser children (`fcb-*`) of the
    // window. A child is only shown again if it was visible when we hid it:
    // inactive browser tabs are hidden on purpose.
    if let Some(main) = window.app_handle().get_webview(&label) {
        let _ = main.with_webview(move |platform| unsafe {
            let _ = platform.controller().SetIsVisible(!minimized);
        });
    }
    let children: Vec<_> = window.webviews().into_iter().filter(|w| w.label().starts_with("fcb-")).collect();
    // A child destroyed while the window was minimized never comes back to be un-hidden.
    {
        let prefix = format!("fcb-{label}-");
        if let Some(hidden) = lock(&HIDDEN_CHILDREN).as_mut() {
            hidden.retain(|l| !l.starts_with(&prefix) || children.iter().any(|c| c.label() == l));
        }
    }
    for child in children {
        let child_label = child.label().to_string();
        let _ = child.with_webview(move |platform| unsafe {
            let controller = platform.controller();
            let mut hidden = lock(&HIDDEN_CHILDREN);
            let hidden = hidden.get_or_insert_with(std::collections::HashSet::new);
            if minimized {
                let mut visible = Default::default();
                if controller.IsVisible(&mut visible).is_ok() && visible.as_bool() && hidden.insert(child_label) {
                    let _ = controller.SetIsVisible(false);
                }
            } else if hidden.remove(&child_label) {
                let _ = controller.SetIsVisible(true);
            }
        });
    }
}
