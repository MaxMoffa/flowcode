//! Memory watch (Windows). A tester's PC crashed with system commit at
//! 84/85 GiB while the Flowcode job (terminals, agents and their children)
//! held ~70 GiB and the GUI only ~50 MB: some child ate the memory, but
//! nothing recorded which. Once a minute this samples the private commit of
//! every process in the job and the system commit, writes it to
//! `<app_data>/memory.log` (picked up by scripts/collect-crash-report.ps1),
//! and warns the user with a toast before Windows runs out.
//!
//! The system commit alone is read every `POLL`: a build or a script can take the
//! last 10 GiB in seconds, and WebView2 aborts on the first allocation Windows
//! refuses. A jump under pressure is sampled at once, and `exhausted` tells the
//! restart box and the crash report that memory was the reason.
//!
//! The same poll drives `mem_relief`, which gives memory back near the limit.

/// How often the job is sampled.
#[cfg(windows)]
const TICK: std::time::Duration = std::time::Duration::from_secs(60);
/// How often the system commit is read in between (one cheap call).
#[cfg(windows)]
const POLL: std::time::Duration = std::time::Duration::from_secs(2);
/// Quiet periods still get a line this often, as a baseline.
#[cfg(windows)]
const BASELINE_EVERY_TICKS: u32 = 10;
/// The job at or above this is logged every tick, with command lines.
#[cfg(windows)]
const HEAVY_JOB_BYTES: u64 = 4 * GIB;
/// System commit at or above this share of the limit is logged every tick.
#[cfg(windows)]
const HEAVY_SYSTEM_PCT: u64 = 85;
/// Toast when system commit reaches this and one child holds at least
/// `TOAST_MIN_CHILD_BYTES` - so the warning names a culprit Flowcode owns.
#[cfg(windows)]
const TOAST_SYSTEM_PCT: u64 = 90;
#[cfg(windows)]
const TOAST_MIN_CHILD_BYTES: u64 = 2 * GIB;
#[cfg(windows)]
const TOAST_QUIET: std::time::Duration = std::time::Duration::from_secs(30 * 60);
/// From here the next allocation may fail: warned again even within `TOAST_QUIET`.
#[cfg(any(windows, test))]
pub(crate) const CRITICAL_SYSTEM_PCT: u64 = 95;
#[cfg(windows)]
const CRITICAL_QUIET: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// Under pressure, a rise of this many points since the last sample is sampled at once.
#[cfg(any(windows, test))]
const JUMP_PCT: u64 = 3;
/// How long a critical reading explains a crash.
#[cfg(windows)]
const EXHAUSTED_FOR_MS: u64 = 60_000;
/// When the commit was last critical (epoch ms), and the highest share read then.
#[cfg(windows)]
static CRITICAL: std::sync::Mutex<Option<(u64, u64)>> = std::sync::Mutex::new(None);
#[cfg(windows)]
const LOG_CAP_BYTES: u64 = 256 * 1024;
#[cfg(any(windows, test))]
const GIB: u64 = 1024 * 1024 * 1024;

pub(crate) fn start(app: &tauri::AppHandle) {
    #[cfg(windows)]
    {
        use tauri::Manager;
        let Ok(dir) = app.path().app_data_dir() else { return };
        let app = app.clone();
        let _ = std::thread::Builder::new()
            .name("mem-watch".into())
            .spawn(move || run(app, dir.join("memory.log")));
    }
    #[cfg(not(windows))]
    let _ = app;
}

/// The share of the commit limit in use (percent) when Windows was out of memory
/// within the last minute; None otherwise. Always None off Windows.
pub(crate) fn exhausted() -> Option<u64> {
    #[cfg(windows)]
    {
        poll_commit();
        let critical = *CRITICAL.lock().unwrap_or_else(|e| e.into_inner());
        critical.filter(|(at, _)| crate::util::now_ms().saturating_sub(*at) < EXHAUSTED_FOR_MS).map(|(_, pct)| pct)
    }
    #[cfg(not(windows))]
    None
}

/// Whether there is commit left to start something heavy (a new webview): a fresh reading. Always true off Windows.
pub(crate) fn has_room() -> bool {
    #[cfg(windows)]
    {
        let (used, limit) = system_commit();
        room(used, limit)
    }
    #[cfg(not(windows))]
    true
}

