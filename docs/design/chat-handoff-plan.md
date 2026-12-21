# Chat handoff to another agent — implementation plan (2026-12-21)

Approved design: `docs/design/chat-handoff-variants.html` (open it: desktop steps 1-4, shortcuts A/B, phone steps 1-4).
Goal: move a chat to another agent (same type = other account, or other type) from the UI, and show the whole conversation as ONE timeline.

## What already exists (reuse, don't rewrite)
- `src/app/useAgentLaunch.ts`
  - `switchChatAccount(tabId, toRef, info)` — same agent, other account: tab profile changes, chat restarts on the SAME session (native resume). Divider = `RotationMarker` without `prevSession`.
  - `handoffChatAgent(tabId, entry, info)` — other agent: a new chat tab REPLACES the tab (`openChatTab(... replaceTabId, firstPrompt)`), first prompt = path of the old agent's transcript (`historySessionPath`). Marker has `prevSession`.
- `src/chat/useAccountRotation.ts` — automatic rotation at a usage limit + `pick(entry)` manual switch (calls the two above).
- `src/tabs/types.ts` `RotationMarker` (persisted on the tab, mirrored to phone as `ChatInfo.rotations` / `ChatRotation`).
- `src/chat/RotationDivider.tsx` (desktop), `mobile/src/ChatRotationDivider.tsx` (phone): text divider, `afterUser` anchors it; absent = top of chat.
- `src/chat/ResumeSummaryCard.tsx` + `resumeSummary.ts`: pattern for "a user message that is really context" → card instead of bubble (desktop ChatItems.tsx:476, phone has its own).
- Profiles: `entriesOf(profiles, baseProfileId(chat.profileId))`, `rotationCandidates`, `useAvailableClis`, `CLI_INFO`.
- `applyEvents(initialChat(), events)` (src/chat/chatModel.ts) turns raw log events into items (desktop). Phone has its own model code.

## New shared contract — `shared/handoff.ts` (DONE, tested)
`briefRequest(toName)`, `handoffPrompt({fromName, atLimit, transcript, brief, resume})`, `parseHandoffPrompt(text)`, `isBriefRequest`, `withoutBriefTurns(items)`, `briefReply(items)`, `briefPeek`, type `HandoffMode = "summary" | "transcript"`.
`src/agents/handoffPrompt.ts` (old) is replaced by it: callers move to `shared/handoff.ts` `handoffPrompt`.

## Backend contract (agent A)
- Tauri command `chat_handoff_snapshot(chat_id) -> Option<String>`: writes ALL events of the chat's log (same raw JSON form `chat_events` returns) to `<app data>/chat-handoffs/<session_id>.json`, returns the session id (None: no session yet). Keep newest 300 files.
- Tauri command `chat_handoff_history(session_id) -> Option<Vec<Value>>`: reads it back. Plain session ids only (same check as `preview_path`).
- Remote client msg `{ t: "chathandoff", chatId, cli, profile: string|null, mode: "summary"|"transcript"|"native" }` → desktop window event `remote://chat-handoff` with payload `{ tabId, chatId, cli, profile, mode }`.
- Remote client msg `{ t: "chathandoffhistory", sessionId }` → server msg `{ t: "chathandoffhistory", sessionId, events: object[] | null }`.
- Remote cap `"chatHandoff"` (added to `RemoteCap` in shared/remote-types.ts and to the desktop's advertised caps).

## Desktop (agent B)
1. Timeline: prior segments + divider + brief card (variant A).
2. Entry points: session menu row "Passa a un altro agente…" (Ctrl+Shift+H) → handoff panel in the same popover; model menu last row; limit card chips.
3. Summary mode: hidden brief turn on the old agent, then handoff; fallback to transcript.
4. Listen to `remote://chat-handoff`.

## Phone (agent C)
1. Session menu row + bottom sheet → `chathandoff` op (cap `chatHandoff`).
2. Prior segments via `chathandoffhistory`, divider variant A, brief card, hidden brief turns.

## Out of scope v1
Model picker for the target (agent starts on its default; change it in the composer after), History grouping into one entry, PC→PC remote chat view, handoff while a turn runs (the panel asks to stop first), delegates/subagents.
