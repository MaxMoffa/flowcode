# Flowcode remote protocol (v1)

How the Flowcode phone app talks to Flowcode desktop. The types live in the
`flowcode-remote-proto` crate (`src-tauri/remote-proto`); the desktop side is
`src-tauri/src/remote.rs`. This file is the contract: if they disagree, fix
the code or this file, not just one.

## Transport

- **iroh** (Rust, QUIC). The desktop runs an iroh `Endpoint` with the default
  n0 relays and address lookup, so a phone reaches it from any network with no
  VPN and no open port: it hole-punches a direct path and falls back to a
  relay. Everything is end-to-end encrypted and mutually authenticated by the
  peers' keys; relays only forward ciphertext. The user can replace the public
  relays with their own (see Self-hosted relay).
- ALPN: `flowcode/remote/1` (`proto::ALPN`). A breaking protocol change gets a
  new ALPN, so an old phone fails the handshake instead of misreading frames.
- The desktop's identity is a persisted secret key (`remote-node.key` in the
  app config dir), so its **node id** (the public key) is stable across
  restarts (on Windows the file is sealed with DPAPI, tied to the user's
  login). Only one Flowcode instance may run the endpoint for a config dir
  (a lock file next to the key); a second one reports an error in its remote
  status instead of fighting over the node id. The phone also has a persistent iroh secret key; its node id is
  what the desktop binds a paired device to. **Keep the phone's key stable**:
  a new key is a new device and must pair again.
- One connection = one **bidirectional QUIC stream**, opened by the phone
  (`open_bi`) right after connecting. The desktop never opens streams.
