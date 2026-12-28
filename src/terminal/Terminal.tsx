import { memo, useEffect, useImperativeHandle, useRef, useState, forwardRef, type CSSProperties } from "react";
import { TERMINAL_FONT } from "./terminalFont";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { useContextMenu } from "../context-menu/ContextMenuContext";
import { MenuIcons } from "../context-menu/menuIcons";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { attachPty, detachPty, forgetPty, killPty, MAX_PTY_QUEUED_BYTES, onPtyWriteError, ptyInputBytes, resizePty, spawnPty, writePty, type PtyWriteError } from "./ptyClient";
import { useTheme } from "../themes/ThemeContext";
import { findPalette, resolveTerminalPalette } from "../themes/palettes";
import { useTerminalSettings } from "./TerminalSettingsContext";
import { useLinkMenu, useOpenLink } from "./useOpenLink";
import { addDetectedServer, extractLocalServers, openUrlInPreview, removeServersOfTab, stripAnsi } from "../browser/browserStore";
import { getBrowserSettings } from "../browser/browserSettings";
import { createPathLinkProvider } from "./pathLinkProvider";
import { checkPath, useOpenPath, usePathMenu, type PathTarget } from "../lib/fileLinks";
import { parsePathToken } from "../lib/filePaths";
import {
  FROG_HEIGHT,
  FROG_WIDTH,
  REST_POSE,
  buildAsciiBanner,
  cachedBannerInfo,
  drawFrog,
  frogPlacement,
  rememberBannerInfo,
  rememberTermGrid,
  type BannerSystemInfo,
} from "./asciiBanner";
import { unrecorded } from "./shellDialect";
import { t } from "../i18n";
import { currentAgentToolsConfig } from "../agents/agentToolsSettings";
import { AGENT_CLIS, cliName } from "../agents/cliInfo";
import { basename } from "../lib/path";
import { createAgentOpenTracker, routeAgentOpen } from "../browser/agentOpen";
import { registerControlOwner } from "../browser/control";
import { BrowserControlCards } from "../browser/BrowserControlCard";
import { parseDelegate, parseDelegateRequest, requestIdOf, type DelegateInfo } from "../chat/chatModel";
import type { ChatEvent } from "../chat/chatTypes";
import { publishTabDelegation } from "../chat/delegateStore";
import { addTerminalRequest, EMPTY_TERMINAL_DELEGATES, resolveTerminalRequest, seedTerminalDelegates, upsertTerminalDelegate, type TerminalDelegates } from "./terminalDelegates";
import { TerminalDelegateCard } from "./TerminalDelegateCard";
import { TerminalPeerCard } from "./TerminalPeerCard";
import { applyTerminalPeer, dismissTerminalPeers, EMPTY_TERMINAL_PEERS, seedTerminalPeers, type TerminalPeers } from "./terminalPeers";
import { PEER_IN_METHOD, PEER_OUT_METHOD, TERMINAL_READ_HINT } from "../chat/peerMessage";
import { addCall } from "../calls/callStore";
import { useOptionalConfirmDialog } from "../dialog/ConfirmDialogContext";
import { isLayoutBusy, onLayoutBusyEnd } from "../lib/layoutDrag";
import { onResume } from "../lib/resume";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";
import { readTermColors } from "./termColors";
import { flowOwnsKey } from "../web/flowSpace/flowState";
import type { TerminalHandle, TerminalTransfer, PromptAnchor } from "./terminalTypes";
export type { TerminalHandle, TerminalTransfer, PromptAnchor };


/** What xterm itself answers on the shell's behalf - cursor position /
 * device attribute / status reports, focus in/out, OSC color queries - so
 * none of it counts as the user having actually used the tab. */
