# Plan 2026-11-29 — desktop composer E3, native connectors, folders, phone "+"

Approved by the user on 2026-11-29. References (open them, they are the spec):
- `docs/design/desktop-chat-e3-segmented.html` — desktop composer + connectors UI (final, "native" model)
- `docs/design/add-folder-prompt-variants.html` — variant 2 (strip under the header) + the "i" popover
- `flow-os/apps/flow-home/ui/ComposerPlus.svelte` (sibling repo `../flow-os`) — the phone "+" drawer to mirror

Done already: `06ec882` system-browser item for html/svg path links.

## Phase 1 — desktop composer E3 (src/chat)
1. Glass box slightly wider than the message column: message column stays 760 px, box = 760 + 2×28 px (bleed 28).
   Corners: `border-radius: 34px; corner-shape: squircle` (WebKit falls back to round). No busy/loading bar on the box.
2. Bottom-left of the box: attach / mode / model in ONE segmented pill. Each segment's menu opens anchored to that segment.
   Mode and model menus = today's ChatModeSelect / ChatModelSelect content unchanged.
3. The attach segment is "+": menu with Allega file (Ctrl O), Incolla immagine (Ctrl V), separator, "Connettori ›" submenu
   (phase 2 fills it; phase 1 ships the menu with file/image only if phase 2 is not merged yet).
4. Status line under the box: running terminals / subagents as small text items. Clicking one opens a card as wide as the box,
   tucked behind the box's top edge (like today's subagent tray), listing terminals or subagents (existing BackgroundTerminalsCard /
   SubagentTray content). Menus/cards opaque (no see-through text).
5. Chat thread padding-bottom follows the composer height so the last message is never under the glass.

## Phase 2 — connectors = the agents' own MCP config (no Flowcode rule system)
Flowcode is only a UI over what each agent already reads; every action equals a terminal command or a file edit.
- Scopes: Claude user (`~/.claude.json` mcpServers) / project (`<proj>/.mcp.json`) / local (`~/.claude.json` projects[path].mcpServers);
  Codex `~/.codex/config.toml` [mcp_servers.*] and `<proj>/.codex/config.toml` (only read by Codex for trusted projects);
  OpenCode `~/.config/opencode/opencode.json` and `<proj>/opencode.json` (`mcp` key); Cline global `cline_mcp_settings.json` only.
- Profiles: a profile's own dirs (CLAUDE_CONFIG_DIR, CODEX_HOME, …, see src-tauri/src/profiles.rs) hold its globals.
- WSL: agents may live in WSL (see chat-wsl-agents memory) — read/write the WSL home's files when the agent runs there.
- Off without deleting: Claude per project `projects[path].disabledMcpServers` in `~/.claude.json` (undocumented; Claude has no global off)
  and `disabledMcpjsonServers` in `<proj>/.claude/settings.local.json` for `.mcp.json` servers; Codex `enabled = false`;
  OpenCode `"enabled": false`; Cline `"disabled": true`.
- Writes: edit files in place keeping formatting (toml_edit for TOML, serde_json preserving key order), write a `.flowcode-bak` copy
  first, never log secrets. Reading already exists in `agent_insight.rs` — reuse/extend.
- UI: "+" → Connettori submenu (groups In tutti i progetti / Di questo progetto · condivisi / Solo per te; switches; Accedi when OAuth
  missing; after a change "Salvato in … · Riapri la chat"); Aggiungi dialog 3 steps (Scegli / Collega / Dove e per chi with
  "Equivale a, da terminale" + Copia); Settings → Connettori tabs Tutti / Per progetto (list → detail grouped by file, profile chips) /
  Per profilo (list → detail per agent file); ⋯ menu (Aggiungi ad altri agenti, Modifica, Apri file, Rimuovi); Rimuovi dialog with
  per-entry checkboxes + repo warning. Flowcode's own MCP stays injected as today, shown locked.
- Project list = folders opened in Flowcode (tabs, recents, favorites, chat history) + `~/.claude.json` projects + Codex trusted projects.

## Phase 3 — folders
1. Recenti records every start in a folder: typed command (today), chat started, agent started in a terminal; each row says what.
2. First time an agent (chat or terminal) starts in a folder that is a project (CLAUDE.md, AGENTS.md, .mcp.json, .claude/, .codex/,
   opencode.json, .clinerules, .git) and is not a favorite and not in the "never" list: strip under that tab's header
   (variant 2): "Tenere <name> fra le tue cartelle?" + file chips + "i" (popover: "A cosa serve?" text in the artifact) + Aggiungi /
   Non ora / ✕ (= non chiedere per questa). Aggiungi → favorites of the New tab page; then "✓ … · Annulla". New tab page unchanged.

## Phase 4 — phone "+" drawer (mobile/)
Mirror Flow OS ComposerPlus in Flowcode colours: AdaptiveSheet drawer "Aggiungi al messaggio": Recenti strip (recent photos and
screenshots, 112 px thumbs, horizontal snap, ghosts while loading, permission card when not allowed, "Tutte le foto"), big buttons
File / Fotocamera, then "In questa chat": the chat's connectors (phase 2 data over the remote link) with switches.
Needs an Android plugin command like Flow OS `recent_images` / `read_image` / `photos_permission` (FlowPlugin.kt) and a new remote cap.