- Liveness: the phone drives it. At the QUIC level the phone sends iroh's
  default keep-alives (5 s) and has a 90 s idle timeout; the desktop's keep-alive
  is 25 s (so a backgrounded phone's radio can idle) and its idle timeout 120 s.
  The effective idle timeout is the smaller of the two peers', i.e. 90 s. On top
  of that the phone `ping`s every 5 s while visible (20 s while hidden) and
  treats 15 s without a frame while visible (60 s while hidden) as a dead link.
  Returning from the background, network-online, and NetworkInformation change
  events signal iroh to refresh its paths and immediately replace the current
  dial, handshake, live session, or backoff. Recovery resets the failure count;
  repeated visible events do not cancel a fresh launch dial. A stable foreground
  session also gets one immediate redial when lost; failed dials and flapping
  links still back off. The endpoint and the stored address hints stay cached;
  repeated failed dials still rebuild the endpoint. Authentication is unchanged.
  Chat replay continues from the last received sequence number.
- After authenticating both the token and node identity, the desktop immediately
  closes any previous connection for that paired device. Replacement is transient,
  never a fatal revocation, and does not wait for the old connection's idle timeout.
  Other paired devices stay connected. Cleanup uses connection ids, so an old
  session cannot unregister its replacement.

## Framing

Each message is a **frame**: `u32` big-endian length, then that many bytes of
UTF-8 JSON. The maximum frame is **1 MiB** (`proto::MAX_FRAME`); a larger
length is a protocol error and the reader gives up on the stream.
A length with its **top bit set** marks a deflated frame: the body is raw
deflate of the JSON (the 1 MiB limit applies to the inflated size, which the
reader enforces). It is only ever sent to a peer that asked for it with
`hello {caps: ["compress"]}`, after seeing `compress` in the other side's
`caps` (so old peers never meet one); frames under `proto::COMPRESS_MIN`
(1 KiB) or that deflate by less than 10% go out plain. `read_frame` accepts
both forms, `write_frame_with(.., true)` produces them.
`proto::read_frame` / `write_frame` do this over any tokio
`AsyncRead` / `AsyncWrite` (iroh's `RecvStream` / `SendStream` qualify).

The server answers a malformed (not-JSON / unknown `t`) frame with a
non-fatal `error` and keeps reading.

## Messages

JSON objects tagged by `"t"` (lowercase), fields camelCase. Unknown fields
must be ignored by both sides; optional fields (`?`) may be absent.

### Handshake

The first client frame must be `pair` or `auth` within 10 s of the stream
opening (and the QUIC handshake itself must finish in 10 s), otherwise the
connection is dropped silently (no fatal `error`, so the phone just retries
and keeps its pairing). At most 4 connections from nodes that are not paired
devices may be in their handshake at once (this includes a new phone waiting
for the desktop user's confirmation); further ones are closed. Paired devices
are not limited by that.

| Direction | Message | Meaning |
|---|---|---|
| C to S | `pair {code, deviceName}` | New device: redeems the one-time code from the QR. |
| C to S | `auth {token}` | Known device. The token must match **and** the connection's node id must be the one that paired. |
| S to C | `paired {token, deviceName}` | Reply to `pair`. Store the token; it is never shown again. Followed by `ready`. |
| S to C | `ready {deviceName, hostName, appVersion?, proto?, caps?}` | Handshake done. `appVersion` is the desktop's app version, `proto` its protocol revision (`proto::PROTOCOL_VERSION`, 2 today; absent = 1) and `caps` the optional features it supports (`proto::CAPABILITIES`: `rename`, `closeTab`, `profiles`, `profileLogin`, `profileAgents`, `newTabProfile`, `background`, `gemini`, `chat`, `agentViews`, `linkPreview`, `compress`, `terminalChat`, `chatRename`, `chatCloseTab`, `tabDeco`, `chatModel`, `desktopUpdate`, `preview`, `chatPreview`, `agentInsight`, `chatPromptAck`, `chatImageRequestId`, `browserTabs`, `chatConnectors`, `profileAccounts`, `projectMove`, `hostRelay`; `chatPromptAck` and `chatImageRequestId` negotiate correlated prompt receipts and image requests without changing protocol revision 2; `preview` is the in-app browser (preview streams, below); `desktopUpdate` is updating the desktop from the phone (`updatecheck`, `updateinstall`, `update`); `profileLogin` is signing a non-default profile in, `profileAgents` signing out and the default profile's agents, `chat` the desktop's chat tabs (the `chat*` messages, `chats`, `chatevents`), `agentViews` the view plugins (`views`, `viewfile`), `compress` deflated frames after `hello`; `hostRelay` is the desktop's self-hosted relay, `hostrelay` / `relayack`). A desktop that sends none of them is an old one (0.9 / 0.10): the phone assumes proto 1 and what those releases had (`LEGACY_CAPS`: `profiles`, `profileLogin`, `background`), hides the matching UI and shows a dismissable banner; below its minimum proto (`MIN_DESKTOP_PROTO`) it shows a blocking "update Flowcode" screen. A new feature adds a capability here, in `RemoteCap` and in the phone's `CAP_LABELS`. Followed by `usage` and `actions` with the current values, by `settings` once the desktop has published them, and by an unsolicited `tabs` with the current list (so the phone need not wait for the reply to its `list`; a phone should still send `list` after `ready`, which an older desktop answers and a newer one answers again with the same list). |
| S to C | `error {message, ptyId?, fatal}` | `fatal: true` means the server is closing the connection (bad code, bad token, too many attempts, device revoked). `message` is localized text for the user. |

After a valid `pair` the desktop asks its user to confirm the new phone and
only then creates the device and sends `paired` (up to 60 s; the phone should
wait up to 75 s for `pair`, 15 s for `auth`). Two more fatal errors can come
back: "Pairing declined on the computer" and "Not confirmed on the computer:
try again". The code is spent either way, so the phone must scan a new one;
presenting a spent code again is refused as invalid but does not count
towards the rate limit below.

#### Hosts with accounts (`users` cap)

A headless host with accounts (Docker, see docker/README.md) adds, without changing the protocol revision:

- `login {user, password, deviceName}` as the first client frame, instead of `pair`: a right password makes a device
  of that account at once and is answered like `pair` (`paired`, then `ready`). Wrong ones are fatal errors whose
  `message` is `invalid`, `disabled` or `rate:<seconds>` (the limiter is shared with the web login). Never logged.
- A connection without a valid device token, or whose account is turned off, gets the fatal error
  `login_required` (a device of an older host is the first administrator's after its first setup).
- `ready.caps` lists `users`, and `ready.user {name, display, defaultAgent, home, role}` names the account (a desktop
  client reads the handshake's `ready` itself, so the host sends a second identical `ready` right after).
- Pairing codes belong to an account: the one printed on stdin to the first administrator, one asked in the web UI
  (`POST /auth/pair-desktop`) to that user.
- Everything the connection lists or opens (terminals, chats, folders, previews, uploads, notifications) is its
  account's; anything else answers "Not found" / "Path outside your folder". Host-wide settings (`set`, `profile`,
  updates) are for administrators; `historydelete` and `browserop` are refused.

The desktop shows the request with the device name (control characters
removed, at most 64 characters) and a **fingerprint**: 6 characters derived
from the phone's node id by `proto::node_fingerprint` (first 6 base32
characters of the SHA-256 of the node id). The phone shows the same
fingerprint while it waits, so the user can tell which request is theirs.
If the request is not answered (timeout, phone gone) the desktop withdraws it.

Pairing codes are one-time, valid 5 minutes, one active at a time (closing
the QR dialog on the desktop cancels it); 5 wrong codes in a minute block
all pairing for a minute. Likewise, 5 failed `auth`s from one node id in a
minute make the desktop refuse that node's `auth` for a minute ("too many
attempts", fatal). Only a SHA-256 hash of the
token is stored on the desktop. Re-pairing from the same node id replaces the
earlier device entry.

### After `ready`

Client messages:

| Message | Meaning |
|---|---|
| `list` | Send `tabs` now. |
| `open {ptyId, cols?, rows?}` | Start streaming a terminal: `snapshot`, then `output`. With `cols`/`rows` the pty is resized to the phone's grid while open (see below). Opening again restarts the stream. |
| `resize {ptyId, cols, rows}` | New phone grid for a tab that is open. Ignored if the tab is not open. |
| `close {ptyId}` | Stop streaming; the pty gets its desktop size back. |
| `input {ptyId, data}` | Keystrokes, UTF-8, at most **64 KiB** (`proto::MAX_INPUT_BYTES`), written to the pty in order. |
| `action {id, ptyId?}` | Run a published action (see `actions`) in the tab owning `ptyId`, or in the main window. Unknown ids get an `error`. |
| `rename {ptyId, label}` | Rename the desktop tab owning `ptyId`, like a desktop rename: the label is trimmed (max 128 characters) and a blank one is ignored. An unknown pty gets an `error`. No reply: the next `tabs` shows the new label. |
| `closetab {ptyId}` | Close the desktop tab owning `ptyId`, like closing it on the desktop. The window's last tab stays open (closing it would close the window). An unknown pty gets an `error`. No reply: the next `tabs` no longer lists it. |
| `terminalchat {ptyId}` | Reopen the agent running in the tab owning `ptyId` as a chat tab on the same session (the reverse of `chatterminal`). The desktop starts the chat with a strict `session/load` and closes the terminal only once the session has loaded; if the agent is busy, can't resume or fails to start, the terminal stays. An unknown pty gets an `error`. No reply: the new chat shows in the next `chats`, the terminal leaves the next `tabs`. Needs the `terminalChat` capability. |
| `typedagent {ptyId, line}` | An Enter typed in a remote terminal on a line that is a bare agent CLI name (`claude`, `codex`, ...), sent by a client whose default agent view is chat, instead of the `input` carrying that Enter. The host opens the agent as a chat in the tab's folder (replacing the terminal) when the prompt allows it (not busy, no nested or WSL shell) and cancels the typed line; otherwise it sends the held-back Enter to the pty so the agent runs in the terminal. A `line` over 64 bytes gets an `error`; an unknown pty just gets the Enter. No reply. Needs the `typedAgent` capability. |
| `chatopen {chatId, afterSeq}` | Follow a chat tab: answered with a `chatevents` replay of every event after `afterSeq` (`0` for all; a negative one is read as `0`), then live `chatevents` batches until `chatclose` or the end of the connection. A reconnecting client asks again from its last `seq`. Needs the `chat` capability, like every `chat*` message. |
| `chatclose {chatId}` | Stop following a chat. |
| `chatopen {chatId, afterSeq, paged?}` (with `chatPaging`) | As above; with `paged: true` and `afterSeq` 0 only the newest page of the log (starting at a user turn) is replayed, and the replay carries `hasMore` / `firstSeq`. With `afterSeq` > 0 it is the plain delta. Without `paged` (or on a desktop without `chatPaging`) the whole log is replayed. |
| `chatolder {chatId, beforeSeq}` (with `chatPaging`) | The page of a followed chat's log before `beforeSeq` (the `firstSeq` last received), answered with `chatolder`. |
| `chatprompt {chatId, text, requestId?, attachments?}` | Send a message to the chat's agent, as typed in the desktop chat. `attachments` (cap `chatAttach`, at most 16) are `{id, name, mime, note?}` of files already uploaded; the agent reads `note` right before its file (a picture the user drew on is sent as the original, then the copy with a note; desktops before 0.56 ignore it). A prompt sent while the agent is not idle is refused with a non-fatal `error` whose message starts with `agent_busy:` (`agent_exited:` once the agent has exited); nothing is logged for it. Without `requestId`, the legacy `error` names no chat. With the `chatPromptAck` capability, send `requestId` as `<Unix milliseconds>-<unique suffix>` (at most 128 bytes) and handle `chatpromptack` instead. The server scopes receipts to the paired device and chat, shares concurrent duplicates, and returns the same result when the same ID and text are retried after reconnect. IDs expire after 15 minutes; clocks may be up to 5 minutes ahead. Expired IDs are rejected rather than executed again. Live receipts are capped at 4096 and are never evicted to admit a new request. A refusal starts a new ID only when the client explicitly retries the queued text; `agent_busy` waits for the current turn. On a legacy peer, a client preserves an uncertain delivery for explicit retry rather than sending it twice automatically. |
| `chatcancel {chatId}` | Cancel the running turn. |
| `chatpermission {chatId, requestId, optionId}` | Answer the agent's permission request; `optionId: null` cancels it. |
| `chatmode {chatId, modeId}` | Switch the agent's ACP mode (one of the chat's `modes`). |
| `chatterminal {chatId}` | Hand the chat's session over to a desktop terminal tab (as Ctrl+` does on the desktop). |
| `resume {cwd, sessionId, cli, wslDistro?, profile?, view?, inChat?}` | Resume a saved session of the history, as a `chat` or `terminal` (`view`; absent = the desktop's choice). A session already open in a tab only brings that tab forward. With `inChat` (a chat id, for a chat view) the session shows in that chat's tab, whatever its agent, folder or profile: the one it showed goes on in the background. Without it, or when that chat is gone, the desktop uses a chat tab already on that folder, agent and profile, else a new one. No reply: the chat shows in the next `chats`. |
| `newchat {cli, cwd?, profile?, inChat?}` | Open a new desktop chat tab for `cli`, in `cwd` (else the start folder), under `profile` like `newtab`. With `inChat` (a chat id) the conversation starts in that chat's tab instead: the one it showed stays in the History, and keeps running there if it was working (a headless host opens a tab next to it in that case). The tab keeps its `tabId`; its chat comes back under a new `chatId`. An unknown `inChat`, or an older desktop, opens a new tab. |
| `chatrename {chatId, label}` | Rename a desktop chat tab, like `rename` (trimmed, max 128 characters, blank ignored). No reply: the next `chats` shows the new label. Needs the `chatRename` capability. |
| `tabop {target, op}` | A tab-strip action on the terminal (`{ptyId}`) or chat (`{chatId}`) tab `target`; needs `tabOps`. `op.kind`: `duplicate`, `notify {on}`, `move {index, group?, wholeGroup?}` (at most 1000; `group` also puts the tab in that group, `""` in none; `wholeGroup` moves the tab's whole group; older desktops ignore both and just move the tab), `groupCollapse {collapsed}`, and with `tabDeco`: `color {color}` (a tab colour name, null clears), `groupNew` (a new group holding just the tab), `groupMove {groupId}` (into an existing group of the tab's window), `ungroup`, `groupUpdate {name?, color?}` (the tab's group; name at most 80 chars, ids and colours 64), `groupDissolve` (the tabs stay). Invalid colours, unknown groups and tabs without a group are ignored. No reply: the next `tabs` / `chats` shows the result. |
| `chatclosetab {chatId}` | Close a desktop chat tab, like `closetab` (never the last tab of its window). No reply: the next `chats` no longer lists it. Needs the `chatCloseTab` capability. |
| `chatthought {chatId, value}` | Switch the chat's agent to another of the thinking levels it offers (`thought` of the chat in `chats`: `{currentId, available: [{id, name, description?}]}`, from the agent's `thought_level` config option; the levels depend on the model). A level the agent doesn't offer, or an agent that refuses, gets a non-fatal `error`. No reply: followers get an `ext` chat event `_flowcode/thought`, and the next `chats` shows it. Needs the `chatThought` capability. |
| `chatclear {chatId}` | Start a fresh conversation in the chat's tab, like `/clear` on the desktop. No reply: the tab keeps its `tabId` and, when the agent can close and replace its session in place, the chat keeps its `chatId` and the next `chats` shows a new `sessionId` (the log starts over with an `ext` event `_flowcode/cleared`); otherwise the chat comes back in the next `chats` under a **new** `chatId` (the old one disappears), so a client follows the tab. Needs the `chatClear` capability; an older desktop would answer `error` for the unknown message, so send `/clear` as text only there. |
| `chatconnectors {chatId}` (cap `chatConnectors`) | The MCP connectors that apply to the chat (its agent, folder and profile); answered with a server `chatconnectors`. |
| `chatconnectorset {chatId, id, on}` (cap `chatConnectors`) | Switch one connector (`id` from `chatconnectors`) on or off in the agent's own config; always answered with a fresh server `chatconnectors`, also when the change failed. It takes effect when the agent restarts (`chatreopen`). |
| `historyrename {cli, sessionId, title}` (cap `chatInTab`) | Rename a saved chat of the history; the `titles` of the next `history` reply carry the new name. Refused for accounts. |
| `chathandoff {chatId, cli, profile, mode}` (cap `chatHandoff`) | Move the chat to another agent or account: `cli` + `profile` (account ref, null = main) pick the target, `mode` is `"summary"` (the old agent writes a brief first), `"transcript"` (the new agent reads the old transcript) or `"native"` (same agent, other account: the chat restarts on the same session). No reply; like `chatclear` the chat comes back in the same tab, under a new `chatId` for `summary`/`transcript`. Its `rotations` then carry `prevSession {cli, sessionId}`. |
| `chathandoffhistory {sessionId}` (cap `chatHandoff`) | The saved events of a chat a handoff left behind (`prevSession.sessionId` of a rotation). Reply `chathandoffhistory {sessionId, events}`: raw events as `chatevents` carries them, `null` when none are saved. Refused on hosts with accounts. |
| `chatreopen {chatId}` (cap `chatConnectors`) | Restart the chat's agent on the same session so it re-reads its connectors. Like `chatclear` it has no reply and re-ids the chat: it comes back in the same tab under a new `chatId`, so the phone shows the same wait as for `/clear`. |
| `chatask {chatId, requestId, action, content?}` | Answer a question the agent asked (the `ask` chat event, ACP `elicitation/create` in form mode): `action` is `accept` (with `content`, the answers keyed by question), `decline` or `cancel`. Only the first answer to a `requestId` counts; a later one gets a non-fatal `error`. No cap: the desktop can't tell whether the phone knows `ask` events, so an older phone never shows the question - answer it on the desktop. |
| `chatmodel {chatId, modelId}` | Switch the chat's agent to another of the models it offers (`models` of the chat in `chats`: `{currentModelId, availableModels: [{modelId, name, description?, group?}]}`, normalized by the desktop from ACP's `models` or its `model` config option). Allowed mid-turn: it applies from the next prompt. A model the agent doesn't offer, or an agent that refuses, gets a non-fatal `error`. No reply: followers get an `ext` chat event `_flowcode/model` with the new models, and the next `chats` shows them. Needs the `chatModel` capability. |
| `ls {ptyId, path?}` | List a folder. |
| `read {ptyId, path}` | Read a text file. |
| `chatimage {chatId?, id?, path?, url?, requestId?}` | Fetch one image by content ID, chat-relative/local path, or web URL (exactly one). Needs `chatImage`; web URLs also require `chatWebImages` and the desktop setting. Local file access rejects non-local network shares and links to them. With `chatImageRequestId`, send a unique `requestId`, echoed as the reply key. Without it, legacy replies use the ID/path/URL: clients must serialize conflicting keys across chats and isolate cache keys by chat and host. |
| `linkpreview {url}` | The preview of a web link in a chat, answered with `linkpreview`. Needs the `linkPreview` capability (not in `RemoteCap`: an older desktop just has no previews). |
| `agentinsight {ptyId?, chatId?}` | The agent panel data of a terminal tab (`ptyId`) or a chat (`chatId`): exactly one of the two, else an `error`. Answered with `agentinsight`. Needs the `agentInsight` capability (not in `RemoteCap`: an older desktop just has no panel data). |
| `updatecheck` | Ask the desktop to check GitHub for a newer release. Answered by `update` (state `checking`, then `upToDate` / `available` / `error`). `error` if no desktop window is open. |
| `agentversions {requestId, force?}` | Headless host with a shared agent install (cap `agentAdmin`, sent in `ready.caps` only there): the host's agent CLIs and versions, answered with `agentversions`. Every signed-in account may ask. |
| `agentinstall {requestId, id, version?}` / `agentuninstall {requestId, id}` | Cap `agentAdmin`, administrators only: install / update (latest unless `version`) or remove an agent in the host's shared prefix (`/home/.flowcode-agents`, `FLOWCODE_AGENTS_DIR`). Answered with `agentop` lines, a final `agentop`, then a fresh `agentversions` (same `requestId`). |
| `updateinstall` | Install the release the desktop last found. Only honoured if the user enabled "allow updating from the phone" in the desktop's remote access settings (default off), else `error`. The phone never chooses what is downloaded: the desktop runs its normal signature and SHA256 checks. The connection drops while the desktop restarts; the phone reconnects and reads `ready.appVersion` to confirm. |
| `set {key, value}` | Change one mirrored desktop setting (see `settings`). `key` must be non-empty and at most 64 bytes and `value` at most 4 KiB as JSON, else `error`; an unknown key or a value of the wrong type is ignored by the desktop (it is not applied; an unknown palette id falls back to the default palette). |
| `browserop {op}` | Change the desktop's shared browser tabs. Needs `browserTabs`. `op` is tagged by `op`: `openUrl {url, nonce}` (http/https only, at most 4096 chars, `nonce` at most 64 bytes), `openFile {root, path, nonce}` (`root` is `{chatId}` or `{ptyId}`, resolved to that chat's or terminal tab's working folder; `path` is relative: absolute paths, drive letters and `..` segments are refused, `\` is read as `/`), `close {id}`, `back {id}`, `forward {id}` (page ids at most 64 bytes) and `navigate {id, url}` (url as `openUrl`). A refused op gets an `error`. The desktop passes the checked op to its leader window as the `remote://browser-op` event, which applies it; a page the phone opens never raises the desktop's browser panel or changes its active page. `nonce` comes back in the snapshot's `opened` so the phone can select the tab it got. |
| `profile {op, ...}` | Manage the account profiles (see `profiles`). `op` is `create` (`name`, `color` as `#rrggbb`, optional `copySettings`, default true), `update` (`id`, `name`, `color`), `delete` (`id`, optional `deleteFiles`, default false) `login` (`id`, `cli`: `claude`, `codex`, `vibe` or `gemini`) or `logout` (`id`, `cli`). For `login` and `logout` an `id` of `""` is the default profile; `update`/`delete` need a real id. Strings are at most 64 bytes (`color`/`cli` 16); a malformed request gets an `error`. Only the desktop's remote leader window acts on it (the same window as `action`); `create`/`update`/`delete` apply the desktop's own rules (non-empty unique name, valid color) and a rejected one is simply not applied, the next `profiles` shows the truth. `login` opens the CLI's sign-in in a **new terminal tab on the desktop** (after checking the CLI is installed; otherwise the desktop offers to install it): the phone can then open that tab from its `tabs` list. `logout` signs the CLI out of the profile right away (no confirm on the desktop; the phone asks first). There is no reply; watch `profiles`. With cap `profileAccounts`, `id` of `login`/`logout` may also be an account ref (`<base>@<cli>.aN`, `@<cli>.aN` for the default profile) and three ops are added: `accountAdd` (`id`, `cli`; the desktop adds another account of that agent and starts its sign-in, so the phone's provider-auth dialog opens for the new ref), `accountRemove` (`ref`, `cli`; an extra account's folder is erased, a main one is only hidden from the list) and `entriesSet` (`id`, `entries: [{cli, account, rotate}]`: the profile's accounts in their new order and rotation flags; at most 64). `id`/`ref` are at most 128 bytes. |
| `newtab {cwd?, cli?, profile?}` | Open a new terminal tab on the desktop, in `cwd` (else the shell's start folder), starting the agent `cli` (`claude`, `codex`, `vibe` or `gemini`) in it if given, under the account profile `profile` (`""` = the default one, an unknown id falls back to it; absent = automatic, the folder's project default). With cap `profileAccounts` `profile` may be an account ref (`<base>@<cli>.aN` of a profile, `@<cli>.aN` of the default one) that names the account to run; an unknown ref falls back to the default profile like an unknown id. The same goes for `newchat` and `resume`. A `cwd` that is not an existing folder on the computer, or an unknown `cli`, gets an `error`. There is no reply; the new tab shows in the next `tabs`. |
| `hello {caps}` | Optional, sent once right after `ready` to a desktop that listed the matching capability. `compress`: this phone reads deflated frames, so the desktop may send them. `hostRelay`: this client stores the desktop's self-hosted relay, so the desktop sends `hostrelay` (now and on every change). Never sent to an older desktop, which would answer `error` for an unknown message. |
| `relayack {fingerprint}` | Cap `hostRelay`: the relay of the last `hostrelay` is stored. `fingerprint` is that of `next`, or else `current`: `RelaySpec::fingerprint`, the first 8 bytes (16 lowercase hex characters) of the SHA-256 of the spec's JSON. Nothing is sent when both are absent; any other value is ignored. |
| `ping` | Answered with `pong`. Send one now and then to detect a dead link. |

