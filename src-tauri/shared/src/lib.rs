//! Small pieces shared between the main `flowcode` app and the standalone
//! `flowcode-installer` binary, so both get the same console-flash fix and
//! the same native window chrome without one depending on the other.

pub mod i18n;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// `CREATE_NO_WINDOW` (winbase.h) - stops a spawned console-subsystem child
/// (cmd.exe, claude.cmd's node host, wsl.exe, ...) from popping its own
/// console window, which otherwise flashes on screen since a GUI app has no
/// console of its own for the child to inherit. Every Windows
/// `Command::new` that isn't a PTY (ConPTY handles its own window) should
/// set this.
#[cfg(target_os = "windows")]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The shell invocation shared by every headless command: `cmd /C` (command
/// text passed verbatim) on Windows, `$SHELL -lc` elsewhere, no stdin, no
/// console window.
pub fn shell_command(command: &str, envs: &[(String, String)]) -> std::process::Command {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        // Not `.args(["/C", command])`: Rust escapes each element of `args` as
        // its own argv entry (doubling/backslash-escaping any quotes `command`
        // already contains), then cmd.exe's own /C unquoting re-parses that
        // already-mangled text - two incompatible escaping conventions stacked
        // on each other. That corrupted e.g. `claude -p "/usage"` just enough
        // that claude stopped recognizing `/usage` as a slash command.
        // `raw_arg` hands cmd.exe the command text byte-for-byte, exactly like
        // a real `cmd /C ...` invocation.
        let mut cmd = std::process::Command::new("cmd");
        cmd.arg("/C").raw_arg(command);
        // A GUI app has no console for cmd.exe to inherit - without this a
        // console window flashes open and closed for every command run,
        // background polls included.
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    };
    #[cfg(not(target_os = "windows"))]
    let mut cmd = {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        let mut cmd = std::process::Command::new(shell);
        cmd.args(["-lc", command]);
        cmd
    };
    cmd.envs(envs.iter().map(|(k, v)| (k, v))).stdin(std::process::Stdio::null());
    cmd
}

/// The actual blocking spawn-and-wait, shared by every command that needs to
/// run a shell command headlessly. Always call through `spawn_blocking`
/// (never directly from an async command body) - it blocks its calling
/// thread until the child exits, or `DEFAULT_COMMAND_TIMEOUT` passes.
pub fn run_command_blocking(command: &str) -> std::io::Result<std::process::Output> {
    run_command_blocking_env(command, &[])
}

/// `run_command_blocking` with extra environment variables on the child - how
/// a status command is pointed at an account profile's own folders.
pub fn run_command_blocking_env(command: &str, envs: &[(String, String)]) -> std::io::Result<std::process::Output> {
    // Every caller is a quick probe (`where x`, `x --help`): a hung one must
    // not pin its thread forever.
    run_command_blocking_timeout(command, envs, DEFAULT_COMMAND_TIMEOUT)
}

/// Upper bound for `run_command_blocking(_env)`, whose callers set no timeout.
const DEFAULT_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

/// Like `run_command_blocking_env`, but gives up after `timeout` (see
/// `wait_with_timeout`). For CLIs that can hang on a login or network prompt.
pub fn run_command_blocking_timeout(
    command: &str,
    envs: &[(String, String)],
    timeout: std::time::Duration,
) -> std::io::Result<std::process::Output> {
    run_command_blocking_timeout_in(command, envs, timeout, None)
}

/// `run_command_blocking_timeout` in `cwd` (the app's own working directory
/// when `None`: `/` for a macOS app opened from Finder).
pub fn run_command_blocking_timeout_in(
    command: &str,
    envs: &[(String, String)],
    timeout: std::time::Duration,
    cwd: Option<&std::path::Path>,
) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;
    // These runs are non-interactive: a CLI asking for confirmation must get
    // EOF, not hang until the timeout.
    let mut cmd = shell_command(command, envs);
    if let Some(cwd) = cwd { cmd.current_dir(cwd); }
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    wait_with_timeout(child, timeout)
}

