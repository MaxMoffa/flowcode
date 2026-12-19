# Flowcode come space di Flow OS: piano

> Stato: bozza 2026-12-19, nessun codice toccato. Decisione utente: Flowcode RESTA un programma a sé (desktop + Docker standalone come oggi) E DIVENTA anche uno space completo di flow-os (pagina incorporata + manifest + capability).
> Riferimenti: `flow-os/docs/space-contract.md` (v1 draft 1, qui "contratto"), implementazione di riferimento `flow-os/apps/flow-pipeline` (`src/server.ts`), proxy del frame `flow-os/apps/flow-home/src/embed.ts` (`frameProxy`, 155 righe), `discover.ts`, `framing.ts`, SDK in `flow-os/packages/ui` (oggi `@flow-os/ui`, Svelte: `space.ts`, `space-start.ts`, `Drawer.svelte`, `PopMenu.svelte`, `salvia.css`).

## 1. Obiettivo e principio

Una sola codebase, un solo binario/immagine. Un flag runtime **inFlow** distingue i due mondi:

- **Standalone** (desktop Tauri, Docker aperto nel browser): comportamento IDENTICO a oggi. Nessuna regressione, nessun requisito di Flow.
- **inFlow**: la pagina e' dentro il frame di flow-home; il server risponde anche al contratto (`/flow/*`, `/health`), la UI nasconde cio' che l'OS gia' da', usa lo storage/tema/agente di Flow.

Come si attiva inFlow:
- **Server**: variabile `FLOW_SPACE_KEY` presente => modalita' space (il bearer di Flow e' richiesto sulle rotte private). Assente => modalita' di oggi (nessun login web, token MCP). Le rotte `/health` e `/flow/manifest` sono sempre aperte (contratto §4).
- **Pagina**: `inFlow` = true solo dopo il messaggio `hello` di Flow nel frame (come `space.inFlow` del contratto §6.6); mai dedotto da env a build-time. Un solo build web serve entrambi i casi.
- Regola d'oro: ogni ramo inFlow e' dietro `if (inFlow)`; i test standalone esistenti devono passare invariati.

Fuori scope: nessuna modifica al desktop Tauri oltre l'eventuale riuso di moduli condivisi; nessuna nuova dipendenza di rete in standalone.

## 2. Stato verificato dei gap (sintesi)

Verificato leggendo il codice, confermato il quadro dell'analisi precedente:

| Gap | Dove | Nota |
|---|---|---|
| Niente `/flow/manifest` ne' `/health` | `src-tauri/src/headless/web.rs` (~560: fallback SPA => `index.html`), `mcp/mod.rs:189-197` (`route` -> `route_mcp` -> web) | Il router e' in `mcp/mod.rs`, non in `web.rs` |
| Porta 7777, env `FLOWCODE_*` | `mcp/mod.rs:24` `DEFAULT_ADDR`, `:239` `FLOWCODE_MCP_HTTP_ADDR`, `web.rs:72-80` `FLOWCODE_WEB*` | Contratto: 3030-3099, `FLOW_*` |
| Token stampato su stdout | `mcp/mod.rs:246-249` | Va tolto/mascherato quando c'e' `FLOW_SPACE_KEY` |
| Web UI senza auth | `web.rs` (`/ws`, `/upload`, `/t/*` solo controllo Host/Origin, `:285-350`) | "no login by choice" |
| Utente 1000, niente HEALTHCHECK, niente `FLOW_VERSION` | `docker/Dockerfile:50` (`useradd -u 1000`), `:60` `EXPOSE 7777` | Contratto §4: uid 568 |
| Build con percorsi assoluti | `vite.config.ts:35-49` (modo `web`), `src/web/hostLink.ts:311` (`location.host/ws`), `invokeRouter.ts` (`/upload`), `web.rs:162-203` (`/t/...`) | Sotto `/space/<id>/~<ticket>/` tutto cio' si rompe |
| Proxy flow-home senza WebSocket | `embed.ts:131` usa `fetch()`, nessun `upgrade` | Il `/ws` di Flowcode non passa |
| Sandbox senza `allow-same-origin` | `embed.ts:25` `PAGE_SANDBOX`; `web.rs:263-264` rifiuta `Origin: null` su `/ws`/`/upload` | Niente `localStorage`: 7+ file (`src/lib/storage.ts` e' il choke point) |
| SDK Svelte vs UI React | `packages/ui/src/space-start.ts` monta un componente Svelte | Serve un client agnostico |
| Tema proprio (`src/themes/themes.css`, ~542 hex) | - | Mappare i token del contratto §7.3 |
| Regola "nessuna AI propria" | contratto §9.2 | Flowcode ESEGUE agenti di coding: serve emendamento (§5) |

Porte occupate (da `docs/nas.md:3` e dai `compose.yaml` di flow-os): 3030 data, 3031 home, 3032 agent, 3033 brain, 3034 google, 3035 truenas-mcp, 3036 pass, 3040 wa-reader, 3050 mail, 3060 pipeline.

## 3. Fasi

Taglie: S < 1 giorno, M 1-3 giorni, L > 3 giorni. Ogni fase e' rilasciabile da sola e non cambia lo standalone.

### P1 - Strato contratto lato server (L)

Rust, `src-tauri/src/headless/`. Obiettivo: lo space e' scoperto, approvato e chiamabile da Flow; senza `FLOW_SPACE_KEY` tutto resta com'e'.

| # | Task | File | Taglia |
|---|---|---|---|
| 1.1 | Nuovo modulo `headless/space/mod.rs` con config (`FLOW_SPACE_KEY`, `FLOW_PORT`, `FLOW_HOME_URL`, `FLOW_NAME`, `FLOW_VERSION`, `FLOW_DATA`, `FLOW_CONFIG`) e fallback alle vecchie `FLOWCODE_*` (le vecchie restano valide, le nuove vincono) | `headless/config.rs`, `mcp/mod.rs:239` | S |
| 1.2 | Porta: default 7777 invariato in standalone; con `FLOW_SPACE_KEY` o `FLOW_PORT` usa la porta del contratto (default immagine 3070, vedi §6) | `mcp/mod.rs:24,239`, `Dockerfile:60`, `truenas-app.yml` | S |
| 1.3 | `GET /health` => `{ok:true, version}` e `GET /flow/manifest` (aperti, <2 s) intercettati PRIMA del fallback SPA. Manifest costruito da `CARGO_PKG_VERSION` + capability | `mcp/mod.rs:189-197` (router), nuovo `space/manifest.rs` | M |
| 1.4 | Auth: con `FLOW_SPACE_KEY` tutto cio' che non e' `/health`/`/flow/manifest` richiede `Authorization: Bearer <key>` (confronto costante, `ct_eq` esiste gia' a `mcp/mod.rs:76`); `/ws` e `/upload` accettano il bearer o un ticket-cookie; senza key, 503 su tutto tranne health/manifest se la modalita' space e' esplicita (contratto §4). Senza `FLOW_SPACE_KEY`: nessun cambio | `mcp/mod.rs:197-206`, `web.rs:285-350` | M |
| 1.5 | Token MCP: non stampare il token se `FLOW_SPACE_KEY` e' impostata (il bearer MCP diventa la space key, preset `auth:{type:"flow"}`); in standalone resta com'e' (e' l'unico modo per l'utente di vederlo) ma solo su stderr/log, non su stdout | `mcp/mod.rs:246-249` | S |
| 1.6 | MCP: nomi con prefisso `flowcode_*` (contratto §9.3) + **alias dei vecchi nomi** per i client gia' configurati; `annotations.readOnlyHint` per ogni tool (read-only: `list_agents`, `get_task_result`, `browser_snapshot`, `browser_screenshot`, `browser_console`, `browser_tabs`, `wait_for_reply`; il resto false) | `mcp/tools.rs`, `mcp/mod.rs` (tools/list) | M |
| 1.7 | `GET /flow/search?q=&limit=&near=` (<800 ms, <=20 risultati, `{ref,title,detail?,kind,icon?,route,score?}`): sorgenti = chat (storico), tab/sessioni aperte, cartelle recenti, preferiti. Riusa gli indici di History (`src/history`) via comando Rust esistente | `space/search.rs`, `headless/` + storico chat | M |
| 1.8 | `GET /flow/resolve?ref=` => `{title,kind,icon?,route,gone?}` per `ItemRef {space:"flowcode", id}` (id: `chat:<id>`, `tab:<id>`, `folder:<hash>`) | `space/resolve.rs` | S |
| 1.9 | Dockerfile: utente uid **568** (cartelle `/data`, `/config`, `/work` con chown; compat. volumi esistenti: uid 1000 resta supportato con `PUID` o con un `chown` all'avvio in `entrypoint.sh`), `ARG FLOW_VERSION` + `ENV`, `HEALTHCHECK curl /health`, `EXPOSE` della nuova porta, `FLOW_DATA=/data`, `FLOW_CONFIG=/config` | `docker/Dockerfile:50-60`, `docker/entrypoint.sh`, `docker/truenas-app.yml`, `docker/docker-compose.yml` | M |
| 1.10 | `.github/workflows/docker.yml`: passa `FLOW_VERSION` = versione di `package.json`/Cargo e verifica uguaglianza con `manifest.version` (come gia' fa flow-os) | `.github/workflows/docker.yml` | S |

Acceptance P1:
- `curl :PORT/flow/manifest` e `/health` senza chiave => 200 JSON valido; senza `FLOW_SPACE_KEY` il modo standalone passa tutti i test attuali (`cargo test` headless, `web.rs` test ~590+).
- Con la key, `curl /ws`, `/upload`, `/t/*`, `/mcp` senza bearer => 401/503; con bearer => funziona.
- `tools/list` MCP mostra `flowcode_*` con `readOnlyHint`; un client col vecchio nome (`delegate_task`) continua a funzionare.
- `docker run` come uid 568 con volumi nuovi parte; upgrade da volumi 1000 non perde dati.
- `/flow/search?q=...` e `/flow/resolve` rispondono entro i limiti.

### P2 - Cards, signals, needs, intents, visit, export (M-L)

| # | Task | File | Taglia |
|---|---|---|---|
| 2.1 | `manifest.widgets` + `GET /flow/cards?widget=&size=`: tre widget proposti: **Agenti attivi** (s: conteggio + tono), **Sessioni recenti** (m: lista <=5 con `tap:{route}`), **Limiti/uso** (l: `bar` per quota 5h/settimana dall'usage esistente). Albero `WNode` entro limiti (<=3 livelli, <=40 nodi) | `space/cards.rs` (+ dati da `src/usage`) | M |
| 2.2 | `GET /flow/signals` + `/flow/signals/catalog`: stati (non eventi): "agente in attesa di permesso", "limite raggiunto/reset", "chat terminata con errore", "agente chiede all'utente (`call_user`)". Flowcode NON invia mai notifiche proprie dentro Flow (contratto §8.2): le toast desktop restano solo in standalone (`inFlow` => disattivate) | `space/signals.rs`, `src/notifications` | M |
| 2.3 | `GET /flow/needs` + azioni sotto `/flow/needs/`: ogni richiesta di permesso ACP pendente diventa un Need con bottoni consenti/rifiuta che chiamano lo STESSO code path della card di permesso in chat (`chat.rs`), mai una porta laterale | `space/needs.rs`, `src-tauri/src/chat.rs` | L |
| 2.4 | `manifest.intents`: "Nuova chat" (`primary:true`), "Nuovo terminale", "Apri cartella"; ognuna con `route` interna (`#/new-chat`, ...) | `space/manifest.rs`, router UI | S |
| 2.5 | `visit {ref,title}` dal client quando si apre una chat/cartella (vedi P3.4) | `src/web/flowClient.ts` | S |
| 2.6 | `GET /flow/export` (tar: impostazioni, preferiti, profili/account senza segreti, indice chat) con `storage:"own"` dichiarato. Esclusi: segreti, token, credenziali agenti | `space/export.rs` | M |
| 2.7 | Segreti mai in risposte/log/signal (contratto §5): test che greppa i body di manifest/cards/signals/export per pattern di token | test Rust | S |

Acceptance P2: ogni capability dichiarata risponde con tipi validi (la check di P5 lo verifica); un permesso ACP pendente appare come Need in Flow e `consenti` sblocca l'agente; export riapribile senza il codice di Flowcode.

### P3 - Embed: pagina dentro il frame (L, richiede modifica a flow-os)

#### 3.1 Base relativa e `serviceUrl`
- `vite.config.ts` modo `web`: `base: "./"` (oggi assoluto). Verificare che `crossorigin` sui moduli passi dal proxy (`web.rs:263-264` gia' gestisce `Origin: null` per i moduli).
- `hostLink.ts:311` `url()` => `serviceUrl("ws")`; `invokeRouter.ts` `/upload?...` => `serviceUrl("upload?...")`; anteprime `/t/...` (`web.rs:162-203`) => URL relativi al prefisso del frame. Funzione unica `src/web/baseUrl.ts`: standalone = `location` come oggi; inFlow = prefisso `/space/<id>/~<ticket>/` ricavato da `hello`/`location.pathname`.
- Taglia: M.

#### 3.2 Trasporto attraverso il proxy: confronto

| | (a) Upgrade WebSocket in `frameProxy` | (b) SSE / long-poll |
|---|---|---|
| Cambio in Flowcode | quasi nullo: `/ws` e' gia' WebSocket (`hostLink.ts`, `remote::web`) | alto: riscrivere il protocollo remoto (`remote::web`) in canale giu' (SSE) + POST su; backpressure, ordine, riconnessione, chunk binari dei terminali |
| Cambio in flow-os | un `server.on("upgrade")` in flow-home che valida il ticket e fa pipe verso il servizio (`ws` o `net` raw), + CORS/`Origin: null` | nessuno strutturale (il `fetch` streaming gia' passa body: `embed.ts:131` ha `Readable.fromWeb`) |
| Latenza terminale | minima | peggiore; input = una POST per tasto/batch |
| Rischio | auth sull'upgrade (il ticket nel path e' gia' nel prefisso) | regressione del protocollo remoto che serve anche al telefono e PC->PC |
| Bonus | utile a OGNI futuro space con WS (flow-pass ecc.) | specifico |

**Raccomandazione: (a)**. Il WebSocket e' il cuore del protocollo di Flowcode (terminali, chat in streaming, remoto); (b) significa mantenere due trasporti. Costo: una modifica piccola in flow-os (vedi §4 C1). Ripiego se (a) viene rifiutato: SSE+POST solo per la parte chat, terminali disattivati inFlow (fase successiva, non consigliata).

Dettagli di (a): `Origin: null` dal frame sandboxato; il proxy fa upgrade verso `ws://servizio/ws` aggiungendo `Authorization: Bearer <space key>` e una `Origin` della propria host; Flowcode accetta l'upgrade solo con bearer valido (P1.4) e quindi `web.rs:288` `origin_allowed` deve consentire `Origin` assente quando il bearer e' presente (il bearer sostituisce il controllo anti-CSRF; in standalone il controllo resta).

#### 3.3 Storage: adattatore `space.store`
- `src/lib/storage.ts` e' il choke point; introdurre `StorageAdapter` con due implementazioni: `localStorage` (standalone, default) e `space.store` (inFlow, messaggio `store`/`stored` con cache sincrona in memoria riempita da `hello`/prima `stored`).
- Migrare i file che usano `localStorage` direttamente a passare dal choke point: `src/agents/agentPanelState.ts`, `src/App.tsx`, `src/lib/createListStore.ts`, `src/newtab/newTabSettings.ts`, `src/plugins/usePluginHost.ts`, `src/terminal/TerminalSettingsContext.tsx` (+ i test non cambiano comportamento).
- Il lint `no-restricted-globals localStorage` fuori da `storage.ts` (richiesto dal check contratto §14.4).
- Taglia: M. Attenzione: le impostazioni vere di Flowcode vivono nel backend (`settings`), non in localStorage; `space.store` serve solo per stato UI per-dispositivo.

#### 3.4 Client del protocollo space (React)
- Lo `@flow-os/space` e' Svelte (`startSpace(Component)`), non adatto. Opzione consigliata: **client agnostico `createSpaceClient()` in `@flow-os/space/client` (TS puro, zero framework)** contribuito a flow-os (C2), e in Flowcode un wrapper React sottile `src/flow/useSpace.ts` (context + hook: `inFlow`, `theme`, `route`, `status`, `badge`, `confirm`, `external`, `store`, `visit`, `view/action`). Fino a che C2 non e' pubblicato: copia vendorizzata di ~200 righe (hello/ready/theme/route/back/status/confirm/external/sheet/badge/visit/store) in `src/flow/protocol.ts`, sostituita poi dal pacchetto.
- `ready` entro 5 s dall'`hello` (ghost shaped come la UI: riuso del loader "ghost" esistente); `route` sincronizza il router interno di Flowcode con l'hash di Flow; `back` chiude drawer/pannello o torna indietro.
- Distruttive: `confirm` di Flow al posto dei dialog propri (rimozione cartella, chiusura tab con agenti, delete chat in History).
- Link esterni: `external {url}` (nel frame sandboxato `window.open` e' bloccato); i browser in-app di Flowcode (nativi o iframe) restano interni alla pagina solo dove possibile; da inFlow i link http dell'agente vanno a `external`.
- Taglia: L.

#### 3.5 Chrome: nascondere e liberare scorciatoie
Con `inFlow`:
- Nascondere: barra di ricerca propria, bottone "Nuovo" / "+" (nuova tab), logo/nome in alto a sinistra della colonna. Restano i picker interni (selettore cartella, modello, agente).
- Liberare: **Ctrl J**, **Ctrl K**, **Alt N** non devono essere catturati da Flowcode (oggi usati per...: da censire in `src/shortcuts*` e `App.tsx`). Mappa conflitti: terminale cattura molti tasti (Ctrl+K cancella riga in readline!): inFlow, il terminale non deve intercettare Ctrl J/K in bubbling ma lasciarli risalire al frame padre (`postMessage` del tasto o `keydown` non consumato), da verificare con xterm `attachCustomKeyEventHandler` (ritorna `false` per Ctrl+J/K/Alt+N).
- Intent primario "Nuova chat" (`primary:true`, P2.4) = bottone "Nuovo" di Flow, Alt N.
- Taglia: M.

#### 3.6 Tema: layer di alias
- Non riscrivere i ~542 hex ne' sostituire `src/themes/themes.css`. Livello `src/themes/flowAlias.css` caricato solo inFlow: mappa i token contratto §7.3 (`--frame`, `--sheet`, `--card`, `--ink`, `--mute`, `--line`, `--acc`, `--on-acc`, `--acc-soft`, `--ok`, `--warn`, `--bad`, ...) sulle variabili proprie (`--bg`, `--fg`, `--accent`, ...), con il messaggio `theme {scheme, vars}` che scrive le `vars` di Flow su `:root` e un selettore che fa vincere le variabili Flow sulle proprie.
- Profondita' (decisione §6): **livello 1** = chrome e superfici + accento (alias); il terminale (palette ANSI) e l'editor di diff mantengono i colori propri per leggibilita' del codice; **livello 2** (non ora) = estrarre gli hex in token + lint del contratto §7.4.
- Canvas/xterm/mermaid: leggono i colori risolti da `space.theme.get`, non dal CSS.
- Taglia: M (livello 1).

#### 3.7 Anteprime tunnel via `external`
- `/t/*` (dev server, file chat, pagine browser): dentro un frame sandboxato senza `allow-same-origin` e dietro il proxy l'anteprima non funziona in modo affidabile (cookie `fc_tunnel` `web.rs:244`, URL root-relative riscritti `:203`). Soluzione: inFlow le anteprime si aprono con `external {url}` sull'indirizzo diretto di Flowcode (`FLOW_PUBLIC_URL`/`serviceUrl` pubblico), non nell'iframe. Resta il browser nativo solo standalone.
- Taglia: S-M (la parte difficile e' avere un URL pubblico raggiungibile dal dispositivo: tailnet; dichiarare `FLOW_PUBLIC_URL` opzionale).

Acceptance P3: da flow-home, aprire lo space => ghost, poi UI themed al primo frame, senza flash; chat in streaming e terminale funzionano via WebSocket proxato; nessun accesso a `localStorage` (check `grep` + lint); Ctrl J/K e Alt N raggiungono Flow anche col fuoco nel terminale; nessuna ricerca/"+"/logo proprio visibile; standalone nel browser e desktop identici a prima (screenshot di confronto + `npm test`, `npm run build:web`).

### P4 - Vista e azioni per l'agente di Flow (L)

Contratto §9.1: uno space con pagina DEVE descrivere cosa mostra (`view`) e dichiarare azioni (`look|move|edit|out|delete`, <=40, <=12 parametri), stesso code path dei bottoni.

| # | Task | Taglia |
|---|---|---|
| 4.1 | `view` continuo: sezione/tab attiva, elenco tab con id e stato (idle/busy/waiting), chat aperta (ultimi N messaggi sintetici, agente, cartella), selezione, pannello aperto; `title` = chat/cartella. Aggiornato a ogni cambio, non su richiesta | M |
| 4.2 | Azioni `move`: attiva tab, apri cartella, apri History, cambia pannello; `look`: leggi output del terminale, leggi diff git; `edit`: invia prompt a una chat, rinomina tab, cambia modello/modalita'; `out`: push git, esegui comando; `delete`: chiudi tab, elimina chat. `out`/`delete` sempre chieste in chat (le impone il nodo agente) | L |
| 4.3 | Cursore agente: usare solo `--agent` dell'SDK dove l'agente scrive; digitare ferma l'agente (`stop`) | S |
| 4.4 | Test del check P5 punto 6 (view non vuota <=5 s da `ready`, di nuovo dopo `route`) | S |

Aspetto di design da risolvere: "No AI propria" e il rischio di ricorsione (agente di Flow che comanda Flowcode che lancia un agente): vedi §5 emendamento e decisione 7 in §6.

### P5 - CI, `flow-space-check`, documentazione (M)

| # | Task | Taglia |
|---|---|---|
| 5.1 | Job `flow-space-check` in `.github/workflows/` (nuovo `space-check.yml` o dentro `ci.yml`): avvia il server headless con `FLOW_SPACE_KEY=test`, esegue la CLI di flow-os (C3) contro manifest/capability/auth/pagina; fino a C3, script locale `scripts/space-check.mjs` che copre punti 1-3 del contratto §14 (manifest valido, versione = `FLOW_VERSION`, tutto tranne `/health` e `/flow/manifest` rifiuta senza chiave, path `/flow/*` non dichiarati 404) | M |
| 5.2 | Test Playwright della pagina inFlow con un host fittizio che invia `hello`/`theme`: ready <5 s, nessuna search/New, nessun `localStorage` | M |
| 5.3 | README: sezione "Flow OS" (porta, env, capability, dati, come aggiungere lo space); `docker/README.md` aggiornato; `CHANGELOG.md` con la voce di rilascio | S |
| 5.4 | Rilasci: build/tag/push solo su richiesta utente (come da regola di flow-os). Aggiornare docs `docker-web-ui-plan` con il rimando a questo piano | S |

## 4. Modifiche richieste in flow-os (cross-repo)

Il lavoro qui sotto atterra nell'altro repo; ordine di dipendenza indicato.

| ID | Modifica | Dove (flow-os) | Blocca |
|---|---|---|---|
| C1 | **Upgrade WebSocket nel proxy dei frame**: `server.on("upgrade")` in flow-home che riconosce `/space/<id>/~<ticket>/...`, valida il ticket (`EmbedTickets.check`), apre il WS verso il servizio con `Authorization: Bearer <key>` e fa pipe bidirezionale; opt-in per space tramite un campo del manifest (`transports?: ["ws"]`) e `PAGE_SANDBOX`/CORS invariati | `apps/flow-home/src/embed.ts` (accanto a `frameProxy`), `main.ts` (hook `upgrade`) | P3.2 |
| C2 | **Client protocollo agnostico**: estrarre da `packages/ui/src/space.ts` la parte postMessage (senza Svelte) in `@flow-os/space/client`; `startSpace` Svelte la usa; export di tipi dei messaggi in `@flow-os/contract` | `packages/ui/src/space.ts`, `space-start.ts`, `packages/model` | P3.4 (non bloccante: vendoring temporaneo) |
| C3 | **`flow-space-check`** CLI pubblicabile/eseguibile in CI di spazi esterni (docker/npx) | nuovo package | P5.1 |
| C4 | **Tabella porte** nel contratto/`@flow-os/contract`: registrare `flowcode` -> 3070 (e le attuali: 3030-3036, 3040, 3050, 3060); allargamento di `discover.ts` da 3030-3039 a 3030-3099 | `docs/space-contract.md` §4, `packages/model` (port table), `apps/flow-home/src/discover.ts` | P1.2 |
| C5 | **Emendamento contratto "agent host"** (vedi sotto) + check che lo accetti | `docs/space-contract.md` §1 regola 3, §9.2, §14 | P4, P2.3 |
| C6 | **Tasti**: Flow deve poter ricevere Ctrl J/K/Alt N quando il fuoco e' dentro il frame (il frame sandboxato non li inoltra da solo): messaggio `key` page->Flow oppure listener sul frame | `apps/flow-home` UI (`SpaceFrame.svelte`), SDK | P3.5 |
| C7 | Messaggio `hello` con `contract`/`features`/`theme` completo (gia' previsto da §6.2): verificare che Flow lo mandi per spazi non-Svelte e che `vars` includa i token §7.3 | `SpaceFrame.svelte`, `packages/ui` | P3.6 |
| C8 | Modo "needs" con azioni di permesso agente (P2.3): niente cambi se `/flow/needs/` basta | - | verifica |
| C9 | Icona/pixel motif del manifest: Flow la legge da `manifest.icon`; disegnare motif 12x12 della rana (pond) | `packages/model` cover/palette | S |

### Proposta di emendamento al contratto: spazi "agent host"

Problema: §1 regola 3 e §9.2 dicono "uno space non ha AI propria, non chiama un modello". Flowcode e' un host di agenti di coding (Claude, Codex, Gemini, OpenCode, Cline, Vibe...) che l'utente avvia, con i loro account, sessioni e permessi.

Proposta (da accogliere in C5):
- Nuova **capability dichiarata** `agent-host` nel manifest (§3.1). Distinzione: lo space NON e' un'AI di Flow, e' un **programma che esegue CLI di agenti scelti dall'utente**; non chiama modelli con le chiavi di Flow ne' per funzioni dello space (classify/structure/embed restano Pipeline, §9.2).
- Vincoli: (1) le sessioni di agenti sono sempre avviate dall'utente o dall'agente di Flow tramite azione `edit`/`out` visibile; (2) il lavoro "dell'OS" (cerca, classifica, riassumi per altri space) NON passa da questi agenti; (3) ogni richiesta di permesso degli agenti ospitati e' esposta come Need (§8.3), cosi' Flow resta "l'unica porta all'attenzione dell'utente" (regola 4); (4) niente notifiche proprie inFlow; (5) nessuna chiave/token degli account degli agenti esce da Flowcode (export compreso); (6) l'agente di Flow che comanda uno space `agent-host` lo fa con azioni `out` (sempre chieste in chat) per qualunque avvio di sessione e comando di shell: evita la ricorsione "agente di Flow -> Flowcode -> agente".
- Check §14: la regola "non chiama un modello direttamente" ammette eccezione solo per spazi con `agent-host`, e i punti 3 e 6 restano.

## 5. Ordine, dipendenze, rischi

Ordine: P1 (autonoma) -> C4 -> P3.1/3.3/3.5/3.6 (autonome, testabili con un host fittizio) -> C1 + P3.2 -> P2 -> P4 -> P5. C1/C2/C6 sono in flow-os e vanno aperte presto (lunga coda). P1+P3.1 danno gia' uno space "aperto in una tab" con manifest e chiave.

Rischi principali:
- Terminale inFlow: latenza e tasti (Ctrl J/K, Alt N, readline) - la scorciatoia nel terminale e' un conflitto vero con l'uso di una shell.
- Esposizione: uno space che puo' eseguire shell dietro una sola chiave condivisa da Flow: la chiave per-space (contratto §5) e rete solo home/tailnet; documentare e non pubblicare mai la porta su Internet.
- uid 568 e volumi esistenti (P1.9): provare l'upgrade su un volume reale (TrueNAS) prima di rilasciare.
- Tema livello 1: aspetto ibrido finche' il livello 2 non e' fatto.
- Divergenza: ogni `if (inFlow)` va coperto da test standalone invariati (CI gia' esistente).

## 6. Decisioni aperte (con default raccomandato)

| # | Decisione | Default raccomandato |
|---|---|---|
| 1 | **Porta** | **3070** (libere: 3037-3039, 3041-3049, 3051-3059, 3061-3099; 3070 e' il primo numero "pulito" dopo pipeline 3060, e non collide con le porte note di `docs/nas.md:3` ne' con i `compose.yaml`). In standalone resta 7777 se non c'e' `FLOW_PORT`/`FLOW_SPACE_KEY`. Da registrare nella tabella (C4) |
| 2 | **Id dello space** | `flowcode` (stabile per sempre, `[a-z0-9-]`); nome "Flowcode" |
| 3 | **Auth per browser standalone** (Docker senza Flow) | Resta "nessun login per scelta" quando `FLOW_SPACE_KEY` non c'e'. Con la key, la UI web richiede un cookie di sessione ottenuto presentando la key una volta (pagina `/?key=` -> cookie `HttpOnly`, poi redirect); in alternativa opt-in `FLOWCODE_WEB_AUTH=1`. Non introdurre un sistema di utenti |
| 4 | **Oggetti nella ricerca** (`/flow/search`) | Chat (titolo + primo messaggio + cartella), tab aperte, cartelle recenti/preferiti. NON il contenuto dei file ne' l'output dei terminali (privacy, costo) |
| 5 | **Widget** | Tre: Agenti attivi (s), Sessioni recenti (m), Limiti/uso (l); nessuno `android:true` al primo giro (il contenuto sul launcher e' visibile a chiunque) |
| 6 | **Signals/Needs** | Permessi ACP pendenti come Need con consenti/rifiuta; signals: attesa permesso, limite raggiunto, `call_user`, errore di sessione. Fuori: "chat terminata" (rumore) |
| 7 | **Agent host** (emendamento) | Capability `agent-host` con i vincoli del §4; l'azione che avvia una sessione agente e' `out` (sempre chiesta) |
| 8 | **Storage / export** | `storage:"own"`, `FLOW_DATA=/data`; export = impostazioni, preferiti, profili senza segreti, indice chat. Non esportare i transcript completi (grandi, owned dagli agenti) ne' credenziali |
| 9 | **Profondita' tema** | Livello 1 (alias di chrome/superfici/accento); terminale e diff mantengono palette proprie; livello 2 (hex -> token + lint) rimandato |
| 10 | **Anteprime tunnel** | Via `external` sull'URL diretto di Flowcode (tailnet) con `FLOW_PUBLIC_URL`; niente anteprima inline dentro il frame |
| 11 | **Alias MCP** | Si': nomi `flowcode_*` + vecchi nomi come alias per almeno 2 minor, poi deprecati con avviso in `tools/list` descrizione e CHANGELOG |
| 12 | **Trasporto** | (a) WebSocket upgrade nel proxy di flow-home (C1); richiede approvazione della modifica a flow-os |
| 13 | **Display** | `display: "full"` (Flowcode ha bisogno di tutta l'area, terminali larghi), `category: "system"`; l'utente puo' cambiarlo |
| 14 | **uid 568** | Cambiare il default dell'immagine a 568 con script di `chown` all'avvio per volumi esistenti (opzione `PUID` per chi vuole 1000) |