const TERMINAL_REPORT = /^(?:\x1b\[[\d;?>]*[Rcn]|\x1b\[[IO]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/;
/** How long after a revival terminal reports are still taken for answers to replayed queries. */
const REPLAY_SETTLE_MS = 500;

const SESSION_SCROLLBACK_LINES = 2000;

/** "Clear terminal": wipes the shell's scrollback. A full-screen app (Codex,
 * Claude, vim...) runs on the alternate screen, which has no scrollback, and
 * xterm's clear() there blanks the screen behind the app's back - it keeps
 * drawing on top of a screen it no longer matches. Leave it alone. */
function clearTerminal(term: XTerm | null | undefined) {
  if (!term || term.buffer.active.type === "alternate") return;
  term.clear();
}

interface TerminalViewProps {
  /** This tab's own id - used only to look up its per-tab zoom override
   * (see TerminalSettingsContext's `getTabFontSize`), same idea as a
   * browser's per-tab zoom. */
  tabId: string;
  cwd?: string;
  hidden?: boolean;
  onTitleChange?: (title: string) => void;
  /** Fires whenever this tab's shell switches into/out of an alternate
   * screen buffer - the signal xterm itself gives for "a full-screen program
   * (vim, htop, Claude Code, Codex...) now owns the terminal", as opposed to
   * a plain shell prompt. Used to auto-suspend the file explorer's
   * click-to-`cd` link (injecting a `cd` into, say, Claude Code's input
   * would just type garbage into it) and to gate "save as favorite". */
  onBusyChange?: (busy: boolean) => void;
  /** Fires with the user's own typed command line, the moment they press
   * Enter - a best-effort local shadow of what's on the prompt line (built
   * from the same keystrokes this view forwards to the pty, not read back
   * from it), used to notice a shell-inside-the-shell (`wsl`, `ssh`, `docker
   * exec/run -it`) starting. Backspace is tracked; arrow-key/history editing
   * isn't, so a heavily-edited line can drift from what's really on screen -
   * acceptable here since the only thing read out of it is a leading command
   * name, not the full line. */
  onCommandLine?: (line: string) => void;
  /** Asked on Enter with the typed line, before it reaches the shell: `true`
   * takes the line over - it is cancelled at the prompt (Ctrl+C) instead of
   * run. Same best-effort shadow buffer as `onCommandLine`. */
  interceptCommandLine?: (line: string) => boolean;
  /** Fires once this tab's pty id is known (`getPtyId` is non-null from here). */
  onPtyReady?: () => void;
  /** The user ended the shell (`exit`, Ctrl+D): the tab can go. */
  onShellExit?: () => void;
  /** A command to type and submit the moment this tab's shell is ready -
   * for a freshly-opened tab meant to run one specific thing (e.g. a CLI's
   * install/login command from a setup prompt), not a general-purpose API.
   * Only read once, at mount - reusing a TerminalView instance for a
   * different `runOnStart` later does nothing. */
  runOnStart?: string;
  /** Like `runOnStart`, but typed onto the prompt without submitting it -
   * the new tab page reopens a recent terminal with its last command ready
   * to run again, rather than running it behind the user's back. */
  typeOnStart?: string;
  /** Called once the banner (if any) is on screen, with where the shell's
   * prompt will be drawn - lets the new tab page fly its first line to the
   * row the terminal's own will land on. */
  onAnchor?: (anchor: PromptAnchor) => void;
  /** Called once, when the shell has drawn its first prompt (or failed to
   * start) - lets the new tab page fade out over a terminal that already
   * shows it. `anchor` is where that prompt really is. */
  onPromptShown?: (anchor: PromptAnchor | null) => void;
  /** One-off shell for this tab, overriding the configured default (see
   * TerminalSettingsContext's `shellId`) - set by the "+" button's own
   * context menu when a specific shell (e.g. WSL) was picked instead of
   * just clicking it. Only read once, at spawn, same as `runOnStart`. */
  shellOverride?: string;
  /** Account profile (see src/profiles) the shell is started under - read
   * once, at spawn, like `shellOverride`. `undefined` = the default profile. */
  profileId?: string;
  /** Text saved from this tab in the previous session (see `serialize`) -
   * replayed in place of the banner before the new shell starts. Only read
   * once, at mount, like `runOnStart`. */
  restoredContent?: string;
  /** A session moved here from another window (see `release`): its screen
   * is redrawn from the snapshot and it keeps running - nothing is spawned.
   * Only read once, at mount. */
  attach?: TerminalTransfer;
  /** The distro this tab's shell runs in (null: not WSL) - where the pages and tabs its agent's delegates open belong. */
  wslDistro?: string | null;
  /** The user opened a task this tab's agent delegated: its chat goes in a tab of its own. */
  onOpenDelegate?: (delegate: DelegateInfo, wslDistro: string | null) => void;
}

// memo: the parent re-renders on every title/agent-poll change, and a
// terminal has nothing to redraw unless one of its own props moved.
/** A link under the pointer: a web / OSC 8 uri, or a path found in the text. */
type HoverLink = { uri: string } | { target: PathTarget; line?: number };

export const TerminalView = memo(forwardRef<TerminalHandle, TerminalViewProps>(
  ({ tabId, cwd, hidden, onTitleChange, onBusyChange, onCommandLine, interceptCommandLine, onPtyReady, onShellExit, runOnStart, typeOnStart, onAnchor, onPromptShown, shellOverride, profileId, restoredContent, attach, wslDistro = null, onOpenDelegate }, ref) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // xterm mounts into this padding-free inner box, not the padded container:
  // FitAddon sizes the grid off its parent's computed height, which under
  // border-box includes padding - so opening straight into the container
  // made the rows overflow into (and past) the padding.
  const hostRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const serializeAddonRef = useRef<SerializeAddon | null>(null);
  // Serializing walks the whole scrollback; the periodic session save asks
  // for every tab, so an unchanged one answers from this cache.
  const serializeCacheRef = useRef({ text: "", dirty: true, at: 0, seq: 0 });
  /** The screen an attached session starts from, until xterm has parsed it. */
  const undrawnSnapshotRef = useRef<{ text: string; seq: number } | null>(null);
  // Same idea for the phone's snapshot, which serializes with other options.
  const remoteSerializeCacheRef = useRef({ text: "", dirty: true });
  const restoredContentRef = useRef(restoredContent);
  const ptyIdRef = useRef<string | null>(null);
  const attachRef = useRef(attach);
  // `seq` of the last output written here (see ptyClient's `detachPty`).
  const lastSeqRef = useRef(0);
  // `seq` of the last output xterm has actually PARSED (not merely received):
  // what a serialized snapshot really contains, so a phone can skip exactly
  // that much. Held-back output (a silent navigation) is not counted.
  const parsedSeqRef = useRef(0);
  // Set once this tab's session has been handed to another window - its pty
  // must then outlive this view.
  const releasedRef = useRef(false);
  // Bumped by every run of the mount effect: under StrictMode a dev remount
  // re-attaches the same pty, so an older run must not kill it.
  const mountGenRef = useRef(0);
  const runOnStartRef = useRef(runOnStart);
  const typeOnStartRef = useRef(typeOnStart);
  const onAnchorRef = useRef(onAnchor);
  onAnchorRef.current = onAnchor;
  const onPromptShownRef = useRef(onPromptShown);
  onPromptShownRef.current = onPromptShown;
  const promptShownRef = useRef(false);
  const startSentRef = useRef(false);
  // A tab opened to run something (agent session, install command) is in
  // use from the start - see `wasUsed`. So is one moved here mid-session.
  const usedRef = useRef(!!runOnStart || !!attach);
  const cwdRef = useRef(cwd);
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onCommandLineRef = useRef(onCommandLine);
  onCommandLineRef.current = onCommandLine;
  const interceptCommandLineRef = useRef(interceptCommandLine);
  interceptCommandLineRef.current = interceptCommandLine;
  const onPtyReadyRef = useRef(onPtyReady);
  onPtyReadyRef.current = onPtyReady;
  const onShellExitRef = useRef(onShellExit);
  onShellExitRef.current = onShellExit;
  const lineBufferRef = useRef("");
  const { theme, paletteId, terminalPaletteId, contrast } = useTheme();
  const terminalPalette = terminalPaletteId ? findPalette(terminalPaletteId) : undefined;
  const { getTabFontSize, bannerEnabled, shellId } = useTerminalSettings();
  const openLink = useOpenLink();
  const { show: showMenu } = useContextMenu();
  // xterm's link callbacks are registered once at mount - read the live
  // setting/menu through a ref instead of the values captured back then.
  const linkClickRef = useRef<(event: MouseEvent, uri: string) => void>(() => {});
  // xterm activates a link on mouseup of any button: only the left one opens it
  // (a right-click is for the context menu, a middle-click for paste).
  linkClickRef.current = (event, uri) => {
    if (event.button !== 0) return;
    // An OSC 8 `file:` hyperlink: the path menu, like a path printed as text (once the disk confirms it).
    if (/^file:\/\//i.test(uri)) {
      const parsed = parsePathToken(uri);
      if (parsed) void checkPath(parsed.path, liveCwdRef.current).then((target) => target && openPath(event, target, parsed.line));
      return;
    }
    openLink(event, uri);
  };
  // File paths in the output: relative ones resolve against where the shell is now.
  const openPath = useOpenPath();
  const pathClickRef = useRef<(event: MouseEvent, target: PathTarget, line?: number) => void>(() => {});
  pathClickRef.current = (event, target, line) => {
    if (event.button !== 0) return;
    openPath(event, target, line);
  };
  const liveCwdRef = useRef(cwd);
  liveCwdRef.current = cwd;
  // The link under the pointer (web/OSC 8 uri or path): a right click on it opens its menu, not the clipboard one.
  const hoverLinkRef = useRef<HoverLink | null>(null);
  const linkMenu = useLinkMenu();
  const pathMenu = usePathMenu();
  const fontSize = getTabFontSize(tabId);
  const bannerEnabledRef = useRef(bannerEnabled);
  bannerEnabledRef.current = bannerEnabled;
  // Read at spawn time only (like bannerEnabledRef above) - changing the
  // shell in Settings takes effect on the next new tab, not by tearing down
  // whatever's already running in existing ones.
  const shellIdRef = useRef(shellOverride ?? shellId);
  shellIdRef.current = shellOverride ?? shellId;
  const profileIdRef = useRef(profileId);
  profileIdRef.current = profileId;
  const initialFontSizeRef = useRef(fontSize);
  const tabIdRef = useRef(tabId);
  tabIdRef.current = tabId;
  const confirm = useOptionalConfirmDialog();
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  // What this tab's agent delegated to others (Flowcode's MCP tools), from the backend's events.
  const [delegation, setDelegation] = useState<TerminalDelegates>(EMPTY_TERMINAL_DELEGATES);
  // Messages from and to other tabs' agents (see TerminalPeerCard).
  const [peers, setPeers] = useState<TerminalPeers>(EMPTY_TERMINAL_PEERS);
  const [ptyEnded, setPtyEnded] = useState(false);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  const wslDistroRef = useRef(wslDistro);
  wslDistroRef.current = wslDistro;
  const onOpenDelegateRef = useRef(onOpenDelegate);
  onOpenDelegateRef.current = onOpenDelegate;
  const delegationRef = useRef(delegation);
  delegationRef.current = delegation;
  /** The tasks already running or finished when this view started watching (spawn, or a move from another window). */
  // This tab is an owner the agent's browser control answers to while its shell lives (see browser/control.ts).
  const unregisterControlRef = useRef<(() => void) | null>(null);
  const [ptyIdState, setPtyIdState] = useState<string | null>(null);
  const registerControl = (ptyId: string) => {
    setPtyIdState(ptyId);
    unregisterControlRef.current?.();
    unregisterControlRef.current = registerControlOwner({ owner: { kind: "terminal", id: ptyId }, hostId: ptyId, tabId: tabIdRef.current, label: basename(cwdRef.current ?? "") || "terminal" });
  };
  const seedDelegates = (ptyId: string) => {
    invoke<unknown[]>("terminal_delegates", { ptyId })
      .then((raw) => !unmountedRef.current && setDelegation((prev) => seedTerminalDelegates(prev, raw)))
      .catch(() => {});
    invoke<unknown[]>("agent_messages_of_tab", { ptyId })
      .then((raw) => !unmountedRef.current && setPeers((prev) => seedTerminalPeers(prev, raw)))
      .catch(() => {});
  };
  // Flowcode's MCP tools (see `tools` in spawnPty). Refs, so the handlers handed to the channel at spawn time stay current.
  const onExt = (method: string, params: unknown) => {
    if (unmountedRef.current) return;
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
    if (method === PEER_IN_METHOD || method === PEER_OUT_METHOD) {
      setPeers((prev) => applyTerminalPeer(prev, method, params));
    } else if (method === "_flowcode/delegate") {
      const delegate = parseDelegate(params);
      if (delegate) setDelegation((prev) => upsertTerminalDelegate(prev, delegate));
    } else if (method === "_flowcode/delegate_request") {
      const request = parseDelegateRequest(params);
      if (request) setDelegation((prev) => addTerminalRequest(prev, request));
    } else if (method === "_flowcode/delegate_request_resolved") {
      const requestId = requestIdOf(p.requestId);
      if (requestId !== null && typeof p.childChatId === "string") setDelegation((prev) => resolveTerminalRequest(prev, p.childChatId as string, requestId));
    } else if (method === "_flowcode/open" && typeof p.target === "string" && p.target) {
      // The backend names the distro of a WSL tab, null elsewhere.
      const ptyId = ptyIdRef.current;
      void routeAgentOpen({ target: p.target, cwd: typeof p.cwd === "string" ? p.cwd : (cwdRef.current ?? ""), direct: true }, typeof p.distro === "string" && p.distro ? p.distro : null, confirmRef.current, tabIdRef.current, ptyId ? { kind: "terminal", id: ptyId } : undefined, AGENT_CLIS.find((c) => c === p.agent));
    } else if (method === "_flowcode/call" && typeof p.message === "string" && p.message.trim()) {
      const tab = tabIdRef.current;
      // A terminal has no agent of its own: the agent named in the call, if it is one of ours.
      const agent = AGENT_CLIS.find((c) => c === p.agent);
      addCall({
        tabId: tab,
        agent,
        key: `call:${tab}`,
        kind: "custom",
        title: agent ? t("calls.title.call", { agent: cliName(agent) }) : t("calls.title.callTerminal"),
        detail: p.message.trim(),
      });
    }
  };

  // Absolute row (scrollback-inclusive) where a pending silent navigation's
  // injected `cd` started - real pty output is never touched or dropped, so
  // a second/third terminal tab can never get "stuck"; once the resulting
  // prompt redraw is detected (via the title-change signal below), those
  // in-between rows are collapsed back out with a standard VT erase, so
  // browsing folders never lengthens the terminal.
  const pendingCollapseRowRef = useRef<number | null>(null);
  const collapseSafetyRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When pty output last reached this component - a silent navigation waits
  // for it to go quiet, so the prompt it settles on is the finished one.
  const lastOutputAtRef = useRef(0);
  const serverTailRef = useRef("");
  // A silent `cd` in flight (see `navigateSilently`): the pty's output is
  // held back from xterm - the screen just stays as it was, like a short
  // delay - and applied in one go once the fresh prompt has been drawn.
  const navRef = useRef<{
    held: string[];
    /** Seq of the newest chunk in `held`. */
    heldSeq: number;
    startRow: number;
    erases: boolean;
    titled: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    safety: ReturnType<typeof setTimeout>;
  } | null>(null);
  // Size last pushed to the pty - the ResizeObserver fires for every layout
  // tweak (sidebar drag, window resize frames), and most of those don't
  // change the cell grid at all, so there's nothing worth an IPC call.
  const ptySizeRef = useRef({ cols: 0, rows: 0 });
  // Grid pinned by a phone viewing this terminal (see `setSizeOverride`).
  const sizeOverrideRef = useRef<{ cols: number; rows: number } | null>(null);
  const [phoneSized, setPhoneSized] = useState(false);

  function applySizeOverride(size: { cols: number; rows: number } | null) {
    sizeOverrideRef.current = size;
    setPhoneSized(size !== null);
    const term = xtermRef.current;
    if (!term) return;
    if (size) {
      if (term.cols !== size.cols || term.rows !== size.rows) term.resize(size.cols, size.rows);
    } else {
      // Forget the size last pushed so the refit resizes the pty back even
      // when the desktop's own grid never changed.
      ptySizeRef.current = { cols: 0, rows: 0 };
      refit();
    }
  }

  /** Where the cursor row sits on screen, measured off xterm's own cell
   * grid rather than estimated from the font size. */
  function measureAnchor(): PromptAnchor | null {
    const term = xtermRef.current;
    const screen = term?.element?.querySelector(".xterm-screen");
    if (!term || !screen) return null;
    const rect = screen.getBoundingClientRect();
    const cellHeight = rect.height / term.rows;
    return { left: rect.left, top: rect.top + term.buffer.active.cursorY * cellHeight, cellHeight };
  }

  /** The first prompt is up (or never will be): reported once. */
  function reportPromptShown() {
    if (promptShownRef.current) return;
    promptShownRef.current = true;
    onPromptShownRef.current?.(measureAnchor());
  }

  // Typed only once the shell has really drawn its prompt: input sent while
  // it is still starting (WSL is slow, and its first title/output arrives
  // long before bash does) gets echoed by the tty itself, leaving a bare
  // duplicate line above the real prompt.
  function cursorLineLooksLikePrompt(): boolean {
    const buf = xtermRef.current?.buffer.active;
    if (!buf) return false;
    const line = buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true).trimEnd();
    return !!line && /[$#%>❯»]$/.test(line);
  }

  function sendStartInput() {
    const id = ptyIdRef.current;
    if (!id || startSentRef.current) return;
    startSentRef.current = true;
    if (runOnStartRef.current) writePty(id, `${unrecorded(runOnStartRef.current)}\r`);
    else if (typeOnStartRef.current) writePty(id, typeOnStartRef.current);
  }

  function refit() {
    const term = xtermRef.current;
    const fitAddon = fitAddonRef.current;
    const container = containerRef.current;
    if (!term || !fitAddon || !container) return;
    if (container.clientWidth === 0 || container.clientHeight === 0) return;
    // A phone owns the size: the pty was already resized to it by the
    // backend, and fitting here would undo that on every layout tweak.
    const pinned = sizeOverrideRef.current;
    if (pinned) {
      if (term.cols !== pinned.cols || term.rows !== pinned.rows) term.resize(pinned.cols, pinned.rows);
      return;
    }
    fitAddon.fit();
    // The renderer's own cell size: `.xterm-screen` is stretched to the full
    // width (see terminal.css), so dividing its box would overstate it. Same
    // private field FitAddon reads; its getter throws until the renderer is up.
    try {
      const core = (term as unknown as { _core: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } } } } })._core;
      const cell = core._renderService.dimensions.css.cell;
      if (cell.width > 0 && cell.height > 0) {
        rememberTermGrid({
          fontSize: term.options.fontSize ?? 0,
          width: container.getBoundingClientRect().width,
          cols: term.cols,
          cellWidth: cell.width,
          cellHeight: cell.height,
        });
      }
    } catch {
      // Not rendered yet: the next refit records it.
    }
    const id = ptyIdRef.current;
    const last = ptySizeRef.current;
    if (id && (last.cols !== term.cols || last.rows !== term.rows)) {
      ptySizeRef.current = { cols: term.cols, rows: term.rows };
      resizePty(id, term.cols, term.rows);
    }
  }

  /** Spots a dev server announcing its address. The tail of the previous chunk
   * is kept because a chunk boundary can split a URL; re-matching it is
   * harmless since the store dedupes by port. */
  function detectServers(data: string) {
    // Plain output with no ':', '/' or escape can neither hold nor complete a "://": skip stripAnsi (it is already clean, so the tail stays exact).
    if (!/[:/]/.test(data)) {
      serverTailRef.current = (serverTailRef.current + data).slice(-200);
      return;
    }
    const text = serverTailRef.current + stripAnsi(data);
    serverTailRef.current = text.slice(-200);
    if (!text.includes("://")) return;
    for (const { url, port } of extractLocalServers(text)) {
      if (addDetectedServer(url, port, tabId) && getBrowserSettings().autoOpenOnServer) openUrlInPreview(url, tabId);
    }
  }

  /** Every chunk of pty output goes through here. Normally straight into
   * xterm; while a silent navigation is in flight it is held instead, and its
   * title escape (the shell reporting the new cwd) starts the wait for the
   * fresh prompt to finish drawing. */
  function receive(data: string, seq: number) {
    lastOutputAtRef.current = performance.now();
    detectServers(data);
    const term = xtermRef.current;
    if (!term) return;
    const nav = navRef.current;
    if (!nav) {
      term.write(data, () => {
        parsedSeqRef.current = Math.max(parsedSeqRef.current, seq);
      });
      return;
    }
    nav.held.push(data);
    nav.heldSeq = seq;
    if (nav.titled || !/][02];/.test(nav.held.slice(-2).join(""))) return;
    nav.titled = true;
    const startedAt = performance.now();
    const settle = () => {
      const now = performance.now();
      if (now - lastOutputAtRef.current < 120 && now - startedAt < 1500) nav.timer = setTimeout(settle, 20);
      else finishNav();
    };
    nav.timer = setTimeout(settle, 20);
  }

  /** Applies everything held during a silent navigation at once (xterm draws
   * only the end state), and - for shells that can't erase their own typed
   * rows - collapses them back out with a standard VT erase. */
  function finishNav() {
    const nav = navRef.current;
    const term = xtermRef.current;
    navRef.current = null;
    if (!nav) return;
    clearTimeout(nav.safety);
    if (nav.timer) clearTimeout(nav.timer);
    if (!term) return;
    const heldSeq = nav.heldSeq;
    term.write(nav.held.join(""), () => {
      parsedSeqRef.current = Math.max(parsedSeqRef.current, heldSeq);
      const buf = term.buffer.active;
      // A full-screen program's alternate buffer has unrelated coordinates.
      if (nav.erases || !nav.titled || buf.type !== "normal") return;
      const linesToDelete = buf.baseY + buf.cursorY - nav.startRow;
      if (linesToDelete <= 0) return;
      // Cursor Previous Line x N, then Delete Line x N: remove the rows the
      // injected `cd` + fresh prompt added, pulling that prompt up into the
      // old one's spot. DL leaves the cursor at column 1, so Cursor Character
      // Absolute puts it back at the true end of the fresh prompt.
      const endCol = Math.min(buf.cursorX, term.cols - 1);
      term.write(`[${linesToDelete}F[${linesToDelete}M[${endCol + 1}G`);
    });
  }

  /** Arms the title-change-triggered collapse (see the `onTitleChange`
   * handler below) so the rows an injected command adds get erased once the
   * launched program redraws a titled prompt/screen, then sends the command
   * (`runCommandSilently`: e.g. launching a full-screen CLI). */
  function writeSilently(data: string, safetyMs = 2000) {
    const id = ptyIdRef.current;
    const term = xtermRef.current;
    if (!id || !term) return;
    if (collapseSafetyRef.current) clearTimeout(collapseSafetyRef.current);
    const buf = term.buffer.active;
    pendingCollapseRowRef.current = buf.baseY + buf.cursorY;
    // If the launched program never redraws a titled prompt/screen (no OSC
    // title support, or something unexpected happened), give up on
    // collapsing rather than risk erasing unrelated later output.
    collapseSafetyRef.current = setTimeout(() => {
      pendingCollapseRowRef.current = null;
    }, safetyMs);
    usedRef.current = true;
    writePty(id, data);
  }

  function writeNavigation(data: string, erases: boolean) {
    const id = ptyIdRef.current;
    const term = xtermRef.current;
    if (!id || !term) return;
    if (navRef.current) finishNav();
    const buf = term.buffer.active;
    navRef.current = {
      held: [],
      heldSeq: 0,
      startRow: buf.baseY + buf.cursorY,
      erases,
      titled: false,
      timer: null,
      // No title ever came back (unexpected shell state): stop holding.
      safety: setTimeout(finishNav, 2500),
    };
    usedRef.current = true;
    writePty(id, data);
  }

  useImperativeHandle(ref, () => ({
    clear: () => clearTerminal(xtermRef.current),
    copySelection: () => {
      const selection = xtermRef.current?.getSelection();
      if (selection) navigator.clipboard.writeText(selection).catch(() => {});
    },
    paste: () => {
      navigator.clipboard
        .readText()
        .then((text) => {
          if (text) xtermRef.current?.paste(text);
        })
        .catch(() => {});
    },
    runCommand: (cmd: string) => {
      const id = ptyIdRef.current;
      // `\r`, not `\n`: that's what xterm.js itself sends for a real Enter
      // keypress (see term.onData below) - matching it here, rather than
      // the more "written text" instinct of `\n`, is what makes ConPTY
      // (the Windows pty backend) actually treat this as pressing Enter
      // instead of leaving the line sitting there typed but unsubmitted.
      // Leading space keeps it out of the shell's history (see `unrecorded`).
      if (id) {
        usedRef.current = true;
        writePty(id, `${unrecorded(cmd)}\r`);
      }
    },
    // A launched full-screen CLI can take a while to draw its first titled
    // frame (cold start, update check, ...), longer than a plain `cd`'s
    // fresh prompt - a more generous safety window than navigateSilently's.
    // Sent with a leading space, like every command the app types on its
    // own, to keep it out of the shell's history (see `unrecorded`).
    runCommandSilently: (cmd: string) => writeSilently(`${unrecorded(cmd)}\r`, 8000),
    // The collapse above only fires once xterm sees a title-change escape -
    // that's how bash/zsh's own prompt naturally signals "the injected
    // command is done", via PROMPT_COMMAND retitling on every prompt, and
    // what the prompts pty.rs gives cmd.exe/PowerShell do too. That title is
    // also exactly what App.tsx's title handler needs to pick the new
    // cwd/tab label back up.
    navigateSilently: (build, erases) => {
      const term = xtermRef.current;
      if (!term) return;
      // Rows the typed line spans once Enter is pressed: from the prompt's
      // end column, `cols` characters per row. The command's own length
      // (which holds this very number) settles after a pass or two.
      const startCol = term.buffer.active.cursorX;
      const built = (n: number) => {
        const c = build(n);
        return c ? unrecorded(c) : c;
      };
      let rows = 1;
      let command = built(rows);
      for (let i = 0; i < 3 && command; i++) {
        const needed = Math.max(1, Math.ceil((startCol + command.length) / term.cols));
        if (needed === rows) break;
        rows = needed;
        command = built(rows);
      }
      if (command) writeNavigation(`${command}\r`, erases);
    },
    getPtyId: () => ptyIdRef.current,
    screenTail: (lines: number) => {
      const term = xtermRef.current;
      if (!term) return "";
      const buf = term.buffer.active;
      const rows: string[] = [];
      for (let i = buf.baseY + term.rows - 1; i >= 0 && rows.length < lines; i--) {
        const text = buf.getLine(i)?.translateToString(true) ?? "";
        if (text.trim()) rows.push(text);
      }
      return rows.reverse().join("\n");
    },
    sendInput: (data: string) => {
      const id = ptyIdRef.current;
      if (!id) return;
      usedRef.current = true;
      writePty(id, data);
    },
    wasUsed: () => usedRef.current,
    serialize: (maxAgeMs?: number) => {
      const cache = serializeCacheRef.current;
      const addon = serializeAddonRef.current;
      if (!addon) return cache.text;
      // Not drawn yet: xterm would answer with an empty screen.
      const undrawn = undrawnSnapshotRef.current;
      if (undrawn) {
        cache.text = undrawn.text;
        cache.seq = undrawn.seq;
        return cache.text;
      }
      // Periodic saves tolerate a stale copy (busy TUIs are always dirty);
      // explicit flushes pass no age and always get a fresh one.
      if (cache.dirty && maxAgeMs !== undefined && cache.at > 0 && Date.now() - cache.at < maxAgeMs) return cache.text;
      if (cache.dirty) {
        cache.at = Date.now();
        cache.text = addon.serialize({
          scrollback: SESSION_SCROLLBACK_LINES,
          excludeAltBuffer: true,
          excludeModes: true,
        });
        cache.seq = parsedSeqRef.current;
        cache.dirty = false;
      }
      return cache.text;
    },
    serializedSeq: () => serializeCacheRef.current.seq,
    release: async () => {
      const id = ptyIdRef.current;
      const term = xtermRef.current;
      if (!id || !term || releasedRef.current) return null;
      const sentSeq = await detachPty(id);
      releasedRef.current = true;
      // The session lives on in another window; this one no longer tracks it.
      forgetPty(id);
      // Output sent before the detach may still be in flight on the channel
      // - wait (briefly) until the last of it has landed here.
      const deadline = Date.now() + 500;
      while (lastSeqRef.current < sentSeq && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Then let xterm finish parsing everything written so far.
      await new Promise<void>((resolve) => term.write("", resolve));
      const snapshot =
        serializeAddonRef.current?.serialize({ scrollback: SESSION_SCROLLBACK_LINES }) ?? "";
      return { ptyId: id, snapshot, seq: sentSeq };
    },
    snapshotForRemote: async () => {
      const term = xtermRef.current;
      if (!term || !serializeAddonRef.current || releasedRef.current) return null;
      // Let xterm finish parsing what it was already handed, so the snapshot
      // is as fresh as the stream the phone is catching up with.
      // Raced against a timeout: a hidden or minimized window throttles
      // timers and can stall the flush past the backend's own snapshot
      // timeout, which would leave the phone with an empty screen.
      await Promise.race([
        new Promise<void>((resolve) => term.write("", resolve)),
        new Promise<void>((resolve) => setTimeout(resolve, 800)),
      ]);
      const addon = serializeAddonRef.current;
      if (!addon || releasedRef.current) return null;
      // Serialized synchronously after the flush, so it holds exactly what
      // xterm has parsed: the seq reported is the parsed one (output held back
      // by a silent navigation is not in the snapshot and so is not skipped -
      // the phone gets it from the live stream). Reused while nothing changed
      // (separate from serialize(): it keeps the alt buffer and modes).
      const cache = remoteSerializeCacheRef.current;
      if (cache.dirty) {
        cache.text = addon.serialize({ scrollback: SESSION_SCROLLBACK_LINES });
        cache.dirty = false;
      }
      return { data: cache.text, seq: parsedSeqRef.current };
    },
    setSizeOverride: (size) => applySizeOverride(size),
    // Every closure above only reads refs, so the handle never goes stale -
    // re-creating it each render just churned the parent's ref callbacks.
  }), []);

  /** The banner's frog canvas, redrawn here when the theme changes its
   * colors (they follow the accent). */
  const frogCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.theme = readTermColors(containerRef.current ?? document.documentElement);
    }
    const frog = frogCanvasRef.current;
    const box = frog?.parentElement;
    if (frog && box) drawFrog(frog, REST_POSE, box.clientWidth, box.clientHeight);
  }, [theme, paletteId, terminalPaletteId, contrast]);

  useEffect(() => {
    if (xtermRef.current) {
      xtermRef.current.options.fontSize = fontSize;
      refit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontSize]);

  useEffect(() => {
    if (hidden) return;
    const id = requestAnimationFrame(() => {
      refit();
      // A display:none textarea loses focus, so switching back to this tab
      // would otherwise need a click before typing - unless focus already
      // went somewhere that wants it (e.g. the tab rename input).
      const active = document.activeElement;
      const typingElsewhere =
        active instanceof HTMLElement &&
        (active.isContentEditable || active.tagName === "INPUT" || active.tagName === "TEXTAREA") &&
        !containerRef.current?.contains(active);
      if (!typingElsewhere) xtermRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [hidden]);

  useEffect(() => {
    if (!containerRef.current) return;

    const term = new XTerm({
      cursorBlink: true,
      fontSize: initialFontSizeRef.current,
      fontFamily: TERMINAL_FONT,
      theme: readTermColors(containerRef.current),
      // buffer.active.type (used below to detect an alternate-screen app
      // like Claude Code before collapsing rows) is gated behind this flag
      // at runtime - without it xterm.js throws the moment it's read.
      allowProposedApi: true,
      // Most CLIs tune their colors for a black background, so some come
      // out washed out or invisible on the light theme (and a few too dark
      // on the dark one). xterm nudges any foreground below this contrast
      // against its background until it's readable - same default as VS
      // Code's terminal.
      minimumContrastRatio: 4.5,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    const serializeAddon = new SerializeAddon();
    term.loadAddon(serializeAddon);
    serializeAddonRef.current = serializeAddon;
    // Plain URLs detected in the text, plus OSC 8 hyperlinks (link text that
    // isn't the URL itself - Claude Code and others emit these); both go
    // through the same confirm menu.
    const hoverUri = { hover: (_e: MouseEvent, uri: string) => (hoverLinkRef.current = { uri }), leave: () => (hoverLinkRef.current = null) };
    term.loadAddon(new WebLinksAddon((event, uri) => linkClickRef.current(event, uri), hoverUri));
    // Non-http schemes reach the handler too (xterm drops them otherwise): it opens only http(s) and `file:`.
    term.options.linkHandler = { activate: (event, uri) => linkClickRef.current(event, uri), allowNonHttpProtocols: true, ...hoverUri };
    // File paths (never urls: those stay the web links above), linked only
    // once the disk confirms they exist; a click opens the path menu.
    term.registerLinkProvider(
      createPathLinkProvider(
        () => term.buffer.active,
        (path) => checkPath(path, liveCwdRef.current),
        (event, target, line) => pathClickRef.current(event, target, line),
        (hit) => (hoverLinkRef.current = hit),
      ),
    );
    term.open(hostRef.current!);
    // A right click opens our menu. When a full-screen app captures the mouse
    // (Codex...), xterm would also forward it as a mouse event, and some apps
    // paste the clipboard on it - so the click did two things at once. Keep the
    // right button out of xterm while mouse tracking is on; the contextmenu
    // event still fires.
    const keepRightClick = (e: MouseEvent) => {
      if (e.button === 2 && term.modes.mouseTrackingMode !== "none") e.stopPropagation();
    };
    hostRef.current!.addEventListener("mousedown", keepRightClick, true);
    hostRef.current!.addEventListener("mouseup", keepRightClick, true);
    // This effect body only ever runs once per tab, at the moment it's
    // created (tabs stay mounted, just hidden, once switched away from - see
    // the `hidden` prop) - and every call site that creates one also makes
    // it the active tab immediately, so focusing here always lands on the
    // tab the user is actually looking at, letting them start typing without
    // an extra click.
    term.focus();
    // Only fit against a container that has actually been laid out. FitAddon
    // clamps to a 2x1 minimum rather than refusing, so fitting an unmeasured
    // container spawns the shell into a 2-column pty - which mangles its
    // banner/prompt beyond recognition even though the tab resizes correctly a
    // moment later. xterm's own 80x24 default is the better placeholder; the
    // ResizeObserver below (and the refit after spawn) correct it for real.
    if (containerRef.current.clientWidth > 0 && containerRef.current.clientHeight > 0) {
      fitAddon.fit();
    }
    xtermRef.current = term;
    fitAddonRef.current = fitAddon;

    // xterm sends a plain `\r` for Shift+Enter, indistinguishable from Enter,
    // so multi-line prompts in CLIs like Claude Code were impossible. Send
    // ESC+CR (Alt+Enter) instead - the sequence those CLIs read as "insert a
    // newline", and what VS Code's terminal setup maps Shift+Enter to.
    term.attachCustomKeyEventHandler((e) => {
      // Inside Flow, Ctrl J / Ctrl K / Alt N belong to Flow: not a byte for the program.
      if (flowOwnsKey(e)) return false;
      const key = e.key.toLowerCase();
      const ctrlOnly = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      // Ctrl+V / Shift+Insert: xterm would turn these into ^V / an escape
      // sequence for the shell. Returning false *without* preventDefault lets
      // the browser run its native paste into xterm's textarea, which xterm
      // then handles (bracketed-paste aware) - the path dictation tools like
      // Wispr Flow rely on, since they paste by synthesizing Ctrl+V.
      if ((ctrlOnly && key === "v") || (e.key === "Insert" && e.shiftKey && !e.ctrlKey)) return false;
      // Ctrl+C copies when there's a selection (and clears it, so the next
      // Ctrl+C interrupts as usual); without one it stays ^C.
      if (ctrlOnly && key === "c" && term.hasSelection()) {
        if (e.type === "keydown") {
          e.preventDefault();
          navigator.clipboard.writeText(term.getSelection()).catch(() => {});
          term.clearSelection();
        }
        return false;
      }
      if (e.key !== "Enter" || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return true;
      if (e.type === "keydown") {
        e.preventDefault();
        const id = ptyIdRef.current;
        usedRef.current = true;
        if (id) writePty(id, "\x1b\r");
      }
      return false;
    });

    let disposed = false;
    const startupPolls = new Set<number>();
    const clearStartupPoll = (id: number) => {
      window.clearInterval(id);
      startupPolls.delete(id);
    };
    const mountGen = ++mountGenRef.current;
    let unlistenWriteError: (() => void) | undefined;
    const showWriteError = (error: PtyWriteError) => {
      if (disposed) return;
      finishNav();
      lineBufferRef.current = "";
      const message = error.message.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 1000);
      term.write(`\r\n[${t("terminal.inputFailed", { bytes: error.unsentBytes, error: message })}]\r\n`);
    };
    const watchWriteErrors = (id: string) => {
      unlistenWriteError?.();
      unlistenWriteError = onPtyWriteError(id, showWriteError);
    };

    // Any parsed output or reflow makes the cached session snapshot stale.
    const cache = serializeCacheRef.current;
    cache.dirty = true;
    const remoteCache = remoteSerializeCacheRef.current;
    remoteCache.dirty = true;
    const writeDisposable = term.onWriteParsed(() => {
      cache.dirty = true;
      remoteCache.dirty = true;
    });
    const resizeDisposable = term.onResize(() => {
      cache.dirty = true;
      remoteCache.dirty = true;
    });

    // Most shells emit an OSC title escape (e.g. bash's PROMPT_COMMAND) with
    // "user@host: cwd", and some update it further while a command runs -
    // that's the actual live "what's happening in this terminal" signal, and
    // also exactly when a silent navigation's fresh prompt has finished
    // drawing, so it doubles as the trigger to collapse the rows in between.
    const titleDisposable = term.onTitleChange((title) => {
      if (pendingCollapseRowRef.current !== null) {
        if (collapseSafetyRef.current) {
          clearTimeout(collapseSafetyRef.current);
          collapseSafetyRef.current = null;
        }
        const startRow = pendingCollapseRowRef.current;
        pendingCollapseRowRef.current = null;
        // The title escape is parsed before the prompt text that follows it in
        // the same chunk - reading the cursor synchronously would catch it
        // mid-line. Deferring a tick lets xterm finish the chunk first.
        setTimeout(() => {
          if (disposed) return;
          const buf = term.buffer.active;
          // A launched full-screen program can switch to the alternate screen
          // before its first title update; startRow belongs to the primary
          // buffer, so give up rather than guess.
          if (buf.type !== "normal") return;
          const linesToDelete = buf.baseY + buf.cursorY - startRow;
          const endCol = buf.cursorX;
          if (linesToDelete > 0) {
            term.write(`[${linesToDelete}F[${linesToDelete}M[${endCol + 1}G`);
          }
        }, 0);
      }
      // Shells that title their prompt (see pty.rs) send this just before
      // it: the first one means the prompt is being drawn. Deferred for the
      // same reason as above.
      if (!promptShownRef.current) setTimeout(() => !disposed && reportPromptShown(), 0);
      if (title) onTitleChangeRef.current?.(title);
    });

    const bufferDisposable = term.buffer.onBufferChange((buf) => {
      onBusyChangeRef.current?.(buf.type !== "normal");
    });

    // Registered now, not after pty_spawn resolves: xterm is live from this
    // point on, so anything typed while the shell is still starting is held
    // and flushed instead of vanishing (the first tab of a cold start is the
    // one that has a startup long enough to type into).
    const pendingInput: string[] = [];
    let pendingInputBytes = 0;
    const flushPendingInput = (id: string) => {
      const input = pendingInput.splice(0);
      pendingInputBytes = 0;
      for (const data of input) writePty(id, data);
    };
    // A revival replays output whose terminal queries were answered before the page died: answered again, the replies
    // would land in the shell as typed text.
    let replaying = attachRef.current?.afterSeq !== undefined;
    const dataDisposable = term.onData((data) => {
      if (replaying && TERMINAL_REPORT.test(data)) return;
      if (!TERMINAL_REPORT.test(data)) usedRef.current = true;
      const id = ptyIdRef.current;
      // Still queued input goes first, so nothing typed now overtakes it.
      if (!id || pendingInput.length > 0) {
        const bytes = ptyInputBytes(data);
        if (pendingInputBytes + bytes > MAX_PTY_QUEUED_BYTES) {
          showWriteError({ kind: "overflow", message: "PTY input queue exceeds 8 MiB", unsentBytes: bytes });
          return;
        }
        pendingInput.push(data);
        pendingInputBytes += bytes;
        return;
      }
      // An Enter whose line the host takes over (an agent CLI opened as a
      // chat instead): the line is cancelled at the prompt rather than run.
      if ((data === "\r" || data === "\n") && lineBufferRef.current.trim() && interceptCommandLineRef.current?.(lineBufferRef.current)) {
        lineBufferRef.current = "";
        writePty(id, "\x03");
        return;
      }
      writePty(id, data);

      // See `onCommandLine`'s own doc comment for what this shadow buffer
      // is (and isn't) good for. Arrow keys/function keys arrive from xterm
      // as one atomic ESC-led chunk - skipped whole, rather than scanned
      // char-by-char, so its non-ESC bytes don't get spliced into the
      // buffer as garbage. A pasted multi-line chunk has no such prefix, so
      // it's scanned to catch any \r/\n it carries.
      if (data.charCodeAt(0) !== 0x1b) {
        for (const ch of data) {
          if (ch === "\r" || ch === "\n") {
            const line = lineBufferRef.current;
            lineBufferRef.current = "";
            if (line.trim()) onCommandLineRef.current?.(line);
          } else if (ch === "\x7f" || ch === "\b") {
            lineBufferRef.current = lineBufferRef.current.slice(0, -1);
          } else if (ch >= " ") {
            lineBufferRef.current += ch;
          }
        }
      }
    });

    const attached = attachRef.current;
    if (attached) {
      // Moved here from another window: redraw what it was showing, then
      // take over its output - everything it printed during the move comes
      // first. The pty is resized to this terminal's grid by the refit below
      // (`ptySizeRef` starts at 0x0, so it always sends), which also has a
      // full-screen program redraw itself for the new size.
      const undrawn = { text: attached.snapshot, seq: attached.afterSeq ?? attached.seq ?? 0 };
      undrawnSnapshotRef.current = undrawn;
      term.write(attached.snapshot, () => {
        if (undrawnSnapshotRef.current === undrawn) undrawnSnapshotRef.current = null;
      });
      // A save before any new output must not claim less than the snapshot holds (a revival would draw it twice).
      parsedSeqRef.current = undrawn.seq;
      watchWriteErrors(attached.ptyId);
      void attachPty(attached.ptyId, {
        onOutput: (data, seq) => {
          lastSeqRef.current = seq;
          if (!disposed) receive(data, seq);
        },
        onExit: (asked) => {
          forgetPty(attached.ptyId);
          unregisterControlRef.current?.();
            if (!disposed) setPtyEnded(true);
          if (!disposed) term.write(`\r\n[${t("terminal.exited")}]\r\n`);
          if (asked && !disposed) onShellExitRef.current?.();
        },
        onExt,
      }, attached.afterSeq)
        .then(() => {
          // Closed while attaching: nothing else will ever kill it - unless
          // a remount (StrictMode) took it over or it was handed on again.
          if (disposed) {
            if (mountGenRef.current === mountGen && !releasedRef.current) killPty(attached.ptyId);
            return;
          }
          ptyIdRef.current = attached.ptyId;
          registerControl(attached.ptyId);
          seedDelegates(attached.ptyId);
          onPtyReadyRef.current?.();
          // The tab may have moved while a phone had it open: that phone's
          // size was pinned in the old window, so ask for it here.
          const claim = invoke<{ cols: number; rows: number } | null>("remote_size_claim", { ptyId: attached.ptyId }).catch(
            () => null,
          );
          term.write("", async () => {
            if (disposed) return;
            const size = await claim;
            if (disposed) return;
            if (size && size.cols > 0 && size.rows > 0) applySizeOverride(size);
            refit();
            flushPendingInput(attached.ptyId);
            // A little later: a big chunk can reach the page after the attach itself was answered.
            if (replaying) setTimeout(() => { replaying = false; }, REPLAY_SETTLE_MS);
          });
        })
        .catch((e) => {
          if (!disposed) term.write(`\r\n[${t("terminal.moveFailed", { error: String(e) })}]\r\n`);
        });
    }

    (async () => {
      if (attached) return;
      // A quiet splash above the real prompt, not a competing banner: skips
      // itself on a too-narrow tab (see buildAsciiBanner) rather than wrap
      // and look broken. Awaited before the spawn so it's always the very
      // first thing written to this tab - xterm's write queue is FIFO by call
      // order, so writing it any later could land below the shell's output.
      if (restoredContentRef.current) {
        // Replayed as-is, with no "restored" marker of its own: an untouched
        // restored tab is saved back with this same content (see App.tsx's
        // session snapshot), so a marker would pile up one more line on
        // every restart.
        await new Promise<void>((resolve) => term.write(`${restoredContentRef.current}\x1b[0m`, resolve));
        if (disposed) return;
        // The serialized text ends by moving the cursor back where it was
        // in the old session - often up inside a TUI's screen (e.g. Claude
        // Code's input box). The new shell's prompt belongs below the last
        // line of text instead.
        const buf = term.buffer.active;
        let last = buf.length - 1;
        while (last >= 0 && !buf.getLine(last)?.translateToString(true).trim()) last--;
        term.write(`\x1b[${Math.max(last - buf.baseY, 0) + 1};1H${last >= buf.baseY ? "\r\n" : ""}`);
      } else if (bannerEnabledRef.current) {
        // The New Tab page has usually queried this already: with it cached
        // there is no await here, so the shell spawns without waiting.
        let sysInfo: BannerSystemInfo | undefined;
        let appVersion: string | undefined;
        const cached = cachedBannerInfo();
        if (cached) {
          sysInfo = cached.info;
          appVersion = cached.version;
        } else {
          [sysInfo, appVersion] = await Promise.all([
            invoke<BannerSystemInfo>("system_info").catch(() => undefined),
            getVersion().catch(() => undefined),
          ]);
          if (disposed) return;
          rememberBannerInfo({ info: sysInfo, version: appVersion });
        }
        // The container may not have been measured when xterm mounted: build
        // the banner for the real width, not the 80 columns default.
        refit();
        // In this terminal's own palette, when it has one.
        const accent = containerRef.current
          ? getComputedStyle(containerRef.current).getPropertyValue("--accent").trim()
          : undefined;
        const banner = buildAsciiBanner(term.cols, sysInfo, appVersion, accent || undefined);
        if (banner) {
          term.write(banner);
          // The frog over the cells the banner left blank for it: a still
          // picture, finer than characters can draw - the New Tab page's
          // frog at rest. Tied to its first line, so it scrolls with the
          // banner and goes when that leaves the scrollback (a session
          // restore brings back the text, not the frog).
          const place = frogPlacement(term.cols);
          const lineCount = banner.split("\r\n").length - 1;
          if (place) {
            term.write("", () => {
              if (disposed) return;
              // The cursor is on the row under the banner now.
              const marker = term.registerMarker(place.top - lineCount);
              const decoration = marker
                ? term.registerDecoration({ marker, x: place.col, width: FROG_WIDTH, height: FROG_HEIGHT })
                : undefined;
              decoration?.onRender((el) => {
                el.style.pointerEvents = "none";
                let canvas = el.querySelector("canvas");
                if (!canvas) {
                  canvas = document.createElement("canvas");
                  canvas.className = "terminal-frog";
                  el.appendChild(canvas);
                  frogCanvasRef.current = canvas;
                }
                const { clientWidth: width, clientHeight: height } = el;
                if (canvas.dataset.size === `${width}x${height}`) return;
                canvas.dataset.size = `${width}x${height}`;
                drawFrog(canvas, REST_POSE, width, height);
              });
            });
          }
        }
      }
      // With the banner parsed, the cursor is on the row the prompt will
      // start at.
      term.write("", () => {
        if (disposed) return;
        const anchor = measureAnchor();
        if (anchor) onAnchorRef.current?.(anchor);
      });

      let id: string;
      try {
        // Output is written as it arrives, even before `pty_spawn` resolves
        // (see spawnPty for why that window matters) - xterm's replies to
        // the shell's startup queries go through `onData`, which queues them
        // in `pendingInput` until the id is known.
        id = await spawnPty({
          cwd: cwdRef.current,
          cols: term.cols,
          rows: term.rows,
          shell: shellIdRef.current,
          profile: profileIdRef.current,
          tools: currentAgentToolsConfig(),
          onOutput: (data, seq) => {
            lastSeqRef.current = seq;
            if (!disposed) receive(data, seq);
          },
          onExit: (asked) => {
            if (ptyIdRef.current) forgetPty(ptyIdRef.current);
            unregisterControlRef.current?.();
            if (!disposed) setPtyEnded(true);
            if (!disposed) term.write(`\r\n[${t("terminal.exited")}]\r\n`);
            if (asked && !disposed) onShellExitRef.current?.();
          },
          onExt,
        });
      } catch (e) {
        if (!disposed) {
          term.write(`\r\n[${t("terminal.spawnFailed", { error: String(e) })}]\r\n`);
          // Nothing else will report in: don't leave the New Tab page
          // covering the error until its timeout.
          reportPromptShown();
        }
        return;
      }
      if (disposed) {
        killPty(id);
        return;
      }
      ptyIdRef.current = id;
      registerControl(id);
      seedDelegates(id);
      watchWriteErrors(id);
      onPtyReadyRef.current?.();
      ptySizeRef.current = { cols: term.cols, rows: term.rows };

      // An empty write's callback runs once everything queued before it has
      // been parsed - so the cursor position `writeSilently` reads afterwards
      // reflects the banner and any early shell output, not a stale row.
      term.write("", () => {
        if (disposed) return;
        // The pty was sized from whatever xterm measured at mount; if the
        // container hadn't been laid out yet that was a placeholder.
        refit();
        flushPendingInput(id);
        // Windows retitling (cmd.exe/PowerShell never do it on their own)
        // is set up at spawn time - see pty.rs's pty_spawn.
        // The start input waits for the prompt (see sendStartInput): a
        // prompt-looking cursor line once output settles, or a long quiet
        // for prompts this can't recognise, or a hard cap.
        if (runOnStartRef.current || typeOnStartRef.current) {
          const startedAt = performance.now();
          // wsl.exe can stay silent for seconds while the distro boots, so a
          // quiet stretch says nothing there: only a real prompt counts.
          const isWsl = (shellIdRef.current ?? "").startsWith("wsl");
          const startPoll = window.setInterval(() => {
            const now = performance.now();
            const idle = now - lastOutputAtRef.current;
            const ready =
              lastOutputAtRef.current > 0 &&
              ((idle > 60 && cursorLineLooksLikePrompt()) || (!isWsl && idle > 600));
            if (disposed) {
              clearStartupPoll(startPoll);
            } else if (ready || now - startedAt > (isWsl ? 10000 : 5000)) {
              clearStartupPoll(startPoll);
              sendStartInput();
            }
          }, 30);
          startupPolls.add(startPoll);
        }
        // Shells that never set a title: the prompt is up once the output
        // has gone quiet.
        const spawnedAt = performance.now();
        const poll = window.setInterval(() => {
          const now = performance.now();
          const quiet = lastOutputAtRef.current > 0 && now - lastOutputAtRef.current > 150;
          if (disposed || promptShownRef.current || now - spawnedAt > 3000) {
            clearStartupPoll(poll);
          } else if (quiet) {
            clearStartupPoll(poll);
            reportPromptShown();
          }
        }, 50);
        startupPolls.add(poll);
      });
    })();

    // Dragging a splitter (or resizing the window) changes the container on
    // every frame; each refit reflows xterm and makes a TUI redraw. Hold off
    // while a splitter drags, and coalesce the rest into a trailing refit.
    let pendingRefit = false;
    let refitTimer: number | null = null;
    // A container coming from 0x0 (tab shown again, window restored) is fitted
    // at once; only the changes after that are debounced.
    let lastW = 0;
    let lastH = 0;
    const resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[entries.length - 1]?.contentRect;
      const wasHidden = lastW === 0 || lastH === 0;
      if (rect) {
        lastW = rect.width;
        lastH = rect.height;
      }
      if (isLayoutBusy()) {
        pendingRefit = true;
        return;
      }
      if (wasHidden && lastW > 0 && lastH > 0) {
        if (refitTimer !== null) window.clearTimeout(refitTimer);
        refitTimer = null;
        refit();
        return;
      }
      if (refitTimer !== null) window.clearTimeout(refitTimer);
      refitTimer = window.setTimeout(() => {
        refitTimer = null;
        refit();
      }, 100);
    });
    resizeObserver.observe(containerRef.current);
    const unsubscribeDragEnd = onLayoutBusyEnd(() => {
      if (!pendingRefit) return;
      pendingRefit = false;
      refit();
    });
    // Back from sleep or from behind another window: frames and timers were
    // paused, so the grid may be stale (the layout moved meanwhile) and rows
    // may not have been painted - fit again and repaint everything.
    const unsubscribeResume = onResume(() => {
      refit();
      term.refresh(0, term.rows - 1);
    });

    return () => {
      disposed = true;
      for (const id of startupPolls) window.clearInterval(id);
      startupPolls.clear();
      unlistenWriteError?.();
      pendingInput.length = 0;
      pendingInputBytes = 0;
      removeServersOfTab(tabId);
      resizeObserver.disconnect();
      unsubscribeDragEnd();
      unsubscribeResume();
      if (refitTimer !== null) window.clearTimeout(refitTimer);
      titleDisposable.dispose();
      bufferDisposable.dispose();
      dataDisposable.dispose();
      writeDisposable.dispose();
      resizeDisposable.dispose();
      if (collapseSafetyRef.current) clearTimeout(collapseSafetyRef.current);
      collapseSafetyRef.current = null;
      // A silent navigation still in flight would fire finishNav (and its
      // settle poll) against the disposed terminal.
      const nav = navRef.current;
      if (nav) {
        clearTimeout(nav.safety);
        if (nav.timer) clearTimeout(nav.timer);
        navRef.current = null;
      }
      unregisterControlRef.current?.();
      unregisterControlRef.current = null;
      if (ptyIdRef.current && !releasedRef.current) killPty(ptyIdRef.current);
      term.dispose();
      xtermRef.current = null;
      fitAddonRef.current = null;
      serializeAddonRef.current = null;
    };
  }, []);

  // The agents panel and the History read the delegation state from here.
  useEffect(() => {
    if (delegation.delegates.length === 0) publishTabDelegation(tabId, null);
    else publishTabDelegation(tabId, { delegates: delegation.delegates, requests: delegation.requests, task: null, wslDistro, ended: ptyEnded });
  }, [tabId, delegation, wslDistro, ptyEnded]);
  useEffect(() => () => publishTabDelegation(tabId, null), [tabId]);

  // The pages this tab's delegates open (their own events reach no one when their tab is closed): live events only.
  useEffect(() => {
    let off: (() => void) | null = null;
    let gone = false;
    // The tracker captures the cwd: rebuilt when the tab's cwd changed.
    let trackCwd = cwdRef.current ?? "";
    let track = createAgentOpenTracker(trackCwd);
    void listen<{ chatId: string; event: ChatEvent }>("chat-event", (e) => {
      if (!delegationRef.current.delegates.some((d) => d.childChatId === e.payload.chatId)) return;
      const nowCwd = cwdRef.current ?? "";
      if (nowCwd !== trackCwd) {
        trackCwd = nowCwd;
        track = createAgentOpenTracker(trackCwd);
      }
      const open = track(e.payload.event);
      if (open) void routeAgentOpen(open, wslDistroRef.current, confirmRef.current, tabIdRef.current);
    }).then((stop) => (gone ? stop() : (off = stop)));
    return () => {
      gone = true;
      off?.();
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className="terminal-container"
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const term = xtermRef.current;
        const at = { clientX: e.clientX, clientY: e.clientY };
        const clipboardMenu = () => showMenu(at.clientX, at.clientY, [
          {
            label: t("edit.copy"),
            icon: MenuIcons.duplicate,
            disabled: !term?.hasSelection(),
            onSelect: () => {
              const selection = term?.getSelection();
              if (selection) navigator.clipboard.writeText(selection).catch(() => {});
              term?.clearSelection();
            },
          },
          {
            label: t("edit.paste"),
            icon: MenuIcons.paste,
            onSelect: () => {
              navigator.clipboard
                .readText()
                .then((text) => {
                  if (text) term?.paste(text);
                })
                .catch(() => {});
            },
          },
          { label: t("edit.selectAll"), icon: MenuIcons.selectAll, onSelect: () => term?.selectAll() },
          { label: "terminal-menu-separator", separator: true },
          { label: t("plugin.clearTerminal"), icon: MenuIcons.clear, onSelect: () => clearTerminal(term) },
        ]);
        // On a link (xterm shows the pointer cursor only while one is hovered): that link's menu.
        const hovered = term?.element?.querySelector(".xterm-cursor-pointer") ? hoverLinkRef.current : null;
        if (!hovered) return clipboardMenu();
        if ("target" in hovered) return pathMenu(at, hovered.target, hovered.line);
        if (/^https?:\/\//i.test(hovered.uri)) return linkMenu(at, hovered.uri);
        const parsed = /^file:\/\//i.test(hovered.uri) ? parsePathToken(hovered.uri) : null;
        if (!parsed) return clipboardMenu();
        void checkPath(parsed.path, liveCwdRef.current).then((target) => (target ? pathMenu(at, target, parsed.line) : clipboardMenu()));
      }}
      style={{
        display: hidden ? "none" : "flex",
        ...(terminalPalette ? (resolveTerminalPalette(terminalPalette, theme, contrast) as CSSProperties) : null),
      }}
    >
      {phoneSized && <div className="terminal-phone-banner">{t("terminal.phoneSized")}</div>}
      <div ref={hostRef} className="terminal-host" />
      <BrowserControlCards hostId={ptyIdState} terminal />
      <TerminalPeerCard
        peers={peers}
        hidden={hidden}
        onDismiss={() => setPeers(dismissTerminalPeers)}
        onInsert={() => {
          // Typed for the agent, never sent: the user presses Enter.
          const id = ptyIdRef.current;
          if (id) writePty(id, TERMINAL_READ_HINT);
          xtermRef.current?.focus();
        }}
      />
      <TerminalDelegateCard
        delegates={delegation.delegates}
        requests={delegation.requests}
        hidden={hidden}
        onOpen={(d) => onOpenDelegateRef.current?.(d, wslDistroRef.current)}
        onPermission={(childChatId, requestId, optionId) => {
          invoke("chat_permission", { chatId: childChatId, requestId, optionId }).catch(() => {});
        }}
        onAsk={(childChatId, requestId, action, content) => invoke<void>("chat_ask", { chatId: childChatId, requestId, action, content })}
      />
    </div>
  );
}));

TerminalView.displayName = "TerminalView";
