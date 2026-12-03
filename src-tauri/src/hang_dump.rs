//! Minidump of our own process, taken by stall_watch when a hang lasts.
//!
//! The main thread hung for good once and left no stack. A small dump (thread
//! stacks and info, handles, modules; no full memory, a few MB) answers "where
//! was it stuck". Written from the watch thread, which is not the stuck one.

use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::Diagnostics::Debug::{
    MiniDumpWithHandleData, MiniDumpWithIndirectlyReferencedMemory, MiniDumpWithProcessThreadData,
    MiniDumpWithThreadInfo, MiniDumpWithUnloadedModules, MiniDumpWriteDump,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentProcessId};

/// Dumps kept in the folder; older ones go.
const KEEP: usize = 5;

/// `YYYYMMDD-HHMMSS` from `format_utc`'s `YYYY-MM-DD HH:MM:SS.mmm`.
fn file_stamp(ms: u64) -> String {
    let s = crate::remote::connlog::format_utc(ms);
    let date: String = s.chars().take(10).filter(|c| c.is_ascii_digit()).collect();
    let time: String = s.chars().skip(11).take(8).filter(|c| c.is_ascii_digit()).collect();
    format!("{date}-{time}")
}

/// Names to delete so at most `keep` `hang-*.dmp` remain (oldest by name first).
fn stale(names: &[String], keep: usize) -> Vec<String> {
    let mut dumps: Vec<&String> = names.iter().filter(|n| n.starts_with("hang-") && n.ends_with(".dmp")).collect();
    dumps.sort();
    let extra = dumps.len().saturating_sub(keep);
    dumps.into_iter().take(extra).cloned().collect()
}

/// Writes `<dir>/hang-<UTC stamp>.dmp` and trims old ones. `reason` is for the caller's log.
pub(crate) fn write_hang_dump(dir: &Path, reason: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{reason}: create {}: {e}", dir.display()))?;
    let path = dir.join(format!("hang-{}.dmp", file_stamp(crate::util::now_ms())));
    let file = std::fs::File::create(&path).map_err(|e| format!("{reason}: create {}: {e}", path.display()))?;
    let kind = MiniDumpWithThreadInfo
        | MiniDumpWithUnloadedModules
        | MiniDumpWithHandleData
        | MiniDumpWithProcessThreadData
        | MiniDumpWithIndirectlyReferencedMemory;
    // SAFETY: valid pseudo-handle, pid and an open file handle that outlives the call; the optional params are null.
    let ok = unsafe {
        MiniDumpWriteDump(
            GetCurrentProcess(),
            GetCurrentProcessId(),
            file.as_raw_handle() as _,
            kind,
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 {
        // SAFETY: plain thread-local error read, right after the failing call.
        let code = unsafe { GetLastError() };
        drop(file);
        let _ = std::fs::remove_file(&path);
        return Err(format!("{reason}: MiniDumpWriteDump failed (GetLastError {code})"));
    }
    drop(file);
    if let Ok(rd) = std::fs::read_dir(dir) {
        let names: Vec<String> = rd.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
        for old in stale(&names, KEEP) {
            let _ = std::fs::remove_file(dir.join(old));
        }
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_the_newest_dumps() {
        let names: Vec<String> = ["hang-20261201-100000.dmp", "other.txt", "hang-20261203-100000.dmp", "hang-20261202-100000.dmp"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(stale(&names, 2), vec!["hang-20261201-100000.dmp".to_string()]);
        assert!(stale(&names, 5).is_empty());
    }

    #[test]
    fn stamp_is_filename_safe() {
        assert_eq!(file_stamp(0), "19700101-000000");
    }
}
