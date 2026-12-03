//! Voice dictation for the chat composer. The chat's agents take text, and
//! WebView2 has no Web Speech recognition, so the recognizing is local:
//! Whisper (whisper.cpp) running on the user's machine, on a model they chose
//! to download (models.rs). The microphone is read with cpal and cut into
//! phrases by a voice activity detector (audio.rs); each phrase is transcribed
//! by a worker thread (engine.rs) while the next one is being heard.
//!
//! Events, to the window that started it, each carrying the `session` token the
//! caller gave `dictation_start` (a window may host several chats, only the one
//! that started the session consumes them): `dictation://partial` `{ text }`
//! (the words of the phrase being spoken so far, refreshed as it goes; "…"
//! while a phrase with no such preview yet is being transcribed; "" to clear),
//! `dictation://final` `{ text }` (a phrase settled, which also clears the
//! partial), `dictation://level` `{ value }` (microphone
//! peak, 0..1) and `dictation://end` `{ reason, message? }` with reason
//! "stopped", "silence" or "error". A stop flushes the phrase being spoken: its
//! `final` comes before the `end`. Model downloads report to every window as
//! `dictation://download` `{ id, received, total }`, and a last time with
//! `done` ("installed", "cancelled" or "error", plus `message`).
//!
//! A session can also be fed by the phone (remote.rs): same thread, same phrase
//! cutting and worker, but the audio comes in as `Signal::Audio` from the link
//! instead of the microphone, and the events go to a channel instead of a window.

mod audio;
pub mod cleanup;
mod engine;
mod gpu_probe;
pub use gpu_probe::run_gpu_probe_if_requested;
mod models;
pub mod remote;
#[cfg(windows)]
mod vulkan_loader;

use flowcode_shared::i18n::tr;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use whisper_rs::{WhisperContext, WhisperState};

/// A session with no speech at all for this long ends by itself.
const SILENCE_TIMEOUT: Duration = Duration::from_secs(60);
const LEVEL_EVERY: Duration = Duration::from_millis(50);
/// While a phrase is spoken its words so far are shown at most this often...
const PREVIEW_EVERY: Duration = Duration::from_millis(700);
/// ...and only once it has grown by this much (400 ms of audio) since the last.
const PREVIEW_MIN_NEW: usize = 6_400;
/// The user's vocabulary hint is cut to this many characters.
const VOCABULARY_MAX_CHARS: usize = 300;
/// How much of the phrases settled so far is kept as context, in characters.
const CONTEXT_KEEP_CHARS: usize = 400;

/// What the worker is given to transcribe.
enum Piece {
    /// The phrase being spoken so far: its words are shown, not kept.
    Preview(Vec<f32>),
    /// A finished phrase.
    Phrase(Vec<f32>),
}

/// Hands a finished phrase to the worker, counting it as waiting until the
/// worker takes it.
fn send_phrase(pieces: &mpsc::Sender<Piece>, waiting: &AtomicUsize, phrase: Vec<f32>) {
    waiting.fetch_add(1, Ordering::SeqCst);
    let _ = pieces.send(Piece::Phrase(phrase));
}

/// What the thread of a session is told from outside.
enum Signal {
    /// `notify`: whether the window hears an "end" (not when a new session
    /// replaces this one, or the window is gone).
    Stop { notify: bool },
    /// Microphone audio, 16 kHz mono.
    Audio(Vec<f32>),
    /// The microphone or the recognizing failed.
    Failed(String),
}

/// A running session: the window it reports to and its thread.
struct Session {
    label: String,
    signals: mpsc::Sender<Signal>,
    thread: JoinHandle<()>,
}

impl Session {
    /// Stops the session and waits for its threads to have let go of the
    /// microphone and the model.
    fn finish(self, notify: bool) {
        let _ = self.signals.send(Signal::Stop { notify });
        let _ = self.thread.join();
    }
}

/// The one dictation session of the app, if any, and the model state around it.
#[derive(Default)]
pub struct DictationState {
    session: Mutex<Option<Session>>,
    /// Serialises start and stop: two overlapping starts would fight over
    /// the microphone.
    gate: tokio::sync::Mutex<()>,
    contexts: engine::ContextCache,
    downloads: models::Downloads,
    /// What a phone's session uses (set by the desktop frontend).
    remote_prefs: Mutex<RemotePrefs>,
    /// The thread of a desktop start still loading its model. `dictation_start`
    /// releases `gate` while it waits for the model, so a stop can get in; it
    /// then must not join a thread that is stuck loading.
    starting: Mutex<Option<std::thread::ThreadId>>,
    /// Sessions stopped while starting: their threads end on their own once
    /// the model is loaded; the next start joins them before it opens the mic.
    lingering: Mutex<Vec<JoinHandle<()>>>,
}

