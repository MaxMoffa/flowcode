# Browser in-app review 2026-12-05 — plan

Sei agenti read-only: (A) backend webview nativa, (B) frontend desktop, (C) controllo agenti `browser_*`, (D) apertura link/download/preview/link preview, (E) telefono + PC→PC, (F) parità OS + dead code + test. Punti verificati dal lead marcati ✔. "suspect" = non provato.

## Matrice OS (stato attuale)

| Funzione | Windows | macOS | Linux |
|---|---|---|---|
| Vista nativa / posizionamento | ok | ok | ok (Overlay+Fixed, non testato) |
| Freeze frame (snapshot) | JPEG CapturePreview | **manca** (placeholder) | PNG webkit |
| Buchi per dropdown | SetWindowRgn | manca → freeze | manca → freeze |
| Menu contestuale in popup window | ok | ok | manca (Wayland) → DOM + freeze |
| Hard reload | CDP ignoreCache | **reload semplice** | **reload semplice** |
| Profilo separato / Cancella dati | `browser-profile` | **✔ store condiviso con l'app** | WebContext separato |
| Pagine errore (dns/cert/refused) | ok (4xx forse falso errore) | **manca** | ok |
| Crash processo web della pagina | pagina "crash" | **manca** | ok |
| Tool agenti | 13/13 | 2/13 (ma tutti e 13 pubblicizzati) | 2/13 (idem) |
| Popup OAuth `window.opener` | rotto (nuovo tab) | idem | idem |
| Zoom pagina | solo Ctrl+rotella nativo | manca | manca |

## Fase 0 — Segnalato dall'utente su Linux: menu sotto il browser + lag/flash bianco

Su Linux (e macOS) i menu contestuali non hanno popup window né buchi: l'unica difesa è rilevare l'overlay → snapshot → nascondere la vista nativa.

| ID | Problema | Dove | Fix |
|----|----------|------|-----|
| L1 ✔ | **Menu tagliati sotto il browser**: fuori da Windows il rilevamento usa solo una griglia 3×3 (angoli a 6 px + linee mediane). Un menu che entra nel viewport senza toccare quei 9 punti (es. menu della sidebar/tab che sborda di 100-200 px nel pannello) non viene visto → la vista nativa resta sopra e lo taglia | useViewportCovered.ts:113-125 (`sampleCovered`), :107 | usare `scanRoots` (griglia fine, già esistente) su tutti gli OS, o meglio intersezione rect: ogni overlay `position:fixed/absolute` nuovo (MutationObserver) che interseca il rect del viewport = covered |
| L2 ✔ | **Lag all'apertura**: snapshot Linux = `webkit snapshot(Visible)` + `write_to_png` **dentro il callback sul main thread GTK** (zlib di un'immagine a piena risoluzione HiDPI: centinaia di ms, UI ferma) → base64 di vari MB → IPC → decode `<img>`. Per tutto questo tempo (fino a 900 ms, poi placeholder "Pagina in pausa") il menu è già aperto ma sotto la pagina | browser_view.rs:1016-1028, 994-1003 | copiare solo i pixel sul main thread, codificare JPEG (qualità ~80, a risoluzione CSS) in `spawn_blocking` (crate `jpeg-encoder`, niente deps native); in più **snapshot speculativo** su `pointerdown`/`contextmenu` fuori dal viewport, così l'immagine è pronta quando il menu compare |
| L3 ✔ | **Flash bianco**: `setFreeze` + `setSuspended` nello stesso render → vista nativa nascosta mentre l'`<img>` con data URL enorme non è ancora decodificata → si vede lo sfondo vuoto. Al ritorno `onShown` → 1 rAF → freeze tolto, ma WebKitGTK dopo il riposizionamento dal parcheggio (-20000) può dipingere un frame bianco prima del contenuto | BrowserPanel.tsx:752-765, 729-733 | `await img.decode()` prima di nascondere; al ritorno tenere il freeze finché la vista ha dipinto (Linux: segnale `draw`/`map` dalla vista via evento, fallback 2 rAF + ~80 ms) |
| L4 | Stessa sequenza su Windows (JPEG più piccolo, ma decode non atteso) e macOS (nessuno snapshot → sempre "Pagina in pausa") | — | L3 vale per tutti; macOS P3 |

Test manuale su Omarchy necessario: menu tasto destro su sidebar/tab vicino al pannello browser, menu ⋯, dropdown modello chat sopra il pannello.

