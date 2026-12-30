//! A short in-memory history of connection events (dial, handshake, backoff,
//! why a link closed), for the diagnostics list in Settings, and the small
//! rotating files such events are kept in. Free of Tauri so `link` can write to
//! it too; the desktop shares it by path.

use serde::Serialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// How many events are kept; older ones fall off.
pub const CAPACITY: usize = 100;

/// A log file is rotated (to `<name>.old`) once it grows past this.
pub const LOG_CAP_BYTES: u64 = 256 * 1024;

/// `YYYY-MM-DD HH:MM:SS.mmm` (UTC) for a Unix time in milliseconds.
pub fn format_utc(ms: u64) -> String {
    let (secs, millis) = (ms / 1000, ms % 1000);
    let (days, rem) = ((secs / 86_400) as i64, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}.{millis:03}", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn old_path(path: &Path) -> PathBuf {
    let mut old = path.as_os_str().to_owned();
    old.push(".old");
    old.into()
}

/// Appends `line` to `path`; a file already past `cap` bytes first becomes
/// `<path>.old` (replacing the previous one), so the log never exceeds ~2x cap.
pub fn append_capped(path: &Path, line: &str, cap: u64) {
    use std::io::Write;
    if std::fs::metadata(path).is_ok_and(|m| m.len() >= cap) {
        let _ = std::fs::rename(path, old_path(path));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

/// Everything `append_capped` still holds for `path`, oldest first.
pub fn read_file(path: &Path) -> String {
    let read = |p: &Path| std::fs::read(p).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    read(&old_path(path)) + &read(path)
}

/// Start of the one line kept up to date with the link's quality (path, round
/// trip, rates); the diagnostics screen shows it at the top.
pub const METRICS_PREFIX: &str = "link: ";

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    /// Unix ms.
    pub at: u64,
    pub text: String,
}

/// Receives every event pushed (not the metrics line); must not block.
pub type Sink = Box<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
pub struct ConnLog {
    entries: Mutex<VecDeque<Entry>>,
    sink: Option<Sink>,
}

impl ConnLog {
    /// A log that also hands each pushed event to `sink` (e.g. a file writer).
    pub fn with_sink(sink: Sink) -> Self {
        ConnLog { entries: Mutex::default(), sink: Some(sink) }
    }

    /// A log that also writes each event to the rotating file `path`, from a
    /// thread of its own so the connection tasks never wait for the disk.
    pub fn to_file(path: PathBuf) -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let _ = std::thread::Builder::new().name("connection-log".into()).spawn(move || {
            for line in rx {
                append_capped(&path, &line, LOG_CAP_BYTES);
            }
        });
        let tx = Mutex::new(tx);
        ConnLog::with_sink(Box::new(move |text| {
            let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
            let _ = tx.lock().unwrap_or_else(|e| e.into_inner()).send(format!("{} {text}", format_utc(at)));
        }))
    }

    pub fn push(&self, text: impl Into<String>) {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        let text = text.into();
        {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if entries.len() >= CAPACITY {
                entries.pop_front();
            }
            entries.push_back(Entry { at, text: text.clone() });
        }
        if let Some(sink) = &self.sink {
            sink(&text);
        }
    }

    /// Records the link's quality, replacing the previous such line instead of
    /// adding one, so a metric refreshed every few seconds doesn't push the
    /// connection events out of the list.
    pub fn push_metrics(&self, line: &str) {
        let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old) = entries.iter().rposition(|e| e.text.starts_with(METRICS_PREFIX)) {
            entries.remove(old);
        }
        if entries.len() >= CAPACITY {
            entries.pop_front();
        }
        entries.push_back(Entry { at, text: format!("{METRICS_PREFIX}{line}") });
    }

    /// Oldest first.
    pub fn snapshot(&self) -> Vec<Entry> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_the_latest_events() {
        let log = ConnLog::default();
        for i in 0..CAPACITY + 5 {
            log.push(format!("event {i}"));
        }
        let all = log.snapshot();
        assert_eq!(all.len(), CAPACITY);
        assert_eq!(all[0].text, "event 5");
        assert_eq!(all[CAPACITY - 1].text, format!("event {}", CAPACITY + 4));
    }

    #[test]
    fn a_log_file_is_read_back_across_its_rotation() {
        let dir = std::env::temp_dir().join(format!("fcm-connlog-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("connection.log");
        assert_eq!(read_file(&path), "");
        append_capped(&path, "first", 5);
        append_capped(&path, "second", 5);
        assert!(old_path(&path).exists());
        assert_eq!(read_file(&path), "first\nsecond\n");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn metrics_replace_their_previous_line() {
        let log = ConnLog::default();
        log.push("dial ok");
        log.push_metrics("direct 20 ms");
        log.push("path changed");
        log.push_metrics("direct 18 ms");
        let all: Vec<_> = log.snapshot().into_iter().map(|e| e.text).collect();
        assert_eq!(all, ["dial ok", "path changed", "link: direct 18 ms"]);
    }

    #[test]
    fn sink_gets_events_but_not_metrics() {
        let seen = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let s2 = seen.clone();
        let log = ConnLog::with_sink(Box::new(move |t| s2.lock().unwrap().push(t.to_string())));
        log.push("dial ok");
        log.push_metrics("direct 20 ms");
        log.push("closed");
        assert_eq!(*seen.lock().unwrap(), ["dial ok", "closed"]);
    }
}
