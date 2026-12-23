import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { TERMINAL_FONT } from "../terminal/terminalFont";
import { Terminal as XTerm } from "@xterm/xterm";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { FileLinkResolverContext, useOpenPath, usePathMenu, type PathTarget } from "../lib/fileLinks";
import { createPathLinkProvider } from "../terminal/pathLinkProvider";
import { useContextMenu } from "../context-menu/ContextMenuContext";
import { MenuIcons } from "../context-menu/menuIcons";
import { t, useI18n } from "../i18n";
import { useTheme } from "../themes/ThemeContext";
import { findPalette, resolveTerminalPalette } from "../themes/palettes";
import { readTermColors } from "../terminal/termColors";
import { useTerminalSettings } from "../terminal/TerminalSettingsContext";
import { useLinkMenu, useLinkTitle, useOpenLink } from "../terminal/useOpenLink";
import { defaultOpensChat } from "../agentViews/defaultView";
import { BrowserControlCards } from "../browser/BrowserControlCard";
import { applyBrowserConsent, BROWSER_CONSENT_METHOD, type BrowserConsentInfo } from "../browser/consentRemote";
import { onHostMessages, sendToHost, setFrontRemoteTerminal, useHost, useHostLink, type RemoteTerminalHandle } from "./remoteHosts";
import "@xterm/xterm/css/xterm.css";
import "../terminal/terminal.css";
import { flowOwnsKey } from "../web/flowSpace/flowState";
import "./remote-hosts.css";

/** The biggest grid taken from the host (a sanity bound on what the wire says). */
const MAX_COLS = 1000;
const MAX_ROWS = 500;
/** A line that is just an agent CLI name (the host re-checks it). */
const AGENT_LINE = /^(claude|codex|vibe|gemini|opencode|cline)(?:\.exe)?$/i;
/** onData this soon after a keystroke counts as typed, even while output is being parsed. */
const USER_INPUT_WINDOW_MS = 60;

interface RemoteTerminalViewProps {
  hostId: string;
  ptyId: string;
  /** This terminal is the one in front (its host and its tab). Out of sight it stops streaming. */
  visible: boolean;
  /** The folder the terminal was opened in: relative paths in its output resolve against it. */
  cwd?: string;
  /** The agent already running in this tab: a bare agent name typed in it is input for that agent, not a launch. */
  agentCli?: string;
}

/** A terminal of another PC: the same screen as there, typed into from here. While watched here it claims this view's grid
 * (as a phone does); the grid drawn is still the one the host reports (its snapshot and `resized` messages), top-left and
 * scrolled when bigger than the view (another viewer claimed later, or a host that clamps). */