Server messages:

| Message | Meaning |
|---|---|
| `tabs {tabs}` | The desktop's terminal tabs. Sent right after `ready`, on `list`, and pushed (at most every 2 s, or sooner when a window reports its tabs) whenever they change. |
| `snapshot {ptyId, data, cols, rows}` | The desktop terminal's current screen as escape sequences (scrollback, alternate screen, modes), at the given grid. Write it into a terminal of that size. Its JSON-encoded size is kept under 512 KiB by dropping the oldest lines (a non-fatal `error` says so). A snapshot can also arrive **later in a stream**: if the phone fell behind and output was dropped, the desktop sends a fresh `snapshot` instead of the lost bytes; clear the terminal and write it as for the first one. |
| `output {ptyId, data}` | Live output after the snapshot, as UTF-8 text. |
| `ext {ptyId, method, params}` | What the agent in the terminal does through Flowcode's MCP tools, only while its stream is open: `_flowcode/open {target, cwd, distro}`, `_flowcode/call {message, reason, agent}`, `_flowcode/delegate {taskId, childChatId, agent, title, status, steps, ...}` (right after the first `snapshot`, one per task already delegated, then on every change), `_flowcode/delegate_request` and `_flowcode/delegate_request_resolved`. Best effort: dropped when the phone's queue is nearly full, never causes a resync. No capability: an older desktop never sends it, and a phone that does not know the tag skips the frame. |
| `exit {ptyId}` | The program in that pty ended (or the pty vanished). The stream is over. |
| `usage {items}` | Usage readings the desktop shows (Claude Code / Codex limits...). Pushed on `ready` and on change. |
| `actions {actions}` | Quick actions the phone may run. Pushed on `ready` and on change. |
| `agentversions {requestId, agents, checkedAtMs, offline, error?}` | Reply to `agentversions`, and after every finished `agentinstall` / `agentuninstall`. `agents` are the desktop's `AgentVersion` entries (`{id, installed, latest, source, canUpdate, command, notesUrl, news, wsl, wslDistro, shared, canInstall}`); `source: "shared"` is the shared prefix, any other source is a copy baked into the image (the shared one shadows it on PATH). |
| `agentop {requestId, id, done, ok?, error?, line?}` | Progress of `agentinstall` / `agentuninstall`: `done: false` with one output `line`, then `done: true` with `ok` (and `error` when it failed). |
| `update {update}` | The desktop's update state, one JSON object: `{state: "idle"\|"checking"\|"upToDate"\|"available"\|"installing"\|"error", version?, currentVersion?, notes?, size?, stage?: "download"\|"verify"\|"install", downloaded?, total?, error?, allowed}`. `allowed` is the desktop-side consent for `updateinstall`. Sent after `settings` once published, on every change, and again when the consent changes. |
| `settings {settings}` | The desktop settings the phone mirrors, as one JSON object (keys below). Pushed after `ready` once published, and on every change, including ones made on the desktop. |
| `browsertabs {tabs}` | The desktop's browser tabs, one JSON object (`BrowserTabsSnapshot` in shared/remote-types.ts: `{pages, activeId, servers, opened}`; a page is a `url`, `file` (absolute desktop `path`) or `pdf` (`src`: http(s) URL or absolute path)). Needs `browserTabs`. Pushed after `settings` once the leader window has published it, and on every change; held back while the phone is in the background and resent when it returns. |
| `profiles {profiles, defaultLoggedIn?}` | The account profiles besides the default one, as an array of `{id, name, color, loggedIn: {claude, codex, vibe, gemini}}` (booleans, read off the CLIs' files). `defaultLoggedIn` is the default profile's `{claude, codex, vibe, gemini}` in the same form (plus `accounts`, and with cap `profileAccounts` `entries`); absent from older desktops (and until the desktop knows it). Pushed after `ready` once published, and on every change, including ones made on the desktop and sign-ins finishing. |
| `ls {ptyId, path, entries}` | Reply to `ls`. |
| `file {ptyId, path, text, truncated}` | Reply to `read`. |
| `chats {chats}` | Every desktop chat tab, as `ChatInfo` (see Types); sent on connect and whenever one changes (status, label, mode, models...). |
| `chatpromptack {chatId, requestId, message?}` | Receipt for a prompt carrying `requestId`. No `message` means accepted; otherwise it is a correlated refusal. A transport enqueue alone is not a delivery receipt. Only sent when the request included an ID, preserving older clients. |
| `chatimage {key, offset, total, data, mime?, missing?}` | Image chunks in base64. `key` echoes `requestId` when provided, else ID/path/URL. `missing: true` with `total: 0` means unavailable; an empty image is `total: 0` without `missing`. New requests must not reuse keys whose legacy response timed out until that transport is replaced. |
| `chatevents {chatId, events, replay, partial?, hasMore?, firstSeq?}` | Events of a followed chat (see Chat events). `replay: true` is the answer to `chatopen`, even when empty; then live batches. `partial: true` marks a replay chunk followed by more: a client may hold them and fold the replay in one batch. `hasMore` / `firstSeq` come on the replay of a `paged` open: older events exist, and `firstSeq` is the next `beforeSeq`. |
| `chatolder {chatId, events, partial?, hasMore, firstSeq}` | Answer to a client `chatolder`: that page's events in `seq` order, over several messages while `partial`; `hasMore` / `firstSeq` as above. |
| `chatconnectors {chatId, connectors}` | Reply to `chatconnectors` and `chatconnectorset` (cap `chatConnectors`): the chat's `ChatConnector[]` (see Types). The desktop sends the fresh list after every `chatconnectorset`, also when the switch failed, so the phone replaces its optimistic state with it. |
| `linkpreview {url, preview}` | Reply to `linkpreview`. `preview` is `{url, finalUrl, title?, description?, siteName?, image?, favicon?}` (the pictures are `data:` URIs, dropped if the frame would pass ~900 KiB), or `null` when the page has nothing to show or the desktop's `linkPreviews` setting is `never`. |
| `agentinsight {key, cli?, context?, usage?, tools?}` | Reply to `agentinsight`. `key` is the requested `ptyId` / `chatId`, verbatim; `cli` the agent (absent: no such tab or chat, and then nothing else is set). Every other field is left out when it can't be read (agents in WSL, other than claude / codex, or without a session). `context` is `{used, window, model?}`; `usage` is `{input, output, cacheRead, cacheWrite, turns: number[], cost: number or null, model: string or null}`; `tools` is `{mcp: [{name, scope, transport, target}], skills: [{name, scope, estTokens}], memoryChars, memoryFiles: string[]}` (`mcp` and `skills` cut to 200 entries if it would pass ~256 KiB). |
| `hostrelay {current?, next?}` | The desktop's self-hosted relay (cap `hostRelay`): `current` is in use (absent: the public relays), `next` is the one it moves to once every paired device has sent `relayack` for it. Each is a `RelaySpec` `{url, token?, udp}` (see Self-hosted relay). Sent after a `hello` with `hostRelay` and on every change, also while the client is in the background; only over iroh, never to the web UI, and not while the desktop cannot read its saved choice. The client replaces what it had stored and can use both. It holds access tokens: never log it, never hand it to a page. |
| `pong` | Reply to `ping`. |
| `error {message, ptyId?, fatal}` | A failed request (non-fatal) or the end of the connection (fatal). A message the desktop could not send because it exceeds one frame is dropped and reported with a non-fatal `error` (with its `ptyId` when it had one). |

### Settings

`settings` is one flat-ish object; `set` changes one entry, addressed by the
same key (nested ones with a dot, e.g. `notify.done`). Values are validated by
the desktop and then applied as if changed in its own settings.

| Key | Type | Notes |
|---|---|---|
| `theme` | `"auto"` \| `"light"` \| `"dark"` | Settable. |
| `resolvedTheme` | `"light"` \| `"dark"` | Read-only: what `theme` resolves to. |
| `palette` | string | Palette id, one of `palettes[].id`. Settable. |
| `terminalPalette` | string \| null | Terminal-only palette; `null` follows `palette`. Settable. |
| `contrast`, `glassOpacity` | number, 0-1 | Settable. |
| `language` | `"system"` \| a `languages[].id` | Stored preference. Settable. |
| `resolvedLanguage` | string | Read-only: the language in use. |
| `languages` | `[{id, name}]` | Read-only; `"system"` is implicit. |
| `colors`, `terminalColors` | `{bg, ...}` | Read-only: the resolved app / terminal palette as CSS-variable values. |
| `palettes` | `[{id, name, bg, accent, accent2}]` | Read-only, in the current theme. |
| `terminalFontSize` | number | Settable; clamped by the desktop. |
| `bannerEnabled`, `confirmLinkOpen`, `restoreSession`, `newTabPage` | boolean | Settable. |
| `linkPreviews` | `"always"` \| `"onClick"` \| `"never"` | Read-only: when the desktop fetches link previews for chats. |
| `notify.done`, `notify.input`, `notify.exited`, `notify.limitReset` | boolean | Settable; `notify` is published as an object of the four. |
| `autoResume.enabled` | boolean | Settable; published as `autoResume {enabled, message}`. |
| `autoResume.message` | string, at most 500 chars | Settable. |
| `accountRotation` | boolean | Settable (cap `profileAccounts`); a chat moves to the next account of its profile's rotation list when it hits a usage limit. |

### Types

```
Tab        {ptyId, tabId, window, label, cwd, cols, rows,
            cli?: "claude"|"codex"|"vibe"|"gemini", status?: "busy"|"idle"|"waiting",
            context?: {used, window, model?}, order?}
UsageItem  {pluginId, label, profile?, profileName?, profileColor?, metrics: [UsageMetric]}
UsageMetric{kind, label?, percent?, resets?, command?, period?, cost?, tokens?, sessions?}
Action     {id, label, icon?, cli?: "claude"|"codex"|"vibe"|"gemini"}
LsEntry    {name, dir, size?}
ChatInfo   {chatId, tabId, window, label, agent, cwd, profile?, sessionId?,
            status?: "starting"|"idle"|"busy"|"waiting"|"exited",
            modes?: {currentModeId, availableModes}, models?: {currentModelId, availableModels: [{modelId, name, description?, group?}]},
            thought?: {currentId, available: [{id, name, description?}]}, order?,
            rotations?: [{at, reason: "limit"|"manual", from, to, afterUser?, resetAt?, failed?}],
            projectCwd?, background?: [{chatId, sessionId, label, agent, cwd, profile?, status}]}
ProfileEntry {cli, account: "main"|"aN", ref: string|null, rotate, loggedIn, ident: AccountIdent|null}
```

- `Tab.order` / `ChatInfo.order` is the tab's position in its window's strip,
  terminals and chats counted together, so a client can show them in the
  desktop's own order; absent from desktops up to 0.31 (show terminals, then chats).

- `ChatInfo.models` is what the agent offers, normalized by the desktop (from
  ACP's `models` or its `model` config option); absent when it offers no
  choice, or from an older desktop. `chatmodel` picks one of them.
- `ChatInfo.rotations` lists the chat's account switches, oldest first (at most
  20): `from` / `to` are display names already resolved by the desktop, `afterUser`
  is the first 120 chars of the last user message when it happened (the divider
  sits after that turn; absent = top of the chat). Absent when there are none or
  from an older desktop; it needs no cap.
- `ChatInfo.background` (cap `chatInTab`) lists the conversations of the tab that go on
  while another one is shown; `projectCwd` is the folder whose history the tab lists,
  which may differ from the `cwd` of the chat on screen.
- `ProfileEntry` (cap `profileAccounts`) is one account in a profile's ordered
  list, in `ProfileInfo.entries` and, for the default profile, in
  `defaultLoggedIn.entries`. `ref` is what to pass as `profile` to launch it
  (null = the default profile's main account; a profile id for a main account;
  `<base>@<cli>.aN` for an extra one). The order is the rotation order.
- With cap `profileAccounts` a `UsageItem` is one per signed-in account: an
  extra account's item has the account ref as `profile` and its `profileName`
  reads "profile name · account".
- `ChatInfo.thought` is the agent's thinking levels (its `thought_level` config
  option); absent when it offers none (it may change with the model).
  `chatthought` picks one of them.

