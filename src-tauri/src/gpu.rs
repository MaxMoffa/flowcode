//! "Hardware acceleration" setting. Some GPU setups (seen on a hybrid
//! AMD + NVIDIA laptop with WebView2 154) hand WebView2 garbage tiles: bands
//! of the window come out gray or as red/green UV-gradient test patterns.
//! The tiles are what breaks, not the hand-off to DWM: on that machine
//! `--disable-gpu-rasterization` fixes it (so does `--disable-direct-composition`,
//! while `--use-angle=d3d11 --force_low_power_gpu` doesn't). Rasterizing on
//! the CPU keeps compositing on the GPU, so it costs far less than
//! `--disable-gpu`.
//!
//! WebView2 reads its browser arguments only when its environment is created,
//! i.e. before the first window exists, so the choice is a file in the config
//! dir read at startup (`apply_at_startup`) rather than frontend storage, and
//! a change takes effect on the next launch.

use std::path::PathBuf;

/// Same folder as Tauri's `app_config_dir()` on Windows (%APPDATA% +
/// identifier in tauri.conf.json) - computed by hand because startup needs it
/// before any `AppHandle` exists.
fn settings_path() -> Option<PathBuf> {
    // Linux: Tauri's app_config_dir() is $XDG_CONFIG_HOME (or ~/.config) + identifier.
    #[cfg(target_os = "linux")]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    #[cfg(not(target_os = "linux"))]
    let base = PathBuf::from(std::env::var_os("APPDATA")?);
    Some(base.join("com.maxmoffa.flowcode").join("gpu.json"))
}

fn read_enabled() -> bool {
    settings_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v["hardwareAcceleration"].as_bool())
        .unwrap_or(true)
}

/// Call before `tauri::Builder` creates any window. Sets
/// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, which every window's WebView2
/// environment picks up. That variable replaces the arguments wry would
/// otherwise pass, so wry's own default switches are repeated here, and any
/// value already set by the user is kept in front.
pub fn apply_at_startup() {
    #[cfg(target_os = "linux")]
    linux_env();
    if !cfg!(target_os = "windows") || read_enabled() {
        return;
    }
    const VAR: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
    const WRY_DEFAULTS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
    const FLAG: &str = "--disable-gpu-rasterization";
    let existing = std::env::var(VAR).unwrap_or_default();
    let base = if existing.trim().is_empty() { WRY_DEFAULTS.to_string() } else { existing };
    if base.split_whitespace().any(|arg| arg == FLAG || arg == "--disable-gpu") {
        return;
    }
    // Runs at the top of `run()`, before Tauri or any other thread that could
    // read the environment has started.
    std::env::set_var(VAR, format!("{base} {FLAG}"));
}

/// NVIDIA on Wayland: the driver's explicit sync (555+) makes WebKitGTK's
/// transparent windows flicker and show garbage frames (seen on Omarchy /
/// Hyprland).
///
/// WebKit's DMA-BUF renderer stays on by default. Without it (or without
/// accelerated compositing) WebKitGTK 2.54 hands the transparent window
/// partial frames over an empty buffer: only the last repainted regions show
/// and the desktop shows through everything else (Omarchy/Hyprland, Wayland
/// and XWayland alike). The "Hardware acceleration" switch turned off falls
/// back to the shared-memory path, the documented escape hatch for drivers
/// whose DMA-BUF formats break WebKit (blank window). Animated 2D canvases,
/// the reason that path was once forced for everyone, are handled per
/// webview instead (`linux_webview_settings`). Values the user already set
/// are kept.
#[cfg(target_os = "linux")]
fn linux_env() {
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland");
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    // Runs at the top of `run()`, before Tauri or any other thread reads the environment.
    if wayland && nvidia && std::env::var_os("__NV_DISABLE_EXPLICIT_SYNC").is_none() {
        std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1");
    }
    if !read_enabled() && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

/// WebKitGTK: animated 2D canvases (the new-tab frog, the chat pond) vanish
/// when WebKit draws them on the GPU next to the DMA-BUF renderer. Drawing
/// them on the CPU keeps them; the page is still composited on the GPU.
/// The property is looked up by name so a WebKit build without it is skipped
/// instead of panicking.
#[cfg(target_os = "linux")]
pub fn linux_webview_settings(webview: &tauri::Webview) {
    let _ = webview.with_webview(|pw| {
        use webkit2gtk::glib::object::ObjectExt;
        use webkit2gtk::WebViewExt;
        let Some(settings) = WebViewExt::settings(&pw.inner()) else { return };
        let name = "enable-accelerated-2d-canvas";
        if settings.find_property(name).is_some() && settings.property::<bool>(name) {
            settings.set_property(name, false);
        }
    });
}

#[tauri::command]
pub fn get_hardware_acceleration() -> bool {
    read_enabled()
}

#[tauri::command]
pub async fn set_hardware_acceleration(enabled: bool) -> Result<(), String> {
    crate::blocking(move || set_hardware_acceleration_blocking(enabled)).await
}

fn set_hardware_acceleration_blocking(enabled: bool) -> Result<(), String> {
    let path = settings_path().ok_or(flowcode_shared::i18n::tr("Cartella di configurazione non disponibile", "Config folder unavailable"))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let contents = serde_json::json!({ "hardwareAcceleration": enabled }).to_string();
    std::fs::write(path, contents).map_err(|e| e.to_string())
}
