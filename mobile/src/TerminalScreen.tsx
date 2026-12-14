import { useCallback, useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";
import "./chat.css";
import { TERMINAL_VIEW } from "./ChatMenu";
import { agentName, shortCwd } from "./common";
import { t } from "./i18n";
import { lastInWindow } from "./homeSessions";
import { AgentsIcon, BoltIcon, CloseIcon, CopyIcon, FolderIcon, GlobeIcon, KeyboardIcon, PencilIcon } from "./icons";
import { SessionMenu, SessionTop, ToolsMenu, type MenuRow } from "./SessionTop";
import { interrupt, send, showToast, useRemoteSelector, useSupports, type ConnStatus, type Tab } from "./remote";
import { Browser } from "./Browser";
import { localLinkPage, parseTyped, type Page } from "./browserUrl";
import { pathAtCell, terminalFile } from "./termPaths";
import { TermActions } from "./TermActions";
import { TermAgents } from "./TermAgents";
import { DelegateStrip } from "./ChatDelegates";
import { dismissTermPeers, onTermOpen, termOpenPage, useTermBrowserConsents, useTermDelegates, useTermPeers } from "./termExt";
import { BrowserConsentBar } from "./ChatBrowserConsent";
import { ChatPeerCard, ChatPeerOut } from "./ChatPeer";
import { TERMINAL_READ_HINT } from "../../src/chat/peerMessage";
import { dismissTerminalPeers, shownTerminalPeers } from "../../src/terminal/terminalPeers";
import { TermFiles } from "./TermFiles";
import { openLink, TermLink } from "./TermLink";
import { TermKeyBar } from "./TermKeyBar";
import { encodeKey, encodeText, useModifiers, type Active, type NamedKey } from "./termModifiers";
import { tapFeedback } from "./haptics";
import { phoneFontSize } from "./termFont";
import { phoneTheme } from "./theme";
import { linkAtCell } from "./termLinks";
import { useTouchScroll } from "./termTouch";
import { useKeybarHeight, useTerminalViewport } from "./termViewport";
import { useReadyViews, viewFits, viewLabel } from "./viewCache";
import { useWide } from "./wide";
import { focusTerminal, useTerminal } from "./useTerminal";

/** Keeps the keyboard where it is while a button is tapped. */
const keepFocus = {
  onPointerDown: (e: React.PointerEvent) => e.preventDefault(),
  onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
};

const folderName = (cwd: string) => cwd.split(/[\\/]+/).filter(Boolean).pop() ?? cwd;

/** `embedded`: the wide layout's main card; its header owns the files, quick actions and menu, so only the terminal and its docked key bar (shown while `keys`) remain. `onChat` turns an agent's terminal into a chat shown with the given view (App opens it once it appears). */
export function TerminalScreen({ tab, status, onBack, onSwitch, onChat, embedded, keys, onOpenPage, onOpenFile, onOpenChat }: { tab: Tab; status: ConnStatus; onBack: () => void; onSwitch?: (ptyId: string) => void; onChat?: (ptyId: string, view: string) => void; embedded?: boolean; keys?: boolean; onOpenPage?: (page: Page) => void; /** Opens a text file of this terminal's folder (the tablet's file tab); without it, the files viewer shows it. */ onOpenFile?: (ptyId: string, path: string) => void; /** Opens a chat tab (a task the tab's agent delegated). */ onOpenChat?: (chatId: string) => void }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserPage, setBrowserPage] = useState<Page | null>(null);
  const canBrowse = useSupports("preview");
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const canRename = useSupports("rename");
  const canClose = useSupports("closeTab");
  const canChat = useSupports("terminalChat") && !!onChat;
  const [sessionOpen, setSessionOpen] = useState(false);
  const wide = useWide();
  const language = useRemoteSelector((s) => s.settings?.resolvedLanguage);
  const views = useReadyViews().filter((v) => viewFits(v, wide));
  const [draft, setDraft] = useState("");
  const cancelRename = useRef(false);
  const lastLink = useRef({ url: "", at: 0 });
  const { ptyId } = tab;
  const delegates = useTermDelegates(ptyId);
  const peers = shownTerminalPeers(useTermPeers(ptyId));
  const browserConsents = useTermBrowserConsents(ptyId);
  const settings = useRemoteSelector((s) => s.settings);
  // Counts, not the tabs array: a tabs message that changes neither re-renders nothing here.
  const othersWaiting = useRemoteSelector((s) => (s.tabs ?? []).filter((x) => x.cli && x.status === "waiting" && x.ptyId !== ptyId).length);
  const isLastInWindow = useRemoteSelector((s) => lastInWindow(tab.window, s.tabs ?? [], s.chats ?? []));
  const local = phoneTheme.use();
  // Only what the colors derive from: the terminal re-reads its theme when this changes, not on every settings echo.
  const themeKey = JSON.stringify([settings?.resolvedTheme, settings?.theme, settings?.palette, settings?.colors, settings?.terminalColors, local.enabled, local.theme, local.palette]);
  const localFont = phoneFontSize.use().size;
  const actions = useRemoteSelector((s) => s.actions);
  const { mods, tap, lock, consume, peek } = useModifiers();

  /** What the user types (soft keyboard or symbol keys): armed modifiers apply. */
  const onInput = useCallback((data: string) => send({ t: "input", ptyId, data: encodeText(data, consume()) }), [ptyId, consume]);

  /** A link was tapped: open it at once when the user opted out of the prompt, else ask in the sheet. */
  const onLink = useCallback(
    (url: string) => {
      const now = Date.now();
      if (lastLink.current.url === url && now - lastLink.current.at < 600) return;
      lastLink.current = { url, at: now };
      const page = canBrowse ? localLinkPage(url) : null;
      if (page) {
        if (onOpenPage) onOpenPage(page);
        else {
          setBrowserPage(page);
          setBrowserOpen(true);
        }
        return;
      }
      if (settings?.confirmLinkOpen === false) void openLink(url);
      else setLinkUrl(url);
    },
    [settings?.confirmLinkOpen, canBrowse, onOpenPage],
  );
  const { areaRef, hostRef, termRef, ended, atBottom, hasSelection, resetIme } = useTerminal({
    ptyId,
    status,
    fontSize: localFont ?? settings?.terminalFontSize,
    themeKey,
    onInput,
    onLink,
  });
  useTouchScroll(areaRef, termRef, ptyId);

  /** A symbol key from the key bar: the keyboard's line ends there, so later corrections can't reach past it. */
  const onBarText = useCallback(
    (data: string) => {
      resetIme();
      onInput(data);
    },
    [resetIme, onInput],
  );

  // The page never scrolls; the keyboard state comes from the viewport, so Back hiding the IME is noticed.
  const kbOpen = useTerminalViewport(
    screenRef,
    useCallback(() => termRef.current?.blur(), [termRef]),
  );
  useKeybarHeight(screenRef, barRef);

  const sendKey = (key: NamedKey) => {
    resetIme();
    const appCursor = termRef.current?.modes.applicationCursorKeysMode ?? false;
    send({ t: "input", ptyId, data: encodeKey(key, consume(), appCursor) });
  };

  /** A cursor-pad step: modifiers were snapshotted at drag start and stay armed for the whole drag. */
  const padKey = (key: NamedKey, a: Active) => {
    resetIme();
    const appCursor = termRef.current?.modes.applicationCursorKeysMode ?? false;
    send({ t: "input", ptyId, data: encodeKey(key, a, appCursor) });
  };

  const closeFiles = useCallback(() => setFilesOpen(false), []);
  const closeAgents = useCallback(() => setAgentsOpen(false), []);
  const closeActions = useCallback(() => setActionsOpen(false), []);
  const closeLink = useCallback(() => setLinkUrl(null), []);

  /** A path tapped in the output: a page the browser shows (html, pdf, images...) or the file as text. */
  function openPath(path: string): boolean {
    const file = terminalFile(path, tab.cwd);
    if (!file) return false;
    const page = file.previewable && canBrowse ? parseTyped(file.path, ptyId) : null;
    if (page) {
      if (onOpenPage) onOpenPage(page);
      else {
        setBrowserPage(page);
        setBrowserOpen(true);
      }
    } else if (onOpenFile) onOpenFile(ptyId, file.path);
    else send({ t: "read", ptyId, path: file.path });
    return true;
  }

  // A page the tab's agent asks to open (Flowcode's `open_in_browser` tool), like a link tapped in the output.
  const showPageRef = useRef<(page: Page) => void>(() => {});
  showPageRef.current = (page) => {
    if (onOpenPage) onOpenPage(page);
    else {
      setBrowserPage(page);
      setBrowserOpen(true);
    }
  };
  useEffect(() => {
    if (!canBrowse) return;
    return onTermOpen(ptyId, (open) => {
      const page = termOpenPage(open, ptyId, tab.cwd);
      if (page) showPageRef.current(page);
    });
  }, [ptyId, canBrowse, tab.cwd]);

  /** Types text as-is (no modifiers, never Enter), then hands the keyboard back to the terminal. */
  const typeText = useCallback(
    (text: string) => {
      resetIme();
      send({ t: "input", ptyId, data: text });
      setFilesOpen(false);
      focusTerminal(termRef.current);
    },
    [ptyId, termRef, resetIme],
  );

  /** A tap that lands on a link opens it instead of raising the keyboard. */
  function onAreaTap(e: React.MouseEvent) {
    const term = termRef.current;
    if (term?.hasSelection()) {
      term.clearSelection();
      return;
    }
    const screen = areaRef.current?.querySelector<HTMLElement>(".xterm-screen");
    if (term && screen) {
      // The rect already reflects an over-wide pty panned by the area's scrollLeft.
      const r = screen.getBoundingClientRect();
      const col = Math.floor(((e.clientX - r.left) / r.width) * term.cols);
      const row = Math.floor(((e.clientY - r.top) / r.height) * term.rows);
      if (col >= 0 && col < term.cols && row >= 0 && row < term.rows) {
        const buf = term.buffer.active;
        const url = linkAtCell(buf, buf.viewportY + row, col, term.cols);
        if (url) {
          tapFeedback();
          onLink(url);
          return;
        }
        const path = pathAtCell(buf, buf.viewportY + row, col);
        if (path && openPath(path)) {
          tapFeedback();
          return;
        }
      }
    }
    focusTerminal(term);
  }

  function toggleKeyboard() {
    if (kbOpen) termRef.current?.blur();
    else focusTerminal(termRef.current);
  }

  const answer = (data: string) => send({ t: "input", ptyId, data });

  /** Ends the title edit: Escape sets `cancelRename` before blurring, so it is dropped here. */
  function commitRename() {
    if (cancelRename.current) {
      cancelRename.current = false;
      setEditing(false);
      return;
    }
    const label = draft.trim();
    setEditing(false);
    if (label && label !== tab.label) send({ t: "rename", ptyId, label });
  }

  /** Closing the window's only tab would close the window, which the desktop refuses from a phone. */
  function closeThisTab() {
    if (!window.confirm(t("closeTerminalConfirm", { label: tab.label }))) return;
    send({ t: "closetab", ptyId });
    onBack();
  }

  const state = tab.status === "waiting" ? "waiting" : tab.status === "busy" ? "busy" : "idle";
  const stateText = state === "waiting" ? t("termStateWaiting") : state === "busy" ? t("termStateBusy") : t("termStateIdle");
  const cliName = tab.cli ? tab.cli[0].toUpperCase() + tab.cli.slice(1) : "";
  const showWait = tab.status === "waiting" && !!tab.cli;

  /** A non-terminal view was picked: the desktop turns the agent into a chat, which App opens once listed. */
  const pickView = (id: string) => {
    if (id === TERMINAL_VIEW || !onChat || tab.status === "busy") return;
    showToast(t("termChatWaiting"));
    onChat(ptyId, id);
  };

  const rename = () => {
    setDraft(tab.label);
    setEditing(true);
  };
  const sessionRows: MenuRow[] = canRename ? [{ label: t("rename"), icon: <PencilIcon />, run: rename }] : [];
  const toolRows: MenuRow[] = [
    { label: t("termMenuFiles"), icon: <FolderIcon />, run: () => setFilesOpen(true) },
    { label: t("termMenuActions"), icon: <BoltIcon />, run: () => setActionsOpen(true) },
  ];
  if (canBrowse) toolRows.push({ label: t("browser.menu"), icon: <GlobeIcon />, run: () => setBrowserOpen(true) });
  if (onSwitch) toolRows.push({ label: t("agents"), icon: <AgentsIcon />, run: () => setAgentsOpen(true), note: othersWaiting ? t("sessionWaiting", { n: othersWaiting }) : undefined });
  // With the keyboard up the pill is gone, and this is the on-screen way to lower it.
  if (kbOpen) toolRows.push({ label: t("hideKeyboard"), icon: <KeyboardIcon size={18} />, run: toggleKeyboard });
  toolRows.push({ label: t("termMenuInterrupt"), icon: <span className="st-c">^C</span>, run: () => interrupt(ptyId), danger: true });

  const keyBar = (
    <TermKeyBar
      barRef={barRef}
      open={embedded ? !!keys : kbOpen && !editing}
      mods={mods}
      onTap={tap}
      onLock={lock}
      onKey={sendKey}
      onText={onBarText}
      peek={peek}
      onPadKey={padKey}
      onPadDone={consume}
      trailing={
        embedded && (
          <>
            <button type="button" {...keepFocus} className="tm-k tm-int" onClick={() => interrupt(ptyId)}>
              {t("termMenuInterrupt")}
            </button>
            <button type="button" {...keepFocus} className="tm-k" aria-label={kbOpen ? t("hideKeyboard") : t("showKeyboard")} onClick={toggleKeyboard}>
              <KeyboardIcon size={18} />
            </button>
          </>
        )
      }
    />
  );

  const renameInput = (
    <input
      className="term-title-input"
      value={draft}
      autoFocus
      maxLength={128}
      enterKeyHint="done"
      aria-label={t("renameTerminal")}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          cancelRename.current = true;
          e.currentTarget.blur();
        }
      }}
      onBlur={commitRename}
    />
  );

  return (
    <div className={"screen term-screen" + (embedded ? " is-embedded" : " is-bare")} ref={screenRef}>
      {!embedded && (
        <SessionTop
          name={folderName(tab.cwd)}
          state={state}
          stateText={stateText}
          backLabel={t("back")}
          onBack={onBack}
          onSession={() => setSessionOpen(true)}
          center={editing ? renameInput : undefined}
          onTools={() => setToolsOpen(true)}
          toolsLabel={othersWaiting && onSwitch ? t("sessionToolsWaiting", { n: othersWaiting }) : t("sessionTools")}
          waiting={onSwitch ? othersWaiting : 0}
        >
          <SessionMenu
            open={sessionOpen}
            onClose={() => setSessionOpen(false)}
            title={tab.label}
            subtitle={`${tab.cli ? agentName(tab.cli) : t("sessionShell")} · ${stateText}`}
            path={shortCwd(tab.cwd)}
            views={tab.cli ? (canChat ? views.map((v) => ({ id: v.id, label: viewLabel(v, language) })) : []) : undefined}
            viewsDisabled={!canChat || tab.status === "busy"}
            view={TERMINAL_VIEW}
            onView={pickView}
            rows={sessionRows}
            closeRow={canClose && !isLastInWindow ? { label: t("closeTerminal"), icon: <CloseIcon />, run: closeThisTab, danger: true } : undefined}
          />
          <ToolsMenu open={toolsOpen} onClose={() => setToolsOpen(false)} rows={toolRows} />
        </SessionTop>
      )}
      <div className="term-card">
        <div className="term-body">
          <div className="term-area" ref={areaRef} onClick={onAreaTap}>
            {ended && <div className="ended">{t("ended")}</div>}
            <div ref={hostRef} className="term-host" />
          </div>
          {hasSelection && (
            <button
              type="button"
              className="term-copy"
              onPointerDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                const term = termRef.current;
                const text = term?.getSelection() ?? "";
                term?.clearSelection();
                if (text) void navigator.clipboard.writeText(text).then(tapFeedback, () => {});
              }}
            >
              <CopyIcon />
              {t("copy")}
            </button>
          )}
          {!atBottom && (
            <button
              type="button"
              className={"term-jump" + (kbOpen ? " kb" : "") + (!kbOpen && !embedded ? " pill" : "")}
              onPointerDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                termRef.current?.scrollToBottom();
              }}
            >
              {t("jumpToEnd")}
            </button>
          )}
          {!kbOpen && !embedded && (
            <div className="term-pill" role="toolbar" aria-label={t("termTools")}>
              <button type="button" aria-label={t("termMenuFiles")} onPointerDown={(e) => e.preventDefault()} onClick={() => setFilesOpen(true)}>
                <FolderIcon />
              </button>
              <i className="term-pill-sep" />
              <button
                type="button"
                aria-label={othersWaiting ? t("agentsWaitingAria", { n: othersWaiting }) : t("agents")}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => setAgentsOpen(true)}
              >
                <AgentsIcon />
                {othersWaiting > 0 && <b className="term-pill-badge">{othersWaiting}</b>}
              </button>
              <button type="button" className="term-pill-kb" aria-label={t("showKeyboard")} onPointerDown={(e) => e.preventDefault()} onClick={toggleKeyboard}>
                <KeyboardIcon size={21} />
              </button>
            </div>
          )}
          {!kbOpen && embedded && (
            <button type="button" className="term-fab" aria-label={t("showKeyboard")} onPointerDown={(e) => e.preventDefault()} onClick={toggleKeyboard}>
              <KeyboardIcon size={22} />
            </button>
          )}
        </div>
        <BrowserConsentBar consents={browserConsents} />
        {delegates.length > 0 && (
          <div className="term-dstrip">
            <DelegateStrip items={delegates} onOpen={onOpenChat} />
          </div>
        )}
        {(peers.incoming.length > 0 || peers.outgoing.length > 0) && (
          <div className="term-dstrip term-peers">
            {peers.incoming.map((peer) => (
              <ChatPeerCard key={peer.msgId} peer={peer} terminal onLink={onLink} />
            ))}
            <div className="term-peers-actions">
              {peers.incoming.some((p) => p.state === "queued") && (
                // Typed for the agent, never sent: the user presses Enter.
                <button type="button" className="chat-perm-btn is-primary" onClick={() => typeText(TERMINAL_READ_HINT)}>
                  {t("termPeerInsert")}
                </button>
              )}
              <button type="button" className="chat-perm-btn" onClick={() => dismissTermPeers(ptyId, dismissTerminalPeers)}>
                {t("termPeerDismiss")}
              </button>
            </div>
            {peers.outgoing.map((out) => (
              <ChatPeerOut key={out.msgId} out={out} onLink={onLink} />
            ))}
          </div>
        )}
        {showWait && (
          <div className="term-wait" role="status">
            <span>{t("termWaitBanner", { cli: cliName })}</span>
            <button type="button" className="yes" {...keepFocus} onClick={() => answer("1")}>
              {t("termYes")}
            </button>
            <button type="button" {...keepFocus} onClick={() => answer("")}>
              {t("termNo")}
            </button>
          </div>
        )}
        {embedded && keyBar}
      </div>
      {!embedded && keyBar}
      {browserOpen && canBrowse && <Browser ptyId={ptyId} initialPage={browserPage} onClose={() => { setBrowserOpen(false); setBrowserPage(null); }} />}
      {!embedded && <TermFiles tab={tab} open={filesOpen} onClose={closeFiles} onType={typeText} />}
      {!embedded && onSwitch && <TermAgents activePty={ptyId} open={agentsOpen} onClose={closeAgents} onOpenChat={onOpenChat} />}
      {!embedded && <TermActions tab={tab} actions={actions} open={actionsOpen} onClose={closeActions} />}
      <TermLink url={linkUrl} onClose={closeLink} />
    </div>
  );
}
