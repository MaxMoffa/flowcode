# Browser in-app — parità macOS / Linux con Windows (piano 2026-12-05)

Obiettivo: su macOS (WKWebView) e Linux (WebKitGTK) il browser fa quello che fa su Windows (WebView2).
Oggi Windows usa due cose esclusive: il protocollo DevTools (CDP) per gli agenti e il ritaglio della
finestra (SetWindowRgn) per i dropdown. Su Mac/Linux ogni pezzo va rifatto con strumenti diversi.
Collaudo: settimana dell'8-12 dicembre, utente + colleghi su Mac e Omarchy. Da qui compilo solo
Windows (WSL assente: Linux compila solo la CI; macOS non compila in locale).

Artifact varianti fase 3: `docs/design/browser-parity-variants.html`.

## Stato attuale

| Funzione | Windows | macOS | Linux |
|---|---|---|---|
| Tool agenti | 13/13 via CDP | 2/13 | 2/13 |
| Menu contestuali sopra la pagina | popup window | popup window | DOM + freeze |
| Dropdown / popover sopra la pagina | buchi (SetWindowRgn) | freeze | freeze |
| Freeze frame | JPEG | **"Pagina in pausa"** | JPEG |
| Pagina errore / crash della pagina | sì | **no** | sì |
| Popup OAuth (`window.opener`) | rotto | rotto | rotto |

## Fase 1 — Controllo agenti senza CDP (macOS + Linux)

Il backend usa CDP solo per: `Runtime.evaluate`, `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`,
`Input.insertText`, `Page.captureScreenshot`, eventi console/eccezioni, `Page.javascriptDialogOpening`.
Tutto il resto (snapshot accessibile, ref, scroll, select, wait_for, pausa) è già in `browser-control.js`.

1. **Driver astratto** in `browser_control.rs`: `trait Driver { evaluate, mouse, key, insert_text, screenshot, console }`;
   `CdpDriver` (Windows, codice attuale) e `ScriptDriver` (macOS/Linux). Il `mod platform` non-Windows smette di
   restituire `UNSUPPORTED`.
2. **evaluate**: `tauri::Webview::eval_with_callback` (tauri 2.12.7, tutti gli OS) con timeout + id richiesta;
   risultato JSON. Sempre fuori dal main thread in attesa (oneshot + timeout, regola del freeze 30-11).
   - Linux: mondo isolato possibile con `webkit_web_view_evaluate_javascript(world_name="flowcode")` via
     `with_webview` → la pagina non vede né altera lo script (meglio di Windows oggi).
   - macOS: `evaluateJavaScript:inFrame:inContentWorld:` con `WKContentWorld.worldWithName` via objc2 (macOS 11+).
   - Fallback: mondo della pagina con nomi globali random (come Windows dopo S6).
3. **Input sintetico in JS** (nuove op in `browser-control.js`): click = sequenza `pointerdown/mousedown/pointerup/mouseup/click`
   sul punto + `focus()`; type = `focus` + setter nativo di `value` (React) + `beforeinput`/`input`/`change`,
   contenteditable via `execCommand('insertText')`; press = `keydown/keypress/keyup` + azioni note (Enter → submit form
   o click del default button, Tab → focus successivo, Escape, frecce in select/listbox). Limite dichiarato:
   `isTrusted=false` → alcuni siti (captcha, alcuni login) li ignorano; l'agente lo riceve nel risultato.
   - Fase 1b (dopo collaudo, solo se servono): eventi veri — macOS `NSEvent` sintetici inviati alla WKWebView;
     Linux `gdk_event_put`/`gtk_widget_event` sulla vista (X11 sicuro, Wayland da verificare).
4. **Console + dialog**: script di inizializzazione dei figli `fcb-*` (WebviewBuilder `initialization_script`,
   tutti i frame, ogni navigazione) che bufferizza `console.*`/`error`/`unhandledrejection` (max 200 righe) e, solo
   mentre un agente controlla la pagina, sostituisce `alert/confirm/prompt` (stessa policy di Windows: alert e
   beforeunload accettati, confirm/prompt rifiutati, loggati).
5. **Screenshot**: Linux riusa lo snapshot JPEG (fase L2); macOS `takeSnapshotWithConfiguration` (fase 2).
6. **Attesa navigazione**: stessa logica R4 (`readyState` + `performance.timeOrigin`) via evaluate.
7. **Pausa quando l'utente tocca**: watch su `userAt` già in JS; il frontend smette di saltarla fuori da Windows.
8. Pubblicità tool: tutti i 13 anche su Mac/Linux (`advertised_tools`), descrizioni che citano il limite isTrusted.

Test: unit test Rust per il driver script (mock della callback), vitest/jsdom per le nuove op JS
(click/type/press su input, React-like setter, contenteditable).