export function RemoteTerminalView({ hostId, ptyId, visible, cwd, agentCli }: RemoteTerminalViewProps) {
  useI18n();
  const hostRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const openedRef = useRef(false);
  const syncRef = useRef<() => void>(() => {});
  const claimSizeRef = useRef<() => void>(() => {});
  const [ended, setEnded] = useState(false);
  // The consent cards of the terminal's agent browser use, mirrored by the host while the stream is open.
  const [consents, setConsents] = useState<BrowserConsentInfo[]>([]);
  useEffect(() => {
    setConsents([]);
    return onHostMessages(hostId, (msgs) => {
      for (const m of msgs) if (m.t === "ext" && m.ptyId === ptyId && m.method === BROWSER_CONSENT_METHOD) setConsents((prev) => applyBrowserConsent(prev, m.params));
    });
  }, [hostId, ptyId]);
  const { show } = useContextMenu();
  const { theme, paletteId, terminalPaletteId, contrast } = useTheme();
  const terminalPalette = terminalPaletteId ? findPalette(terminalPaletteId) : undefined;
  const { fontSize } = useTerminalSettings();
  const hostInfo = useHost(hostId);
  const online = hostInfo?.status === "online";
  const typedAgentRef = useRef(false);
  typedAgentRef.current = !!hostInfo?.caps.includes("typedAgent");
  const agentCliRef = useRef(agentCli);
  agentCliRef.current = agentCli;
  const link = useHostLink(hostId);
  const linkRef = useRef(link);
  const wasVisible = useRef(false);
  const wantOpen = visible && online;
  const wantOpenRef = useRef(wantOpen);
  wantOpenRef.current = wantOpen;
  const openLink = useOpenLink();
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;
  // Paths in the output: found as in a local terminal, but the other PC's disk says whether they exist (the resolver of RemoteLinks), and a click opens its read-only viewer.
  const resolver = useContext(FileLinkResolverContext);
  const resolverRef = useRef(resolver);
  resolverRef.current = resolver;
  const cwdRef = useRef(cwd ?? null);
  cwdRef.current = cwd ?? null;
  const openPath = useOpenPath();
  // The link under the pointer: a right click on it opens its menu (as in a local terminal).
  const hoverLinkRef = useRef<{ uri: string } | { target: PathTarget; line?: number } | null>(null);
  const linkMenu = useLinkMenu();
  const linkTitle = useLinkTitle();
  const linkTitleRef = useRef(linkTitle);
  linkTitleRef.current = linkTitle;
  const pathMenu = usePathMenu();
  const pathClickRef = useRef<(event: MouseEvent, target: PathTarget, line?: number) => void>(() => {});
  pathClickRef.current = (event, target, line) => {
    if (event.button === 0) openPath(event, target, line);
  };
  // What the app's copy / paste / clear shortcuts do while this terminal is the one on screen.
  const handle = useMemo<RemoteTerminalHandle>(
    () => ({
      copySelection: () => {
        const selection = termRef.current?.getSelection();
        if (selection) navigator.clipboard.writeText(selection).catch(() => {});
      },
      paste: () => {
        navigator.clipboard
          .readText()
          .then((text) => text && termRef.current?.paste(text))
          .catch(() => {});
      },
      clear: () => termRef.current?.clear(),
    }),
    [],
  );
  useEffect(() => {
    setFrontRemoteTerminal(handle, visible);
    return () => setFrontRemoteTerminal(handle, false);
  }, [handle, visible]);

  useEffect(() => {
    const container = containerRef.current;
    const el = hostRef.current;
    if (!container || !el) return;
    const term = new XTerm({
      cursorBlink: true,
      fontSize,
      fontFamily: TERMINAL_FONT,
      theme: readTermColors(container),
      allowProposedApi: true,
      minimumContrastRatio: 4.5,
    });
    // OSC 8 hyperlinks: http(s) only, through the app's own link menu - never xterm's default confirm() + window.open.
    const hoverUri = {
      hover: (_e: MouseEvent, uri: string) => {
        hoverLinkRef.current = { uri };
        el.title = linkTitleRef.current(uri);
      },
      leave: () => {
        hoverLinkRef.current = null;
        el.removeAttribute("title");
      },
    };
    term.options.linkHandler = { activate: (event, uri) => openLinkRef.current(event, uri), ...hoverUri };
    // Plain addresses in the text (its dev servers go through the tunnel, see LinkRewriteContext); only the left button opens them.
    term.loadAddon(new WebLinksAddon((event, uri) => event.button === 0 && openLinkRef.current(event, uri), hoverUri));
    term.registerLinkProvider(
      createPathLinkProvider(
        () => term.buffer.active,
        (path) => resolverRef.current?.(path, cwdRef.current) ?? Promise.resolve(null),
        (event, target, line) => pathClickRef.current(event, target, line),
        (hit) => (hoverLinkRef.current = hit),
      ),
    );
    term.open(el);
    // Right click = our menu only, never also a mouse event to an app capturing the mouse (see Terminal.tsx).
    const keepRightClick = (e: MouseEvent) => {
      if (e.button === 2 && term.modes.mouseTrackingMode !== "none") e.stopPropagation();
    };
    el.addEventListener("mousedown", keepRightClick, true);
    el.addEventListener("mouseup", keepRightClick, true);
    termRef.current = term;
    let disposed = false;

    // Same keys as the local terminal: Ctrl+V pastes natively, Ctrl+C copies a selection.
    term.attachCustomKeyEventHandler((e) => {
      // Inside Flow, Ctrl J / Ctrl K / Alt N belong to Flow: not a byte for the program.
      if (flowOwnsKey(e)) return false;
      const key = e.key.toLowerCase();
      const ctrlOnly = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
      if ((ctrlOnly && key === "v") || (e.key === "Insert" && e.shiftKey && !e.ctrlKey)) return false;
      if (ctrlOnly && key === "c" && term.hasSelection()) {
        if (e.type === "keydown") {
          e.preventDefault();
          navigator.clipboard.writeText(term.getSelection()).catch(() => {});
          term.clearSelection();
        }
        return false;
      }
      return true;
    });

    const measured = () => container.clientWidth > 0 && container.clientHeight > 0;
    // The grid this view fits (as the phone does): claimed on open and on every resize, so the host's pty takes this
    // screen's size while it is watched here (the host gives its own back once the stream closes). The grid actually
    // drawn is still the one the host reports (snapshot, `resized`): another viewer may have claimed later.
    const fitGrid = (): { cols: number; rows: number } | null => {
      if (!measured()) return null;
      let cell: { width: number; height: number } | undefined;
      let scrollBar = 0;
      try {
        const core = (term as unknown as { _core: { _renderService: { dimensions: { css: { cell: { width: number; height: number } } } }; viewport?: { scrollBarWidth?: number } } })._core;
        cell = core._renderService.dimensions.css.cell;
        scrollBar = core.viewport?.scrollBarWidth ?? 0;
      } catch {
        return null;
      }
      if (!cell || !(cell.width > 0) || !(cell.height > 0)) return null;
      const style = getComputedStyle(container);
      const width = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - scrollBar;
      const height = container.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const cols = Math.floor(width / cell.width);
      const rows = Math.floor(height / cell.height);
      return cols >= 10 && rows >= 3 ? { cols: Math.min(cols, MAX_COLS), rows: Math.min(rows, MAX_ROWS) } : null;
    };
    let claimed: { cols: number; rows: number } | null = null;
    let claimTimer = 0;
    const claimSize = () => {
      clearTimeout(claimTimer);
      claimTimer = window.setTimeout(() => {
        if (disposed || !openedRef.current) return;
        const grid = fitGrid();
        if (!grid || (claimed && claimed.cols === grid.cols && claimed.rows === grid.rows)) return;
        claimed = grid;
        void sendToHost(hostId, { t: "resize", ptyId, cols: grid.cols, rows: grid.rows });
      }, 120);
    };
    claimSizeRef.current = claimSize;
    const applyGrid = (cols: number, rows: number) => {
      if (!(cols > 0) || !(rows > 0)) return;
      const c = Math.min(cols, MAX_COLS);
      const r = Math.min(rows, MAX_ROWS);
      if (term.cols !== c || term.rows !== r) term.resize(c, r);
      revealCursor();
    };
    // Opens or closes the stream so it matches whether anybody is looking. The open claims this view's size.
    const sync = () => {
      if (disposed) return;
      if (wantOpenRef.current && !openedRef.current) {
        if (!measured()) return;
        openedRef.current = true;
        claimed = fitGrid();
        void sendToHost(hostId, claimed ? { t: "open", ptyId, cols: claimed.cols, rows: claimed.rows } : { t: "open", ptyId });
      } else if (!wantOpenRef.current && openedRef.current) {
        openedRef.current = false;
        claimed = null;
        void sendToHost(hostId, { t: "close", ptyId });
      }
    };
    syncRef.current = sync;

    // While remote output is parsed xterm may answer terminal queries (device
    // attributes, cursor position...). The other PC's own terminal already
    // answered them, so a second reply would reach the shell as junk: drop
    // onData emitted during a write, unless the user is typing right now.
    let writing = 0;
    let userUntil = 0;
    let lineBuffer = "";
    // The host's grid can be taller than this view (drawn top-left, scrolled): keep the cursor row in sight - where a
    // full-screen agent has its prompt, at the bottom - unless the user scrolled it away; typing brings it back.
    let followCursor = true;
    let ownScroll = false;
    let revealFrame = 0;
    const cursorBox = () => {
      const rowHeight = el.scrollHeight / term.rows;
      const top = term.buffer.active.cursorY * rowHeight;
      return { top, bottom: top + rowHeight };
    };
    const revealCursor = () => {
      if (revealFrame) return;
      revealFrame = requestAnimationFrame(() => {
        revealFrame = 0;
        if (disposed || !followCursor || container.clientHeight === 0) return;
        const { top, bottom } = cursorBox();
        let next = container.scrollTop;
        if (bottom > next + container.clientHeight) next = bottom - container.clientHeight;
        if (top < next) next = top;
        if (Math.abs(next - container.scrollTop) < 1) return;
        ownScroll = true;
        container.scrollTop = next;
      });
    };
    const onScroll = () => {
      if (ownScroll) {
        ownScroll = false;
        return;
      }
      const { top, bottom } = cursorBox();
      followCursor = top >= container.scrollTop - 1 && bottom <= container.scrollTop + container.clientHeight + 1;
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    const markUser = () => {
      userUntil = performance.now() + USER_INPUT_WINDOW_MS;
      followCursor = true;
    };
    const ta = term.textarea;
    const userEvents = ["keydown", "keypress", "input", "paste", "compositionend"] as const;
    userEvents.forEach((n) => ta?.addEventListener(n, markUser, true));
    const write = (d: string) => {
      writing++;
      term.write(d, () => {
        writing--;
        revealCursor();
      });
    };
    const data = term.onData((d) => {
      if (writing > 0 && performance.now() > userUntil) return;
      if (!openedRef.current) return;
      // Shadow of the line being typed (as in Terminal.tsx): an Enter on a bare agent name goes to the host as `typedagent` when chat is the default view here.
      if (d === "\r") {
        const line = lineBuffer.trim();
        lineBuffer = "";
        if (AGENT_LINE.test(line) && !agentCliRef.current && typedAgentRef.current && defaultOpensChat()) {
          void sendToHost(hostId, { t: "typedagent", ptyId, line });
          return;
        }
      } else if (d.charCodeAt(0) !== 0x1b) {
        for (const ch of d) {
          if (ch === "\r" || ch === "\n") lineBuffer = "";
          else if (ch === "\x7f" || ch === "\b") lineBuffer = lineBuffer.slice(0, -1);
          else if (ch >= " ") lineBuffer += ch;
        }
      }
      void sendToHost(hostId, { t: "input", ptyId, data: d });
    });

    const ro = new ResizeObserver(() => {
      sync();
      claimSize();
      revealCursor();
    });
    ro.observe(container);

    // A snapshot replaces the screen: reset only once writes queued before it are applied, and hold the output that arrives meanwhile so it lands after.
    let held: string[] | null = null;
    let snapGen = 0;
    // A `resized` that arrives while a snapshot is being applied lands after it.
    let pendingGrid: { cols: number; rows: number } | null = null;
    const off = onHostMessages(hostId, (msgs) => {
      for (const m of msgs) {
        if (m.t === "snapshot" && m.ptyId === ptyId) {
          const gen = ++snapGen;
          const held0: string[] = (held = []);
          term.write("", () => {
            if (disposed || gen !== snapGen) return;
            applyGrid(m.cols, m.rows);
            lineBuffer = "";
            term.reset();
            write(m.data);
            held = null;
            held0.forEach(write);
            if (pendingGrid) applyGrid(pendingGrid.cols, pendingGrid.rows);
            pendingGrid = null;
            setEnded(false);
          });
        } else if (m.t === "resized" && m.ptyId === ptyId) {
          // Writes queued before it are applied first, so the grid changes at the same point in the stream as on the host.
          if (held) pendingGrid = { cols: m.cols, rows: m.rows };
          else term.write("", () => !disposed && applyGrid(m.cols, m.rows));
        } else if (m.t === "output" && m.ptyId === ptyId) {
          if (held) held.push(m.data);
          else write(m.data);
        } else if (m.t === "exit" && m.ptyId === ptyId) {
          setEnded(true);
        }
      }
    });

    sync();
    return () => {
      disposed = true;
      off();
      data.dispose();
      userEvents.forEach((n) => ta?.removeEventListener(n, markUser, true));
      ro.disconnect();
      container.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(revealFrame);
      clearTimeout(claimTimer);
      syncRef.current = () => {};
      claimSizeRef.current = () => {};
      if (openedRef.current) void sendToHost(hostId, { t: "close", ptyId });
      openedRef.current = false;
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, ptyId]);

  // In or out of sight, or the link coming back (the server forgot its streams then): open or close; focus only when it comes into view, not when the link toggles.
  useEffect(() => {
    if (!online || linkRef.current !== link) openedRef.current = false;
    linkRef.current = link;
    const takeFocus = visible && !wasVisible.current;
    wasVisible.current = visible;
    const id = requestAnimationFrame(() => {
      syncRef.current();
      if (takeFocus) termRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [wantOpen, visible, online, link]);

  // A new font size changes how many cells fit here: the claimed grid follows.
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.fontSize = fontSize;
    claimSizeRef.current();
  }, [fontSize]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (termRef.current && containerRef.current) termRef.current.options.theme = readTermColors(containerRef.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [theme, paletteId, terminalPaletteId, contrast]);

  return (
    <div
      ref={containerRef}
      className="terminal-container remote-terminal"
      style={{ display: visible ? "flex" : "none", overflow: "auto", alignItems: "flex-start", ...(terminalPalette ? (resolveTerminalPalette(terminalPalette, theme, contrast) as CSSProperties) : null) }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const term = termRef.current;
        // On a link (xterm shows the pointer cursor only while one is hovered): that link's menu.
        const hovered = term?.element?.querySelector(".xterm-cursor-pointer") ? hoverLinkRef.current : null;
        if (hovered && "target" in hovered) return pathMenu(e, hovered.target, hovered.line);
        if (hovered && /^https?:\/\//i.test(hovered.uri)) return linkMenu(e, hovered.uri);
        show(e.clientX, e.clientY, [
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
                .then((text) => text && term?.paste(text))
                .catch(() => {});
            },
          },
        ]);
      }}
    >
      <div ref={hostRef} className="terminal-host" />
      <BrowserControlCards
        hostId={null}
        terminal
        remote={{
          consents: hostInfo?.caps.includes("browserConsent") ? consents : [],
          answer: (consentId, choice) => void sendToHost(hostId, { t: "browserconsent", consentId, choice }),
        }}
      />
      {ended && <div className="remote-terminal-ended">{t("remoteHosts.terminalClosed")}</div>}
    </div>
  );
}
