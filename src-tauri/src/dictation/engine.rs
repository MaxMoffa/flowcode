//! The recognizing: whisper.cpp through whisper-rs. A loaded model is kept for
//! a while after a session so the next one starts at once.

use flowcode_shared::i18n::tr;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState};

/// How long a model stays loaded once no session uses it.
const KEEP_LOADED: Duration = Duration::from_secs(5 * 60);

/// Steers Whisper towards the vocabulary of the chat (it mangles "Nginx" or
/// "commit" without it). The lead-in is in the language spoken, so it doesn't
/// bias detection or pollute another language.
fn initial_prompt(language: &str) -> &'static str {
    match language {
        "it" => "Programmazione: Nginx, Docker, Git, branch, commit, TypeScript, Rust, npm, API, HTTPS.",
        "en" => "Programming: Nginx, Docker, Git, branch, commit, TypeScript, Rust, npm, API, HTTPS.",
        _ => "Nginx, Docker, Git, branch, commit, TypeScript, Rust, npm, API, HTTPS.",
    }
}

/// Formulas Whisper makes up out of near-silence (its training data is full of
/// subtitle credits); only a short text that opens with one is an invention.
const HALLUCINATIONS: [&str; 4] = ["sottotitoli", "grazie per la visione", "thank you for watching", "subtitles by"];

/// Longest text, in words, still taken for a made-up formula.
const HALLUCINATION_MAX_WORDS: usize = 8;

/// The model most recently used, loaded.
#[derive(Default, Clone)]
pub struct ContextCache(Arc<Mutex<CacheState>>);

#[derive(Default)]
struct CacheState {
    slot: Option<Cached>,
    /// Whether the thread that frees the slot is alive (there is only one).
    reaper_running: bool,
}

struct Cached {
    model: String,
    /// The GPU it's loaded on, none for the CPU.
    device: Option<i32>,
    context: Arc<WhisperContext>,
    /// When the model is let go, unless a later `put` extends it.
    expires_at: Instant,
}

impl ContextCache {
    /// The cached context of `model` on `device`, taking it out (a session
    /// holds it while it runs and hands it back with `put`).
    pub fn take(&self, model: &str, device: Option<i32>) -> Option<Arc<WhisperContext>> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        match state.slot.take() {
            Some(cached) if cached.model == model && cached.device == device => Some(cached.context),
            _ => None,
        }
    }

    /// Keeps `context` loaded for the next session, for a few minutes.
    pub fn put(&self, model: &str, device: Option<i32>, context: Arc<WhisperContext>) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.slot = Some(Cached { model: model.to_string(), device, context, expires_at: Instant::now() + KEEP_LOADED });
        if state.reaper_running {
            return;
        }
        state.reaper_running = true;
        let cache = self.0.clone();
        let spawned = std::thread::Builder::new().name("dictation-reaper".into()).spawn(move || loop {
            let expires_at = {
                let mut state = cache.lock().unwrap_or_else(|e| e.into_inner());
                match state.slot.as_ref().map(|c| c.expires_at) {
                    Some(at) if Instant::now() < at => at,
                    Some(_) => {
                        state.slot = None;
                        state.reaper_running = false;
                        return;
                    }
                    None => {
                        state.reaper_running = false;
                        return;
                    }
                }
            };
            std::thread::sleep(expires_at.saturating_duration_since(Instant::now()));
        });
        if spawned.is_err() {
            // No reaper: drop the model now rather than keep it forever.
            state.slot = None;
            state.reaper_running = false;
        }
    }

    /// Lets go of `model` (it's being deleted).
    pub fn forget(&self, model: &str) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.slot.as_ref().is_some_and(|c| c.model == model) {
            state.slot = None;
        }
    }
}

/// A graphics card Whisper can run on.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GpuDevice {
    /// What `load` takes: its position among the GPUs.
    id: i32,
    name: String,
    /// A card of its own, rather than one built into the processor.
    discrete: bool,
}

