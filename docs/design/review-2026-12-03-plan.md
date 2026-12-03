# Stability review 2026-12-03 — plan

Seven read-only audit agents (main-thread hangs, tokio/chat backend, OS resources, remote/iroh, desktop renderer, panics, mobile). Lead-verified items marked ✔.

## Fase 1 — Hang / "invoke morti" (priorità massima)

| ID | Problema | Dove | Fix |
|----|----------|------|-----|
| H1 ✔ | `#[tauri::command(async)]` su `fn` sync gira **inline su un worker tokio**, non sul blocking pool (tauri-macros 2.6.3 `body_async`: `respond_async_serialized(async move { $path(..) })`). 29 comandi: fs read/write/rename/info, watch_dir, pty_spawn/attach, notify_show/once, system_info, session_put, chat_events, chat_preview(_save), wsl_default_distro/wsl_home_dir, open_with_default_app, open_in_system_browser, remote_hosts... Share WSL bloccato / restore finestra → tutti i worker occupati → ogni invoke async muore, eventi vivi (firma freeze 2026-11-30) | grep `command(async)` | `async fn` + `crate::blocking(..)`; timeout per path UNC; check CI/test che vieti `command(async)` su fn sync; correggere commenti `lib.rs:68`, `system.rs:174`, `watcher.rs:124`, `notify.rs:9` |
| H2 | Getter main-thread senza timeout da worker: `window.hwnd()` in menu_popup_ensure, `cursor_position/available_monitors/outer_size/scale_factor` in window_open | menu_popup.rs:51, windows.rs:38-91 | `off_runtime` |
| H3 | `off_runtime` lascia thread bloccato a ogni timeout; URL poll 0.8 s per pagina → ~1 thread/3.8 s durante stall → blocking pool (512) esaurito in ~30 min; `browser_control::watch_loop` accoda `with_webview` ogni 0.7 s senza limite | browser_view.rs:515-560, 1024; browser_control.rs:549 | flag in-flight per pagina, saltare poll se pendente; pausa quando minimizzata |
| H4 ✔ | `RedrawWindow(.. RDW_ALLCHILDREN \| RDW_UPDATENOW)` dentro window proc su WM_SIZE (restore) e resume → paint sincrono cross-process verso child WebView2. Candidato per hang 12-02 (restore dopo 17 min nascosta) | shared/src/lib.rs:286-363 | solo invalidate (no UPDATENOW/ALLCHILDREN) o PostMessage differito |
| H5 ✔ | Hang dump `MiniDumpWriteDump` dal processo stesso: può deadlockare (loader/heap lock) → stall recuperabile diventa permanente | hang_dump.rs:47 | dump out-of-process: `current_exe --hang-dump <pid> <path>` con timeout |
| H6 | Download finito spostato su main thread (`std::fs::copy` cross-volume/OneDrive) + persist sotto lock | browser_downloads.rs:217-322 via on_download | spawn_blocking |
| H7 | Chiusura finestra blocca main thread fino a 15 s su `operation` lock di provider_auth (poll `claude auth status` / wsl.exe); idem a quit | lib.rs:203, provider_auth.rs:339,549 | main thread solo kill; resto su thread |
| H8 | `persist_preview` fa IO (write, rename, read_dir 200 file) sotto lock del log chat → reader stdout bloccato | chat/log.rs:194-222 | tail_page sotto lock, IO fuori su blocking pool |
| H9 | Codex start gate tenuto fino a 180 s, attese Condvar senza timeout | chat/state.rs:1076, hibernate.rs:293,572 | initialize 30 s sotto gate, wait_timeout |
| H10 | Altri sync cmd con IO locale su main thread (plugins, shortcuts, downloads list, remote_revoke/allow_update, chat_adapter_ready, protocollo flowcode-plugin sync, forget_window); `remote_host_send` sync | vedi report | async + blocking; protocollo plugin async |
| H11 | `freeze`/`finish` eseguono wsl.exe sotto lock | hibernate.rs:494, session.rs:1167 | raccogli sotto lock, kill fuori |

## Fase 2 — Crash (panic = "abort" in release ✔)

| ID | Problema | Fix |
|----|----------|-----|
| C1 ✔ | `system.rs:248` `t[..7]`/`t[..8]` su path non-ASCII (`C:\项目\a.html`, `C:\Proé\x`) → panic → app abortita | `as_bytes()` / `get(..7)` |
| C2 | Con `panic = "abort"` catch_unwind/drop guard non servono (agents/mod.rs:644, agents/wsl.rs:217, chat/hibernate.rs:301, remote/dictation.rs:85) | decisione: `panic = "unwind"` (hook resta) — leva principale |
| C3 | NUL nel vocabolario dettatura → `expect` in whisper-rs | strip `\0` in build_prompt |
| C4 | `.expect` build app: WebView2 mancante → crash muto | message box nativo |
| C5 | Vulkan/ggml abort in-process (model load, transcribe) | fallback CPU persistente dopo failure; worker process in futuro |
| C6 | `thread::spawn` panica se OS rifiuta (hot path: tool update, pty, nudge_size) | `Builder::spawn` + gestione Err sui path per-evento |
| C7 | `[..3]` in crash.rs:852, diagnostics.rs:100; chat_mcp.rs:642 | `.get(..3)` |

## Fase 3 — Memoria / risorse desktop

