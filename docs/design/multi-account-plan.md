# Multi-account per agent (2026-12-18)

Goal: one profile can hold several accounts of the same agent (e.g. two Claude
accounts). Pickers list accounts instead of agents, each agent has an active
account, opt-in rotation to the next account when a usage limit is hit, chat
history shared across the accounts of one agent. All six agents.

## Today

- Profile = `{id,name,color}`; one config folder per CLI (`ProfileDirs`),
  exported as env (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `VIBE_HOME`,
  `GEMINI_CLI_HOME`, `OPENCODE_CONFIG_DIR`+`OPENCODE_DB`, `CLINE_DIR`).
  Folder = credentials + settings + history, so 1 account per agent per profile.
- Tabs/chats carry `profileId`, fixed at spawn (`Chat.profile`, pty `profile`).
- Limits tracked per `pluginId\0profileId` (`limitResetWatcher.ts`).

## Model

- **Account** = `(profile, cli, accountId)`. The existing folder is the
  account `"main"` (no migration, no path change). Extra accounts get their own
  folder: `<profiles>/<id|_default>/accounts/<cli>/<accountId>/` (same inner
  layout as today's per-CLI folder).
- `profiles.json` gains, per profile (and `default_entries` for the default one):
  ordered `entries: [{cli, account, rotate}]` (see "Rotation across different
  agents"). Missing list = derived from signed-in CLIs, account `"main"`.
  Account ids: `"main"` or a generated slug (`a2`, `a3`, ...).
- Account id travels next to profile id everywhere a profile travels:
  `TermTab/ChatTab.accountId?`, `chat_start{account}`, `pty_spawn{account}`,
  usage/auth/status commands, remote `newchat/newtab/resume{account}`.
  Missing account = profile's active account for that CLI (back-compat for
  phone/PC clients on older versions).
- **Terminals**: env is per shell, not per CLI. A terminal tab launched from an
  account picker gets that account's folder for that CLI and the profile's
  active account for the others (`env_for(profile, overrides)`).

## Shared history (extra account folders)

Extra account folder keeps its own credentials, everything else points at the
`main` folder: directories via junction (Windows, no admin) / symlink (Unix),
single files via hardlink, falling back to copy on create.

| CLI | own (credentials/identity) | linked to main |
|---|---|---|
| Claude | `.credentials.json`, `.claude.json`* | `projects/`, `file-history/`, `todos/`, `settings.json`, `CLAUDE.md`, `commands/`, `agents/`, `skills/`, `output-styles/` |
| Codex | `auth.json` | `sessions/`, `archived_sessions/`, `session_index.jsonl`, `goals_*.sqlite`, `config.toml`, `AGENTS.md`, `prompts/`, `skills/` |
| Gemini | `.gemini/oauth_creds.json`, `google_accounts.json`, `.env`, `settings.json`* | `.gemini/tmp/`, `GEMINI.md`, `commands/` |
| Vibe | `.env`, `whoami_cache.json` | `logs/`, `config.toml`, `prompts/`, `agents/` |
| Cline | `data/settings/providers.json` | `data/db/`, `data/sessions/`, other `data/settings/*`, `rules/`, `skills/`, ... |
| OpenCode | whole `opencode.db` | config dir only — **history NOT shared** (credentials and sessions live in one sqlite) |

\* Files that mix identity and settings (Claude `.claude.json`: oauthAccount +
mcpServers/projects; Gemini `settings.json`: auth type + settings) are copied
on create, not linked; MCP servers synced from main on each launch (merge
`mcpServers` key only).

Readers (history, spend, context, goal, session_saved, delete) keep scanning
only `main` folders, so linked history is not listed twice. Spend per account
is lost (transcripts are shared) — spend stays per profile.

OpenCode: history per account, all listed; resume uses the account that owns
the session. Rotation for OpenCode = new session (no resume). Acceptable:
OpenCode has no usage-limit cap today.

Risk: macOS Claude keeps OAuth in the keychain; must check that a different
`CLAUDE_CONFIG_DIR` gets a different keychain entry (it does for named profiles
today, so same for account folders). Gemini/Vibe keyring: already off for named
profiles; extra accounts of the default profile run with keyring off too.

## Rotation at limit (opt-in)

Setting `Settings › Agenti › Cambia account al limite` (default off, mirrored to
phone).

- Chat (desktop+phone via desktop): when `limitOf(items)` fires and the setting
  is on, pick the next account of the same CLI in the profile that is not
  blocked (`accountBlockedUntil` per account) and signed in. Then set
  `chat.accountId` (frontend) → existing restart path with
  `resumeSessionId` (strict) → send the auto-resume text. Marker line in chat:
  "Continuato con b@… (a@… al limite fino alle 18:00)". If none free → today's
  auto-resume at reset.
- Terminal tabs: phase 2 — relaunch the CLI in a new pty under the next
  account with `resumeCommand`, same tab slot.
- Limit/reset tracking keyed `pluginId\0profile\0account`; usage polling per
  account; usage popover shows a row per account.

## UI — user choices 2026-12-18 (`multi-account-variants.html`)

1. **New tab: variant A** — one chip per account. Under the agent name, small
   muted account reference (same text as Settings: email / key hint). No limit
   text on chips.
2. **Settings › Profili: variant B concept, NOT grouped by agent** — each
   profile card is one flat ordered list of entries (agent + account), like
   today's agent rows; the same agent may appear several times with different
   accounts. Drag handle = rotation order. Per-entry toggle "in rotazione".
   "+ Aggiungi" adds an agent or another account of an agent already present.
3. **Rotation marker: variant A** — thin divider in the chat timeline
   ("↻ Continuato con …") + composer account pill with switch menu.
4. Phone: same in NewTerminalSheet, Home launcher, Profili page, usage cards.

## Rotation across different agents (user choice)

Rotation walks the profile's ordered list (entries with "in rotazione" on),
starting after the entry at limit, skipping blocked / signed-out entries.

- Next entry same CLI → same chat, restart with the other account, strict resume.
- Next entry different CLI → new chat of that agent **in the same tab slot**
  (old chat kept reachable via the marker link), first prompt sent
  automatically: path of the previous transcript + "read it and continue the
  work from where it stopped" (+ the auto-resume text). Agent reads only what it
  needs. Transcript path from `history_session_path(cli, sessionId, profile)`.

Data model update: per profile `entries: [{cli, account, rotate: bool}]` in
order (replaces `accounts`/`active` maps). "Active account" of a CLI = first
entry of that CLI in the list (used when no account is specified).

## Phases

1. Backend model: store, account folders + links, `env_for` with account,
   `profiles_list` returns accounts per CLI, add/remove/set-active commands,
   provider auth + logout per account. Tests.
2. Desktop plumbing: `accountId` on tabs/chats, persisted, chat_start/pty_spawn,
   usage + limit watcher per account.
3. Desktop UI: New tab, ProfileSelect/menus, Settings › Profili, usage popover,
   chat header switch.
4. Rotation (chat), setting + marker.
5. Remote/phone: protocol fields + caps, phone UI.
6. Rotation for terminal tabs.
