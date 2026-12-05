# Checklist prove browser — macOS e Linux (settimana 8-12 dicembre)

Riferimenti: `docs/design/browser-parity-plan.md`, `docs/design/browser-review-2026-12-05-plan.md`.
Segnare ✅ / ❌ e, per ogni ❌, screenshot + **Impostazioni → Info → Segnala un problema** (allega il pacchetto diagnostico).
Indicare sempre: OS e versione, desktop/compositor (Omarchy: Hyprland, GPU), versione Flowcode.

Pagina di prova utile: un dev server locale qualsiasi (es. `npm create vite@latest` → `npm run dev`) con un'animazione visibile.

## 1. Pagina sotto l'interfaccia (Mac + Linux)
Impostazione: Impostazioni → Browser → "Pagina sotto l'interfaccia (sperimentale)" = attiva.

1. Apri una pagina: si vede, scorre, riceve click e tasti; sui link compare la manina.
2. Tasto destro sulla pagina, menu ⋯ del browser, popover download, menu del modello in chat sopra la pagina: compaiono **sopra la pagina viva** (l'animazione continua sotto) e il click va al menu, non alla pagina.
3. Tasto destro su un file della sidebar vicino al bordo del browser: il menu non è tagliato.
4. Drawer dei tab e una finestra di dialogo sopra la pagina: si vedono, i click non arrivano alla pagina.
5. Barra di caricamento, toast, anello/barra dell'agente che controlla la pagina: visibili.
6. Trascina il pannello e chiudilo con l'animazione: nessun residuo della pagina.
7. Cambia tab, apri più pagine, ridimensiona/massimizza la finestra, controlla gli angoli arrotondati.
8. Disattiva l'impostazione: torna il comportamento vecchio (fermo immagine) senza riavvio; riattiva.
9. Scrittura con IME/accenti nella pagina e nell'app.
10. Omarchy (Wayland/NVIDIA): trasparenza corretta, nessuno sfarfallio, nessuna area nera.
11. Mac: il cursore non sfarfalla tra freccia/manina passando sopra la pagina.

## 2. Fermo immagine e flash bianco (soprattutto con impostazione disattivata)
1. Menu sopra la pagina: niente lag evidente, niente pagina bianca prima/dopo.
2. Mac: al posto di "Pagina in pausa" compare l'immagine della pagina.

## 3. Pagine di errore (Mac)
1. `http://localhost:1` → pagina "rifiutato"; dominio inesistente → "DNS"; `https://expired.badssl.com` → certificato.
2. Wi-Fi spento → "offline".
3. Un download non mostra pagine di errore.
4. Activity Monitor → termina il processo "WebContent" della pagina → pagina "crash"; l'interfaccia dell'app resta viva.

## 4. Iframe (Mac + Linux)
1. Pagina con video YouTube incorporato: la barra indirizzi non cambia con l'URL dell'iframe e la pagina non diventa "bloccata".

## 5. Strumenti degli agenti (Mac + Linux)
Chiedere a un agente (chat Claude) di lavorare su una pagina locale:
1. `browser_snapshot`, `browser_eval` (espressione, async `fetch`, istruzione, errore, pagina con CSP).
2. `browser_click` su link, pulsante, checkbox, doppio click, tasto destro; `browser_hover` che apre un menu.
3. `browser_type` in input, pagina React, contenteditable; con `clear` e `submit`; campo password rifiutato.
4. `browser_press`: Enter in un form, Tab, Escape, Backspace, freccia giù in una select, PagGiù, Ctrl+A.
5. `browser_select`, `browser_scroll`, `browser_wait_for`.
6. `browser_console` dopo `console.log/error` e dopo una navigazione.
7. Pagina con `alert/confirm/prompt` con agente collegato (gestiti) e senza (dialog normali).
8. `browser_screenshot`.
9. Navigate: risponde con la pagina nuova; toccando la pagina l'agente va in pausa.
10. Card di consenso per `browser_eval`: mostra il codice.

## 6. Popup di login (tutti gli OS, Windows compreso)
1. App locale con "Accedi con GitHub" / Google: si apre una finestrella centrata, il login si completa, la finestrella si chiude da sola, la pagina risulta loggata.
2. Un link `target=_blank` normale apre ancora un nuovo tab.
3. Con il popup aperto: resta sopra l'app, si chiude con l'app, la sessione salvata non cambia.

## 7. Telefono e PC→PC
1. Telefono: pagina di un dev server fermato → Riprova dopo averlo riavviato → si carica.
2. PC→PC: link aperti nel pannello funzionano ancora dopo una disconnessione/riconnessione.
3. PC→PC: il pannello Agente remoto compare nella sidebar solo se fissato (📌 dal chip in alto).

## 8. Windows (regressioni)
1. Menu e dropdown sopra la pagina con la finestra su un secondo monitor (DPI diverso).
2. Agente: navigate + snapshot in parallelo, nessun blocco dell'app.
