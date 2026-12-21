# Docker web UI: complete Settings + shared agents (plan, 2026-12-21)

## Problem
- Web Settings only shows Aspetto, Terminale, Scorciatoie, Account, Utenti. Everything else is hidden because it calls local `invoke` commands that the web router does not reach.
- The host already defines `set`, `profile`, `updatecheck`, `updateinstall` and `providerauth` messages, but on headless the first four are dropped silently (nothing listens to the `remote://set-setting` / `remote://profile` events). The web UI never sends `providerauth`.
- Agents: claude + codex are baked into the image by root (`npm -g` into `/usr/local`). The app (uid 568) cannot update them, and there is no way to install opencode / cline / gemini / vibe.

## Decisions (proposed)
1. **One shared agent install, managed by the admin.**
   - Prefix `/home/.flowcode-agents` on the `/home` volume (so it survives image updates). Owned by the app uid, mode 0755: every user can run it, nobody else can write.
   - npm agents: `npm install -g --prefix /home/.flowcode-agents <pkg>`. Vibe: `uv tool` with `UV_TOOL_DIR` / `UV_TOOL_BIN_DIR` inside the prefix.
   - `confine::child_env` and the PTY/chat spawns put `/home/.flowcode-agents/bin` first on PATH. The copies baked into the image stay as a fallback.
   - Install, update and uninstall run as the app uid, never as the user.
2. **Per-user configuration stays in the user's home**: sign-in (`~/.claude`, `~/.codex`…), default agent, models. Sign-in uses the existing `providerauth` message, which already runs as the user.
3. **Settings split**
   - *Per user* (every account): Aspetto, Terminale, Avvio, Esplora, Browser, Scorciatoie, Agenti (default agent, notifications, auto-resume), Profili/Accessi (sign-in per agent), Account.
   - *Admin only*: Utenti, **Agenti installati** (install/update/uninstall, auto-update), Server (machine name, version, image update notice, MCP/tools policy).
   - *Stays hidden on web*: Dettatura (no mic path to the host Whisper from the browser yet), Accesso remoto (replaced by pairing from the account menu), Funzionalità/plugins (later), Sperimentale.

## Phases
**P1 — local-only sections.** Show Avvio, Esplora, Browser on web (localStorage only). `is_directory` → `fs` stat over the link. Frontend only.

**P2 — shared agent install (Rust + Docker).**
- `agent_updates.rs`: headless mode with prefix install, `--prefix` on npm commands, detection that looks in the prefix first.
- Protocol: cap `agentAdmin`; client `agentversions`, `agentinstall {id, version?}`, `agentuninstall {id}`; host `agentversions` + progress lines. Admin-only in `scope.rs` (same arm as `Set`).
- PATH in `confine.rs` + entrypoint creates the prefix (chown app uid, 0755).
- Dockerfile: `AGENTS` build arg stays as a seed. On first start the entrypoint copies nothing; the admin installs from the UI.

**P3 — web Settings › Agenti.**
- Admin: "Installati sul server" card, reusing `AgentUpdatesSection` with a remote transport: version, latest, notes, Installa/Aggiorna/Rimuovi, auto-update toggle.
- Everyone: default agent picker (stored per user on the host: `users.json` field `defaultAgent` already exists), agent list read-only for non-admins, "Accedi" per agent via `ProviderAuthDialog` with the `providerauth` transport.
- Launcher: agents not installed are not offered; if the default agent is missing, show a hint that links to Settings.

**P4 — per-user `set` / `profile` on headless.**
- Headless listener for `set` (per-user settings file under the user's config dir; mirrored back in `settings`).
- `profile` ops (create/update/logout) run as the user.
- Lift the `Set`/`Profile` admin-only gate for per-user keys; keep host-wide keys admin-only.

**P5 — Server page (admin).** Machine name, version, "new image available" (no in-place update in Docker: show the `docker pull` hint), MCP tools policy.

## Risks
- `npm -g --prefix` on a volume shared by many uids: mode 0755 + app-uid owner. Check umask in the entrypoint.
- An agent updated while users have it running: on Linux the running process keeps the old inode, so it is safe. Warn in the UI anyway.
- Claude Code's native installer (`claude install`) writes to `~/.local`, which is per user. Keep npm for the shared copy and turn off its auto-updater for users (`DISABLE_AUTOUPDATER=1` in the env).
