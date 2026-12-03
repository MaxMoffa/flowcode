//! "Segnala un problema": finds the diagnostic files in the app data dir and
//! builds a scrubbed .zip to attach to a GitHub issue.
//!
//! The zip is built from an explicit allow-list, never by walking the app data
//! dir: remote-node.key, remote.json, profiles.json, session.json and
//! plugin-state.json must never end up in it.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::Manager;

/// Zips kept in `reports/`; older ones go.
const KEEP_REPORTS: usize = 5;
/// A hang that came back sooner than this is not worth reporting.
const MIN_HANG_S: u64 = 30;
/// `recent` looks at hangs this young only.
const RECENT_MS: u64 = 7 * 24 * 3600 * 1000;
const TAIL_LINES: usize = 3000;
const TAIL_OLD_LINES: usize = 1000;
const LOGS: [&str; 4] = ["stall.log", "memory.log", "memory.log.old", "webview-restarts.json"];
/// Logs under `app_config_dir` (a different folder from the data dir on Linux/macOS).
const CONFIG_LOGS: [&str; 4] = ["remote.log", "remote.log.old", "remote-client.log", "remote-client.log.old"];
const LABELS: [&str; 4] = ["hang", "performance", "bug", "feedback"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagEvent {
    pub kind: String,
    pub at_ms: u64,
    pub duration_s: Option<u64>,
    pub dump: Option<String>,
    pub detail: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagFile {
    pub name: String,
    pub kind: String,
    pub bytes: u64,
    pub modified_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagSummary {
    pub dir: String,
    pub files: Vec<DiagFile>,
    pub total_bytes: u64,
    pub log_count: u32,
    pub dump_count: u32,
    pub crash_count: u32,
    pub recent: Option<DiagEvent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagPackage {
    pub path: String,
    pub name: String,
    pub bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagReportInfo {
    pub kind: String,
    pub note: String,
    pub event: Option<DiagEvent>,
}

// ---------------------------------------------------------------- paths

fn app_data(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// Where the remote logs live; the data dir when there is no config dir.
fn app_config(app: &tauri::AppHandle, data: &Path) -> PathBuf {
    app.path().app_config_dir().unwrap_or_else(|_| data.to_path_buf())
}

/// `name` under the config dir, or under the data dir if only an older build left it there.
fn config_file(config: &Path, data: &Path, name: &str) -> PathBuf {
    let p = config.join(name);
    if p.exists() { p } else { data.join(name) }
}

fn diag_dir(data: &Path) -> PathBuf {
    data.join("diagnostics")
}

fn ensure_dirs(data: &Path) -> Result<PathBuf, String> {
    let dir = diag_dir(data);
    for sub in ["dumps", "reports"] {
        std::fs::create_dir_all(dir.join(sub)).map_err(|e| format!("create {}: {e}", dir.join(sub).display()))?;
    }
    Ok(dir)
}

// ---------------------------------------------------------------- stall.log

/// `YYYY-MM-DD HH:MM:SS.mmm` (UTC) -> unix ms.
fn parse_ts(s: &str) -> Option<u64> {
    let (date, time) = s.split_once(' ')?;
    let mut d = date.split('-').map(|x| x.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let (hms, frac) = time.split_once('.').unwrap_or((time, "0"));
    let mut t = hms.split(':').map(|x| x.parse::<i64>().ok());
    let (hh, mm, ss) = (t.next()??, t.next()??, t.next()??);
    let ms: i64 = format!("{frac:0<3}").get(..3)?.parse().ok()?;
    let days = crate::crash::days_from_civil(y, m, day);
    u64::try_from((((days * 24 + hh) * 60 + mm) * 60 + ss) * 1000 + ms).ok()
}

/// `"<name> <verb> <N> s"` tail: the number before a trailing " s".
fn trailing_secs(text: &str) -> Option<u64> {
    text.strip_suffix(" s")?.rsplit(' ').next()?.parse().ok()
}

fn file_name_of(path: &str) -> Option<String> {
    path.rsplit(['/', '\\']).next().filter(|n| !n.is_empty()).map(str::to_string)
}

/// Hang events of the main thread and the async runtime, oldest first.
/// Hangs that came back in under 30 s are dropped; `duration_s` None = no
/// "back" line seen. Detail is the raw lines, not scrubbed.
fn parse_stall_events(text: &str) -> Vec<DiagEvent> {
    const NAMES: [&str; 2] = ["main thread", "async runtime"];
    let mut events: Vec<DiagEvent> = Vec::new();
    let mut open: [Option<usize>; 2] = [None, None];
    for line in text.lines() {
        let Some((ts, msg)) = line.get(..23).zip(line.get(24..)) else { continue };
        let Some(at) = parse_ts(ts) else { continue };
        let Some(slot) = NAMES.iter().position(|n| msg.starts_with(n)) else { continue };
        let rest = &msg[NAMES[slot].len()..];
        if rest.starts_with(" stalled: no tick for ") {
            events.push(DiagEvent {
                kind: "hang".into(),
                at_ms: at,
                duration_s: None,
                dump: None,
                detail: line.to_string(),
            });
            open[slot] = Some(events.len() - 1);
        } else if let Some(i) = open[slot] {
            if rest.starts_with(" back after ") {
                events[i].duration_s = trailing_secs(rest);
                events[i].detail.push('\n');
                events[i].detail.push_str(line);
                open[slot] = None;
            } else if let Some(path) = rest.strip_prefix(" hang dump: ") {
                events[i].dump = file_name_of(path.trim());
                events[i].detail.push('\n');
                events[i].detail.push_str(line);
            }
        }
    }
    events.retain(|e| e.duration_s.is_none_or(|d| d >= MIN_HANG_S));
    events
}

/// Parsed events of `stall.log`, scrubbed, with dump names that no longer exist cleared.
fn stall_events(data: &Path) -> Vec<DiagEvent> {
    let text = std::fs::read(data.join("stall.log")).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
    let dumps = diag_dir(data).join("dumps");
    let mut events = parse_stall_events(&text);
    for e in &mut events {
        e.detail = crate::crash::scrub_text(&e.detail);
        if e.dump.as_ref().is_some_and(|d| !dumps.join(d).is_file()) {
            e.dump = None;
        }
    }
    events
}

// ---------------------------------------------------------------- state

fn reported_up_to(data: &Path) -> u64 {
    std::fs::read(diag_dir(data).join("state.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.get("reportedUpTo")?.as_u64())
        .unwrap_or(0)
}

// ---------------------------------------------------------------- summary

fn modified_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

/// Files of `dir` accepted by `keep`, as `DiagFile`s of `kind`.
fn list_dir(dir: &Path, kind: &str, keep: impl Fn(&str) -> bool) -> Vec<DiagFile> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    rd.flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let meta = e.metadata().ok().filter(|m| m.is_file())?;
            keep(&name).then(|| DiagFile { name, kind: kind.into(), bytes: meta.len(), modified_ms: modified_ms(&meta) })
        })
        .collect()
}

fn is_dump(name: &str) -> bool {
    name.starts_with("hang-") && name.ends_with(".dmp")
}

fn is_zip(name: &str) -> bool {
    name.starts_with("flowcode-report-") && name.ends_with(".zip")
}

/// Crash files that go in a package: json/text only, not the mute list.
fn is_crash_text(name: &str) -> bool {
    name != "muted.json" && [".json", ".txt", ".log"].iter().any(|x| name.ends_with(x))
}

fn summarize(data: &Path, config: &Path, now: u64) -> DiagSummary {
    let diag = diag_dir(data);
    let mut files = Vec::new();
    let paths = LOGS.iter().map(|n| (*n, data.join(n))).chain(CONFIG_LOGS.iter().map(|n| (*n, config_file(config, data, n))));
    for (name, path) in paths {
        if let Ok(meta) = std::fs::metadata(path) {
            files.push(DiagFile { name: name.into(), kind: "log".into(), bytes: meta.len(), modified_ms: modified_ms(&meta) });
        }
    }
    files.extend(list_dir(&diag.join("dumps"), "dump", is_dump));
    files.extend(list_dir(&data.join("crash"), "crash", is_crash_text));
    files.extend(list_dir(&diag.join("reports"), "report", is_zip));
    let count = |k: &str| files.iter().filter(|f| f.kind == k).count() as u32;
    let floor = reported_up_to(data);
    let recent = stall_events(data)
        .into_iter()
        .filter(|e| e.at_ms > floor && e.at_ms + RECENT_MS >= now)
        .max_by_key(|e| e.at_ms);
    DiagSummary {
        dir: diag.to_string_lossy().into_owned(),
        total_bytes: files.iter().map(|f| f.bytes).sum(),
        log_count: count("log"),
        dump_count: count("dump"),
        crash_count: count("crash"),
        files,
        recent,
    }
}

// ---------------------------------------------------------------- package

/// `YYYYMMDD-HHMMSS` from `format_utc`'s `YYYY-MM-DD HH:MM:SS.mmm`.
fn file_stamp(ms: u64) -> String {
    let s = crate::remote::connlog::format_utc(ms);
    let date: String = s.chars().take(10).filter(|c| c.is_ascii_digit()).collect();
    let time: String = s.chars().skip(11).take(8).filter(|c| c.is_ascii_digit()).collect();
    format!("{date}-{time}")
}

/// Last `n` lines of `text`.
fn tail_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

fn read_text(path: &Path) -> Option<String> {
    std::fs::read(path).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// Zip names to delete so at most `keep` report zips remain (oldest by name first).
fn stale_reports(names: &[String], keep: usize) -> Vec<String> {
    let mut zips: Vec<&String> = names.iter().filter(|n| is_zip(n)).collect();
    zips.sort();
    let extra = zips.len().saturating_sub(keep);
    zips.into_iter().take(extra).cloned().collect()
}

fn system_text(app: &tauri::AppHandle, data: &Path, now: u64) -> String {
    use sysinfo::System;
    let mut sys = System::new();
    sys.refresh_cpu_all();
    sys.refresh_memory();
    let cpu = sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default();
    let ram_gb = (sys.total_memory() as f64 / 1_073_741_824.0 * 10.0).round() / 10.0;
    let mut out = format!(
        "Flowcode: {}\nOS: {}\nArch: {}\nCPU: {}\nCores: {}\nRAM: {} GB\nGenerated: {} UTC\n",
        app.package_info().version,
        System::long_os_version().unwrap_or_default(),
        std::env::consts::ARCH,
        cpu,
        sys.cpus().len(),
        ram_gb,
        crate::remote::connlog::format_utc(now),
    );
    if let Some(gpu) = read_text(&data.join("gpu.json")) {
        out.push_str("\nGPU:\n");
        out.push_str(&gpu);
        out.push('\n');
    }
    out
}

fn report_md(r: &DiagReportInfo) -> String {
    let mut out = format!("# Report\n\n- Kind: {}\n\n## Note\n\n{}\n", r.kind, r.note);
    if let Some(e) = &r.event {
        out.push_str(&format!("\n## Event\n\n- Time: {} UTC\n", crate::remote::connlog::format_utc(e.at_ms)));
        match e.duration_s {
            Some(d) => out.push_str(&format!("- Duration: {d} s\n")),
            None => out.push_str("- Duration: never came back\n"),
        }
        if let Some(d) = &e.dump {
            out.push_str(&format!("- Dump: {d}\n"));
        }
        out.push_str(&format!("\n```\n{}\n```\n", e.detail));
    }
    out
}

/// Dump to attach: the one named by the event if it exists, else the newest.
fn pick_dump(dir: &Path, wanted: Option<&str>) -> Option<PathBuf> {
    if let Some(n) = wanted.filter(|n| is_dump(n) && !n.contains(['/', '\\'])) {
        let p = dir.join(n);
        if p.is_file() {
            return Some(p);
        }
    }
    let mut dumps: Vec<String> = list_dir(dir, "dump", is_dump).into_iter().map(|f| f.name).collect();
    dumps.sort();
    dumps.pop().map(|n| dir.join(n))
}

fn add_entry(zip: &mut zip::ZipWriter<std::fs::File>, name: &str, bytes: &[u8]) -> Result<(), String> {
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zip.start_file(name, opts).map_err(|e| e.to_string())?;
    zip.write_all(bytes).map_err(|e| e.to_string())
}

fn add_text(zip: &mut zip::ZipWriter<std::fs::File>, name: &str, text: &str) -> Result<(), String> {
    add_entry(zip, name, crate::crash::scrub_text(text).as_bytes())
}

/// A log's tail goes in, and the `.old` file's too when the current one is short.
fn add_rotating(zip: &mut zip::ZipWriter<std::fs::File>, data: &Path, name: &str) -> Result<(), String> {
    let Some(cur) = read_text(&data.join(name)) else { return Ok(()) };
    let short = cur.lines().count() < TAIL_LINES;
    add_text(zip, name, &tail_lines(&cur, TAIL_LINES))?;
    if short {
        let old = format!("{name}.old");
        if let Some(text) = read_text(&data.join(&old)) {
            add_text(zip, &old, &tail_lines(&text, TAIL_OLD_LINES))?;
        }
    }
    Ok(())
}

fn build_package(
    app: &tauri::AppHandle,
    include_dump: bool,
    report: Option<DiagReportInfo>,
) -> Result<DiagPackage, String> {
    let data = app_data(app)?;
    let config = app_config(app, &data);
    let diag = ensure_dirs(&data)?;
    let reports = diag.join("reports");
    let now = crate::util::now_ms();
    let name = format!("flowcode-report-{}.zip", file_stamp(now));
    let path = reports.join(&name);
    let file = std::fs::File::create(&path).map_err(|e| format!("create {}: {e}", path.display()))?;
    // A half-written zip must not stay behind looking like a valid package.
    if let Err(e) = write_package(zip::ZipWriter::new(file), app, &data, &config, &diag, now, include_dump, report.as_ref()) {
        let _ = std::fs::remove_file(&path);
        return Err(e);
    }

    let names: Vec<String> = list_dir(&reports, "report", is_zip).into_iter().map(|f| f.name).collect();
    for old in stale_reports(&names, KEEP_REPORTS) {
        let _ = std::fs::remove_file(reports.join(old));
    }
    let bytes = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    Ok(DiagPackage { path: path.to_string_lossy().into_owned(), name, bytes })
}

fn write_package(
    mut zip: zip::ZipWriter<std::fs::File>,
    app: &tauri::AppHandle,
    data: &Path,
    config: &Path,
    diag: &Path,
    now: u64,
    include_dump: bool,
    report: Option<&DiagReportInfo>,
) -> Result<(), String> {
    add_text(&mut zip, "system.txt", &system_text(app, data, now))?;
    if let Some(r) = &report {
        add_text(&mut zip, "report.md", &report_md(r))?;
    }
    for name in ["stall.log", "webview-restarts.json"] {
        if let Some(t) = read_text(&data.join(name)) {
            add_text(&mut zip, name, &t)?;
        }
    }
    add_rotating(&mut zip, &data, "memory.log")?;
    for name in ["remote.log", "remote-client.log"] {
        // Config dir first; an older build kept remote.log under the data dir.
        let dir = if config.join(name).exists() { config } else { data };
        add_rotating(&mut zip, dir, name)?;
    }
    for f in list_dir(&data.join("crash"), "crash", is_crash_text) {
        if let Some(t) = read_text(&data.join("crash").join(&f.name)) {
            // stderr captures can be large: the end is what matters.
            let t = if f.name.starts_with("stderr-") { tail_lines(&t, TAIL_LINES) } else { t };
            add_text(&mut zip, &format!("crash/{}", f.name), &t)?;
        }
    }
    if include_dump {
        let wanted = report.as_ref().and_then(|r| r.event.as_ref()).and_then(|e| e.dump.as_deref());
        if let Some(p) = pick_dump(&diag.join("dumps"), wanted) {
            let bytes = std::fs::read(&p).map_err(|e| format!("read {}: {e}", p.display()))?;
            let n = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            add_entry(&mut zip, &format!("dumps/{n}"), &bytes)?;
        }
    }
    zip.finish().map(|_| ()).map_err(|e| e.to_string())
}

fn check_label(label: &str) -> Result<(), String> {
    if LABELS.contains(&label) {
        Ok(())
    } else {
        Err(format!("invalid label: {label}"))
    }
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub async fn diag_summary(app: tauri::AppHandle) -> Result<DiagSummary, String> {
    crate::blocking(move || {
        let data = app_data(&app)?;
        Ok(summarize(&data, &app_config(&app, &data), crate::util::now_ms()))
    })
    .await
}

#[tauri::command]
pub async fn diag_open_folder(app: tauri::AppHandle) -> Result<(), String> {
    crate::blocking(move || {
        let dir = ensure_dirs(&app_data(&app)?)?;
        tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn diag_build_package(
    app: tauri::AppHandle,
    include_dump: bool,
    report: Option<DiagReportInfo>,
) -> Result<DiagPackage, String> {
    crate::blocking(move || build_package(&app, include_dump, report)).await
}

#[tauri::command]
pub async fn diag_mark_reported(app: tauri::AppHandle, up_to_ms: u64) -> Result<(), String> {
    crate::blocking(move || {
        let data = app_data(&app)?;
        let dir = ensure_dirs(&data)?;
        let value = reported_up_to(&data).max(up_to_ms);
        let json = serde_json::json!({ "reportedUpTo": value });
        std::fs::write(dir.join("state.json"), json.to_string()).map_err(|e| e.to_string())
    })
    .await
}

#[tauri::command]
pub async fn diag_reveal(app: tauri::AppHandle, path: String) -> Result<(), String> {
    crate::blocking(move || {
        let root = diag_dir(&app_data(&app)?).canonicalize().map_err(|_| "not a diagnostics file".to_string())?;
        let target = PathBuf::from(&path).canonicalize().map_err(|_| "not a diagnostics file".to_string())?;
        if !target.starts_with(&root) {
            return Err("not a diagnostics file".into());
        }
        crate::browser_downloads::reveal_path(&target)
    })
    .await
}

#[tauri::command]
pub async fn diag_issue_url(title: String, body: String, label: String) -> Result<String, String> {
    crate::blocking(move || {
        check_label(&label)?;
        Ok(crate::crash::build_issue_url_with_label(&title, &body, &label))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_world_sample_is_one_unreturned_hang() {
        let text = "2026-12-02 23:42:41.868 main thread stalled: no tick for 6 s\n\
                    2026-12-02 23:43:59.881 invoke from the windows stalled: no tick for 91 s\n";
        let ev = parse_stall_events(text);
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].duration_s, None);
        assert_eq!(ev[0].at_ms, 1_796_254_961_868);
        assert_eq!(ev[0].kind, "hang");
    }

    #[test]
    fn back_line_sets_duration_and_dump_is_matched_by_name() {
        let text = "2026-12-02 10:00:00.000 main thread stalled: no tick for 6 s\n\
                    2026-12-02 10:01:00.000 main thread hang dump: C:\\Users\\x\\diagnostics\\dumps\\hang-20261202-100100.dmp\n\
                    2026-12-02 10:01:30.000 async runtime hang dump: C:\\other.dmp\n\
                    2026-12-02 10:02:00.000 main thread back after 120 s\n";
        let ev = parse_stall_events(text);
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].duration_s, Some(120));
        assert_eq!(ev[0].dump.as_deref(), Some("hang-20261202-100100.dmp"));
        assert_eq!(ev[0].detail.lines().count(), 3);
    }

    #[test]
    fn short_hangs_are_ignored() {
        let text = "2026-12-02 10:00:00.000 async runtime stalled: no tick for 6 s\n\
                    2026-12-02 10:00:20.000 async runtime back after 20 s\n\
                    garbage line\n";
        assert!(parse_stall_events(text).is_empty());
    }

    #[test]
    fn names_do_not_mix() {
        let text = "2026-12-02 10:00:00.000 main thread stalled: no tick for 6 s\n\
                    2026-12-02 10:00:10.000 async runtime back after 50 s\n";
        let ev = parse_stall_events(text);
        assert_eq!(ev.len(), 1);
        assert_eq!(ev[0].duration_s, None);
    }

    #[test]
    fn retention_drops_oldest_zips_only() {
        let names: Vec<String> = [
            "flowcode-report-20261201-000000.zip",
            "flowcode-report-20261203-000000.zip",
            "flowcode-report-20261202-000000.zip",
            "notes.txt",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(stale_reports(&names, 2), vec!["flowcode-report-20261201-000000.zip".to_string()]);
        assert!(stale_reports(&names, 3).is_empty());
    }

    #[test]
    fn label_check() {
        assert!(check_label("hang").is_ok());
        assert!(check_label("feedback").is_ok());
        assert!(check_label("crash").is_err());
        assert!(check_label("").is_err());
    }

    #[test]
    fn tail_keeps_last_lines() {
        assert_eq!(tail_lines("a\nb\nc", 2), "b\nc");
        assert_eq!(tail_lines("a", 5), "a");
    }
}
