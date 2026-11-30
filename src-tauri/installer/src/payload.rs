//! The main app's already-built output, embedded at compile time so the
//! installer is a single self-contained file - see `build.rs` for where
//! `FLOWCODE_STAGE_DIR` comes from. The large binaries are stored xz-compressed
//! (the `*_XZ` statics) and unpacked at install time by the accessor fns.

use std::io::Read;

fn unxz(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    liblzma::read::XzDecoder::new(data)
        .read_to_end(&mut out)
        .map_err(|e| format!("payload decompression failed: {e}"))?;
    Ok(out)
}

/// The decompressed app binary.
pub fn flowcode_bin() -> Result<Vec<u8>, String> {
    unxz(FLOWCODE_BIN_XZ)
}

/// The decompressed `conpty.dll`.
#[cfg(target_os = "windows")]
pub fn conpty_dll() -> Result<Vec<u8>, String> {
    unxz(CONPTY_DLL_XZ)
}

/// The decompressed `x64/OpenConsole.exe`.
#[cfg(target_os = "windows")]
pub fn openconsole_exe() -> Result<Vec<u8>, String> {
    unxz(OPENCONSOLE_EXE_XZ)
}

/// The app binary, xz-compressed by `build.rs`.
pub static FLOWCODE_BIN_XZ: &[u8] = include_bytes!(env!("FLOWCODE_BIN_XZ"));

pub static SHORTCUTS_JSON: &[u8] =
    include_bytes!(concat!(env!("FLOWCODE_STAGE_DIR"), "/config/shortcuts.json"));

/// Windows Terminal's ConPTY, installed beside `flowcode.exe` so the app uses
/// it instead of the inbox one - see `src-tauri/conpty/README.md`. Both
/// xz-compressed by `build.rs`.
#[cfg(target_os = "windows")]
pub static CONPTY_DLL_XZ: &[u8] = include_bytes!(env!("CONPTY_XZ"));
#[cfg(target_os = "windows")]
pub static OPENCONSOLE_EXE_XZ: &[u8] = include_bytes!(env!("OPENCONSOLE_XZ"));

/// App icons straight from the repo (not staged - they're source files, not
/// build output): the .desktop entry's icon on Linux, the bundle icon of the
/// `Flowcode.app` the installer assembles on macOS.
#[cfg(target_os = "linux")]
pub static APP_ICON_PNG: &[u8] = include_bytes!("../../icons/icon.png");
#[cfg(target_os = "macos")]
pub static APP_ICON_ICNS: &[u8] = include_bytes!("../../icons/icon.icns");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_payload_decompresses() {
        // Also holds for the empty placeholder payload.
        assert!(flowcode_bin().is_ok());
        #[cfg(target_os = "windows")]
        {
            assert!(conpty_dll().is_ok());
            assert!(openconsole_exe().is_ok());
        }
    }

    #[test]
    fn unxz_rejects_garbage() {
        assert!(unxz(b"not xz data").is_err());
    }
}