/// `Child::wait_with_output` that gives up after `timeout`: the child is
/// killed (on Windows the whole tree - `cmd /C` leaves the real program as a
/// grandchild that killing `cmd` alone would orphan) and the result is an
/// `ErrorKind::TimedOut` error "timed out". The child's stdout / stderr must be
/// piped for any output to come back. Split from the spawn so a caller can
/// read the child's pid first.
pub fn wait_with_timeout(
    mut child: std::process::Child,
    timeout: std::time::Duration,
) -> std::io::Result<std::process::Output> {
    use std::io::Read;
    use std::time::Instant;

    // Drained on their own threads so a chatty child can't fill a pipe and
    // block forever while we poll for its exit.
    // The result goes through a channel rather than a `JoinHandle`: a
    // grandchild that outlives the child can keep the pipe open forever, and
    // joining would then hang. A reader that misses its deadline is abandoned.
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::sync::Arc;
    // Reader state: 0 running, 1 abandoned (still blocked), 2 finished.
    struct Reader {
        rx: std::sync::mpsc::Receiver<Vec<u8>>,
        state: Arc<AtomicU8>,
    }
    impl Reader {
        fn abandon(&self) {
            if self.state.compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire).is_ok() {
                note_abandoned_reader();
            }
        }
    }
    fn drain(pipe: Option<impl Read + Send + 'static>) -> Reader {
        let (tx, rx) = std::sync::mpsc::channel();
        let state = Arc::new(AtomicU8::new(0));
        let flag = Arc::clone(&state);
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            let _ = tx.send(buf);
            if flag.swap(2, Ordering::AcqRel) == 1 {
                ABANDONED_READERS.fetch_sub(1, Ordering::Relaxed);
            }
        });
        Reader { rx, state }
    }
    let out = drain(child.stdout.take());
    let err = drain(child.stderr.take());

    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child);
            let _ = child.wait();
            // A grandchild may still hold the pipes open: those readers are given up on.
            out.abandon();
            err.abandon();
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out"));
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    };
    // The pipes normally hit EOF with the child's exit; allow whatever is left
    // of the budget (at least a short grace) for them, then give up on them.
    let wait = deadline.saturating_duration_since(Instant::now()).max(std::time::Duration::from_millis(500));
    let readers_deadline = Instant::now() + wait;
    let collect = |reader: Reader| match reader.rx.recv_timeout(readers_deadline.saturating_duration_since(Instant::now())) {
        Ok(bytes) => bytes,
        Err(_) => {
            reader.abandon();
            Vec::new()
        }
    };
    Ok(std::process::Output { status, stdout: collect(out), stderr: collect(err) })
}

/// Reader threads of `wait_with_timeout` given up on while a grandchild still holds
/// their pipe open (they end when it does).
static ABANDONED_READERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static ABANDONED_WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
const ABANDONED_READERS_WARN: usize = 32;

fn note_abandoned_reader() {
    let now = ABANDONED_READERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    if now > ABANDONED_READERS_WARN && !ABANDONED_WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        eprintln!("flowcode: {now} pipe reader threads are stuck behind processes that outlived their command");
    }
}

