# Riconnessione del telefono: diagnosi e piano (2026-12-30)

Sintomo: il telefono fatica a collegarsi al PC e servono più tentativi. Stato: **fasi 1-4 scritte il 2026-12-30, da provare sul telefono; fase 5 aperta**.

## Cosa succede

### 1. Relay europeo e asiatico di n0 guasti a metà (esterno, dimostrato)

- All'avvio iroh misura i relay con una sonda QUIC (QAD). `euc1-1` e `aps1-1` rispondono fuori tempo (circa 30 s secondo la issue), iroh smette di aspettare dopo 3 s.
- Il PC sceglie quindi `use1-1` (USA), anche se l'Europa via HTTPS risponde bene.
- Prove: `remote.log` ha 2408 righe `not accepted ... authentication failed`, tutte da 91.99.237.97 (`euc1-1`) e 5.223.65.62 (`aps1-1`), porta 7842.
- Riprodotto su questo PC con iroh 1.3.0 (la nostra) **e 1.7.0** (l'ultima): aggiornare non risolve.
- Upstream: n0-computer/iroh#4805, aperta, visto anche da altri dal 25/12. Il log locale parte dal 29/12, quindi la data d'inizio da noi non è nota.

Tempi di dial a freddo, misurati da questo PC (4 dial per caso, 1.3.0; 1.7.0 è equivalente):

| Caso | Tempo |
|---|---|
| Relay EU, indirizzo giusto | 0,26-0,34 s |
| Relay USA, indirizzo giusto | 0,68-0,75 s |
| Relay USA, solo id e lookup | 0,72-0,76 s |
| **Indirizzo salvato con relay EU, PC sul relay USA** | **1,65-1,68 s** |

Il guasto rallenta, ma con un endpoint nuovo tutti i dial riescono al primo colpo. I tentativi ripetuti hanno quindi un'altra causa.

### 2. Dopo una pausa riusiamo un endpoint morto (nostro, dal codice)

- `suspend()` ferma il loop ma lascia vivo l'endpoint iroh. Al ritorno si riusa, con la connessione TCP al relay forse già morta.
- `endpoint.network_change()` prima di ogni dial non fa nulla se le interfacce sono le stesse: netwatch confronta lo stato ed esce ("no changes detected"). Il commento in `connect_once` ("cures stale paths") è sbagliato.
- Su Android netwatch non ha un monitor di rete e il rilevamento della sospensione gira ogni ora. Resta il ping del relay: 15 s + 5 s di attesa.
- Noi molliamo il primo dial a 6 s, il secondo a 12 s, e ricreiamo l'endpoint solo dopo 2 fallimenti: circa 20 s persi prima del tentativo buono.

### 3. Il telefono annulla i propri dial (nostro, parziale)

- `remote.log`: 3 handshake "aborted by peer" il 30/12 (03:13:06 due volte, 03:19:07), ognuno seguito da una connessione riuscita dopo 0,3-4 s.
- Cause possibili: timeout di 6 s, oppure un evento di ripresa/rete che riavvia un dial più vecchio di `FRESH_DIAL` (3 s). `BackgroundPlugin` segnala ogni `onAvailable`/`onLost` senza controllare se la rete è davvero cambiata; con Tailscale gli eventi possono essere di più.
- Per distinguerle serve il log del telefono, che oggi è solo in memoria (100 righe).

### 4. Contorno

- Il percorso diretto salta tra LAN e Tailscale circa ogni 60 s (regola iroh, vedi #4644). Nessuna caduta attribuibile a questo nei log.
- Le chiusure "QUIC: timed out" combaciano con il telefono congelato in background: attese, non sono il guasto.

## Piano

### Fase 1: ripresa affidabile (telefono, priorità massima)

1. Endpoint nuovo dopo una pausa: `suspend()` chiude l'endpoint; `resume()` lo ricrea se l'app è stata nascosta oltre 30 s e il link non risponde al ping. Il controllo in `resume()` serve perché Android può congelare il processo prima del timer.
2. Con la modalità background attiva e il link che risponde, non toccare nulla.
3. Se il primo dial su un endpoint riusato fallisce, ricrearlo subito, non al secondo fallimento. Su un endpoint nuovo portare il primo timeout da 6 a 10 s, per non troncare reti lente.
4. Correggere il commento su `network_change()`.

File: `reconnect.rs`, `commands.rs`, `state.rs`, `backoff.rs`, `link.rs`.

### Fase 2: indirizzo sempre fresco (telefono)

A ogni collegamento salvare nel pairing il relay su cui il PC è raggiungibile (si legge da `conn.paths()`, nessuna modifica al protocollo). Toglie circa 1 s oggi, e vale per ogni futuro cambio di relay. Scrivere solo se cambia: il file passa dal Keystore.

File: `serve.rs`, `store.rs`. Stessa modifica per PC→PC in `src-tauri/src/remote_client/host.rs`.

### Fase 3: niente auto-annullamenti

1. Kotlin: segnalare solo un cambio reale della rete predefinita (confronto dell'handle `Network`).
2. Rust: un evento senza cambio reale non riavvia un dial in corso; uno vero sì.

File: `BackgroundPlugin.kt`, `commands.rs`.

### Fase 4: diagnosi

1. Log del telefono su file con rotazione, e pulsante per condividerlo.
2. Nel log: endpoint nuovo o riusato, relay di casa del telefono, motivo di ogni riavvio.
3. PC: contare le righe `not accepted` dei relay invece di scriverle una per una. Oggi riempiono il log e cancellano la storia utile.

### Fase 5: relay

1. Seguire #4805. Quando n0 ripara, il PC torna sul relay EU al successivo controllo completo.
2. Aggiornare iroh a 1.7 a parte: porta correzioni al relay (blocchi durante backoff e chiusura, 1.4.2), ma non cura questo guasto.
3. Scartato: sonde solo HTTPS. Sceglie l'Europa, ma il PC non scopre più il proprio indirizzo pubblico (verificato), quindi si perde la connessione diretta da rete mobile. Scartata anche la mappa mista: resta sugli USA.
4. Se il guasto dura: relay nostro in Europa. Indipendenza da n0, in cambio di un server da mantenere.

## Verifica

- Test Rust: scelta "riusa o ricrea" come funzione pura; aggiornamento del relay salvato; eventi di rete duplicati.
- Sul telefono, prima e dopo, 10 volte ciascuno: ritorno dopo 1 min, dopo 10 min, a schermo spento, Wi-Fi verso 4G, con e senza Tailscale. Obiettivo: collegato al primo tentativo, sotto 3 s.

## Ordine

Fasi 1, 2 e 3 insieme in una release, con la fase 4 dentro per avere prove dal telefono. Fase 5 dopo.

## Differenze rispetto al piano (implementazione)

- Con la modalità background e pausa oltre 30 s, un link che risponde viene comunque riaperto, ma sullo stesso endpoint: la pagina congelata può aver perso messaggi. L'endpoint si ricrea solo se il ping resta senza risposta.
- Al ping di ripresa vale solo il Pong, non un messaggio qualsiasi: quelli rimasti nel buffer durante il congelamento arrivano anche su un link morto.
- Kotlin: con una VPN la rete predefinita resta la stessa, quindi si guarda anche il trasporto sottostante (Wi-Fi, cellulare, Ethernet). La perdita di rete non viene più segnalata: si riparte alla rete successiva.
- Un dial partito da meno di 3 s non si riavvia nemmeno con un cambio di rete vero (come prima): iroh viene avvisato e riprova i percorsi.
- Log del telefono: `connection.log` nei dati dell'app, 256 KB più il precedente. Contiene indirizzi IP e nomi dei PC, esce solo con "Condividi log".