## Fase 1 — Sicurezza e perdita dati (priorità massima)

| ID | Problema | Dove | Fix |
|----|----------|------|-----|
| S1 ✔ | Card consenso `browser_eval` non mostra mai il codice: la richiesta resolve non contiene `code`/`js`. Dedup consenso ignora il codice → eval parallela sullo stesso host passa con la prima approvazione | browser_control.rs:905; control.ts:117,322 | mandare `code` (troncato per UI); codice nella chiave dedup per card eval |
| S2 ✔ | macOS: `data_directory` ignorato → figli usano `defaultDataStore` = stesso store dell'app. Nessun isolamento; "Cancella dati" probabilmente cancella anche localStorage dell'app (impostazioni) | browser_view.rs:44-51,465,944-955 | `data_store_identifier` fisso (macOS 14+), fallback: disabilitare Cancella dati su mac < 14 |
| S3 | Tunnel PC→PC/telefono: listener su 127.0.0.1 accettano qualsiasi processo; `serve_files` non controlla `Host` → DNS rebinding da un sito nel browser normale di PC A legge file di PC B | remote-proto tunnel.rs `bind_preferring`; remote/preview.rs:237 | rifiutare Host ≠ localhost/127.0.0.1; token random nel path per tunnel file |
| S4 | Download stesso nome in parallelo: `unique_path` poi `rename/copy` che sovrascrive → il secondo cancella il primo | browser_downloads.rs:217-224,343 | claim con `OpenOptions::create_new` o mutex globale su scelta+move |
| S5 | Shim `--flowcode-open`: `ask_app` false sia su timeout sia su rifiuto esplicito → `system_open` apre comunque; `pick_target` accetta qualsiasi file (Windows `FileProtocolHandler` lancia .bat/.exe) | browser_open.rs:64-111,148-156 | fallback solo su timeout; file solo estensioni previewabili |
| S6 | Script di controllo gira nel mondo JS della pagina: la pagina può pre-definire `__fcCtl`, patchare `JSON`/`Map`, mentire su password/pausa | browser_control.rs:598; browser-control.js | `Page.createIsolatedWorld` + contextId |
| S7 | Output non marcato `untrusted()` (risultato eval, titoli/URL tab, nomi elementi) → prompt injection; eval su pagine locali legge `.value` password senza card | browser_control.rs:1085, format_tabs | wrap `untrusted()`; mascherare password nei risultati eval o documentare eccezione |
| S8 | Decisioni consenso su stato vecchio: target/owned/paused letti prima di `await askConsent`; policy usa URL dello store non `location.origin` live (TOCTOU redirect locale→esterno) | control.ts:190-215 | rileggere pagina dopo await; Rust passa origin ammesso e verifica dentro lo stesso `Runtime.evaluate` |
| S9 | Root preview = cartella padre del file: `.html` in home o `C:\` → script artifact leggono tutto (incl. AppData su Windows) | preview.rs:69-87,345 | rifiutare home/radice drive come root |
| S10 | Loop resolve `round < 4` termina in *allow* | control.ts:206 | terminare in deny |
| S11 | `parse_resolved` fallback su `label` mai inviato dal frontend, si fida di qualunque `fcb-*` | browser_control.rs:859 | rimuovere |

## Fase 2 — Affidabilità controllo agenti e lifecycle vista

| ID | Problema | Dove | Fix |
|----|----------|------|-----|
| R1 | Deadline chiamata ignorata dopo l'ingresso: card aspetta sempre 120 s + azione fino a ~50 s; script MCP abbandona a 150 s → agente ritenta, click/type eseguiti due volte | browser_control.rs:898-909 | attesa `min(RESOLVE_TIMEOUT, deadline-now)`, ricontrollo deadline prima di `run_tool` |
| R2 | Owner sconosciuto (chat attached, terminale prima di `registerControl`): nessuna finestra risponde → 120 s appesa, occupa 1/8 slot token + 1/32 globali → starvation di tutti i tool MCP | control.ts:311; useChat.ts:334 | ogni finestra risponde "not mine", fallire appena tutte hanno risposto (o check owner registrato nel backend) |
| R3 | Nessun lock per tab: navigate+snapshot paralleli leggono pagina vecchia; click paralleli intrecciano eventi mouse; `end` di una chiamata azzera `__fcAgentActing` dell'altra → click agente = input utente → pausa | browser_control.rs run_tool | mutex per label con timeout |
| R4 | `browser_navigate` riporta pagina vecchia: `wait_loaded` accetta primo `readyState=complete` (documento vecchio) | browser_control.rs:825 | nonce documento (`performance.timeOrigin`) o `Page.frameNavigated` |
| R5 | Navigate verso URL ignora pausa → sostituisce pagina dove l'utente scrive | controlPolicy.ts:81-84 | deny "open" su target in pausa o forzare newTab; allineare doc (:90) |
| R6 | Console: handler WebView2 non rimosso su release → righe doppie; dopo eviction LRU stessa label resta `listening` → console vuota; `pages()` mai pulito | browser_control.rs ensure_console/forget_label | chiave per istanza, tenere token + `remove_DevToolsProtocolEventReceived`, pulire in destroy |
| R7 | Tab controllati evicted: azioni "read" non fanno `revealPage` → "tab not open" ma `browser_tabs` lo elenca | control.ts:254 | reveal anche per read |
| R8 | Watcher doppi: generation = `now_ms()` | browser_control.rs:533 | `AtomicU64` |
| R9 | `browser_tabs` mostra card "accesso" senza target | controlPolicy | auto-allow tabs |
| R10 | Dialog JS (alert/confirm) dopo click agente → ogni op va in timeout 9 s (suspect) | browser_control.rs | gestire `Page.javascriptDialogOpening` o errore chiaro |
| R11 | Refs ripartono da `e1` a ogni documento → ref vecchio clicca altro elemento | browser-control.js | base contatore random per documento |
| V1 | `build_child` oltre BUILD_TIMEOUT 20 s continua → child visibile orfano sopra la UI, non in `BrowserViews` | browser_view.rs:756-761 | flag cancel: la closure tardiva chiude il child |
| V2 | `close` non passa da `placeChain`: close durante show → nessuna entry, poi show la inserisce → webview morta viva fino a LRU | nativeView.ts:43; browserStore.ts:105 | close su `placed()` + tombstone per page_id |
| V3 | macOS `ns_window()` getter main-thread senza timeout da worker tokio (classe freeze 30-11) | menu_popup.rs:64 | `off_runtime_guarded` come su Windows |
| V4 | Poll URL legato solo alla label: rebuild stessa label <800 ms → task doppi | browser_view.rs:553-568 | generation per build |
| V5 | Leak piccoli: `HIDDEN` non purgato in forget_window/close; chiavi `scale:<win>`; `HIDDEN_CHILDREN` di child distrutti da minimizzati; MAX_LIVE=4 per finestra senza cap globale | browser_view.rs:1234; windows.rs:399-413 | pulizia + cap globale |

## Fase 3 — Parità OS

| ID | Problema | OS | Fix |
|----|----------|----|-----|
| P1 ✔ | `on_navigation` riceve anche navigazioni di **subframe** (wry `navigation_policy` senza check main frame su mac ✔; Linux decide-policy da verificare): iframe YouTube/Stripe cambia barra URL; iframe `about:srcdoc`/`data:`/`blob:` → `emit_error("blocked")` → tutta la pagina diventa errore | mac, Linux | segnalare/bloccare solo main frame (`targetFrame.isMainFrame` / decide-policy proprio via `with_webview`); mai `emit_error` per subframe |
| P2 | macOS: nessun handler errore caricamento né crash → offline/DNS/crash schermo vuoto | mac | `WKNavigationDelegate didFail*` + `webViewWebContentProcessDidTerminate` |
| P3 | macOS: freeze frame placeholder | mac | `takeSnapshotWithConfiguration` |
| P4 | Hard reload = reload semplice | mac, Linux | `reloadFromOrigin` / `reload_bypass_cache` |
| P5 | Tutti i 13 tool pubblicizzati, solo 2 funzionano; navigate back/forward/reload riporta URL pre-navigazione | mac, Linux | pubblicizzare solo `browser_tabs`/`browser_navigate`; breve wait |
| P6 | `gpu::linux_webview_settings` (canvas 2D accelerato off) applicato anche ai figli `fcb-*` → siti canvas lenti | Linux | saltare label `fcb-` (lib.rs:120-126) |
| P7 | 4xx/5xx di dev server (pagine debug Django/Next) sostituite dalla nostra pagina errore (suspect: `IsSuccess=false` con status UNKNOWN) | Windows | non emettere se `HttpStatusCode > 0` |
| P8 | Primo `set_holes` senza scala in cache + secondo concorrente → `Err("busy")` → `holesBroken` per sempre; DPI sbagliato su multi-monitor | Windows | `GetDpiForWindow(parent)/96` dentro `apply_holes` sul thread UI; elimina getter/SCALES/guard |
| P9 | Buchi non riinviati su resize/maximize/scroll/toast; `setHoles` fuori da `placeChain` | Windows | chain + resend su cambio rect |
| P10 | `BROWSER` con spazi avvolto in virgolette letterali → Python/Node falliscono (suspect) | Windows | short path 8.3 |
| P11 | Hard link `flowcode-open.exe` blocca overwrite installer mentre gira (suspect) | Windows | copia, o updater killa shim |
| P12 | Linux code (`linux_float`, `attach_webkit_errors`, snapshot) mai compilato su Windows | Linux | `cargo check` WSL (ricetta in memoria) a ogni fase |

## Fase 4 — Bug frontend desktop / telefono / PC→PC

| ID | Problema | Dove | Fix |
|----|----------|------|-----|
| F1 | Cambio requestedUrl durante il primo `show` perso (`.then` usa URL della closure; navigate non in chain → "view not found" ignorato). Es. agente `openAgentPage` + `browser_navigate` subito; idem phone `navigatePage` | nativeView.ts:264-279,320-326 | `urlRef` ultimo URL voluto, navigare dopo show se diverso; o navigate su `placed()` |
| F2 | Retry/Reload su pagina errore evicted (≥5 tab) non fa nulla; probe locale chiama reload ogni 2 s a vuoto | BrowserPanel.tsx:581; BrowserStatusPage.tsx:139; browserStore.ts:620 | in errore usare `retryFailedPage` |
| F3 | `syncPageUrl` esce presto se `url` uguale → `requestedUrl` stale (redirect /admin→/dashboard, ridigitare /admin = no-op) | browserStore.ts:568-575 | allineare requestedUrl |
| F4 | HTML/SVG con impostazione "sistema" si aprono comunque in app (click e open agente) | fileLinks.tsx:218-222; agentOpen.ts:51 | stessa condizione del menu path + `open_in_system_browser` |
| F5 | Popup menu: listener `menu-popup:ready` leak se ensure fallisce; `key={item.label}` duplicati | menuPopupClient.ts:68-90; MenuPopupRoot.tsx:145 | await listen prima; `key={i}` |
| F6 | Auto-reload mtime: PDF torna in cima, immagine lampeggia/perde zoom a ogni riscrittura | PdfViewer.tsx:52; ImageFileViewer.tsx:32 | swap quando pronto + ripristino scroll |
| M1 | Telefono: Retry pagina dev server morta non funziona (tunnel esistente riusato senza ri-probe, errore WebView nativo) | Browser.tsx:183-210; mobile tunnel.rs:76-82 | flag `force` sul probe |
| M2 | Probe telefono 1.5 s < rifiuto Windows ~2 s × IPv4+IPv6 seriali → porte morte "raggiungibili" (suspect) + 1.5 s di attesa a ogni prima apertura | tunnel.rs:21,57; remote/preview.rs:226 | byte di stato ok/refused dal desktop a inizio stream; connect v4/v6 in parallelo + cache per porta |
| M3 | https dev server sul telefono → tunnel sempre `http://` | browserUrl.ts:97 | mantenere schema |
| M4 | Redirect `Location: http://localhost:5173` non riscritti dal tunnel raw → login/OAuth escono dal tunnel | tunnel | riscrittura Location o mappa porta→porta tunnel |
| M5 | Nessuna barra di caricamento durante setup tunnel | Browser.tsx:199 | loading true durante probe |
| M6 | Race due prime aperture stessa porta → porta locale diversa, origin nuovo, storage perso | tunnel.rs:85-118 | registrare porta dopo vincita entry |
| M7 | Id pagina `page-N` ripartono a restart desktop; telefono tiene vecchi tab offline → close/select colpisce tab sbagliato | browserStore.ts:114; remote.ts:268 | prefisso per sessione o clear offline |
| M8 | Sync telefono resta staccato se desktop risponde dopo 3 s o navigate rifiutato | useBrowserTabsSync.ts:84-98 | adottare tab per nonce anche in ritardo |
| M9 | Link preview telefono: fallimenti offline mai ritentati | linkPreviews.ts:54-60 | pulire null quando online |
| X1 | PC→PC: link aperti via `RemoteLinks` (tunnelUrl/chatFileUrl) morti dopo reconnect o 10 min idle (suspect) | remote_client/mod.rs:554; remoteBrowserMirror.ts:131 | ricreare tunnel per pagine che puntano a porta tunnel nota |
| D1 | Download: `on_requested` fa IO disco sul main thread (wry callback); `browser_download_retry` sync con persist | browser_downloads.rs:239-269,567-587 | async + load store all'avvio |
| D2 | `persist` non atomico (crash = storico perso); salva URL con token presigned | browser_downloads.rs:121 | temp+rename; togliere query |
| D3 | Finished senza path: match per URL → due download stesso URL incrociati (suspect) | browser_downloads.rs:291 | match per id |