/// How many pipe reader threads are currently abandoned and still blocked.
pub fn abandoned_readers() -> usize {
    ABANDONED_READERS.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn kill_tree(child: &mut std::process::Child) {
    #[cfg(target_os = "windows")]
    {
        // Bounded: a taskkill stuck on a protected process must not hang the caller.
        let spawned = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        if let Ok(mut killer) = spawned {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            loop {
                match killer.try_wait() {
                    Ok(Some(_)) | Err(_) => break,
                    Ok(None) if std::time::Instant::now() >= deadline => {
                        let _ = killer.kill();
                        let _ = killer.wait();
                        break;
                    }
                    Ok(None) => std::thread::sleep(std::time::Duration::from_millis(25)),
                }
            }
        }
    }
    let _ = child.kill();
}

/// Trimmed stdout followed by trimmed stderr (newline-separated when both are
/// present) - what a command "printed", for display or for parsing CLIs that
/// report results on stderr (e.g. `codex login status`).
pub fn combined_output(output: &std::process::Output) -> String {
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    match (stdout.trim(), stderr.trim()) {
        (out, "") => out.to_string(),
        ("", err) => err.to_string(),
        (out, err) => format!("{out}\n{err}"),
    }
}

const DISPLAY_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
const DISPLAY_OUTPUT_MAX: usize = 256 * 1024;

/// Runs `command` headlessly (no terminal, no stdin, so anything expecting
/// interactive input fails fast instead of hanging) off the async runtime and
/// returns its combined output for display - "(no output)" if it printed
/// nothing. Shared by the main app's `run_plugin_command` and the installer's
/// identically named command. Gives up after `DISPLAY_COMMAND_TIMEOUT` and
/// shows at most `DISPLAY_OUTPUT_MAX` bytes of output.
pub async fn run_command_for_display(command: String) -> Result<String, String> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Err(i18n::tr("Comando vuoto", "Empty command").to_string());
    }
    let output = tauri::async_runtime::spawn_blocking(move || {
        run_command_blocking_timeout(&command, &[], DISPLAY_COMMAND_TIMEOUT)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    let mut text = combined_output(&output);
    if text.len() > DISPLAY_OUTPUT_MAX {
        let mut end = DISPLAY_OUTPUT_MAX;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push_str("\n...");
    }
    Ok(if text.is_empty() { i18n::tr("(nessun output)", "(no output)").to_string() } else { text })
}

// Native window chrome + Acrylic backdrop, Windows 11 only.
//
// These three DWM attributes have to agree with each other and with the CSS
// `.app-shell`, which is why they live in one function:
//
// * DWMWA_SYSTEMBACKDROP_TYPE (what `window_vibrancy::apply_acrylic` sets to
//   DWMSBT_TRANSIENTWINDOW) makes DWM paint a blurred backdrop across the
//   window's *whole* rect, behind the webview's transparent pixels. Acrylic
//   rather than Mica: Mica only samples the desktop wallpaper, so on a dark
//   wallpaper under the dark theme it is indistinguishable from plain black,
//   whereas acrylic blurs whatever is actually behind the window - which is
//   the "frosted glass" this is meant to look like.
// * Because of that backdrop, DWMWCP_DONOTROUND is wrong here. It was right
//   back when there was no backdrop (a square but fully invisible native
//   rect, with the only visible shape drawn by CSS), but with a backdrop on,
//   a square native rect paints a blurred square right behind the CSS rounded
//   corners - which is exactly the "square edge around the rounded corner"
//   artifact. So we let DWM round (DWMWCP_ROUND, 8px on Win11) and match
//   `.app-shell`'s border-radius to 8px so the two curves coincide.
// * Enabling a system backdrop also makes DWM draw its own 1px border around
//   the window. DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE removes it, leaving
//   only the CSS `1px solid var(--window-border)`.
//
// Kept deliberately minimal otherwise: no DwmExtendFrameIntoClientArea and no
// DwmEnableBlurBehindWindow(fEnable: 0), and no delayed re-apply. None of
// them are needed; the frame-extend in particular fights tao's own
// transparency setup (tao calls DwmEnableBlurBehindWindow with an empty
// region at creation time when `transparent: true`, which is what gives the
// window per-pixel alpha in the first place - the backdrop composites fine
// underneath that).
//
// Note the backdrop is only *visible* to the extent the CSS on top of it is
// translucent: see --surface-alpha in src/themes/themes.css.

// When this window (no caption - `decorations: false`) is actually
// maximized (`IsZoomed`), wry/tao's default `WM_NCCALCSIZE` handling leaves
// the proposed client rect a few px short of the monitor's work area on
// every edge, so the webview's own content stops short of the screen edge
// and the OS's default window-background color (light gray) shows through
// in the gap - a thin, stray-looking border/outline hugging the screen.
// Subclass the window and, only while zoomed, replace the proposed client
// rect outright with the monitor's actual work area so content always
// reaches exactly to the (taskbar-aware) screen edge. Restored (and
// Windows-Snap-tiled) windows already size themselves within the work area
// on their own and don't need this.
/// Windows currently minimized, so the restore can be told apart from an
/// ordinary resize (`WM_SIZE` fires constantly while dragging an edge).
#[cfg(target_os = "windows")]
static MINIMIZED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<isize>>> =
    std::sync::LazyLock::new(Default::default);

/// Toggles the acrylic backdrop off and on again (DWMWA_SYSTEMBACKDROP_TYPE:
/// DWMSBT_NONE = 1, DWMSBT_TRANSIENTWINDOW = 3) and forces a full repaint.
#[cfg(target_os = "windows")]
unsafe fn refresh_backdrop(hwnd: windows_sys::Win32::Foundation::HWND) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_SYSTEMBACKDROP_TYPE};
    use windows_sys::Win32::Graphics::Gdi::{RedrawWindow, RDW_ALLCHILDREN, RDW_FRAME, RDW_INVALIDATE};

    for backdrop in [1i32, 3i32] {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE as u32,
            &backdrop as *const _ as *const core::ffi::c_void,
            std::mem::size_of_val(&backdrop) as u32,
        );
    }
    // Invalidate only, never RDW_UPDATENOW: the webview's child HWNDs belong to
    // msedgewebview2.exe, and a synchronous paint sent to them has no timeout,
    // so a busy browser process would hang this (main) thread for good. With
    // INVALIDATE|FRAME|ALLCHILDREN the repaint happens later, via normal
    // asynchronous WM_PAINT/WM_NCPAINT; nothing is sent cross-process here.
    RedrawWindow(hwnd, core::ptr::null(), core::ptr::null_mut(), RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN);
    nudge_size(hwnd as isize);
}

