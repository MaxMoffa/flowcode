# Move a project between computers

Status: research + proposed design, 2026-12-20. Not started. Depends on
docker-multiuser-plan.md P1 (user root guard, spawn_as) for Docker targets.

## Today

Nothing moves a folder or a large file:
- Control frames ≤ 1 MiB (`remote-proto/src/frame.rs:13`); `FsRequest::Read/Write` are
  text-only, ≤ 1 MiB (`remote/explorer.rs:11`, `fsbrowse.rs:10`); no recursive copy.
- `ChatUpload` stream: whole body in memory, ≤ 32 MiB, lands in chat staging
  (`remote/preview.rs:35`, client `remote_client/tunnel.rs:122`).
- `Files` HTTP servers: ≤ 64 MiB whole / 16 MiB Range chunks, read-only.
- The only true streaming primitive is the `Port` byte pipe (extra QUIC bi-streams,
  `preview.rs:55-80`, max 64 per connection, header ≤ 512 B, `PreviewTarget` enum in
  `remote-proto/src/lib.rs:49`).
- No git clone/bundle/push in `GitRequest`.

## What "a project" is

- Folder: working tree + `.git` (stashes, hooks, config) + untracked/ignored
  (`node_modules`, `target`, `dist`…, often huge), `.env`, symlinks.
- History lives **outside** the folder, keyed by absolute cwd:
  - Claude: `~/.claude/projects/<encode_cwd(cwd)>/<id>.jsonl` (+ `<id>/`,
    `file-history/<id>`); `encode_cwd` (`agents/claude_history.rs:61`) is lossy; each line
    carries `cwd`. Per-project trust in `~/.claude.json projects[<path>]`.
  - Codex: `~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl` (`session_meta.cwd`) +
    `session_index.jsonl`; `config.toml projects.<path>`.
  - OpenCode/Cline (sqlite rows), Gemini, Vibe: own stores — hardest, not in v1.
  - Flowcode chat log is in-memory + previews; resume goes through the agent transcript.
- Tabs are per host (not moved; re-open after the move). Favorites/recents are client
  prefs (one entry to rewrite).

## Design

**Transport: streamed tar+zstd over new QUIC streams, relayed by the desktop.**
Two hosts don't trust each other; the desktop already holds both authenticated
connections, so it pipes A's pack stream into B's unpack stream (`tokio::io::copy`,
constant memory). Local PC as source/target = same code in-process. Direct
host→host (ticket minted by B) is a later optimisation.

Protocol (`remote-proto`):
- `ClientMsg::Move { request_id, op }`, capability `projectMove`.
- `MoveOp::Estimate { path, exclude }` → `{ files, bytes, hasGit, dirty, symlinkIssues, nameIssues }`
- `Prepare { destName, bytes }` → `{ token, destPath }` (Docker: always
  `/home/<user>/progetti/<name>`; checks free space and name conflicts)
- `Finish { token, manifestHash }` → `Verified | Mismatch`; `Cancel { token }`
- `ServerMsg::MoveProgress { token, bytes, files }`
- Streams: `PreviewTarget::ProjectPack(token)` / `ProjectUnpack(token)`; body tar.zst,
  trailer = blake3 of the manifest (path, size, hash).
- History: `ExportHistory { path }` / `ImportHistory { newPath, archive }` (bounded),
  rewriting `cwd` per JSON line (never blind string replace); never overwrite an
  existing session id. Claude + Codex only in v1.

Rules:
- Exclude regenerable dirs by default (git-ignored via `git ls-files -oi
  --exclude-standard`, name list otherwise), checkbox "Includi file ignorati"; never
  exclude `.git`; show size estimate first.
- Extract into `<dest>.flowcode-incoming/`, then atomic rename. Existing name → offer
  `name (2)` (merge = later, with manifest diff/resume).
- Extractor whitelist: file, dir, relative in-tree symlink. Reject `..`, absolute,
  drive prefixes, device nodes; mask setuid/setgid; Windows targets: reserved names,
  `:`/trailing dots, case collisions (checked in Estimate), `\\?\` long paths.
- Docker target: extract as the session's uid (or chown to it) inside the user root
  guard.
- **Copy by default.** "Sposta" deletes the source only after `Verified`, an explicit
  confirmation, and no file changed during the transfer (mtime check); warn if a chat
  or terminal is open in that folder.

Code:
- Host: `src-tauri/src/remote/project_move.rs` (wired in `dispatch.rs` and the
  `preview.rs` stream match), history in `src-tauri/src/agents/history_move.rs`.
- Client: `src-tauri/src/remote_client/project_move.rs` (orchestrates both
  connections); commands `remote_project_estimate`, `remote_project_move`,
  `remote_project_cancel`.
- UI: `src/remoteHosts/ProjectMoveDialog.tsx` — target host → estimate + exclusions →
  Copia / Sposta → progress + cancel → result. Entry points: explorer folder menu
  "Sposta su…", project card menu in the folder-first new tab, local recents/favorites.
- Web UI (browser only) has a single host connection: no move in v1.

## Phases

1. Local PC ↔ Docker, copy only: estimate, pack/unpack streams, staging, checksum,
   progress, cancel.
2. Move semantics (verified delete) + Claude/Codex history with cwd rewrite +
   favorites/recents update.
3. Remote ↔ remote through the desktop relay (mostly phase 1 code) + manifest diff for
   resume/merge.
4. Optional: direct host→host, git-bundle optimisation, other agents' histories.