/// The raw ggml enumeration. It initializes ggml's backend registry, Vulkan
/// included, so a buggy driver can crash the process right here: on Windows only
/// the probe process (`gpu_probe`) and tests call it.
#[cfg(windows)]
pub fn enumerate_gpus_in_process() -> Vec<GpuDevice> {
    use whisper_rs::whisper_rs_sys as sys;
    let mut devices = Vec::new();
    // SAFETY: ggml owns the devices and their strings for the whole run.
    unsafe {
        for index in 0..sys::ggml_backend_dev_count() {
            let device = sys::ggml_backend_dev_get(index);
            let kind = sys::ggml_backend_dev_type(device);
            let discrete = kind == sys::ggml_backend_dev_type_GGML_BACKEND_DEVICE_TYPE_GPU;
            if !discrete && kind != sys::ggml_backend_dev_type_GGML_BACKEND_DEVICE_TYPE_IGPU {
                continue;
            }
            let name = std::ffi::CStr::from_ptr(sys::ggml_backend_dev_description(device)).to_string_lossy().into_owned();
            devices.push(GpuDevice { id: devices.len() as i32, name, discrete });
        }
    }
    devices
}

/// How long the probe may take before it's taken for hung.
#[cfg(windows)]
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// Runs the enumeration in a child copy of this executable: a driver that
/// crashes or hangs there costs the probe, not the app. None if it failed.
#[cfg(windows)]
fn probe_gpus() -> Option<Vec<GpuDevice>> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut child = Command::new(std::env::current_exe().ok()?)
        .arg(super::gpu_probe::ARGUMENT)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .ok()?;
    // Read on a thread so a full pipe can't stall the child while we poll.
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::Builder::new()
        .name("dictation-probe-reader".into())
        .spawn(move || {
            let mut text = String::new();
            let _ = stdout.read_to_string(&mut text);
            text
        })
        .ok()?;
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let text = reader.join().ok()?;
    if !status.success() {
        return None;
    }
    // ggml logs its devices to stdout first: the list is the last line.
    serde_json::from_str(text.lines().rev().find(|l| !l.trim().is_empty())?.trim()).ok()
}

/// The GPUs Whisper can use, in its order. None when this build has no GPU
/// backend or this PC has no working Vulkan. Probed out of process once per run
/// (a driver that crashes on init must not take the app down); when that fails
/// or finds nothing, Vulkan is kept out of this process for good. Must run
/// before the first in-process ggml/whisper call.
#[cfg(windows)]
pub fn gpu_devices() -> Vec<GpuDevice> {
    static DEVICES: std::sync::OnceLock<Vec<GpuDevice>> = std::sync::OnceLock::new();
    DEVICES
        .get_or_init(|| {
            let devices = probe_gpus().unwrap_or_else(|| {
                eprintln!("[dictation] GPU probe failed, Vulkan disabled: dictation runs on the CPU");
                Vec::new()
            });
            if devices.is_empty() {
                super::vulkan_loader::disable();
            }
            devices
        })
        .clone()
}

#[cfg(not(windows))]
pub fn gpu_devices() -> Vec<GpuDevice> {
    Vec::new()
}

/// The GPU to use for `accel` ("cpu", "gpu" or else automatic), none meaning
/// the CPU: the one named `chosen`, else a discrete one (ggml may well list the
/// integrated GPU first), else any. Fails if "gpu" finds none.
pub fn resolve_device(accel: &str, chosen: &str, devices: &[GpuDevice]) -> Result<Option<i32>, String> {
    if accel == "cpu" || gpu_disabled() {
        return Ok(None);
    }
    let device = devices
        .iter()
        .find(|d| d.name == chosen)
        .or_else(|| devices.iter().find(|d| d.discrete))
        .or_else(|| devices.first());
    match device {
        Some(device) => Ok(Some(device.id)),
        None if accel == "gpu" => {
            Err(tr("Nessuna GPU disponibile: scegli Automatica nelle impostazioni.", "No GPU available: choose Automatic in Settings.").to_string())
        }
        None => Ok(None),
    }
}