- `context` is how full the agent's context window is, in tokens (`used` of
  `window`); only for claude/codex tabs whose transcript can be read, and
  refreshed by the desktop at most every 10 s.
- `UsageItem` is one per (plugin, account profile). `profile` is the profile id
  and is absent for the default profile; `profileName` / `profileColor` (a CSS
  colour) name it for grouping and are likewise absent for the default profile.
- `UsageMetric.kind` is one of `session`, `week`, `other`, `unavailable`,
  `loggedOut`, `reauth`, `spend`, `model`, `noApiKey`, `billing`, `unpriced`;
  ignore kinds you do not know. `percent` is 0-1, `resets` is the CLI's own
  wording. `label` is already worded in the desktop's language. Which of the
  other fields are set depends on `kind` (e.g. `spend` has `period`, `cost`,
  `tokens`, `sessions`).
- `action.id` ids come from the desktop's pinned quick actions (plugin ids).
  The desktop may still ask its user to confirm a command it has not run
  before; the phone cannot bypass that.

### Chat events

`chatevents` carries the desktop's own chat events (`ChatEvent` in
src/chat/chatTypes.ts), each with a `seq` that only grows: `update` (an ACP
`session/update`), `user`, `permission`, `permissionResolved`, `turnEnd`,
`error`, `exit` and `ext` (an extension notification `{method, params}`).
The desktop's log merges runs of text chunks into one event carrying the last
chunk's `seq`, so a replay is authoritative up to its last `seq`. Kinds and
`ext` methods a client does not know must be skipped. The desktop's own ext
events:

