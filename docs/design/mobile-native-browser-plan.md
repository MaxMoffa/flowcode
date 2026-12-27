# Phone browser: native WebView (phases 1 + 2)

Android only. Dev servers of the desktop (`port` pages) and external sites load in a second, native
`android.webkit.WebView` placed over the drawer's body, instead of an iframe. Files (`/f`, `/c`, `/b`) stay in the
sandboxed iframe: only the app's own webview serves the `flowcode-remote` scheme. Outside Android (dev mock,
desktop build) nothing changes: iframe and placeholder as before. No desktop or protocol change.

## Contract: Tauri commands (Rust `mobile/src-tauri/src/native_browser.rs`)

Every command takes `owner: string`, an id made by each mounted `Browser`. A command whose owner is not the current
one is ignored (resolves with its "nothing" value); `nb_open` makes its owner current.

| command | args | result |
|---|---|---|
| `nb_available` | none | `boolean`, true on Android only |
| `nb_open` | `owner, url, clear, bounds, visible` | creates the view if needed, takes ownership, applies bounds/visibility, loads `url`. `clear`: forget the history once that page commits |
| `nb_bounds` | `owner, bounds` | |
| `nb_visible` | `owner, visible` | |
| `nb_freeze` | `owner` | `string \| null`: `data:image/jpeg;base64,...` of what the view shows (the view stays visible) |
| `nb_go` | `owner, action: "back" \| "forward" \| "reload" \| "stop"` | |
| `nb_close` | `owner` | destroys the view and popups |

`bounds = { x, y, w, h }`: fractions (0..1) of the main webview's width/height, so no density or zoom maths.

Event `nb://event`, payload always `{ owner, type, ... }`:

- `page` `{ url, title, loading, canBack, canForward, popup }`: sent at every change. `popup`: a window opened by the page is on top; back closes it when it has no history, so `canBack` is then true.
- `error` `{ url, code, description }`: main-frame load failure (network, SSL), not HTTP statuses.
- `download` `{ name, ok }`: `ok: false` = not supported (blob:, data:) or refused.
- `ime` `{ open }`: the keyboard opened or closed while the native view has focus.
- `port` `{ port, local }`: a port was tunnelled on demand (`local` = the phone's port).
- `gone`: the page's renderer died and the view was destroyed.

## Kotlin `NativeBrowserPlugin.kt`

- One `FrameLayout` container added over the main webview's parent; it holds the main page view and, on top, popup views.
- Bounds: fractions times the main webview's size. The bottom edge never goes below the top of the keyboard.
- **No** JavaScript interface, message listener or Tauri bridge on these views.
- `domStorageEnabled`, JavaScript, wide viewport, pinch zoom without buttons; file access off; mixed content never; third-party cookies left off; user agent untouched.
- `shouldOverrideUrlLoading`: http/https stay; `mailto:`/`tel:` go to Android on a user gesture; every other scheme (intent, file, content, flowcode...) is dropped.
- `shouldInterceptRequest` (background thread): schemes other than http, https, data, blob get an empty 403. For a loopback host:
  - Main-frame request, or top page is loopback and the `Origin` header is absent or loopback: allowed. If the port is not known to be tunnelled, ask Rust and wait for it (max 6 s), then let the request proceed.
  - Top page external and not a main-frame request, or an external `Origin`: empty 403. An outside site must not reach the PC's servers.
  - A main-frame request coming from an external top page (an OAuth callback) may use a port that is already tunnelled, but never opens a new one.
- Popups: `setSupportMultipleWindows(true)`; `onCreateWindow` only on a user gesture, shown stacked over the page with a real `window.opener`; `onCloseWindow` removes it. Same clients and rules. Max 3.
- `onShowFileChooser` through the activity's `activityResultRegistry`. Always answers the callback, null when cancelled.
- Permission requests (camera, microphone, location) denied: the default.
- Downloads: http/https through `DownloadManager` into Downloads (app's own folder up to API 28), passing cookie and user agent; others `ok: false`.
- `onRenderProcessGone` returns true (otherwise Android kills the app), destroys the view, sends `gone`.
- `onPause`/`onResume` of the activity pause and resume the views.

## Rust

- `tunnel.rs`: the body of `preview_tunnel` becomes `pub(crate) async fn open_tunnel(remote: &Arc<Remote>, tunnels: &Arc<Tunnels>, port, force) -> Result<u16, String>`; the command calls it.
- The plugin's `port` question reaches Rust over a `Channel`; Rust runs `open_tunnel` and answers with the plugin command `portReady { port, ok }`. `ok` only when the local port equals the asked one (the page asked for that number).
- All plugin events are re-emitted as `nb://event`.

## UI

- Dev-server address in the native view: `http://localhost:<local>`, not 127.0.0.1: same origin and cookies the PC's browser has, which CORS lists of dev backends expect.
- Following links on the phone does not move the PC's tab; the address field shows the phone's real address.
- Tunnels close after 10 idle minutes: while the browser is mounted, `preview_tunnel` is repeated for each used port every 4 minutes and on return to the foreground.
- The native view paints over all HTML. When HTML must show over it (drag, slide, tabs list, sheets, bubbles, lock): `nb_freeze`, show the picture in the body, then `nb_visible false`. When clear again: `nb_visible true`, then drop the picture.
- The drawer going full for the page's keyboard jumps instead of sliding: hiding the view would close the keyboard.

## Known limits

- The loopback block does not see WebSockets, redirect hops or service worker requests: through those an outside page could reach a port that is already tunnelled (it can never open a new one).
- Plain `http://` works only for localhost and 127.0.0.1 (`network_security_config.xml`); outside sites need https.
- A port busy on the phone gets another number: the page itself loads, but calls other pages make to the original number fail.
- Google refuses sign-in inside app webviews.

## To test on a phone

Drag and tabs list over the page (picture, no flash), keyboard in half and full height, Android Back, login with cookies,
popup with opener, file upload, download, frontend calling a backend on another port, lock screen over the page, tablet docked panel.
