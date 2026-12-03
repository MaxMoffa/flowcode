//! Minidump of our own process, taken by stall_watch when a hang lasts.
//!
//! The main thread hung for good once and left no stack. A small dump (thread
//! stacks and info, handles, modules; no full memory, a few MB) answers "where
//! was it stuck". Written by a short-lived child process (`--hang-dump`, handled
//! at the top of main.rs), never in-process, so a lock held by the hung thread
//! can't deadlock the dump too.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The dump child gets this long before it is killed.
const CHILD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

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
    // Out of process: a child copy of this exe (see `run_hang_dump_child` in main.rs) dumps us.
    let exe = std::env::current_exe().map_err(|e| format!("{reason}: current_exe: {e}"))?;
    let mut child = std::process::Command::new(exe)
        .arg("--hang-dump")
        .arg(std::process::id().to_string())
        .arg(&path)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("{reason}: spawn dump child: {e}"))?;
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= CHILD_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(&path);
                return Err(format!("{reason}: dump child timed out after {} s", CHILD_TIMEOUT.as_secs()));
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(200)),
            Err(e) => {
                let _ = child.kill();
                let _ = std::fs::remove_file(&path);
                return Err(format!("{reason}: waiting for dump child: {e}"));
            }
        }
    };
    if !status.success() {
        let _ = std::fs::remove_file(&path);
        return Err(format!("{reason}: dump child failed ({status})"));
    }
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