| ID | Problema | Fix |
|----|----------|-----|
| M1 | Remote: immagini chat senza limite concorrenza; OUT_QUEUE conta messaggi non byte (~270 MB/conn) → overflow → disconnessione → richiede di nuovo → loop | semaforo globale immagini, cap per conn, attesa capacity > OUT_RESERVE |
| M2 | Remote `stream_chat` ignora OUT_RESERVE → loop disconnessioni su rete debole | trattare come lagged come stream_pty |
| M3 | Remote: `HistoryDelete` fa refresh_tabs nel loop conn; reader chiude link con `try_send` fallito, log fuorviante | latest_tabs / spawn; log motivo reale |
| M4 | Remote: task per richiesta sopravvivono alla conn + polling client senza in-flight | JoinSet per conn abortito in shutdown, guard in-flight |
| M5 | Remote: stream preview/tunnel staccati (copy_bidirectional infinito) | JoinSet nel accept loop |
| M6 | ACP v2: calls/terminals mai potati; ogni chunk re-invia buffer intero (O(n²)) | drop a call completata, coalesce 250 ms/delta |
| M7 | Log chat: size sottostimata 2-4×, hibernate non compatta | contare offsets, compattazione totale al freeze |
| M8 | stdout reader tiene `Arc<Chat>` forte → chat chiusa viva se discendente tiene pipe | Weak |
| M9 | Writer non sa generazione processo (risposte stale dopo respawn, write_failed spurio) | stdin dentro writer thread o check proc_gen |
| M10 | Unix: chiusura tab non uccide job in background (setsid → kill per gruppo) | kill per session id |
| M11 | open-shim: fallback xdg-open eredita BROWSER=flowcode-open → loop processi ogni ~4 s | unset BROWSER, rimuovi shim dal PATH, guard profondità |
| M12 | `wait_with_timeout` lascia reader thread se nipote eredita pipe | cap/contatore |
| M13 | Watcher WSL poll 1 s: VM sveglia, thread accumulati su 9P bloccato | 5 s, pausa se nascosta, skip se precedente in corso |
| M14 | Minori: wevtutil senza timeout, zombie `open -R` mac, pty remote subs potati solo su output, snapshot-request ogni 3 s senza backoff, TASKS headless, MCP :7777 senza header timeout/cap, receipt cap globale 4096/24h | puntuali |
| M15 | memory.log non vede processi WSL (vmmemWSL) | aggiungere riga |

## Fase 4 — CPU renderer desktop

| ID | Problema | Fix |
|----|----------|-----|
| R1 | Session save ogni 15 s serializza scrollback di tutti i terminali (2000 righe) + stringify ×3 + IPC multi-MB, anche nascosta con agente busy; `session_put` su worker tokio (H1) | scrollback solo su close/flush/idle o throttle per terminale + requestIdleCallback; diff per tab |
| R2 | Animazioni busy sweep (16 rect × tab) e ft-shine: repaint per frame per ore | transform/compositor o steps() a ~12 fps |
| R3 | chat-event via emit globale (eval script) + N listener | Channel per chat + dispatcher |
| R4 | useViewportCovered: MutationObserver su tutto body + ~200 hit test fino a 10/s | osservare solo root overlay |
| R5 | chatCallbacksRef mai potato; history poll re-render ogni 5 s senza in-flight; chat nascoste ricalcolano O(items) ogni 500 ms; useHibernatedPtys | puntuali |

## Fase 5 — Mobile

| ID | Problema | Fix |
|----|----------|-----|
| P1 | Background: iroh keepalive 5 s (default HEARTBEAT) | keep_alive ~25 s in bind() |
| P2 | Background + PC spento: redial ogni 8 s, rebuild endpoint ogni ~16 s per ore | backoff idle quando nascosta, rebuild raro, stop dopo N min |
| P3 | Stop da notifica/cap Kotlin non arriva a Rust | evento Kotlin→Rust: bg_capped + suspend |
| P4 | Visibilità/suspend dipendono da JS in WebView nascosta | onPause/onResume nativi → Rust, timer 30 s in Rust; servizio solo in onStop |
| P5 | Batch emit fino a 64 MB | cap byte 1-2 MB |
| P6 | Un messaggio che lancia → batch perso; ErrorBoundary unica → crash loop | try/catch per msg/listener, boundary per schermata |
| P7 | Ogni chunk ri-renderizza tutti i turni (Map terminals nuova) | identità stabile |
| P8 | Upload 3×16 MB base64 paralleli → 200-300 MB | seriale sopra pochi MB |
| P9 | Kotlin catch Exception non OOM; mutex dettatura unwrap; open_bi senza timeout; replay O(n²); poll da nascosta | puntuali |

## Stato (2026-12-03)

Commit: ab1c3ee (mobile, Fase 5), 900d6f4 (Fasi 1-2), 2159d6e (Fase 4 UI), 5fe7492 (Fase 3). `cargo test --lib` 752 ok, tsc + vitest ok (desktop 1274, mobile 289). Nulla testato nell'app o su device; Kotlin e codice Unix/macOS non compilati localmente.

Non fatto / rimandato:
- R3 (Channel per chat invece di emit globale): refactor del trasporto eventi chat, rischio alto per una release di stabilizzazione → dopo.
- R4: già filtrato e throttled, nessuna modifica.
- R5 memo delle chat nascoste: alimentano notifiche/stato → passaggio separato.
- M12 CancelSynchronousIo su Windows: saltato (contatore + log al suo posto).
- C6 thread::Builder fuori da dictation/backdrop; hook panic "panic while panicking" (nessuna API stabile).
- P1 keepalive per-path iroh fisso a 5 s (limite iroh 1.3).

Da provare a mano: hang dump (`--hang-dump` child), ripristino finestra dopo lunga minimizzazione, ibernazione chat WSL, dettatura GPU guard, animazioni busy (8 slice / 12 fps), background mode telefono (onUserLeaveHint, rete, stop da notifica), PC→PC git/history sotto carico.
