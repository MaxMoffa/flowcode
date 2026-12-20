# Docker host: users, sandboxes, login, folder-first new tab

Status: plan, 2026-12-20. Related: docker-web-ui-plan.md, docker-headless-plan.md,
docker-web-ux-variants.html (round 2 — picks below).

## Decisions (user, 2026-12-19/20)

- **Accounts = PC users.** Each account is a Linux user in the container with its own
  uid and home (`/home/<user>`, projects in `~/progetti`). Agents, terminals and file
  access run as that uid: users cannot see each other's files. Agent credentials
  (`~/.claude`, `~/.codex`, ...) are per user, so each user uses their own subscription.
- **Identity A:** top-left shows the user (avatar + name), which also opens the account
  menu. The machine name only appears in that menu, on the login page and in
  Settings › Server.
- **New tab A1:** folder first, grid of project cards from `~/progetti` plus a search
  field; actions on the chosen folder are **Chat** (user's default agent) or
  **Terminal**. No agent picker. The same view is the empty "no tabs" page.
- **First run:** a flowkit flow (same engine and `flowcodeFlowTheme` as `WelcomeFlow` /
  `InstallerFlow`): intro → machine name → admin account → default agent → review.
- **Login:** split layout (machine panel left, form right).
- **Desktop app must still connect to the container as a remote PC**, always
  authenticated, and lands in the logged-in user's sandbox.

## Current state

- Entrypoint drops root to uid 568 (`flowcode`) via `setpriv`; HOME `/home/flowcode`,
  projects in `/work`. Everything runs as that single uid.
- Web UI (`/ws`) has no auth; each socket is a virtual device `web:<n>`.
- Desktop → container: iroh pairing. Headless prints a ticket + single-use code
  (`headless/boot.rs`); `remote/handshake.rs` admits `PairRequest`, `remote/auth.rs`
  stores a `Device { id, name, token_hash, node_id }`. No notion of user.
- flow-os space: bearer key + `flowcode_session` cookie (`headless/space/auth.rs`).
- Host name = `sysinfo` hostname = container ID (`remote/lifecycle.rs:32`).

## Phases

### P1 — Users and sandboxes (Rust, headless only)

- `headless/users.rs`: store `/data/users.json` — `{ name, display, uid, role:
  admin|user, disabled, password_hash (argon2id), must_change_password, default_agent,
  created_at, last_login_at }`. File 0600, owned by root.
- Privileges: the host process keeps **CAP_SETUID/CAP_SETGID/CAP_CHOWN** (entrypoint:
  `setpriv --inh-caps/--ambient-caps` instead of a plain drop) so it can create users
  and spawn children as their uid. Children never inherit the caps (cleared in
  `pre_exec`). Alternative considered: a tiny root spawn helper over a unix socket —
  more isolation, more moving parts; revisit if needed.
- Create user = `useradd -m -u <next> -s /bin/bash <name>`, `chmod 700 /home/<name>`,
  `mkdir ~/progetti`. Users are re-created from `users.json` at boot (container
  rebuilds lose `/etc/passwd`, the volume keeps the homes).
- Volumes: `/home` becomes the volume (instead of `/home/flowcode` + `/work`).
  Migration: on first run with an existing `/home/flowcode` / `/work`, the first-run
  admin inherits them (moved/linked into `/home/<admin>`; existing chats keep working).
- Spawning as user: one helper `spawn_as(user, cmd)` used by PTY (`pty/mod.rs`), chat
  agents (`chat/`), provider auth (`provider_auth.rs`), git/fs commands, MCP terminal.
  Sets uid/gid/groups, `HOME`, `USER`, `LOGNAME`, cwd inside the home.
- File access from the host process itself (explorer, fsbrowse, upload, preview,
  tunnels): a per-session **root path guard** (`/home/<user>` canonicalised, symlinks
  resolved) on every path, since the host process is not the user's uid.
- Host name: `FLOWCODE_HOST_NAME` > `headless.json "name"` > first-run value >
  hostname unless it looks like a container ID (12/64 hex) > "Flowcode".
- CLI: `flowcode user add|reset|disable|list` (stdin like `pair`) for recovery.

### P2 — Sessions and auth on every door

- Session = `{ user, created, last_seen, ua, ip }` in memory + `/data/sessions.json`
  (hashed tokens). Cookie `flowcode_user` HttpOnly, SameSite=Lax, Secure behind HTTPS.
- HTTP: `POST /auth/login`, `/auth/logout`, `/auth/setup` (only while no user exists),
  `GET /auth/me`. Login rate-limited per IP + per user (reuse `remote/auth.rs` limiter).
- `/ws`, `/upload`, `/t/*`: 401 without a valid session; the socket carries its user.
- Every remote request is **scoped to the connection's user**: tabs, chats, history,
  explorer, prompts, browser tabs, notifications. Host-wide state gains an `owner`
  field; listings filter by owner (admin included — no reading others' homes).
- **Desktop app (iroh):** new admission `Login { user, password, device_name }` in
  `handshake.rs` next to `PairRequest`. On success the host issues a device token as
  today, but `Device` gains `user`. Desktop flow: add host by ticket (as now) → the
  connection answers "login required" → desktop shows the split login inside the app
  → token stored, next connects are silent. Second way, no password typed: Account
  menu in the web UI › "Collega app desktop" shows a ticket+code bound to that user
  (existing pairing, now with an owner). The stdin `pair` code is admin-only.
  Existing paired devices are assigned to the first-run admin.
- Disable/delete user = close their sessions, sockets, devices, chats and terminals.
- flow-os space key: maps to the admin (documented; revisit with flow-os).
- Settings › Users (admin) and Account (everyone) backend commands.

### P3 — First run flow + login page (frontend, web)

- `src/web/auth/`: pre-app entry that calls `/auth/me`; no user exists → flowkit
  first-run flow; logged out → split login; else boot the app.
- First-run flow config next to `welcomeFlowConfig.ts`, reusing `flowcodeFlowTheme`.
  New users at first login: short flow (change temporary password → default agent),
  then the existing `WelcomeFlow`.
- Desktop: same split login component inside the remote-host connect dialog.
- States: connecting / unreachable / session expired (variants artifact).

### P4 — Identity + folder-first new tab (frontend, shared web + desktop remote)

- User pill top-left (replaces host chip + avatar) with the account menu (Account e
  password, Gestisci utenti for admin, Impostazioni, Collega app desktop, Esci).
- `RemoteNewTab` → folder-first A1: project grid from `~/progetti` (last chat, branch,
  changes), search/paste path, "Nuova cartella / Clona da Git" card, Chat / Terminal
  actions, Enter = chat. Same component for the empty page. Empty home state:
  Nuova cartella · Clona da Git · Carica file.
- Chat uses the user's `default_agent` (Settings › Agenti).
- Settings › Users (admin): list, new user (temp password), reset, role, disable,
  delete (with/without home), active sessions.
- On the desktop app connected to a Docker host the same pill/new tab apply (the
  remote UI is shared — see remote-ui-unification).

## Open points

- Clone from Git needs credentials per user (`~/.git-credentials` / ssh keys in the
  home) — P4 offers HTTPS URL only; SSH keys later.
- Disk quota per user: not planned (shown in Users list only).
- TOTP: later.
- The caps-based spawn (P1) must be verified on TrueNAS (`truenas-app.yml`) where the
  container may run with a restricted capability set.