/// `has_room` of one reading; an unreadable one (no limit) does not hold anything back.
#[cfg(any(windows, test))]
fn room(used: u64, limit: u64) -> bool {
    limit == 0 || (used * 100 / limit < CRITICAL_SYSTEM_PCT && limit.saturating_sub(used) >= GIB)
}

/// A line in memory.log from elsewhere (`mem_relief`).
#[cfg(windows)]
pub(crate) fn note(app: &tauri::AppHandle, text: &str) {
    use tauri::Manager;
    if let Ok(dir) = app.path().app_data_dir() {
        log_line(&dir.join("memory.log"), text);
    }
}

/// Reads the system commit share, remembering when it is critical.
#[cfg(windows)]
fn poll_commit() -> u64 {
    let (used, limit) = system_commit();
    let pct = if limit > 0 { used * 100 / limit } else { 0 };
    if pct >= CRITICAL_SYSTEM_PCT {
        let now = crate::util::now_ms();
        let mut critical = CRITICAL.lock().unwrap_or_else(|e| e.into_inner());
        let peak = critical.filter(|(at, _)| now.saturating_sub(*at) < EXHAUSTED_FOR_MS).map_or(pct, |(_, p)| p.max(pct));
        *critical = Some((now, peak));
    }
    pct
}

/// Whether a reading between two samples is worth a sample of its own: it just
/// became critical, or jumped under pressure.
#[cfg(any(windows, test))]
fn sample_now(pct: u64, sampled: u64) -> bool {
    (pct >= CRITICAL_SYSTEM_PCT && sampled < CRITICAL_SYSTEM_PCT) || (pct >= 90 && pct >= sampled + JUMP_PCT)
}

#[cfg(windows)]
struct Sample {
    pid: u32,
    private: u64,
    peak: u64,
}

#[cfg(windows)]
fn run(app: tauri::AppHandle, log: std::path::PathBuf) {
    let mut ticks = 0u32;
    let mut last_logged_job = 0u64;
    let mut job_peak = 0u64;
    let mut last_toast: Option<std::time::Instant> = None;
    let mut sampled_pct = 0u64;
    log_line(&log, &format!("watch started, Flowcode {} pid {}", env!("CARGO_PKG_VERSION"), std::process::id()));
    loop {
        let since = std::time::Instant::now();
        let mut jumped = false;
        while !jumped && since.elapsed() < TICK {
            std::thread::sleep(POLL);
            let pct = poll_commit();
            crate::mem_relief::observe(&app, pct);
            jumped = sample_now(pct, sampled_pct);
        }
        if !jumped {
            ticks = ticks.wrapping_add(1);
        }
        let mut samples: Vec<Sample> = crate::process_job::pids()
            .into_iter()
            .filter_map(|pid| private_bytes(pid).map(|(private, peak)| Sample { pid, private, peak }))
            .collect();
        samples.sort_by(|a, b| b.private.cmp(&a.private));
        let job: u64 = samples.iter().map(|s| s.private).sum();
        job_peak = job_peak.max(job);
        let gui = private_bytes(std::process::id()).map_or(0, |(p, _)| p);
        let (used, limit) = system_commit();
        let pct = if limit > 0 { used * 100 / limit } else { 0 };
        sampled_pct = pct;

        let heavy = job >= HEAVY_JOB_BYTES || pct >= HEAVY_SYSTEM_PCT;
        let grew = job >= last_logged_job + GIB;
        if heavy || grew || ticks % BASELINE_EVERY_TICKS == 1 {
            last_logged_job = job;
            let top = if heavy { 5 } else { 3 };
            let names = describe(&samples[..samples.len().min(top)], heavy);
            log_line(
                &log,
                &format!(
                    "job {} in {} procs (peak {}) | gui {} | system commit {}/{} ({pct}%){}{} | vmmem {} | abandoned readers {}",
                    gib(job),
                    samples.len(),
                    gib(job_peak),
                    gib(gui),
                    gib(used),
                    gib(limit),
                    if names.is_empty() { "" } else { " | top: " },
                    names,
                    gib(vmmem_bytes()),
                    flowcode_shared::abandoned_readers(),
                ),
            );
        }

        let quiet = last_toast.is_some_and(|t| t.elapsed() < if pct >= CRITICAL_SYSTEM_PCT { CRITICAL_QUIET } else { TOAST_QUIET });
        if let Some(worst) = samples.first().filter(|s| s.private >= TOAST_MIN_CHILD_BYTES) {
            if pct >= TOAST_SYSTEM_PCT && !quiet {
                last_toast = Some(std::time::Instant::now());
                let name = crate::system::with_processes(|sys| {
                    sys.process(sysinfo::Pid::from_u32(worst.pid))
                        .map(|p| p.name().to_string_lossy().into_owned())
                })
                .unwrap_or_else(|| "?".into());
                warn(&app, &name, worst.pid, worst.private, pct);
                log_line(&log, &format!("toast: {name} pid {} {} at system {pct}%", worst.pid, gib(worst.private)));
            }
        }
    }
}