## Fase 2 — macOS: fermo immagine, errori, crash

1. **Snapshot**: `WKWebView takeSnapshotWithConfiguration:completionHandler:` via `with_webview` (main thread) →
   `NSImage` → `NSBitmapImageRep` JPEG 0.8 (`representationUsingType:NSBitmapImageFileTypeJPEG`), timeout 900 ms
   come gli altri OS. Toglie "Pagina in pausa" su Mac.
2. **Errori di caricamento e crash**: wry possiede il `WKNavigationDelegate` (non va sostituito: perderemmo policy e
   download). Aggiungere a runtime, con `class_addMethod` sulla classe del delegato di wry, i metodi che wry non
   implementa: `webView:didFailProvisionalNavigation:withError:`, `webView:didFailNavigation:withError:`,
   `webViewWebContentProcessDidTerminate:` → stessi eventi `browser-view-error` (dns/cert/refused/offline → kind)
   e "crash" di Windows/Linux. Controllo `respondsToSelector` prima di aggiungere (se wry li implementa in futuro, non
   sovrascrivere).
3. Verifica S2 (store separato macOS 14+) nel collaudo.

## Fase 3 — Menu e dropdown sopra la pagina (Linux + macOS) — **scelta variante nell'artifact**

- **A — Popup solo per i menu contestuali su Linux**: una vista figlia trasparente (`fco-<window>`) sopra il browser
  ospita i menu contestuali (stesso renderer di `MenuPopupRoot`). Dropdown/popover restano col freeze. Minimo rischio.
- **B — Strato menu universale (consigliata)**: la stessa vista trasparente ospita *tutti* gli overlay piccoli
  (menu contestuali, ⋯ del browser, download, dropdown modello, popover) su Linux e macOS. Coordinate di finestra,
  non di schermo → funziona su Wayland. Freeze solo per overlay grandi (dialog, drawer tab). Windows invariato
  (popup window + buchi). Richiede: portare dropdown/popover come "contenuti portabili" (registro di renderer per id,
  stato via eventi tra viste), focus/tastiera, chiusura su click fuori.
- **C — Pagina sotto l'interfaccia**: il browser va *sotto* la webview principale, che diventa trasparente sul
  viewport; i click passano attraverso (Linux: input shape GTK della webview principale; macOS: `hitTest` della
  WKWebView principale). Qualunque elemento DOM, ombre e animazioni compresi, appare sopra la pagina senza codice
  per-overlay. Il più bello e il più rischioso: trasparenza (storico Omarchy/NVIDIA), compositing, Wayland input
  region, possibili regressioni di focus/IME.

Dettagli B: vista `fco-*` creata pigramente alla prima apertura, trasparente, sempre sopra il figlio `fcb-*`
(ri-alzata a ogni show/rebuild del browser), dimensione = solo il rettangolo dell'overlay (non tutta la finestra,
così il resto della pagina resta cliccabile), nascosta (parcheggiata) a menu chiuso. Riusa `menuPopupClient`
(eligibility → overlay invece di popup window). Linux: richiede visual RGBA per i figli (verificare con il fix
trasparenza di Omarchy); fallback automatico al freeze se la vista non è trasparente.

## Fase 4 — Popup OAuth (tutti gli OS, Windows compreso)

`window.open` con dimensioni (feature `width/height`, tipico OAuth) → `NewWindowResponse::Create` con una
`WebviewWindow` piccola (tauri 2.12.7) creata con stesso ambiente/configurazione/related view del figlio (requisiti
per OS nel doc tauri) → `window.opener` e `postMessage` funzionano, la finestra si chiude da sola a fine login.
`target=_blank` semplice resta "nuovo tab". Attenzione regola: le finestre popup non devono rompere
`is_app_window`/sessione (stesso filtro di `menu-popup-*`).

## Fase 5 — Rifiniture

- Isolamento script anche su Windows (`Page.createIsolatedWorld`) per allineare alla fase 1.
- O10 snapshot O(n²) (vale per tutti i driver).
- Zoom pagina (Ctrl +/−/0) uniforme: WebView2 `ZoomFactor`, WebKitGTK `zoom_level`, WKWebView `pageZoom`.

## Ordine e checkpoint

1. Fase 1 (driver + JS input + console/dialog) → commit; Windows invariato (CdpDriver).
2. Fase 2 macOS → commit.
3. Fase 3 secondo variante scelta → commit.
4. Fase 4 → commit.
5. Fase 5 se c'è tempo.

Collaudo per i colleghi (lista in fondo al doc dopo l'implementazione): Mac 14+ e Omarchy — agente su pagina locale
(snapshot/click/type/press/console/dialog), errore DNS/offline e kill del processo web su Mac, menu tasto destro e
dropdown sopra la pagina, login OAuth (es. GitHub) in un tab.
