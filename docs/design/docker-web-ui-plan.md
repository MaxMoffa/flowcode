# Docker host: desktop UI in the browser

Status: plan, 2026-12-16. Related: docker-headless-plan.md, remote-ui-unification.md.

## Goal

Open `http://<host>:7777/` and get the **desktop Flowcode UI**, already "inside"
the container as if it were a remote PC picked in the host selector. No pairing,
no login (user's choice: reach it only over tailnet/LAN).

## Approach

Reuse the desktop's PC→PC mode. In remote mode the desktop UI (RemoteTabStrip,
RemoteWorkspace, RemoteSidebar, RemoteNewTab, RemoteChatView, RemoteTerminalView)
only needs the `remote_host_*` commands + 3 events from `src/remoteHosts/`, and the
wire format is the same JSON `ClientMsg`/`ServerMsg` the host already serves over
iroh. So:

- **Host**: add a WebSocket transport next to iroh, feeding the same `Conn`
  dispatch. Serve the web build as static files on the existing hyper server.
- **Browser**: build `src/` with `@tauri-apps/*` aliased to a shim. The shim
  implements `remote_host_*` over the WebSocket and returns safe defaults for
  every local command. Active host is pinned to the container.

## Phase 1 — host: WebSocket transport + static files (Rust)

- `remote/conn.rs`: decouple `run_connection` from `iroh::Connection`.
  Introduce a `Link` (iroh | web) used by `register_conn` (kick/close) and by
  the preview accept loop (iroh only). `write_task`/`read_task` already work on
  channels: the web side pumps WS text frames ⇄ `ClientMsg`/`ServerMsg` JSON
  (no length prefix, no deflate; WS permessage-deflate optional later).
- Admission: virtual device `web` ("Browser"), no pairing/token, only when web
  UI is enabled. Hello/caps handshake same as phone (`hello`).
- `headless/mcp/mod.rs` server: routes `/` + assets → static dir
  (`FLOWCODE_WEB_DIR`, default `/usr/share/flowcode/web`, SPA fallback to
  index.html, cache headers on hashed assets), `/ws` → upgrade
  (hyper upgrade + `tokio-tungstenite`), `/mcp` unchanged.
- Config: `headless.json` `"web": true` (default true in Docker), env
  `FLOWCODE_WEB=0` disables.

## Phase 2 — browser shim + web build (TS)

- `vite.config.ts` mode `web` → `dist-web/`; aliases
  `@tauri-apps/api/{core,event,window,webviewWindow,app}` and
  `@tauri-apps/plugin-opener` → `src/web/shim/*`. Script `npm run build:web`.
- `core.invoke` router:
  - `remote_hosts` → one host `{id:"container", name from hostinfo, online}`.
  - `remote_host_connect/disconnect/send/cached` → WS client
    (reconnect with backoff, batching like host.rs `EMIT_BATCH`, cache of last
    tabs/chats/settings/profiles for `remote_host_cached`, split big `input`).
  - Events `remote-host://state|msgs|list` emitted by an in-page bus that
    `event.listen` subscribes to.
  - Everything else: table of defaults (`[]`, `null`, `false`) or reject with
    "unavailable in web"; unknown commands reject + `console.debug`.
- `window`/`webviewWindow`: fake objects (label `main`, no-op methods,
  listeners never fire) so import-time `getCurrentWindow()` stops throwing.
  `convertFileSrc` → identity, `Channel` → inert class.
- `plugin-opener.openUrl` → `window.open`; `revealItemInDir` → no-op.
- `src/web/isWeb.ts` (`import.meta.env.MODE === "web"`), used to:
  - pin `activeHost` to the container, hide "Questo PC" in HostSelector,
    pairing dialog, window buttons, updater, crash dialog, phone-server bridges;
  - skip the local terminal stack (`renderTabStack`) and local sidebar;
  - Settings: keep UI-only sections (theme, terminal, shortcuts: localStorage),
    hide local-only ones (remote access, dictation models, updates...).

## Phase 3 — files, images, links

- Attachments: `remote_host_upload` → `POST /upload?chat=..&name=..&mime=..`
  (raw body, same size limits as the QUIC upload) → `{id}`; skip
  `chat_stage_attachment` in web (keep the File in memory).
- Images: already via `chatimage` msgs — works once the shim emits state.
- `remote_host_tunnel` (localhost links, chat file pages, mirrored browser
  pages) → same-origin HTTP proxy `/t/<port>/...` and `/t/chat/<id>/...` on the
  host; `remoteTunnel.ts` gets a URL instead of a local port in web mode.
- Browser panel: native webview is impossible → web mode opens tunnel URLs in
  a new browser tab (first cut); iframe panel later.

## Phase 4 — Docker, CI, docs

- Dockerfile: `npm run build:web`, copy `dist-web` → `/usr/share/flowcode/web`.
- Compose/TrueNAS: unchanged port 7777 (MCP + UI). README: open
  `http://host:7777/`, **no auth: bind only to localhost/tailnet**.
- `docs/remote-protocol.md`: WebSocket transport section.
- Tests: Rust WS round-trip (hello → tabs), shim unit tests (router defaults,
  batching, reconnect state).

## Deferred

Dictation from the browser (protocol `dictstart`/audio stream), plugin views
(`convertFileSrc` assets), in-panel browser, multiple hosts from one web UI,
optional token auth.

## Security note

No auth by request: anyone reaching :7777 gets agents + shell in the container
(MCP endpoint already has the same exposure). Default compose binds
`127.0.0.1`; on the NAS it is the tailnet IP. Do not port-forward it.