/// `name#pid 3.1 GiB (peak 4.0 GiB)`, `; `-separated; with the (redacted,
/// shortened) command line when `with_cmd`.
#[cfg(windows)]
fn describe(samples: &[Sample], with_cmd: bool) -> String {
    crate::system::with_processes(|sys| {
        samples
            .iter()
            .map(|s| {
                let proc = sys.process(sysinfo::Pid::from_u32(s.pid));
                let name = proc.map_or_else(|| "?".into(), |p| p.name().to_string_lossy().into_owned());
                let mut out = format!("{name}#{} {} (peak {})", s.pid, gib(s.private), gib(s.peak));
                if with_cmd {
                    if let Some(p) = proc {
                        let args: Vec<String> =
                            p.cmd().iter().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
                        let cmd = redact(&args);
                        if !cmd.is_empty() {
                            out.push_str(&format!(" `{cmd}`"));
                        }
                    }
                }
                out
            })
            .collect::<Vec<_>>()
            .join("; ")
    })
}

/// Masks `Bearer <token>` and `://user:pass@` inside one argument.
#[cfg(any(windows, test))]
fn mask_inline(a: &str) -> String {
    let mut s = a.to_string();
    let lower = s.to_ascii_lowercase();
    if let Some(i) = lower.find("bearer ") {
        let start = i + "bearer ".len();
        let end = s[start..].find(char::is_whitespace).map_or(s.len(), |n| start + n);
        s.replace_range(start..end, "***");
    }
    if let Some(i) = s.find("://") {
        let auth_start = i + 3;
        let auth_end = s[auth_start..].find(['/', '?', '#']).map_or(s.len(), |n| auth_start + n);
        if let Some(at) = s[auth_start..auth_end].rfind('@') {
            s.replace_range(auth_start..auth_start + at, "***");
        }
    }
    s
}

/// Joins arguments, hiding values that look like secrets and capping the
/// length: the log travels in crash reports.
#[cfg(any(windows, test))]
fn redact(args: &[String]) -> String {
    const MAX: usize = 160;
    let secretish = |s: &str| {
        let l = s.to_ascii_lowercase();
        ["key", "token", "secret", "password", "passwd", "auth"].iter().any(|w| l.contains(w))
    };
    let mut out: Vec<String> = Vec::new();
    let mut hide_next = false;
    for a in args {
        if hide_next {
            out.push("***".into());
            hide_next = false;
        } else if matches!(a.as_str(), "-H" | "--header" | "-u" | "--user" | "--proxy-user") {
            // The whole next argument (`Authorization: Bearer x`, `user:pass`).
            hide_next = true;
            out.push(a.clone());
        } else if a.eq_ignore_ascii_case("bearer") {
            hide_next = true;
            out.push(a.clone());
        } else if let Some((k, _)) = a.split_once('=').filter(|(k, _)| secretish(k)) {
            out.push(format!("{k}=***"));
        } else {
            hide_next = a.starts_with('-') && secretish(a);
            out.push(mask_inline(a));
        }
    }
    let joined = out.join(" ");
    if joined.chars().count() > MAX {
        format!("{}…", joined.chars().take(MAX).collect::<String>())
    } else {
        joined
    }
}