## Fase 5 — Performance

| ID | Problema | Dove | Fix |
|----|----------|------|-----|
| O1 | `updateUrlPage` crea sempre nuovo stato (no-op notifica); `useShellBase` legge tutto lo store per `open` → **intera App ri-renderizza** ~3+ volte per load/titolo/server alive | browserStore.ts:556; useShellBase.ts:89 | ritornare `s` se invariato; hook selettore |
| O2 | Check PDF (GET backend al sito) rieseguito a ogni pushState SPA | BrowserPanel.tsx:663-683 | saltare se `requestedUrl === url` |
| O3 | `preview_frame_check` fa GET completa di ogni pagina esterna prima di mostrarla (fino a 5 s, side effect, UA Flowcode) | preview.rs:89-155 | mostrare subito; PDF via HEAD o risposta vista nativa |
| O4 | `useViewportCovered`: ~300 `elementFromPoint` + getComputedStyle per campione, su ogni mutation/pointer/key, anche da minimizzata | useViewportCovered.ts:59-188 | probe grossolano prima; pausa su `document.hidden`; più subtree quieti |
| O5 | Poll URL 800 ms per ogni vista (anche parcheggiate) con hop main thread | browser_view.rs:553-597 | eventi: WebView2 `SourceChanged`/`HistoryChanged`, webkit `uri` notify, KVO mac; poll solo fallback |
| O6 | Poll mtime 1.5 s anche da finestra nascosta | BrowserPanel.tsx:535 | gate visibilità |
| O7 | Preview (desktop 256 MB, remote 64 MB, telefono 64 MB) legge file intero a ogni richiesta, niente Range → video non seekabili, >256 MB 413 | preview.rs:357-382; remote/preview.rs answer; mobile | Range 206 + streaming |
| O8 | Link preview cache: 200 × (1 MB cover + 1 MB favicon) base64 ≈ 0.5 GB worst case, duplicato in mappa frontend 500; null frontend permanente annulla TTL backend 5 min; worst case ~20 s per preview, DNS senza timeout | link_preview.rs:29-33,459,513; LinkPreviews.tsx:16 | budget byte, downscale, deadline unica, evict null |
| O9 | Ogni op agente re-invia e ri-parsa script ~15 KB | browser_control.rs script_call | chiamare `__fcCtl.run` e iniettare solo se manca / `addScriptToEvaluateOnNewDocument` |
| O10 | Snapshot O(n²) (`querySelector` nella walk); Map `refs` tiene elementi staccati | browser-control.js | precalcolo; prune `!isConnected` |
| O11 | Mirror PC→PC chiama `remote_host_tunnel` per ogni pagina a ogni snapshot (anche cambio titolo) | remoteBrowserMirror.ts:60-86 | solo pagine con `mirrorKey` cambiato |
| O12 | Favicon solo `/favicon.ico` (manca `<link rel=icon>`, es. `/vite.svg`); rifiuto resolver LAN ritentato ogni 5 min; no dedup in-flight | browser_view.rs:1195-1209 | favicon dalla vista nativa dove possibile; rifiuto = definitivo |
| O13 | Drawer tab: `describePage` 2× per riga, `TabBadge` parse+hash a ogni render | BrowserPanel.tsx:1169-1175 | memo righe |
| O14 | `hide("")` invocato a ogni cambio dipendenze senza pagina url | nativeView.ts:202; BrowserPanel.tsx:728 | skip se pageId vuoto |

