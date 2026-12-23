# Docker: piano correzioni (chat, agenti, file)

Data: 2026-12-23. Stato: realizzato con la variante A, mai provato in un container vero.

**Fatto oltre al piano:** gestione del server MCP in Impostazioni › Server (acceso/spento, token, comando di collegamento, permessi, sandbox).

**Non fatto:** strumenti di Flowcode dentro le chat degli account (G5); pin della cartella nel pannello File (variante B); attesa nuova per riprese e nuove sessioni dalla Cronologia; scelta dei permessi predefiniti (resta «Approva sempre»).

Mockup: `docs/design/docker-chat-agents-variants.html`.

## Cosa è provato e cosa no

**Come ho verificato.** Build web attuale con un host finto, guidata da un browser. Adapter ACP reali lanciati su Windows con profilo vuoto. Lettura del codice. Docker e WSL non sono disponibili su questo PC, quindi il container vero non è stato provato.

| Prova | Esito |
|---|---|
| Host che risponde subito | La chat si apre, nessun errore JS |
| Host che non risponde | Dopo 10 s si torna alla schermata iniziale, nessun messaggio |
| Host che risponde in 14 s | Stesso ritorno a 10 s, poi la scheda compare da sola |
| Agente predefinito non installato | «Apri chat» spento, solo una riga di testo |
| Adapter Claude senza accesso | La sessione si apre (5,5 s su questo PC) |
| Adapter Codex senza accesso | `-32000 Authentication required` |

**Conclusione.** L'interfaccia web funziona. Se «Apri chat» è cliccabile, il problema è sul server: l'avvio fallisce o supera i 10 s, e in entrambi i casi l'utente non vede nulla. **La causa esatta sul NAS non è ancora provata.** Serve il log, dopo aver provato ad aprire una chat:

```sh
sudo docker logs flowcode-host 2>&1 | grep -E "headless:|chat:|acp adapter|entrypoint" | tail -50
```

| Nel log | Significato | Voce |
|---|---|---|
| `Authentication required` | Accesso mancante | A3 |
| Errori npm/npx o `acp adapter` | Adapter non scaricato | A2 |
| `EACCES`, `Permission denied` | Permessi dell'account | A7 |
| `entrypoint: capabilities…` | Capability mancanti al container | A7 |
| Tempi oltre 10 s, nessun errore | Solo attesa troppo corta | A2 |
| Nessuna riga | La richiesta non arriva | Controllare WebSocket e proxy |

## Bug trovati

### Chat
- **A1. Errori invisibili.** `new_chat` e `new_tab` (`src-tauri/src/headless/mod.rs`) scrivono solo su stderr.
- **A2. Attesa di 10 s.** `NEW_TAB_WAIT_MS` (`src/remoteHosts/remoteHosts.ts:122`) contro i 180 s concessi dal server. Gli adapter non sono nell'immagine: il primo avvio può scaricarli con `npx`.
- **A3. Accesso richiesto ma mai mostrato.** Il web non dichiara la capability `providerAuth` (`src/web/hostLink.ts`) e non ha chi gestisca l'avviso. In più `remote/scope.rs` lo manda a tutti gli account.
- **A4. Vicolo cieco.** Configurazione iniziale e Account propongono 6 agenti, l'immagine ne contiene 2 (Claude, Codex). Dalla schermata iniziale non si può né cambiare né installare.
- **A5. Stato «installato» inaffidabile.** Report in cache per 12 h (`agent_updates.rs`); se `--version` fallisce, l'agente risulta mancante e la chat si blocca.
- **A6. Cartelle.** Home vuota: Chat e Terminale spenti senza spiegazione. Cartella illeggibile: mostrata come «nessun progetto».
- **A7. Da verificare.** Lettura della cartella `acp-adapters` da parte degli utenti Linux degli account.

### File e terminale
- **E1.** La `cwd` del terminale è fissata all'apertura: File, Git e link relativi non seguono `cd`.
- **E2.** Nessun file mostrato senza schede aperte.
- **E3.** Cronologia visibile solo con un agente davanti: non si riprende una vecchia chat dalla schermata iniziale.
- **E4. Da verificare.** Rilevamento agenti nel terminale: legge `cwd` e ambiente di processi di altri utenti (`agents/mod.rs`), probabilmente negato senza `SYS_PTRACE`.