- `_flowcode/model`: the chat's models changed (a `chatmodel`, or the agent
  pushed new config options). `params` is the normalized
  `{currentModelId, availableModels}` (as `ChatInfo.models`), or
  `{currentModelId: null, availableModels: []}` when the agent no longer
  offers a choice.
- `_flowcode/thought`: the chat's thinking levels changed (a `chatthought`, a
  model switch, or the agent pushed new config options). `params` is the
  normalized `{currentId, available}` (as `ChatInfo.thought`), or
  `{currentId: null, available: []}` when the agent no longer offers any.
- `_session/retrying`: the agent retries a failed request (`params`:
  `{category, detail}`); stale once the turn ended.

### Phone-sized terminals

`open` / `resize` with `cols` / `rows` resize the pty to the phone's grid
while the phone has the tab open, so full-screen programs lay out for the
phone. The desktop's own terminal is pinned to that grid and shows a banner.
If several phones size the same tab, the most recent one wins; when a phone
sends `close` or disconnects, the previous phone's size is restored, or the
desktop terminal refits and resizes the pty back. The `snapshot` carries the
grid actually in effect, which the phone should adopt.

### Files

`ls` and `read` are confined to the tab's working directory (`Tab.cwd`):

- `path` is relative to that folder (`""` / absent = the folder itself) or an
  absolute path inside it; `..` is refused outright and symlinks are resolved,
  so a link pointing out of the folder is refused too.