/// Grows the window by 1px and back a moment later. Re-applying the backdrop
/// isn't always enough: the stuck state ("only the blur shows") clears the
/// instant the window is moved or resized by hand, so do that programmatically.
/// Delayed so the webview has resumed by then, and skipped while maximized.
#[cfg(target_os = "windows")]
fn nudge_size(hwnd: isize) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsIconic, IsZoomed, SetWindowPos, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOZORDER,
    };

    let spawned = std::thread::Builder::new().name("backdrop-nudge".into()).spawn(move || unsafe {
        let hwnd = hwnd as windows_sys::Win32::Foundation::HWND;
        std::thread::sleep(std::time::Duration::from_millis(150));
        if IsZoomed(hwnd) != 0 || IsIconic(hwnd) != 0 {
            return;
        }
        let mut rect: RECT = std::mem::zeroed();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return;
        }
        let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
        let flags = SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE;
        SetWindowPos(hwnd, core::ptr::null_mut(), 0, 0, w + 1, h, flags);
        std::thread::sleep(std::time::Duration::from_millis(50));
        SetWindowPos(hwnd, core::ptr::null_mut(), 0, 0, w, h, flags);
    });
    if let Err(e) = spawned {
        eprintln!("backdrop nudge thread not started: {e}");
    }
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn nc_calc_size_subclass(
    hwnd: windows_sys::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows_sys::Win32::Foundation::WPARAM,
    lparam: windows_sys::Win32::Foundation::LPARAM,
    _subclass_id: usize,
    _ref_data: usize,
) -> windows_sys::Win32::Foundation::LRESULT {
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::Shell::DefSubclassProc;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IsZoomed, NCCALCSIZE_PARAMS, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND, SIZE_MINIMIZED, WM_NCCALCSIZE,
        WM_NCDESTROY, WM_POWERBROADCAST, WM_SIZE,
    };

    // Minimizing or a sleep/resume cycle can leave DWM's acrylic backdrop
    // painted without the webview's content on top (window looks only
    // blurred until a click on the title bar forces a repaint). Re-apply the
    // backdrop and force a redraw when the window comes back.
    match msg {
        WM_SIZE => {
            let mut minimized = MINIMIZED.lock().unwrap_or_else(|e| e.into_inner());
            if wparam == SIZE_MINIMIZED as usize {
                minimized.insert(hwnd as isize);
            } else if minimized.remove(&(hwnd as isize)) {
                drop(minimized);
                refresh_backdrop(hwnd);
            }
        }
        WM_POWERBROADCAST if wparam == PBT_APMRESUMEAUTOMATIC as usize || wparam == PBT_APMRESUMESUSPEND as usize => {
            refresh_backdrop(hwnd);
        }
        WM_NCDESTROY => {
            MINIMIZED.lock().unwrap_or_else(|e| e.into_inner()).remove(&(hwnd as isize));
        }
        _ => {}
    }

    let result = DefSubclassProc(hwnd, msg, wparam, lparam);
    if msg == WM_NCCALCSIZE && wparam != 0 && IsZoomed(hwnd) != 0 {
        let params = &mut *(lparam as *mut NCCALCSIZE_PARAMS);
        // The monitor the window is going to, from the proposed rect - not
        // MonitorFromWindow, which still sees where it is now. A window
        // restored from the taskbar maximized onto another monitor would
        // otherwise get the old monitor's work area as its client area:
        // off the window entirely, leaving nothing but the acrylic backdrop.
        let monitor = MonitorFromRect(&params.rgrc[0], MONITOR_DEFAULTTONEAREST);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) != 0 {
            params.rgrc[0] = info.rcWork;
        }
    }
    result
}