## Fase 6 — Dead code / pulizia

- `FrameCheck.blocked` / `frame_blocked()` + parsing XFO/CSP + 3 test (preview.rs:92-151,411-429): residuo iframe → check solo PDF (con O3).
- Host preview: `HOST_CSP frame-src http: https:`, `ALLOWED` http/https in host.js, ramo `reload` mai inviato, route `index.html` (preview.rs:39-40,378; host.js:4,45-47) → restringere a `flowcode-preview:`.
- Telefono `mobile/src-tauri/src/preview.rs`: intero percorso `/p/<port>` (`split_prefix "p"`, `crosses_ports`, casi `Port` di `rewrite_location`/`host()`/`prefix_of` + test) inutilizzato dopo `tunnel.rs`; `pageSrc` per porte solo per `portKey`.
- `remote_client/tunnel.rs:31 drop_host` usato solo dal test, duplicato in `close_tunnels`.
- `eval_on` duplica `eval_in_page` (browser_view.rs:855-861); snapshot Win/Linux stessa logica oneshot+timeout+base64 → helper.
- `RESULT_DESC.take()` (browser_control.rs:915) superfluo: ritornare descrizione da `run_tool`. `tool_args("browser_navigate")` senza alias `new_tab` (:253).
- **Controlli loopback duplicati in ~7 posti e già divergenti** (`http://localhost/x` tunnel su desktop, esterno su telefono; `foo.localhost`): browserUrl.ts HOSTS/localLinkPage, remoteTunnel.loopbackPort, mirrorUrl.LOOPBACK, `rewrite_location`, `dispatch::browser_url_ok`, `validate_url`/`is_loopback_host`/`browser_favicon` → un solo `isLoopbackHost`/`loopbackPort` in `shared/` (TS) + uno in Rust.
- Porta dev 1420 hardcoded in `validate_url` (e `127.0.0.2`/`0.0.0.0:1420` passano in dev) → leggere `devUrl`.
- Testi stale: `settings.browser.external.desc` (en.ts:1070, it.ts:1071) parla di siti che non si lasciano incorporare; keyword "iframe" (settingsIndex.ts:123); commenti nativeView.ts:48 e browser_view.rs ~957 ("PNG, Windows only").
- Export mai importati: tipi `Native*`, `UseNativeBrowserViewOptions`, `Box`, `MAX_HOLE_SHARE`, `StatusLine`, `BrowserDiagnosis*`, `ViewportState`, `ControlDecision`; classe `bctl-bar-slot` senza CSS. `checked` in BrowserPanel cresce senza prune (:359).
- Frontend avvia watch pausa anche su mac/Linux dove backend è no-op.