- Replies echo `path` relative to the folder, `/`-separated.
- `ls`: dirs first, then names case-insensitive; hidden files are included;
  at most 5000 entries.
- `read`: text only. A file with a NUL byte in its first 8 KiB is refused
  (`error`). Content is cut at 1 MiB and then further if its JSON-escaped form
  would not fit one frame; `truncated` says so. Invalid UTF-8 is replaced.

### Preview streams

With cap `preview`, the phone's in-app browser opens extra bidirectional QUIC
streams on the authenticated connection (the first one is the control stream
above; every later one is a preview stream, at most 64 at once). The first line
of a stream names its target, UTF-8, ending in `\n`, at most 512 bytes
(`proto::preview_header` / `parse_preview_header`); what follows is plain
HTTP/1.1 in both directions. A stream with a bad line is reset.

- `port N`: a raw TCP tunnel to port `N` of the desktop's loopback (`127.0.0.1`,
  then `::1`; 3 s connect timeout). The desktop does not parse the bytes, so
  WebSocket upgrades work too.
  When the server breaks a connection off, the stream is reset, not finished,
  so a cut answer never looks complete. The client end (phone or PC) listens on
  `127.0.0.1` and `::1`, on port `N` itself when nothing there answers on it,
  else on the port it had last time, else on any free one. On a PC the listener
  survives a dropped link: a connection made meanwhile waits up to 10 s for the
  next one.
- `portprobe N`: asks whether `port N` would connect, without opening a tunnel.
  The desktop tries the port as `port N` does and answers exactly one status
  byte, then ends the stream: `PROBE_OK` (1, it connected) or `PROBE_REFUSED`
  (0, blocked or nothing listens) (`proto::PROBE_OK` / `PROBE_REFUSED`,
  `probe_verdict`). A desktop that does not know the target resets the stream
  (unknown header): the phone then falls back to the older probe, opening
  `port N` and reading the reset or the first bytes.