/// Toggles DWM's own corner rounding on this window. Called with `true` once
/// at startup (see `apply_window_chrome`'s doc comment for why acrylic needs
/// it), and again with `false` whenever the frontend decides the window is
/// flush against the screen edge - real maximize (`.app-shell.maximized`) or
/// Windows-Snap-tiled (`.app-shell.edge-flush`, see App.tsx's `isEdgeFlush`),
/// since DWM rounds corners unconditionally regardless of window state,
/// and a rounded corner sitting flush against the screen edge or a
/// neighboring snapped window nicks a visible notch out of it rather than
/// just going unnoticed the way it does on a floating window.
#[cfg(target_os = "windows")]
pub fn set_window_corner_rounding(window: &tauri::Window, round: bool) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
    };

    let Ok(handle) = window.window_handle() else { return };
    let RawWindowHandle::Win32(h) = handle.as_raw() else { return };
    let hwnd = h.hwnd.get() as *mut core::ffi::c_void;

    let pref = if round { DWMWCP_ROUND } else { DWMWCP_DONOTROUND };
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            &pref as *const _ as *const core::ffi::c_void,
            std::mem::size_of_val(&pref) as u32,
        );
    }
}

#[cfg(target_os = "windows")]
pub fn apply_window_chrome(window: &tauri::Window) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_BORDER_COLOR};
    use windows_sys::Win32::UI::Shell::SetWindowSubclass;

    let Ok(handle) = window.window_handle() else { return };
    let RawWindowHandle::Win32(h) = handle.as_raw() else { return };
    let hwnd = h.hwnd.get() as *mut core::ffi::c_void;

    unsafe {
        SetWindowSubclass(hwnd, Some(nc_calc_size_subclass), 1, 0);
    }

    set_window_corner_rounding(window, true);

    // DWMWA_COLOR_NONE - "do not draw the border at all".
    let border: u32 = 0xFFFF_FFFE;
    unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR as u32,
            &border as *const _ as *const core::ffi::c_void,
            std::mem::size_of_val(&border) as u32,
        );
    }

    let _ = window_vibrancy::apply_acrylic(window, None);

    set_window_icon_from_exe(hwnd);
}

/// macOS counterpart of the Windows acrylic: an NSVisualEffectView behind the
/// webview, so the transparent window blurs the desktop instead of showing it
/// raw (WKWebView's backdrop-filter can't reach outside the page). The 8px
/// radius matches `.app-shell`'s border-radius. AppKit wants this on the main
/// thread, and `window_open` calls in from an async command.
#[cfg(target_os = "macos")]
pub fn apply_window_chrome(window: &tauri::Window) {
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
        let _ = apply_vibrancy(
            &target,
            NSVisualEffectMaterial::UnderWindowBackground,
            Some(NSVisualEffectState::Active),
            Some(8.0),
        );
    });
}

/// Tauri's default window icon is a single RGBA image - the *first* entry of
/// icons/icon.ico, which `tauri icon` writes as the 32px one - so on a scaled
/// display Windows stretches it for the taskbar/Alt+Tab and it comes out
/// blurry. The exe also embeds the full multi-size .ico as resource 32512
/// (tauri-build's IDI_APPLICATION slot); loading it at the system's big and
/// small icon sizes lets Windows pick the matching bitmap instead.
#[cfg(target_os = "windows")]
fn set_window_icon_from_exe(hwnd: *mut core::ffi::c_void) {
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, LoadImageW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTCOLOR,
        SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON, WM_SETICON,
    };

    const APP_ICON_ID: usize = 32512;
    unsafe {
        let module = GetModuleHandleW(core::ptr::null());
        if module.is_null() {
            return;
        }
        for (kind, cx, cy) in [
            (ICON_BIG, SM_CXICON, SM_CYICON),
            (ICON_SMALL, SM_CXSMICON, SM_CYSMICON),
        ] {
            let icon = LoadImageW(
                module,
                APP_ICON_ID as *const u16,
                IMAGE_ICON,
                GetSystemMetrics(cx),
                GetSystemMetrics(cy),
                LR_DEFAULTCOLOR,
            );
            if !icon.is_null() {
                SendMessageW(hwnd, WM_SETICON, kind as usize, icon as isize);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hung_child_is_killed() {
        // Use this test binary as the child: ping/sleep may be missing from
        // PATH, or fail immediately in an isolated build environment.
        if std::env::var_os("FLOWCODE_TIMEOUT_TEST_CHILD").is_some() {
            std::thread::sleep(std::time::Duration::from_secs(20));
            return;
        }
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "tests::a_hung_child_is_killed"])
            .env("FLOWCODE_TIMEOUT_TEST_CHILD", "1")
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        let err = wait_with_timeout(command.spawn().unwrap(), std::time::Duration::from_millis(200)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    }
}
