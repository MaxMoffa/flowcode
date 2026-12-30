//! One line per connection event, to stderr and a small rotating file.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::util::{lock, now_ms};

/// Shared with the phone app, which keeps such a file too.
pub(crate) use crate::remote_client::connlog::{append_capped, format_utc, LOG_CAP_BYTES};

/// Folds the "not accepted" lines of one source. The relays' late address-probe
/// replies are packets no connection wants, one every minute or so for days: a
/// line each pushed everything useful out of the log.
#[derive(Default)]
pub(super) struct Rejects(std::collections::HashMap<String, (Instant, u32)>);

/// A source is logged again after this long, with how many were left out.
const REJECT_LOG_EVERY: Duration = Duration::from_secs(60 * 60);
/// Sources remembered at once; strangers must not grow the map without end.
const MAX_REJECT_SOURCES: usize = 64;

impl Rejects {
    /// Counts one from `source`: `Some(n)` when it is to be logged, `n` being those
    /// left out since the last line; None when it is only counted.
    pub(super) fn note(&mut self, source: &str, now: Instant) -> Option<u32> {
        if let Some((logged, skipped)) = self.0.get_mut(source) {
            if now.duration_since(*logged) < REJECT_LOG_EVERY {
                *skipped += 1;
                return None;
            }
            *logged = now;
            return Some(std::mem::take(skipped));
        }
        if self.0.len() >= MAX_REJECT_SOURCES {
            self.0.clear();
        }
        self.0.insert(source.to_string(), (now, 0));
        Some(0)
    }
}

/// One line per connection event, to stderr (the `tauri dev` console) and a
/// small rotating file. Best effort: logging never fails a connection.
pub(super) struct ConnLog {
    /// Lines go to a dedicated writer thread, so file IO never blocks (or
    /// holds a lock in) the async tasks that log; it also keeps lines in order
    /// and rotation race-free. The thread ends when this is dropped.
    tx: Mutex<std::sync::mpsc::Sender<String>>,
}

impl ConnLog {
    pub(super) fn new(path: PathBuf) -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let _ = std::thread::Builder::new().name("remote-log".into()).spawn(move || {
            for line in rx {
                append_capped(&path, &line, LOG_CAP_BYTES);
            }
        });
        ConnLog { tx: Mutex::new(tx) }
    }

    pub(super) fn line(&self, text: &str) {
        let line = format!("{} {text}", format_utc(now_ms()));
        eprintln!("remote: {line}");
        let _ = lock(&self.tx).send(line);
    }
}

/// The first characters of a node id: enough to tell phones apart in a log.
pub(super) fn short_id(node_id: &str) -> &str {
    node_id.get(..10).unwrap_or(node_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_timestamps_are_formatted() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00.000");
        assert_eq!(format_utc(1_709_210_096_789), "2024-02-29 12:34:56.789");
    }

    #[test]
    fn log_file_rotates_past_its_cap() {
        let dir = std::env::temp_dir().join(format!("flowcode-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("remote.log");
        let _ = std::fs::remove_file(&path);
        for i in 0..20 {
            append_capped(&path, &format!("line {i:02} xxxxxxxxxx"), 100);
        }
        let current = std::fs::read_to_string(&path).unwrap();
        let old = std::fs::read_to_string(dir.join("remote.log.old")).unwrap();
        assert!(current.len() < 200 && old.len() < 200);
        assert!(current.contains("line 19"));
        assert!(!old.contains("line 19"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repeated_rejects_of_a_source_are_counted_not_logged() {
        let (mut rejects, start) = (Rejects::default(), Instant::now());
        assert_eq!(rejects.note("ip:1", start), Some(0));
        assert_eq!(rejects.note("ip:1", start + Duration::from_secs(1)), None);
        assert_eq!(rejects.note("ip:1", start + Duration::from_secs(2)), None);
        assert_eq!(rejects.note("ip:2", start + Duration::from_secs(2)), Some(0));
        assert_eq!(rejects.note("ip:1", start + REJECT_LOG_EVERY), Some(2));
        assert_eq!(rejects.note("ip:1", start + REJECT_LOG_EVERY * 2), Some(0));
    }

    #[test]
    fn short_id_never_panics() {
        assert_eq!(short_id("abc"), "abc");
        assert_eq!(short_id("0123456789abcdef"), "0123456789");
    }
}