#[cfg(windows)]
fn warn(app: &tauri::AppHandle, name: &str, pid: u32, bytes: u64, pct: u64) {
    use flowcode_shared::i18n::tr;
    use tauri::Manager;
    let label = if app.get_window("main").is_some() {
        "main".to_string()
    } else {
        let mut labels: Vec<String> = app.windows().into_keys().filter(|l| crate::menu_popup::is_app_window(l)).collect();
        labels.sort();
        labels.into_iter().next().unwrap_or_default()
    };
    let title = tr("Memoria quasi esaurita", "Memory almost exhausted").to_string();
    let risk = if pct >= CRITICAL_SYSTEM_PCT {
        tr(" Chiudi qualcosa: Windows potrebbe interrompere Flowcode e altri programmi.", " Close something: Windows may stop Flowcode and other programs.")
    } else {
        ""
    };
    let body = format!(
        "{name} (PID {pid}) {} {}. {} {pct}%.{risk}",
        tr("usa", "is using"),
        gib(bytes),
        tr("Memoria di sistema al", "System memory at"),
    );
    crate::notify::show(app.clone(), label, String::new(), title, body);
}

/// Private commit now and its peak, in bytes; `None` if the process is gone
/// or not ours to query.
#[cfg(windows)]
fn private_bytes(pid: u32) -> Option<(u64, u64)> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut c: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
        c.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let ok = GetProcessMemoryInfo(h, &mut c as *mut _ as *mut PROCESS_MEMORY_COUNTERS, c.cb);
        CloseHandle(h);
        (ok != 0).then(|| (c.PrivateUsage as u64, c.PeakPagefileUsage as u64))
    }
}

/// Working set of the WSL / Hyper-V VM processes (`vmmem`, `vmmemWSL`): outside Flowcode's
/// job, but what a WSL chat or terminal makes grow.
#[cfg(windows)]
fn vmmem_bytes() -> u64 {
    crate::system::with_processes(|sys| {
        sys.processes()
            .values()
            .filter(|p| p.name().to_string_lossy().to_ascii_lowercase().starts_with("vmmem"))
            .map(|p| p.memory())
            .sum()
    })
}

/// System commit charge and commit limit, in bytes.
#[cfg(windows)]
fn system_commit() -> (u64, u64) {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut m: MEMORYSTATUSEX = std::mem::zeroed();
        m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut m) == 0 {
            return (0, 0);
        }
        (m.ullTotalPageFile.saturating_sub(m.ullAvailPageFile), m.ullTotalPageFile)
    }
}

#[cfg(windows)]
fn gib(bytes: u64) -> String {
    format!("{:.2} GiB", bytes as f64 / GIB as f64)
}

#[cfg(windows)]
fn log_line(path: &std::path::Path, text: &str) {
    let line = format!("{} {text}", crate::remote::connlog::format_utc(crate::util::now_ms()));
    eprintln!("memory: {line}");
    crate::remote::connlog::append_capped(path, &line, LOG_CAP_BYTES);
}

#[cfg(test)]
mod tests {
    use super::{redact, room, sample_now, GIB};

    #[test]
    fn no_room_when_critical_or_under_a_gib_is_left() {
        assert!(room(50 * GIB, 60 * GIB));
        assert!(!room(95 * GIB, 100 * GIB), "critical share");
        assert!(!room(15 * GIB + 1, 16 * GIB), "less than 1 GiB left");
        assert!(room(14 * GIB, 16 * GIB));
        assert!(room(0, 0), "unreadable");
    }

    #[test]
    fn samples_early_only_when_pressure_rises() {
        assert!(!sample_now(80, 40), "a jump far from the limit can wait");
        assert!(sample_now(91, 80));
        assert!(!sample_now(92, 91));
        assert!(sample_now(95, 94), "just became critical");
        assert!(!sample_now(96, 95), "already sampled as critical");
        assert!(sample_now(99, 96));
    }

    #[test]
    fn secrets_are_hidden() {
        let args: Vec<String> =
            ["--api-key", "sk-123", "OPENAI_API_KEY=abc", "run", "build"].iter().map(|s| s.to_string()).collect();
        assert_eq!(redact(&args), "--api-key *** OPENAI_API_KEY=*** run build");
    }

    #[test]
    fn headers_users_bearer_and_url_credentials_are_hidden() {
        let v = |a: &[&str]| redact(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert_eq!(v(&["-H", "Authorization: Bearer x", "http://h/"]), "-H *** http://h/");
        assert_eq!(v(&["--header", "X-Foo: bar", "-u", "me:pw"]), "--header *** -u ***");
        assert_eq!(v(&["curl", "Bearer", "abc123"]), "curl Bearer ***");
        assert_eq!(v(&["https://user:pass@host/path"]), "https://***@host/path");
        assert_eq!(v(&["https://host/a@b"]), "https://host/a@b");
    }
}
