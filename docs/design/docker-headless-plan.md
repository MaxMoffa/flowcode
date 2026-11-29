# Flowcode headless host (Docker) — plan

Started 2026-11-29. Single user. Goal: Flowcode running with no window inside a
Docker container, reachable from the desktop app as a remote PC (iroh), later
from external agents via MCP.

## Scope decisions

- MVP sandbox model: **one container, one working directory per task**. Agents
  may run in YOLO inside it. Weak isolation, accepted.
- **Deferred (keep in mind):** a container per sandbox (workspace volume, network
  restriction, CPU/RAM caps, a manager that starts containers via the docker socket
  or rootless Podman).
- Single user, so auth stays the existing iroh pairing + device tokens. No
  multi-tenant.
- MVP runtime: the normal Tauri binary started in headless mode, with **zero
  windows** under Xvfb. A Tauri-free `flowcode-core` crate is a later step.

## Why the work is needed

The frontend owns tabs today:
- remote `dispatch.rs` emits `remote://new-tab`, `new-chat`, `close-tab` and
  `chat-close` to a window, and React spawns the pty or chat;
- `window_report_tabs` fills `WindowTabs`;
- terminal snapshots are answered by xterm (`remote://snapshot-request`);
- `pty_spawn` needs a `tauri::Window` + `Channel`;
- `ChatState::adopt` refuses an owner with no window;
- pairing needs the confirm dialog.

Prompt, input, cancel, permission, mode and model already run in Rust.

## Phases

### Phase 1 — headless core (Rust)
- `headless` flag: env `FLOWCODE_HEADLESS=1` or the `--headless` arg. Owner label
  constant `"headless"`.
- `pty`: split `pty_spawn` into an internal `spawn(app, owner: String, opts, sink)`.
  The sink is either a Channel (desktop) or none (headless). The Tauri command
  stays a thin wrapper. Remove the "window closed" check for the headless owner.
- Headless screen model: a vt100 parser per headless pty, fed by the pty output
  and resized with the pty. `request_snapshot` for the owner `"headless"` answers
  locally (formatted screen + current seq) instead of emitting.
- `ChatState::adopt`: accept the owner `"headless"` with no window.
- Tab registry: `WindowTabs::set_window(label, tabs, chats)` (public setter). The
  headless module keeps its own list and reports it under `"headless"`.
- Handlers: NEW_TAB (shell + optional agent command typed once the shell is
  ready), NEW_CHAT (`chat_start` path with an owner), CLOSE_TAB (`pty_kill`),
  CHAT_CLOSE (`chat_close`). Dispatch calls them directly when headless.
  `default_window()` returns `"headless"`.
- Settings that the frontend held in localStorage come from
  `<config>/headless.json` (shell, agent tools, acpV2), with defaults.

### Phase 2 — boot
- Headless: no window is created (the main window is built in code only when not
  headless), and the app doesn't exit with zero windows.
- Remote host is forced on. At boot, print the pairing ticket + code to stdout.
  Pairing is auto-accepted in headless (the code is the proof: single use,
  5 min, only visible in the container logs).
- Publish settings and profiles to remote clients from Rust.

### Phase 3 — Docker
- Multi-stage Dockerfile: the frontend build + `cargo build --release` on Debian.
  The runtime has webkit2gtk libs, xvfb, git, node and the agent CLIs (npm).
- Volumes: `/config` (app config dir: remote.json, node key, profiles),
  `/work` (sandboxes, one dir per task), agent credential dirs.
- `docker-compose.yml` + a short README section.

### Phase 4 — MCP for external agents
- An MCP over streamable HTTP (token auth) or a stdio↔iroh bridge. Tools:
  `create_sandbox`, `delegate_task`, `get_task_result`, `list_agents`,
  file read/write in the sandbox, `destroy_sandbox`.

### Later
- Per-container sandboxes (see Scope).
- `flowcode-core` crate without Tauri.

## Risks
- Agent credentials live in the container: anyone who reaches the MCP can use
  them.
- Provider ToS for subscriptions on servers.
- Permission approvals headless: YOLO in the sandbox, or approvals routed to the
  connected client's permission cards.