/// Free memory on GPU `device` (its position among the GPUs, as in `load`), in
/// bytes; None when ggml doesn't know. Call only once `gpu_devices` listed it.
#[cfg(windows)]
fn gpu_free_bytes(device: i32) -> Option<usize> {
    use whisper_rs::whisper_rs_sys as sys;
    let mut seen = 0;
    // SAFETY: ggml owns the devices for the whole run; the probe vetted the driver.
    unsafe {
        for index in 0..sys::ggml_backend_dev_count() {
            let dev = sys::ggml_backend_dev_get(index);
            let kind = sys::ggml_backend_dev_type(dev);
            if kind != sys::ggml_backend_dev_type_GGML_BACKEND_DEVICE_TYPE_GPU && kind != sys::ggml_backend_dev_type_GGML_BACKEND_DEVICE_TYPE_IGPU {
                continue;
            }
            if seen == device {
                let (mut free, mut total) = (0usize, 0usize);
                sys::ggml_backend_dev_memory(dev, &mut free, &mut total);
                return (total > 0).then_some(free);
            }
            seen += 1;
        }
    }
    None
}

#[cfg(not(windows))]
fn gpu_free_bytes(_device: i32) -> Option<usize> {
    None
}

/// GPU memory loading `model_bytes` of weights takes: the weights, plus the
/// attention caches and compute buffers (well under half the model, plus a bit).
fn gpu_bytes_needed(model_bytes: u64) -> u64 {
    model_bytes + model_bytes / 2 + 256 * 1024 * 1024
}


// ---------------------------------------------------------------- GPU crash-loop guard

/// ggml/Vulkan can abort the whole process (GGML_ASSERT, a driver fault) and
/// no handler can stop it. So a marker file exists while a GPU operation runs;
/// finding one at the next start means the previous run died inside it, and the
/// GPU is switched off (`dictation-gpu-disabled`, delete it to try again).
static GUARD_DIR: OnceLock<PathBuf> = OnceLock::new();
static GUARD_CHECKED: OnceLock<()> = OnceLock::new();

const GPU_INFLIGHT: &str = "dictation-gpu-inflight";
const GPU_DISABLED: &str = "dictation-gpu-disabled";
/// How many GPU operations in a row ended the app (a number), until one finishes or `GPU_DISABLED` is written.
const GPU_STRIKES: &str = "dictation-gpu-strikes";
/// Consecutive GPU-operation crashes after which the GPU is switched off.
const GPU_MAX_STRIKES: u32 = 2;