Verificato pulito: tutti i 37 comandi registrati e usati; nessun CSS morto reale; nessun `WebviewWindow` misuse; path traversal preview ok; SSRF link preview/favicon ok (PublicOnly su ogni redirect); sanitizzazione nomi download ok; accept loop remoto ok; niente loop di echo nella sync tab.

## Fase 7 — Test

Pure logic senza test: `validate_url` (confine di sicurezza), `view_label` + LRU/one-visible (estrarre da `browser_view_show`), clamp `menu_popup_open`, matematica `apply_holes`, classificazione retry favicon, macchina a stati download, `useViewportCovered` (jsdom + stub elementFromPoint), catena `placed()` di nativeView, eleggibilità/fallback menuPopupClient, browserDiagnosis. Aggiungere anche: lock per tab (R3), deadline (R1), owner sconosciuto (R2), subframe (P1), funzione loopback condivisa.

## Ordine proposto

0. Fase 0 (L1–L3) — bug visibile segnalato dall'utente.
1. Fase 1 (S1–S11) — piccoli e isolati, alto valore.
2. Fase 2 (R1–R3, V1–V3 prima) — affidabilità e no-freeze.
3. Fase 3 (P1 subito: bug visibile su mac/Linux; P2–P9) + check WSL Linux.
4. Fase 4 + Fase 5 O1/O2/O3 (guadagni immediati).
5. Resto Fase 5, Fase 6 (pulizia insieme a O3/loopback condiviso), Fase 7 test lungo il percorso.

Test manuali necessari (non eseguibili da agente): mac (profilo, errori, snapshot), Omarchy (subframe, overlay), Windows multi-monitor holes, telefono tunnel/https/redirect, PC→PC reconnect.