/// The desktop's dictation preferences, for sessions that start from the phone.
#[derive(Default, Clone)]
struct RemotePrefs {
    model: Option<String>,
    language: String,
    vocabulary: String,
    accel: String,
    gpu: String,
}

impl DictationState {
    fn take(&self) -> Option<Session> {
        self.session.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    fn take_thread(&self, id: std::thread::ThreadId) -> Option<Session> {
        let mut session = self.session.lock().unwrap_or_else(|e| e.into_inner());
        if session.as_ref().is_some_and(|s| s.thread.thread().id() == id) { session.take() } else { None }
    }

    /// The start of thread `id` is over (ready, failed or abandoned).
    fn end_starting(&self, id: std::thread::ThreadId) {
        let mut starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
        if *starting == Some(id) {
            *starting = None;
        }
    }

    fn stop_thread(&self, id: std::thread::ThreadId) {
        if let Some(session) = self.take_thread(id) {
            let _ = session.signals.send(Signal::Stop { notify: false });
        }
    }

    /// A closed window ends its session, silently: nothing is left to tell.
    pub fn forget(&self, label: &str) {
        let mut session = self.session.lock().unwrap_or_else(|e| e.into_inner());
        if session.as_ref().is_some_and(|s| s.label == label) {
            if let Some(session) = session.take() {
                // Not joined: this runs on the event loop.
                let _ = session.signals.send(Signal::Stop { notify: false });
            }
        }
    }
}

/// Whether this platform can dictate at all; the composer hides its mic if not.
#[tauri::command]
pub fn dictation_supported() -> bool {
    true
}

/// The models on offer, which are installed, and the download in progress.
#[tauri::command]
pub fn dictation_models(app: AppHandle, state: State<'_, DictationState>) -> models::DictationModels {
    let mut list = models::list(&app, &state.downloads);
    list.gpu_disabled_after_crash = engine::gpu_disabled();
    list
}

/// The graphics cards dictation can run on.
#[tauri::command]
pub async fn dictation_gpus() -> Result<Vec<engine::GpuDevice>, String> {
    crate::blocking(|| Ok(engine::gpu_devices())).await
}

/// Startup hook: judges a leftover GPU marker from the previous run.
pub fn init_gpu_guard(dir: std::path::PathBuf) {
    engine::init_gpu_guard(dir);
}

/// Lets dictation try the GPU again after crashes had switched it off.
#[tauri::command]
pub fn dictation_reset_gpu_guard() {
    engine::reset_gpu_guard();
}

/// Downloads a model; resolves once it is installed. Fails with "cancelled" if
/// `dictation_cancel_download` ended it.
#[tauri::command]
pub async fn dictation_download_model(app: AppHandle, id: String) -> Result<(), String> {
    crate::blocking(move || {
        let state = app.state::<DictationState>();
        models::download(&app, &state.downloads, &id)
    })
    .await
}

#[tauri::command]
pub fn dictation_cancel_download(state: State<'_, DictationState>) {
    state.downloads.cancel();
}

/// Remembers the preferences a phone's dictation runs with (the phone has no
/// settings of its own). Same meaning as the arguments of `dictation_start`.
#[tauri::command]
pub fn dictation_set_remote_prefs(
    state: State<'_, DictationState>,
    model: Option<String>,
    language: Option<String>,
    vocabulary: Option<String>,
    accel: Option<String>,
    gpu: Option<String>,
) {
    *state.remote_prefs.lock().unwrap_or_else(|e| e.into_inner()) = RemotePrefs {
        model: model.filter(|m| !m.is_empty()),
        language: language.unwrap_or_default(),
        vocabulary: vocabulary.unwrap_or_default().trim().chars().take(VOCABULARY_MAX_CHARS).collect(),
        accel: accel.unwrap_or_default(),
        gpu: gpu.unwrap_or_default(),
    };
}

#[tauri::command]
pub async fn dictation_delete_model(
    app: AppHandle,
    state: State<'_, DictationState>,
    id: String,
) -> Result<(), String> {
    if state.downloads.is_downloading(&id) {
        return Err(tr("Il modello è in download.", "The model is being downloaded.").to_string());
    }
    state.contexts.forget(&id);
    crate::blocking(move || models::delete(&app, &id)).await
}

/// Starts listening and reports to the calling window. A session already
/// running (in any window) is stopped first. `model` is the id of the model to
/// use (else the best installed one); with none installed this fails with
/// "model-missing". `language` is a code ("it"), a BCP 47 tag ("it-IT") or a
/// comma-separated list of them ("it,en"), among which Whisper picks; none or
/// "auto" lets it detect among all. `vocabulary` is the user's own terms (names,
/// jargon) handed to Whisper as a hint; trimmed and cut to 300 characters.
/// `accel` is where to run ("auto", "gpu" or "cpu"), `gpu` the card's name.
/// Resolves once the microphone is listening
/// and the model loaded, or with why it couldn't.
#[tauri::command]
pub async fn dictation_start(
    window: Window,
    state: State<'_, DictationState>,
    language: Option<String>,
    session: Option<String>,
    model: Option<String>,
    vocabulary: Option<String>,
    accel: Option<String>,
    gpu: Option<String>,
) -> Result<(), String> {
    let gate = state.gate.lock().await;
    let app = window.app_handle().clone();
    if let Ok(dir) = app.path().app_local_data_dir() {
        engine::init_gpu_guard(dir);
    }
    let (model_id, model_path) = model
        .as_deref()
        .or_else(|| models::first_installed(&app))
        .and_then(|id| models::installed_path(&app, id).map(|path| (id.to_string(), path)))
        .ok_or_else(|| "model-missing".to_string())?;
    let token = session.unwrap_or_default();
    let previous = state.take();
    let lingering = std::mem::take(&mut *state.lingering.lock().unwrap_or_else(|e| e.into_inner()));
    if previous.is_some() || !lingering.is_empty() {
        crate::blocking(move || {
            if let Some(previous) = previous {
                previous.finish(false);
            }
            for thread in lingering {
                let _ = thread.join();
            }
            Ok(())
        })
        .await?;
    }
    let (signals, inbox) = mpsc::channel();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let label = window.label().to_string();
    let job = Job {
        sink: Sink::Window { window, token },
        source: Source::Mic,
        languages: engine::language_codes(language.as_deref()),
        vocabulary: vocabulary.unwrap_or_default().trim().chars().take(VOCABULARY_MAX_CHARS).collect(),
        model_id,
        model_path,
        accel: accel.unwrap_or_default(),
        gpu: gpu.unwrap_or_default(),
        contexts: state.contexts.clone(),
        signals: signals.clone(),
    };
    let thread = std::thread::Builder::new()
        .name("dictation".into())
        .spawn(move || run(job, inbox, ready_tx))
        .map_err(|e| e.to_string())?;
    let thread_id = thread.thread().id();
    *state.starting.lock().unwrap_or_else(|e| e.into_inner()) = Some(thread_id);
    *state.session.lock().unwrap_or_else(|e| e.into_inner()) = Some(Session { label: label.clone(), signals, thread });
    // Insert before checking the window map so neither this path nor Destroyed can miss the session.
    if app.get_window(&label).is_none() {
        state.stop_thread(thread_id);
        state.end_starting(thread_id);
        return Err("window_closed".into());
    }
    // The model load can take seconds: a stop must not wait behind the gate
    // for it. It takes the session out (and `starting` tells it not to join
    // the loading thread); then a late "ready" finds no session of ours and
    // just resolves, the thread ending itself with the "end" the stop asked for.
    drop(gate);
    let ready = ready_rx.await.map_err(|e| e.to_string()).and_then(|r| r);
    state.end_starting(thread_id);
    if ready.is_err() {
        // The thread is gone already: don't keep a dead session around.
        if let Some(dead) = state.take_thread(thread_id) {
            let _ = dead.thread.join();
        }
    } else if app.get_window(&label).is_none() {
        state.stop_thread(thread_id);
        return Err("window_closed".into());
    }
    ready
}

/// Stops the session, if there is one; the window still gets its "end".
#[tauri::command]
pub async fn dictation_stop(state: State<'_, DictationState>) -> Result<(), String> {
    let _gate = state.gate.lock().await;
    if let Some(session) = state.take() {
        let id = session.thread.thread().id();
        if *state.starting.lock().unwrap_or_else(|e| e.into_inner()) == Some(id) {
            // Still loading its model: it hears the stop once loaded. Don't
            // wait for that; the next start joins it.
            let _ = session.signals.send(Signal::Stop { notify: true });
            state.lingering.lock().unwrap_or_else(|e| e.into_inner()).push(session.thread);
            return Ok(());
        }
        crate::blocking(move || {
            session.finish(true);
            Ok(())
        })
        .await?;
    }
    Ok(())
}

/// Where the audio of a session comes from.
enum Source {
    /// The default microphone.
    Mic,
    /// The phone: audio is pushed in as `Signal::Audio`.
    Remote,
}

/// Where the events of a session go.
enum Sink {
    /// The window that started it, each event tagged with its `session` token.
    Window { window: Window, token: String },
    /// A phone's session: the same events, reduced to what the phone is told.
    Remote(tokio::sync::mpsc::UnboundedSender<remote::Event>),
}

/// Everything the thread of a session needs.
struct Job {
    sink: Sink,
    source: Source,
    languages: Vec<String>,
    /// The user's own terms, already sanitised.
    vocabulary: String,
    model_id: String,
    model_path: std::path::PathBuf,
    /// Where to run: "auto", "gpu" or "cpu".
    accel: String,
    /// The graphics card picked in Settings, by name.
    gpu: String,
    contexts: engine::ContextCache,
    signals: mpsc::Sender<Signal>,
}

impl Job {
    fn emit(&self, event: &str, mut payload: Value) {
        match &self.sink {
            Sink::Window { window, token } => {
                payload["session"] = json!(token);
                let _ = window.emit_to(window.label(), event, payload);
            }
            Sink::Remote(events) => {
                if let Some(event) = remote::event_of(event, &payload) {
                    let _ = events.send(event);
                }
            }
        }
    }