/// Sets where the marker files live (first call wins) and, once per process,
/// judges a stale marker: it counts as a GPU crash only when the process that wrote it
/// (the marker holds its pid) ended without a clean exit; a quit, a kill from the Task
/// Manager or a shutdown mid-dictation is no reason to leave the GPU.
pub fn init_gpu_guard(dir: PathBuf) {
    let dir = GUARD_DIR.get_or_init(|| dir);
    GUARD_CHECKED.get_or_init(|| {
        let inflight = dir.join(GPU_INFLIGHT);
        let Ok(text) = std::fs::read_to_string(&inflight) else { return };
        let _ = std::fs::remove_file(&inflight);
        let crashed = text.trim().parse::<u32>().is_ok_and(crate::crash::ended_badly);
        if !crashed {
            eprintln!("[dictation] the previous run stopped during a GPU operation but exited normally: GPU stays on");
            return;
        }
        let _ = std::fs::create_dir_all(dir);
        let strikes = std::fs::read_to_string(dir.join(GPU_STRIKES)).ok().and_then(|t| t.trim().parse::<u32>().ok()).unwrap_or(0) + 1;
        if strikes >= GPU_MAX_STRIKES {
            eprintln!("[dictation] {strikes} runs in a row died during a GPU operation: dictation uses the CPU from now on");
            let _ = std::fs::write(dir.join(GPU_DISABLED), format!("{strikes} runs in a row died during a GPU operation
"));
            let _ = std::fs::remove_file(dir.join(GPU_STRIKES));
        } else {
            eprintln!("[dictation] the previous run died during a GPU operation (strike {strikes} of {GPU_MAX_STRIKES})");
            let _ = std::fs::write(dir.join(GPU_STRIKES), strikes.to_string());
        }
    });
}

/// True once GPU operations killed the app repeatedly: dictation must stay on the CPU.
pub fn gpu_disabled() -> bool {
    GUARD_DIR.get().is_some_and(|d| d.join(GPU_DISABLED).exists())
}

/// Forgets the crash history so the GPU is tried again.
pub fn reset_gpu_guard() {
    if let Some(dir) = GUARD_DIR.get() {
        let _ = std::fs::remove_file(dir.join(GPU_DISABLED));
        let _ = std::fs::remove_file(dir.join(GPU_STRIKES));
    }
}

/// Held while a GPU model load or transcription runs; removes the marker when
/// it ends (also on an unwinding panic, which doesn't kill the process).
pub struct GpuOp(bool);

impl GpuOp {
    pub fn begin(device: Option<i32>) -> Self {
        let Some(dir) = GUARD_DIR.get().filter(|_| device.is_some()) else { return GpuOp(false) };
        let _ = std::fs::write(dir.join(GPU_INFLIGHT), std::process::id().to_string());
        GpuOp(true)
    }
}

impl Drop for GpuOp {
    fn drop(&mut self) {
        if self.0 {
            if let Some(dir) = GUARD_DIR.get() {
                let _ = std::fs::remove_file(dir.join(GPU_INFLIGHT));
                // The operation came back alive: the earlier crashes were not this GPU's fault, or are fixed.
                if !std::thread::panicking() {
                    let _ = std::fs::remove_file(dir.join(GPU_STRIKES));
                }
            }
        }
    }
}

/// Loads the model at `path` on the GPU `device`, or on the CPU with none.
pub fn load(path: &Path, device: Option<i32>) -> Result<Arc<WhisperContext>, String> {
    // whisper.cpp doesn't check the weights' GPU allocation: when the card is
    // out of memory it aborts the whole app (GGML_ASSERT(buffer)). Refuse here,
    // so the caller falls back to the CPU instead.
    if let (Some(device), Ok(meta)) = (device, std::fs::metadata(path)) {
        if let Some(free) = gpu_free_bytes(device) {
            if (free as u64) < gpu_bytes_needed(meta.len()) {
                eprintln!("[dictation] GPU {device}: {} MB free, model needs more: not loading it there", free / (1024 * 1024));
                return Err(tr("Memoria della GPU insufficiente per il modello vocale.", "Not enough GPU memory for the speech model.").to_string());
            }
        }
    }
    let path = path.to_str().ok_or_else(|| tr("Percorso del modello non valido.", "Invalid model path.").to_string())?;
    let mut params = WhisperContextParameters::default();
    // Flash attention speeds up the GPU and does nothing for the CPU.
    params.use_gpu(device.is_some()).flash_attn(device.is_some()).gpu_device(device.unwrap_or(0));
    WhisperContext::new_with_params(path, params).map(Arc::new).map_err(|e| {
        let base = tr("Impossibile caricare il modello vocale", "Couldn't load the speech model");
        format!("{base}: {e}")
    })
}

pub fn new_state(context: &WhisperContext) -> Result<WhisperState, String> {
    context.create_state().map_err(|e| e.to_string())
}

/// Whisper's language codes for what the frontend asked: a comma-separated list
/// of the primary subtags of BCP 47 tags ("it-IT, en" → ["it", "en"]). Empty
/// ("auto", none, or nothing Whisper knows) means detect among all of them.
pub fn language_codes(requested: Option<&str>) -> Vec<String> {
    let mut codes: Vec<String> = Vec::new();
    for tag in requested.unwrap_or_default().split(',') {
        let primary = tag.trim().split(['-', '_']).next().unwrap_or_default().to_ascii_lowercase();
        // Letters only: get_lang_id panics on a NUL byte.
        if primary.is_empty()
            || primary == "auto"
            || !primary.bytes().all(|b| b.is_ascii_alphabetic())
            || whisper_rs::get_lang_id(&primary).is_none()
        {
            continue;
        }
        if !codes.contains(&primary) {
            codes.push(primary);
        }
    }
    codes
}

fn thread_count() -> i32 {
    std::thread::available_parallelism().map_or(4, |n| n.get()).min(8) as i32
}

/// The allowed language id with the highest probability (the first on a tie),
/// `probs` being indexed by language id.
fn best_allowed(probs: &[f32], allowed: &[i32]) -> Option<i32> {
    let mut best: Option<(i32, f32)> = None;
    for &id in allowed {
        let Some(&p) = usize::try_from(id).ok().and_then(|i| probs.get(i)) else { continue };
        if best.is_none_or(|(_, top)| p > top) {
            best = Some((id, p));
        }
    }
    best.map(|(id, _)| id)
}

/// The language to transcribe `audio` in: "auto" with no `allowed` language, the
/// one there is, or else the most likely of them according to Whisper.
pub fn pick_language(state: &mut WhisperState, audio: &[f32], allowed: &[String]) -> String {
    match allowed {
        [] => return "auto".into(),
        [only] => return only.clone(),
        _ => {}
    }
    let first = allowed[0].clone();
    let threads = thread_count() as usize;
    if state.pcm_to_mel(audio, threads).is_err() {
        return first;
    }
    let Ok((_, probs)) = state.lang_detect(0, threads) else { return first };
    let ids: Vec<i32> = allowed.iter().filter_map(|code| whisper_rs::get_lang_id(code)).collect();
    best_allowed(&probs, &ids)
        .and_then(|id| allowed.iter().find(|code| whisper_rs::get_lang_id(code) == Some(id)).cloned())
        .unwrap_or(first)
}

/// Whether `text` is nothing, punctuation, or one of Whisper's inventions.
pub fn is_hallucination(text: &str) -> bool {
    if !text.chars().any(char::is_alphanumeric) {
        return true;
    }
    let lower = text.to_lowercase();
    if lower.contains("amara.org") {
        return true;
    }
    let normalized = lower.trim_matches(|c: char| !c.is_alphanumeric());
    normalized.split_whitespace().count() <= HALLUCINATION_MAX_WORDS
        && HALLUCINATIONS.iter().any(|h| normalized.starts_with(h))
}

/// Longest "(...)" or "*...*", in words, still taken for a sound description.
const ANNOTATION_MAX_WORDS: usize = 3;

/// `text` without the sounds Whisper describes instead of words ("[Musica]",
/// "(risate)", "*applausi*", "♪"), with the spacing left behind tidied up.
pub fn strip_annotations(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        let close = match c {
            '[' => Some((']', usize::MAX)),
            '(' => Some((')', ANNOTATION_MAX_WORDS)),
            '*' => Some(('*', ANNOTATION_MAX_WORDS)),
            _ => None,
        };
        if let Some((close, max_words)) = close {
            if let Some(end) = rest[1..].find(close) {
                let inner = &rest[1..1 + end];
                if inner.split_whitespace().count() <= max_words {
                    rest = &rest[1 + end + close.len_utf8()..];
                    out.push(' ');
                    continue;
                }
            }
        }
        if !matches!(c, '♪' | '♫') {
            out.push(c);
        }
        rest = &rest[c.len_utf8()..];
    }
    let mut tidy = String::with_capacity(out.len());
    for word in out.split_whitespace() {
        let glued = word.chars().next().is_some_and(|c| matches!(c, ',' | '.' | '!' | '?' | ';' | ':'));
        if !tidy.is_empty() && !glued {
            tidy.push(' ');
        }
        tidy.push_str(word);
    }
    tidy
}

/// How much of the text dictated so far is fed back as context, in characters.
const CONTEXT_TAIL_CHARS: usize = 200;

/// The last ~`CONTEXT_TAIL_CHARS` characters of `context`, cut on a char
/// boundary and starting at a whole word.
fn context_tail(context: &str) -> &str {
    let context = context.trim();
    let total = context.chars().count();
    if total <= CONTEXT_TAIL_CHARS {
        return context;
    }
    let start = context.char_indices().nth(total - CONTEXT_TAIL_CHARS).map_or(0, |(i, _)| i);
    // Cut mid-word: skip to the first whole word (unless the cut fell on a space).
    let cut_mid_word = !context[..start].ends_with(char::is_whitespace) && !context[start..].starts_with(char::is_whitespace);
    let tail = &context[start..];
    if cut_mid_word {
        match tail.find(char::is_whitespace) {
            Some(i) => tail[i..].trim_start(),
            None => "",
        }
    } else {
        tail.trim_start()
    }
}

/// The initial prompt: the language's base vocabulary, the user's own
/// `vocabulary`, then the tail of the `context` dictated just before.
fn build_prompt(language: &str, vocabulary: &str, context: &str) -> String {
    let mut prompt = initial_prompt(language).to_string();
    // Whisper turns the prompt into a C string and panics on a NUL byte.
    let vocabulary = vocabulary.replace('\0', "");
    let vocabulary = vocabulary.trim();
    if !vocabulary.is_empty() {
        prompt.push(' ');
        prompt.push_str(vocabulary);
    }
    let tail = context_tail(context);
    if !tail.is_empty() {
        prompt.push(' ');
        prompt.push_str(tail);
    }
    prompt.retain(|c| c != '\0');
    prompt
}

/// The words in `audio` (16 kHz mono), or "" if there are none worth keeping.
/// `context` is what was dictated just before (it steers spelling and style),
/// `vocabulary` the user's own terms; `beam` trades speed for accuracy.
pub fn transcribe(
    state: &mut WhisperState,
    audio: &[f32],
    language: &str,
    context: &str,
    vocabulary: &str,
    beam: bool,
) -> Result<String, String> {
    let strategy = if beam {
        SamplingStrategy::BeamSearch { beam_size: 5, patience: -1.0 }
    } else {
        SamplingStrategy::Greedy { best_of: 1 }
    };
    let mut params = FullParams::new(strategy);
    params.set_language(Some(language));
    params.set_n_threads(thread_count());
    params.set_no_context(true);
    // Several segments: with one, whisper.cpp drops what follows an early end of text.
    params.set_single_segment(false);
    params.set_suppress_blank(true);
    // No "[Musica]", "(risate)", "♪": sounds aren't words.
    params.set_suppress_nst(true);
    params.set_no_speech_thold(0.6);
    params.set_initial_prompt(&build_prompt(language, vocabulary, context));
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_special(false);
    params.set_print_timestamps(false);
    state.full(params, audio).map_err(|e| e.to_string())?;
    let mut text = String::new();
    for segment in state.as_iter() {
        let piece = segment.to_string();
        let piece = piece.trim();
        if !piece.is_empty() {
            if !text.is_empty() {
                text.push(' ');
            }
            text.push_str(piece);
        }
    }
    let text = strip_annotations(&text);
    Ok(if is_hallucination(&text) { String::new() } else { text })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_codes_take_the_primary_subtags() {
        assert_eq!(language_codes(Some("it")), ["it"]);
        assert_eq!(language_codes(Some("it-IT")), ["it"]);
        assert_eq!(language_codes(Some("EN_us")), ["en"]);
        assert_eq!(language_codes(Some("pt-BR")), ["pt"]);
        assert_eq!(language_codes(Some("it, en-US,it,xx")), ["it", "en"]);
        assert!(language_codes(Some("auto")).is_empty());
        assert!(language_codes(Some("  ")).is_empty());
        assert!(language_codes(None).is_empty());
    }

    #[test]
    fn the_likeliest_allowed_language_wins() {
        let probs = [0.1, 0.5, 0.3, 0.05];
        assert_eq!(best_allowed(&probs, &[0, 2, 3]), Some(2));
        assert_eq!(best_allowed(&probs, &[3, 0]), Some(0));
        assert_eq!(best_allowed(&[0.2, 0.2], &[1, 0]), Some(1));
        assert_eq!(best_allowed(&probs, &[9, -1]), None);
        assert_eq!(best_allowed(&probs, &[]), None);
    }

    #[test]
    fn the_device_follows_the_setting() {
        let gpu = |id, name: &str, discrete| GpuDevice { id, name: name.into(), discrete };
        let both = [gpu(0, "Radeon", false), gpu(1, "RTX", true)];
        assert_eq!(resolve_device("cpu", "RTX", &both), Ok(None));
        // A discrete GPU beats the first one listed.
        assert_eq!(resolve_device("auto", "", &both), Ok(Some(1)));
        assert_eq!(resolve_device("gpu", "", &both), Ok(Some(1)));
        // The user's pick wins; a card no longer there doesn't count.
        assert_eq!(resolve_device("auto", "Radeon", &both), Ok(Some(0)));
        assert_eq!(resolve_device("auto", "Gone", &both), Ok(Some(1)));
        assert_eq!(resolve_device("auto", "", &both[..1]), Ok(Some(0)));
        assert_eq!(resolve_device("auto", "", &[]), Ok(None));
        assert!(resolve_device("gpu", "", &[]).is_err());
    }

    #[test]
    fn hallucinations_are_recognised() {
        assert!(is_hallucination(""));
        assert!(is_hallucination("  ... "));
        assert!(is_hallucination("."));
        assert!(is_hallucination("Sottotitoli creati dalla comunità Amara.org"));
        assert!(is_hallucination("Grazie per la visione!"));
        assert!(is_hallucination("Thank you for watching."));
        assert!(is_hallucination("Subtitles by the Amara.org community"));
        assert!(!is_hallucination("Apri il file di configurazione di Nginx."));
        assert!(!is_hallucination("42"));
        assert!(!is_hallucination("Aggiungi i sottotitoli al video"));
        assert!(!is_hallucination("Scrivi un test che stampa thank you for watching alla fine del video"));
        assert!(is_hallucination("Sottotitoli a cura di QTSS"));
    }

    #[test]
    fn sound_descriptions_are_stripped() {
        assert_eq!(strip_annotations("[Musica]"), "");
        assert_eq!(strip_annotations("Apri il file [rumore di sottofondo] di Nginx."), "Apri il file di Nginx.");
        assert_eq!(strip_annotations("Va bene (risate) allora"), "Va bene allora");
        assert_eq!(strip_annotations("Fatto *applausi* ."), "Fatto.");
        assert_eq!(strip_annotations("♪ la la ♪"), "la la");
        assert_eq!(strip_annotations("ciao [musica], come va"), "ciao, come va");
        // Longer parentheses are the speaker's, kept.
        assert_eq!(strip_annotations("usa Docker (o Podman se preferisci)"), "usa Docker (o Podman se preferisci)");
        assert_eq!(strip_annotations("apri ( senza chiudere"), "apri ( senza chiudere");
        assert_eq!(strip_annotations("2 * 3 fa 6"), "2 * 3 fa 6");
    }

    #[test]
    fn the_prompt_follows_the_language() {
        assert!(initial_prompt("it").starts_with("Programmazione:"));
        assert!(initial_prompt("en").starts_with("Programming:"));
        assert_eq!(initial_prompt("auto"), initial_prompt("fr"));
        assert!(initial_prompt("auto").starts_with("Nginx"));
    }

    #[test]
    fn the_prompt_adds_vocabulary_and_context() {
        let base = initial_prompt("it");
        assert_eq!(build_prompt("it", "", ""), base);
        assert_eq!(build_prompt("it", "  ", "  \n "), base);
        assert_eq!(build_prompt("it", "Flowcode", ""), format!("{base} Flowcode"));
        assert_eq!(build_prompt("it", "", "ciao a tutti"), format!("{base} ciao a tutti"));
        assert_eq!(build_prompt("it", "Flowcode", "ciao"), format!("{base} Flowcode ciao"));
    }

    #[test]
    fn the_context_tail_is_cut_on_whole_words() {
        let short = "una frase breve";
        assert_eq!(context_tail(short), short);
        let long = "parola ".repeat(60);
        let tail = context_tail(&long);
        assert!(tail.chars().count() <= CONTEXT_TAIL_CHARS);
        assert!(tail.chars().count() > CONTEXT_TAIL_CHARS - 10);
        assert!(tail.starts_with("parola"));
        assert!(tail.ends_with("parola"));
        // A single huge word has no whole word to start from.
        assert_eq!(context_tail(&"x".repeat(500)), "");
    }

    #[test]
    fn the_context_tail_respects_multibyte_chars() {
        let long = "è già così perché ".repeat(30);
        let tail = context_tail(&long);
        assert!(tail.chars().count() <= CONTEXT_TAIL_CHARS);
        assert!(tail.starts_with(|c: char| !c.is_whitespace()));
        assert!(long.contains(tail));
        let emoji = "😀 ".repeat(150);
        let tail = context_tail(&emoji);
        assert!(tail.chars().count() <= CONTEXT_TAIL_CHARS);
        assert!(tail.starts_with('😀'));
    }

    /// Run by hand: `FLOWCODE_WHISPER_MODEL=<ggml .bin> FLOWCODE_WHISPER_WAV=<16 kHz
    /// mono 16-bit wav> cargo test --release transcribes_a_wav -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn transcribes_a_wav() {
        let (Ok(model), Ok(wav)) = (std::env::var("FLOWCODE_WHISPER_MODEL"), std::env::var("FLOWCODE_WHISPER_WAV"))
        else {
            panic!("set FLOWCODE_WHISPER_MODEL and FLOWCODE_WHISPER_WAV");
        };
        let audio = read_wav(&wav);
        println!("audio {:.1}s", audio.len() as f32 / 16_000.0);
        let started = std::time::Instant::now();
        #[cfg(windows)]
        let devices = enumerate_gpus_in_process();
        #[cfg(not(windows))]
        let devices = gpu_devices();
        println!("gpus {devices:?}");
        let device = resolve_device("auto", "", &devices).unwrap();
        println!("device {device:?}");
        let context = load(Path::new(&model), device).unwrap();
        let mut state = new_state(&context).unwrap();
        println!("load {:?}", started.elapsed());
        // Twice: the first run on a GPU also pays for compiling its shaders.
        for _ in 0..2 {
            let started = std::time::Instant::now();
            let text = transcribe(&mut state, &audio, "it", "", "", true).unwrap();
            println!("transcribe {:?}: {text}", started.elapsed());
            assert!(!text.is_empty());
        }
    }

    fn read_wav(path: &str) -> Vec<f32> {
        let bytes = std::fs::read(path).unwrap();
        let mut at = 12;
        while at + 8 <= bytes.len() {
            let len = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
            if &bytes[at..at + 4] == b"data" {
                return bytes[at + 8..(at + 8 + len).min(bytes.len())]
                    .chunks_exact(2)
                    .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                    .collect();
            }
            at += 8 + len + (len & 1);
        }
        panic!("no data chunk in {path}");
    }
}
