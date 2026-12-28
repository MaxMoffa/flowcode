# Surviving a dead UI, and avoiding it

2026-12-27: Windows ran out of commit (59.90 of 59.91 GiB), WebView2's browser process aborted and every
window went blank. The backend, the agents and the terminals were fine, yet the only way out was a restart
that killed them. Two changes:

1. **Revival**: a dead page (or a dead browser process) gets a new page that takes the running chats and
   terminals back. Nothing the user runs is stopped.
2. **Relief**: near the limit Flowcode gives memory back before WebView2 is refused an allocation.

## 1. Revival

A chat and a pty belong to a window *label* (`Chat::owner`, `PtySession::owner`). A window rebuilt with the
same label still owns them; only the page has to find them again.

### Backend

**pty/mod.rs**
- `Sink.recent`: the last output chunks as `(seq, data)`, capped at `MAX_RECENT_BYTES` = 256 KiB (oldest out;
  always keep at least one). Filled wherever output gets its `seq`, not for `discard` (headless) sinks.
- `PtyState::hold_owned_by(label)`: `sink.channel = None` for every session of the window, `owner` kept,
  `detached_at` left `None`. Output is held in `buffered`, as in a move.
- `PtyState::owned_by(label) -> Vec<String>`: ids.
- `pty_attach` gets `after_seq: Option<u64>`. `None`: unchanged. `Some(n)`: first the `recent` chunks with
  `seq > n`, then what is in `buffered` minus the outputs already sent (compare `seq`); order kept, nothing twice.

**chat**
- `ChatState::live_of(label) -> Vec<LiveChat>`: chats with that owner, no `link` (not a delegated child),
  not closed and not exited. `LiveChat { chat_id, agent, cwd, profile, session_id, shell, prompted }`, camelCase.
- command `chat_rejoin(window, chat_id) -> ChatStarted`: refuses (`unknown chat`) unless the owner is the
  calling window's label. Same fields `renew` returns, from the chat's current state; `loaded` = `prompted`;
  `modes.currentModeId` replaced by `current_mode` when known. Must not wake a hibernated chat.

**windows.rs**
- `build_app_window(app, label)`: the builder now inside `window_open`, shared. For `"main"` it is
  `WebviewWindowBuilder::from_config` of the first configured window, as in `setup` (lib.rs).
  Hidden until placed; `set_resizable(true)` on Windows.
- `WindowInits` entry for a revival: `{ kind: "restore", window: <saved part>, revive: true, tabs: [TabInfo...] }`
  (`tabs`: what the window last reported in `WindowTabs`, taken before it is forgotten).
- `window_take_init`: for `revive: true` adds, computed at that moment, `live: { terminals: [ptyId...], chats: [LiveChat...] }`.
- `window_release_live(window, pty_ids, chat_ids)`: ends the sessions the new page has no place for. Only ids
  the calling window owns.

**webview_health.rs**
- `prepare_revival(app, label)`, the common part: snapshot (`take_for_reload`), `hold_owned_by`, everything
  `release_window` does **except** killing ptys and chats, browser children closed, popup hidden, init set.
  With no saved part: `{ "activeIndex": 0, "tabs": [] }`.
- `reload_window` = `prepare_revival` + `webview.reload()`.
- `browser_died` -> `revive_all`, at most one at a time:
  1. deaths counted under their own key with `should_reload`; too many -> `ask_restart(None)` as today.
  2. crash recorded as today.
  3. memory: while the commit is critical (`mem_watch::has_room()` false), free some (`mem_relief::emergency`)
     and poll every second. At once, a toast: the UI stopped, agents and terminals go on, it reopens as soon
     as there is memory. After 2 minutes -> `ask_restart(None)`.
  4. app windows *still open now* (the user may have closed some): bounds, maximized; `prepare_revival`;
     label added to `REVIVING`.
  5. popups and windows destroyed, wait (10 s at most) until the labels are gone from `app.windows()`.
  6. each window built again (3 attempts, 2 s apart), placed, shown. A failure -> `ask_restart(None)`.
  7. `REVIVING` cleared.
- While a label is in `REVIVING`: `Destroyed` (lib.rs) skips `release_window`, `forget_window` of the session
  store and `WindowInits::forget`, and does the rest; `ExitRequested { code: None }` is prevented and does not
  call `set_exiting`; the "is the owner window still there" checks of `pty::spawn` and `ChatState::adopt`
  count it as open (`webview_health::window_open_or_reviving`).
- The box texts stay: they are now the last resort.

### Frontend

- `SavedTab` terminal: `ptyId?`, `seq?` (`seq` = last output contained in `content`; both only meaningful to a
  revival, ignored by a normal restore). Chat: nothing new, `sessionId` is the key.
- A terminal never used is not saved: it comes back through the `tabs` list.
- `src/session/revive.ts`, pure and tested: `matchLive(saved, live, reported)` ->
  `{ tabs: per saved tab the ptyId / LiveChat it takes, extra terminals and chats to open, release: { ptyIds, chatIds } }`:
  - terminal: by `ptyId`, if live.
  - chat: by `sessionId`; then, for saved chats without one, a not yet taken live chat with the same agent, cwd and profile.
  - live terminals left over: a new tab if the window had reported them (label, cwd, colour), else released
    (hidden probes).
  - live chats left over: a new tab if `prompted`, else released.
- `applySavedWindow(saved, revival?)`: a matched terminal goes through `pendingAttachRef` with
  `{ ptyId, snapshot: content ?? "", afterSeq: content !== undefined ? seq ?? 0 : 0 }`; a matched chat gets `rejoinChatId`
  on its tab (in memory only, never saved). Folder checks don't drop a matched tab.
- `Terminal`: `afterSeq` passed to `attachPty(id, handlers, afterSeq?)`.
- `useChat`: `rejoinChatId` is used once, by the first start: `chat_rejoin` instead of `chat_start`, no start
  slot, no preview; everything after is the owner's path (the hook closes the chat, registers control...), but
  settled with `settleAttached`, since a turn may be running. If it fails with `unknown chat`: a normal start
  with `resumeId`. A later restart is a normal start.

## 2. Relief

`mem_relief.rs`, driven by `mem_watch`'s 2 s poll. Level from the commit share, with hysteresis: `High` from 90%, `Critical`
from 95%, back to `Normal` under 85%. Applied when the level rises and every 30 s while not `Normal`, on a
thread of its own (never the poll's), one at a time. Logged in memory.log with the commit before.

- Hidden browser pages (`fcb-*` in `browser_view::HIDDEN`), unless an agent controls them or they play audio:
  `MemoryUsageTargetLevel` = Low and `TrySuspend`. WebView2 resumes a page by itself when it is shown; the
  target level goes back to Normal on show and when the level returns to `Normal`.
- App windows' own pages while minimized, and hidden menu popups: `MemoryUsageTargetLevel` = Low only.
- Idle chats hibernate sooner: after 5 minutes at `High`, 1 at `Critical` (never later than the setting; not at
  all when the setting is "never"). All other hibernation rules stay.
- Off Windows: nothing.