    /// The session was dropped without an "end" for a window; a phone is
    /// always told how it ended.
    fn emit_dropped(&self) {
        if let Sink::Remote(events) = &self.sink {
            let _ = events.send(remote::Event::End { reason: remote::EndReason::Cancelled, message: None });
        }
    }
}

/// The model ready to use on the device the settings ask for, and that device.
/// Unless the GPU was demanded, one that fails gives way to the CPU.
fn open(job: &Job) -> Result<(Arc<WhisperContext>, WhisperState, Option<i32>), String> {
    let device = engine::resolve_device(&job.accel, &job.gpu, &engine::gpu_devices())?;
    let attempt = |device: Option<i32>| {
        let _gpu = engine::GpuOp::begin(device);
        let context = job.contexts.take(&job.model_id, device).map(Ok).unwrap_or_else(|| engine::load(&job.model_path, device))?;
        let state = engine::new_state(&context)?;
        Ok((context, state, device))
    };
    match attempt(device) {
        Err(_) if device.is_some() && job.accel != "gpu" => attempt(None),
        result => result,
    }
}

/// Transcribes the pieces it is sent, one at a time, until the channel
/// closes. Loads the model first and reports how that went on `loaded`. `busy`
/// is set while it transcribes, `waiting` counts the phrases sent and not yet
/// taken (a preview behind one is stale and skipped).
fn work(
    job: &Job,
    pieces: mpsc::Receiver<Piece>,
    abort: &AtomicBool,
    busy: &AtomicBool,
    waiting: &AtomicUsize,
    loaded: mpsc::Sender<Result<(), String>>,
) {
    let (context, mut state, device) = match open(job) {
        Ok(opened) => opened,
        Err(message) => {
            let _ = loaded.send(Err(message));
            return;
        }
    };
    let _ = loaded.send(Ok(()));
    // Whether words of the current phrase are on screen already.
    let mut previewed = false;
    // The language picked for the current phrase's previews.
    let mut detected: Option<String> = None;
    // What the finished phrases said, steering the next transcriptions.
    let mut last_final = String::new();
    for piece in pieces {
        if abort.load(Ordering::Relaxed) {
            break;
        }
        match piece {
            Piece::Preview(audio) => {
                if waiting.load(Ordering::SeqCst) > 0 {
                    continue;
                }
                busy.store(true, Ordering::SeqCst);
                let _gpu = engine::GpuOp::begin(device);
                let language =
                    detected.get_or_insert_with(|| engine::pick_language(&mut state, &audio, &job.languages)).clone();
                let heard = engine::transcribe(&mut state, &audio, &language, &last_final, &job.vocabulary, false);
                busy.store(false, Ordering::SeqCst);
                if let Ok(text) = heard {
                    if !text.is_empty() && !abort.load(Ordering::Relaxed) {
                        previewed = true;
                        job.emit("dictation://partial", json!({ "text": text }));
                    }
                }
            }
            Piece::Phrase(audio) => {
                // Busy before no longer waiting: the run loop never sees both idle.
                busy.store(true, Ordering::SeqCst);
                waiting.fetch_sub(1, Ordering::SeqCst);
                if !previewed {
                    job.emit("dictation://partial", json!({ "text": "…" }));
                }
                let _gpu = engine::GpuOp::begin(device);
                let language = engine::pick_language(&mut state, &audio, &job.languages);
                let heard = engine::transcribe(&mut state, &audio, &language, &last_final, &job.vocabulary, true);
                busy.store(false, Ordering::SeqCst);
                match heard {
                    Ok(text) if !text.is_empty() => {
                        if !last_final.is_empty() {
                            last_final.push(' ');
                        }
                        last_final.push_str(&text);
                        let total = last_final.chars().count();
                        if total > CONTEXT_KEEP_CHARS {
                            let start = last_final.char_indices().nth(total - CONTEXT_KEEP_CHARS).map_or(0, |(i, _)| i);
                            last_final.drain(..start);
                        }
                        job.emit("dictation://final", json!({ "text": text }));
                    }
                    // Nothing settled: clear the preview or the "…" marker.
                    Ok(_) => job.emit("dictation://partial", json!({ "text": "" })),
                    Err(message) => {
                        job.emit("dictation://partial", json!({ "text": "" }));
                        let base = tr("Il riconoscimento vocale è fallito", "Speech recognition failed");
                        let _ = job.signals.send(Signal::Failed(format!("{base}: {message}")));
                    }
                }
                previewed = false;
                detected = None;
            }
        }
    }
    drop(state);
    job.contexts.put(&job.model_id, device, context);
}

/// The thread of a session: opens the microphone and the model, answers
/// `ready`, then cuts the audio into phrases for the worker until told to stop
/// or something ends the session.
fn run(job: Job, inbox: mpsc::Receiver<Signal>, ready: tokio::sync::oneshot::Sender<Result<(), String>>) {
    let capture = match job.source {
        Source::Mic => {
            let audio_tx = job.signals.clone();
            let error_tx = job.signals.clone();
            let capture = audio::open(
                move |samples| {
                    let _ = audio_tx.send(Signal::Audio(samples.to_vec()));
                },
                move |message| {
                    let _ = error_tx.send(Signal::Failed(message));
                },
            );
            match capture {
                Ok(capture) => Some(capture),
                Err(message) => {
                    let _ = ready.send(Err(message));
                    return;
                }
            }
        }
        // The link feeds `inbox` itself.
        Source::Remote => None,
    };

    let abort = Arc::new(AtomicBool::new(false));
    let busy = AtomicBool::new(false);
    let waiting = AtomicUsize::new(0);
    let (pieces_tx, pieces_rx) = mpsc::channel();
    let (loaded_tx, loaded_rx) = mpsc::channel();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| work(&job, pieces_rx, &abort, &busy, &waiting, loaded_tx));
        // The audio meanwhile queues up in `inbox`.
        match loaded_rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(message)) => {
                let _ = ready.send(Err(message));
                drop(capture);
                let _ = worker.join();
                return;
            }
            Err(_) => {
                let _ = ready.send(Err(tr("Il riconoscimento vocale non è partito.", "Speech recognition didn't start.").to_string()));
                drop(capture);
                return;
            }
        }
        let _ = ready.send(Ok(()));

        let mut segmenter = audio::Segmenter::default();
        let mut peak = 0f32;
        let mut last_sent = 0f32;
        let mut last_level = Instant::now();
        let mut last_activity = Instant::now();
        let mut last_preview = Instant::now();
        // Length of the audio of the last preview of the phrase being heard.
        let mut previewed_len = 0usize;
        // None: the window isn't told (it left, or another session took over).
        let end: Option<(&str, Option<String>)> = loop {
            let signal = inbox.recv_timeout(LEVEL_EVERY);
            match signal {
                Ok(Signal::Stop { notify: true }) => break Some(("stopped", None)),
                Ok(Signal::Stop { notify: false }) | Err(mpsc::RecvTimeoutError::Disconnected) => break None,
                Ok(Signal::Failed(message)) => break Some(("error", Some(message))),
                Ok(Signal::Audio(samples)) => {
                    peak = samples.iter().fold(peak, |p, s| p.max(s.abs()));
                    let done = segmenter.push(&samples);
                    if !done.is_empty() {
                        previewed_len = 0;
                    }
                    for phrase in done {
                        send_phrase(&pieces_tx, &waiting, phrase);
                    }
                    if segmenter.in_phrase() {
                        last_activity = Instant::now();
                    }
                    // The words so far, when the worker has nothing else to do.
                    if !busy.load(Ordering::SeqCst)
                        && waiting.load(Ordering::SeqCst) == 0
                        && last_preview.elapsed() >= PREVIEW_EVERY
                    {
                        if let Some(audio) = segmenter.current().filter(|a| a.len() >= previewed_len + PREVIEW_MIN_NEW) {
                            previewed_len = audio.len();
                            last_preview = Instant::now();
                            let _ = pieces_tx.send(Piece::Preview(audio.to_vec()));
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if last_level.elapsed() >= LEVEL_EVERY {
                last_level = Instant::now();
                // Silence stays quiet on the wire; the first 0 still drops the meter.
                if peak != 0.0 || last_sent != 0.0 {
                    job.emit("dictation://level", json!({ "value": peak.min(1.0) }));
                    last_sent = peak;
                }
                peak = 0.0;
            }
            if !segmenter.in_phrase() && last_activity.elapsed() >= SILENCE_TIMEOUT {
                break Some(("silence", None));
            }
        };

        drop(capture);
        if end.is_some() {
            // Audio that arrived before the stop still counts.
            for signal in inbox.try_iter() {
                if let Signal::Audio(samples) = signal {
                    for phrase in segmenter.push(&samples) {
                        send_phrase(&pieces_tx, &waiting, phrase);
                    }
                }
            }
            if let Some(phrase) = segmenter.flush() {
                send_phrase(&pieces_tx, &waiting, phrase);
            }
        } else {
            abort.store(true, Ordering::Relaxed);
        }
        // Closing the channel lets the worker finish what it was sent (so every
        // "final" is out) and hand the model back to the cache.
        drop(pieces_tx);
        let _ = worker.join();
        if let Some((reason, message)) = end {
            job.emit("dictation://end", json!({ "reason": reason, "message": message }));
        } else {
            job.emit_dropped();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(label: &str) -> (Session, mpsc::Receiver<bool>) {
        let (signals, inbox) = mpsc::channel();
        let (stopped, observed) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            if let Ok(Signal::Stop { notify }) = inbox.recv() { let _ = stopped.send(notify); }
        });
        (Session { label: label.into(), signals, thread }, observed)
    }

    #[test]
    fn a_start_that_lost_its_window_stops_only_its_own_worker() {
        let state = DictationState::default();
        let (session, stopped) = session("main");
        let id = session.thread.thread().id();
        *state.session.lock().unwrap() = Some(session);
        state.stop_thread(id);
        state.stop_thread(id);
        assert!(!stopped.recv_timeout(Duration::from_secs(1)).unwrap());
        assert!(state.take().is_none());
    }

    #[test]
    fn late_start_cleanup_preserves_another_windows_replacement() {
        let state = DictationState::default();
        let (old, stopped) = session("main");
        let old_id = old.thread.thread().id();
        *state.session.lock().unwrap() = Some(old);
        state.forget("main");
        assert!(!stopped.recv_timeout(Duration::from_secs(1)).unwrap());
        let (replacement, replacement_stopped) = session("other");
        let replacement_id = replacement.thread.thread().id();
        *state.session.lock().unwrap() = Some(replacement);
        assert!(state.take_thread(old_id).is_none());
        state.stop_thread(old_id);
        assert!(matches!(replacement_stopped.try_recv(), Err(mpsc::TryRecvError::Empty)));
        state.take_thread(replacement_id).unwrap().finish(false);
        assert!(!replacement_stopped.recv_timeout(Duration::from_secs(1)).unwrap());
    }
}