- `files <ptyId>`: the desktop answers itself, from the working directory of
  that terminal tab (unknown tab: 404). Only `GET` and `HEAD` (else 405); the
  query string is ignored; a folder or empty path serves its `index.html`;
  files outside the folder (`..`, symlinks) are 404; over 64 MiB is 413.
  Replies carry `Content-Type`, `X-Content-Type-Options: nosniff` and
  `Cache-Control: no-store`.
  The file servers (`files`, `chatfiles`, `browserpage`) also check the `Host`
  header of every request and answer only one that names the desktop itself
  (host part, port ignored): `localhost`, `*.localhost`, 127.0.0.0/8, `[::1]`
  or `0.0.0.0` (`proto::is_loopback_host`); anything else is refused. This stops a
  page of the desktop's normal browser from reading the files through a
  hostname it rebinds to 127.0.0.1 (DNS rebinding). The phone therefore always
  sends `Host: localhost` upstream.
- `chatfiles <chatId>` (cap `chatPreview`): the same file server, rooted in the
  chat's working folder, including WSL paths, without needing a terminal.
  Unknown or closed chats return 404. The same traversal, symlink and size
  limits apply. The phone uses `/c/<chatId>/...` in its preview scheme and
  never sends this target to desktops without `chatPreview`.
- `browserpage <pageId>` (cap `browserTabs`): the same file server, rooted in the
  folder of a page of the last `browsertabs` snapshot: the parent of a `file`
  page's `path`, or of a `pdf` page's `src` when that is a local path. An
  unknown page, an http(s) pdf or a `url` page returns 404. The same traversal,
  symlink and size limits apply. The phone uses `/b/<pageId>/...` in its preview
  scheme and never sends this target to desktops without `browserTabs`.
- `projectpack <token>` / `projectunpack <token>` (cap `projectMove`): the folder copy
  (see "Copying a project folder"); a body of frames, not HTTP. The token must belong to
  the connection's account.

The mobile Browser is also available from a chat's session menu. A successful
live tool command that opens a local server or an artifact opens the preview
automatically in the visible chat. Replayed, failed and duplicate tool events
never trigger navigation. Files remain scoped to the chat's folder; external
websites retain the ordinary link-opening flow.

## Copying a project folder (`projectMove`)

A client (the desktop app, as the "phone" of another computer) copies a project folder to or from a host. Nothing
is moved in phase 1: the source stays. Control messages carry the steps, the folder itself travels on two preview
streams. The same code serves this PC's own end, so a copy is "the pack stream of one end into the unpack stream of
the other" (`remote_client/project_move.rs`); between two hosts the desktop relays the frames and holds both links.

`{ t: "move", requestId, op }`, answered by `{ t: "move", requestId, result?, error? }`:

| `op` | `result.kind` | Meaning |
| --- | --- | --- |
| `estimate {path, exclude?, targetOs?}` | `estimate {token, files, bytes, hasGit, dirty, symlinkIssues, nameIssues, excludedFiles}` | Walks `path` (the account's folder on a host with accounts) and registers a pack job; `token` opens `projectpack`. `exclude` (default true) leaves out git-ignored files (`git ls-files -oi --exclude-standard --directory`; without git: `node_modules`, `target`, `dist`, `build`, `.next`, `venv`, `.venv`, `__pycache__`); `.git` is never excluded. `targetOs` (`windows`...) makes the walk skip names Windows cannot hold and case clashes (`nameIssues`, up to 50 examples). `symlinkIssues`: absolute or escaping links, never sent. |
| `prepare {destName, bytes, files?, destDir?}` | `prepare {token, destPath, destName}` | Checks `bytes` against the host's limit (`FLOWCODE_MOVE_MAX_BYTES`, default 50 GiB) and the free space, picks a free name (`name`, `name (2)`...) under `~/progetti` (a host with accounts: always the account's; otherwise `destDir`, default the home's `progetti`) and registers an unpack job; `token` opens `projectunpack`. |
| `finish {token, manifestHash}` | `finish {verified, destPath, manifestHash}` | After the unpack stream ended: `verified` when the manifest hash of what was written equals both the sender's `manifestHash` and the trailer of the stream; only then `<dest>.flowcode-incoming/` is renamed to `destPath` (renamed again to the next free name if taken meanwhile). Otherwise the staging folder is deleted. |
| `cancel {token}` | `cancelled` | Drops a job; a staging folder is deleted. Jobs of another account are "not found". |

`{ t: "moveprogress", token, bytes, files }` is sent about twice a second to the connection that opened a job while
its stream runs (raw bytes and files so far). Jobs expire after 6 hours.

Streams (preview streams, so header line <= 512 bytes, cap `projectMove`): `projectpack <token>` (client sends the
header and finishes its side; the host answers the body) and `projectunpack <token>` (client sends header and body;
the host answers one JSON line `{ok, files, bytes, hash, trailer}` or `{error}` once it read the trailer). The body is
a sequence of frames `[kind u8][len u32 BE][payload]`, len <= 1 MiB: `0` data (zstd-compressed tar, <= 64 KiB), `1`
progress (raw bytes, files, two u64 BE; the unpacker ignores it), `2` trailer (the manifest hash, 64 hex digits, last
frame of a good transfer), `3` error (UTF-8, the packer gave up). The manifest hash is blake3 over, for each entry in
tar order, `kind (D/F/L)`, `len(path) u64 LE`, `path`, `size u64 LE`, and a 32 byte digest (blake3 of the content, of
the link target, or zeros for a folder). A relay copies frames untouched and reads the trailer.

Extraction rules (enforced by the receiver whatever the sender sends): entries are files, folders and relative
symlinks only; a path is relative with plain components (no `..`, `.`, empty, absolute or drive prefix; on a Windows
target also no reserved names or illegal characters); a symlink target is relative, with `..` only as a leading run
that stays inside the project; nothing is created below a symlink; hard links, devices, pipes, duplicates are refused;
setuid/setgid/sticky bits are dropped; the total is capped by the host's limit and 5 million entries. Windows targets
use `\\?\` long paths and do not create symlinks (they stay in the manifest). On a host with accounts, estimating,
packing, extracting and the final rename run in a child process started as the account (`flowcode
--project-move-child <mode> <json>`, `headless::confine::wrap_std`), so the files belong to the account and the kernel
enforces what it may touch.

## Desktop as a client

A desktop can also be the client of another desktop ("Connect another PC"):
it pairs exactly like a phone (same ticket, same `pair` / `auth` handshake,
the other PC's user confirms it) and then speaks the same protocol, following
terminals and chats with the same messages. The client side lives in
src-tauri/src/remote_client and reuses the phone's link code through
`#[path]` modules: mobile/src-tauri/src/{link,store,backoff,connlog}.rs. The
desktop answers it like any phone: a paired desktop shows in its devices
list and can be revoked the same way.

## WebSocket transport (headless host, web UI)

The headless host (Docker) also serves the desktop UI to a plain browser on
its HTTP port (default 7777, next to `/mcp`), when `headless.json` has
`"web": true` (the default) and `FLOWCODE_WEB` is not `0`:

- `GET /` and the build's assets: `dist-web/` (`npm run build:web`), served
  from `FLOWCODE_WEB_DIR` (default `/usr/share/flowcode/web`), unknown paths
  without an extension fall back to `index.html`.
- `GET /ws`: a WebSocket carrying this same protocol. No framing of its own:
  each Text frame is exactly one `ClientMsg` / `ServerMsg` JSON object (no
  length prefix, never deflated: a `compress` cap in `hello` is ignored).
  There is no handshake: the connection is admitted at once as a virtual
  device "Browser" (one per socket, never stored, never revoked) and gets
  `ready` and the usual state right away. The client then sends `hello`
  (caps `resized`) and `list`, and `ping`s like the phone.
- `POST /upload?chat=<chatId>&name=<name>&mime=<mime>`: the raw file as the
  body (same `UPLOAD_MAX_BYTES` as a `chatupload` stream); answers the
  `UploadReply` JSON `{"id": ...}` or `{"error": ...}`.
- `/t/port/<port>/<path>`, `/t/chat/<chatId>/<path>`, `/t/page/<pageId>/<path>`:
  the preview targets `port`, `chatfiles` and `browserpage` as same-origin
  HTTP. A request outside these routes whose `Referer` is under a `/t/...`
  prefix goes to that tunnel (dev servers emit root-absolute URLs).

No authentication, by design: whoever reaches the port controls the agents
and a shell in the container. Publish it on loopback or a tailnet address
only. Browser-side guards: the `Host` must be an IP, `localhost`, a
single-label name, a `*.ts.net` name or one listed in `FLOWCODE_WEB_HOSTS`
(DNS rebinding), and `/ws` and `/upload` refuse an `Origin` other than the
page's own (cross-site WebSocket hijacking).

## Pairing ticket (the QR code)

The QR encodes a URL string:

```
flowcode://pair?t=<base64url-no-padding( JSON {"node": "...", "code": "...", "host": "...", "relay"?: {...}} )>
```

- `node`: the desktop's `iroh_tickets::endpoint::EndpointTicket` string
  (`EndpointTicket::new(endpoint.addr()).to_string()`): its node id plus relay
  URL and direct addresses. Parse with `EndpointTicket::from_str` and dial
  `ticket.endpoint_addr()`.
- `code`: the one-time pairing code to send in `pair`.
- `host`: the desktop's name, to show before connecting.
- `relay` (optional): the `RelaySpec` of the self-hosted relay the desktop is
  using, which the phone needs (for its token) before it can dial through it.
  Absent with the public relays, and in tickets of older desktops.

`proto::PairingTicket::{encode, parse}` implement this; `parse` trims
whitespace and rejects anything not starting with `flowcode://pair?t=`.

## Connecting (phone side, sketch)

```rust
let endpoint = Endpoint::builder(presets::N0).secret_key(phone_key).bind().await?;
let conn = endpoint.connect(ticket.endpoint_addr().clone(), proto::ALPN).await?;
let (mut send, mut recv) = conn.open_bi().await?;
write_frame(&mut send, &ClientMsg::Pair { code, device_name }).await?;   // first time
write_frame(&mut send, &ClientMsg::Auth { token }).await?;               // afterwards
let msg: ServerMsg = read_frame(&mut recv).await?;
```

Later connections can dial the stored node id alone (iroh looks the address
up), but keeping the ticket's `node` string is more robust offline.

## Self-hosted relay (`hostRelay`)

The desktop (or headless host) can use an iroh relay of its own instead of the
public ones (`docker/relay`). It is described by a `RelaySpec`
(`proto::RelaySpec`): `{"url": "https://relay.example.org", "token"?: "...",
"udp"?: true}`. `token` is the relay's access token; `udp` (default true) says
it also answers QUIC address discovery on UDP 7842. `url` must be `https`;
plain `http` is accepted only for `localhost`, LAN and Tailscale addresses. As
a link:

```
flowcode://relay?t=<base64url-no-padding( compact JSON of the RelaySpec )>
```

- **Changing relay.** A device can only use a relay whose token it has. A new
  one is first `next`: it goes to every paired device in `hostrelay` over the
  links that work today, and becomes `current` when all have answered
  `relayack` (at once with no devices), or when the user forces it. Going back
  to the public relays is immediate.
- **Who learns it.** Paired devices through `hostrelay`, new ones through the
  ticket's `relay`. They add it to their endpoint next to the public relays.
- **Backup.** Unless turned off, a desktop whose own relay stays unreachable
  for 20 s adds the public relays, and drops them once its own answers again.

## Local network discovery

A paired computer can be found with no server at all, over mDNS with the
service name `flowcode` (not iroh's shared one). The desktop announces its node
id while remote access is on and discovery is enabled (by default on for the
desktop app, off for the headless host), with its **LAN addresses only**:
private, link-local, loopback and IPv6 unique-local; never public or Tailscale
ones. Clients do not advertise and only ask while dialing. An address is just a
hint: the peer still has to prove its key, and the device its token
(`src-tauri/remote-net/src/lan.rs`).

## Fixed UDP port

The desktop stores the UDP ports (IPv4, IPv6) its endpoint bound and asks for
the same ones at the next start, so the direct addresses its devices remember
(and any firewall rule) stay good. If they are taken it binds on free ones and
stores those.

## Security notes

- Off by default on the desktop; a paired device can type into the user's
  terminals, so the settings page says so.
- A stolen token is useless without the phone's node secret key, and a
  connection from another node id presenting a valid token is refused with the
  same message as a wrong token.
- Revoking a device on the desktop drops its connections at once, after a
  fatal `error` ("Device revoked"); a revoked device that connects gets the
  same fatal `error`.
- Latency: the desktop sends one `output` frame per terminal at most every
  8 ms (a quiet terminal's first chunk goes out at once, a burst is folded into
  few larger frames), and writes `viewfile` / `linkpreview` replies only when
  no other frame is waiting, so keystroke echoes never sit behind a download.
  A `snapshot` is capped at 256 KiB of JSON (oldest lines dropped first).
- Queues are bounded. Terminal output for a phone that is not keeping up is
  dropped and replaced by a fresh `snapshot` once it catches up; a phone that
  stops reading altogether, or floods the desktop with frames or input faster
  than they can be handled, is disconnected. Per connection: 64 open terminals,
  1024 queued outgoing frames, 256 queued incoming frames, 64 queued `input`
  messages per terminal.

## Standalone file explorer (`fileExplorer`)

A paired phone can browse without an open terminal. The original `ls` and `read` messages retain their terminal-root sandbox. New clients send `{ t: "fs", requestId, request: { op, ... } }`; every response is `{ t: "fs", requestId, response?, error? }`, including failures. Clients only send these messages when `ready.caps` advertises `fileExplorer`.

Operations are `roots`, `list`/`read`/`delete` (`path`), `create` (`path` of the parent, `name`, `dir`), `rename` (`path`, `name`), `move` (`path`, `destination` folder), and `write` (`path`, `text`, `version`). Paths are absolute local paths; Windows drive roots and local WSL shares are offered by the desktop. Device paths, arbitrary UNC servers, parent traversal and links into remote shares are refused. Roots, home and app configuration ancestors cannot be renamed, moved, deleted or overwritten.

Response kinds: `roots` (`roots: [{ name, path }]`), `list` (`path`, `parent`, `entries`, `truncated`), `file` (`path`, `text`, `truncated`, `version`) and `done` (`path`). Lists stop at 2,000 entries. Text previews are bounded to 1 MiB and reduced further to fit the JSON frame; binary and non-UTF-8 files are refused. Partial previews have no writable version. A write checks the SHA-256 version from the complete read and refuses a file changed on the desktop before committing an atomic replacement. Deletion is permanent and the phone requires an explicit confirmation.