### Gestione agenti
- **G1.** Predefinito in tre punti; installazione, accesso e predefinito scollegati; accesso riletto solo ogni 60 s.
- **G2. Sicurezza.** Le chat approvano da sole ogni permesso (`permissions: auto`), anche con l'utente presente. Si cambia solo in `headless.json`.
- **G3.** Vibe richiede `uv`, assente dall'immagine.
- **G4.** Il comando del README `docker compose exec flowcode-host claude` gira come root: le credenziali non finiscono in nessun account e restano file di root.
- **G5.** La cartella `mcp` è 0700 dell'host (`chat_mcp.rs`): gli agenti degli account non possono leggerla, quindi gli strumenti Flowcode non dovrebbero funzionare. Dedotto dal codice.

### Minori
- **M1.** Titolo pagina «Tauri + React + Typescript» (`index.html:7`).
- **M2.** Il secondo `Ready` su iroh annuncia `chatHandoff` anche sull'host headless (`remote/conn.rs`).
- **M3.** Schede e chat solo in memoria: un riavvio del container le chiude.
- **M4.** «Carica file» sempre spento.

## Fasi

### Fase 0: vedere l'errore
1. Log dal NAS (comando sopra).
2. A1: nuovo avviso `tabopenfailed` con tipo (`auth`, `missing`, `timeout`, `spawn`, `folder`), agente e messaggio, inviato solo a chi ha chiesto la scheda. Dietro capability, così i client vecchi lo ignorano.

**Fatto quando:** un adapter che esce subito produce un messaggio nel browser.

### Fase 1: aprire la chat
1. A2: l'host conferma subito la richiesta e pubblica le tappe. La scheda resta fino a esito, annullamento o limite del server. Con host vecchi resta un'attesa più lunga e un messaggio finale.
2. A2: adapter inclusi nell'immagine, alle versioni già fissate nel codice. Misurare la crescita dell'immagine.
3. A3: capability `providerAuth` nel web, pannello «Accedi», riapertura automatica. Avviso solo all'account interessato.
4. A7: correggere i permessi se il log li conferma.
5. A6: Chat e Terminale attivi anche in `~/progetti` vuota; errore di lettura mostrato come tale.

**Fatto quando:** su container nuovo, Claude e Codex si aprono con e senza accesso, e ogni fallimento ha un messaggio e un'azione.

### Fase 2: gestione agenti
1. Un solo stato per agente e account: `da installare`, `da collegare`, `pronto`, `errore`. Lo usano schermata iniziale, configurazione, Account e Impostazioni.
2. A5: separare «presente» da «versione letta». Una versione illeggibile non blocca la chat. Rilettura dopo installazione, accesso e uscita.
3. A4: scelta agente nella schermata iniziale (variante da scegliere).
4. G1: tabella unica in Impostazioni › Agenti; negli altri punti solo un collegamento.
5. G2: «Chiedi a me» per le chat aperte dall'utente, regola separata per le attività MCP, scelta nell'interfaccia. **Cambia il comportamento attuale: va scritto nelle note di rilascio.**
6. G3: aggiungere `uv` oppure togliere Vibe dall'elenco Docker.

### Fase 3: file e terminale
1. E1: bash invia la cartella con OSC 7 a ogni prompt. L'host la legge dall'output, aggiorna `Tab::Terminal.cwd` e pubblica lo stato solo se cambia. Il valore arriva dal terminale, quindi non è fidato: deve passare dagli stessi controlli di percorso dell'account. Niente `SYS_PTRACE`.
2. E1: comportamento del pannello secondo la variante scelta. Git usa la stessa cartella.
3. E2: senza schede, mostra il progetto selezionato o `~/progetti`.
4. E3: Cronologia sempre disponibile.
5. E4: verificare e, se confermato, usare i dati già noti all'host.

**Limite noto:** shell diverse da bash e sessioni `ssh` restano sull'ultima cartella nota.

### Fase 4: resto
G4 (README: accesso dall'interfaccia), G5 (permessi minimi per account, senza esporre i dati di un account agli altri), M1, M2. M3 e M4 sono funzioni nuove: fuori da questo giro, salvo richiesta.

## Verifica
- Test Rust: errori di apertura, destinatario degli avvisi, lettura OSC 7 (sequenze spezzate, percorsi fuori dall'account), stato agente con versione illeggibile.
- Test web con host finto: lento, muto, errore, accesso richiesto, home vuota.
- CI: build immagine, avvio container e apertura chat con adapter finto **come utente account**, non come root.
- Prova finale sul NAS con due account.

## Scelte da fare
1. Schermata iniziale: A, B o C. Consigliata A.
2. File: A, B o C. Consigliata B.
3. Permessi: passare a «Chiedi a me» per le chat aperte dall'utente. Consigliato sì.
4. Vibe: aggiungere `uv` o toglierlo. Consigliato toglierlo finché nessuno lo chiede.
