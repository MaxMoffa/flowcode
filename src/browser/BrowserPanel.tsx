import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import { cliName, type AgentCli } from "../agents/cliInfo";
import { basename, parentPath } from "../lib/path";
import { pluginFileUrl } from "../../shared/agentViewBridge";
import { useBrowserSettings } from "./browserSettings";
import { ControlBar, ControlRing, controlAgentName } from "./BrowserControlBar";
import { handOverPage, releasePage, resumePage, useControlOwners, watchControlledPage } from "./control";
import { BrowserStatusPage } from "./BrowserStatusPage";
import { focusBrowserDiagnosisTab, openBrowserDiagnosisChat, openBrowserTerminal } from "./browserDiagnosis";
import { portOfUrl } from "./statusPageModel";
import {
  activatePage,
  closePage,
  closePages,
  convertPageToPdf,
  dismissBlockedPage,
  getBrowser,
  goBack,
  goForward,
  isLocalUrl,
  isPdfTarget,
  navigatePage,
  normalizeLocalUrl,
  normalizeTypedUrl,
  openPopupFromPage,
  openUrlInPreview,
  openUrlOnMirrorHost,
  pageLoadFinished,
  pageLoadStarted,
  restorePages,
  retryFailedPage,
  setBrowserOpen,
  setPageError,
  setPageFavicon,
  setPageTitle,
  setServerAlive,
  syncPageUrl,
  useBrowser,
  type ClosedPages,
  type PreviewPage,
} from "./browserStore";
import { nativeView, onNativeError, onNativeLoad, onNativeNavigated, onNativeNewWindow, onNativeTitle, useNativeBrowserView, useNativeThemeBackground } from "./nativeView";
import { useViewportCovered } from "./useViewportCovered";
import { useUnderlay, useUnderlayMode } from "./useUnderlay";
import { holesKey } from "./holesDecision";
import type { PresenceState } from "../hooks/usePresence";
import { useExitGhost } from "../hooks/useExitGhost";
import { DUR_OUT } from "../lib/motion";
import { DownloadsBar, DownloadsButton, DownloadsPopover, useDownloads } from "./BrowserDownloads";
import { remotePageOf, useRemoteEnds, type RemotePage } from "./remotePages";
import { RemoteChip, RemotePopover } from "./RemotePageInfo";
import { connectHost, hostNameOf, remoteShortcuts, setActiveHost, useHosts } from "../remoteHosts/remoteHosts";
import { MonitorIcon } from "../remoteHosts/HostSelector";
import { tunnelUrl } from "../remoteHosts/remoteTunnel";
import { loopbackPort } from "../../shared/loopback";
import { readBool, writeBool } from "../lib/storage";
import { setNativeViewLive } from "./nativeLive";
import { prewarmMenuPopup } from "../context-menu/menuPopupClient";
import { isWeb } from "../web/isWeb";
import { directOf, displayOf, frameSrc, isPortPage, pageUrlOf } from "../web/framePreview";
import { openExternal as openWebExternal } from "../web/openExternal";
import "./browser-panel.css";
import "./browser-control.css";

const PdfViewer = lazy(() => import("./PdfViewer"));
const ImageFileViewer = lazy(() => import("./ImageFileViewer"));
const isImagePath = (path: string) => /\.(?:png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(path);

/** How often the active artifact's mtime is read for the auto-reload. */
const MTIME_POLL_MS = 1500;
/** How often the detected servers are probed for the live dot. */
const PROBE_POLL_MS = 4000;
/** A page that never reports `loaded` (a dead server) must not leave the bar running. */
const LOAD_TIMEOUT_MS = 20_000;
/** `loading` while the PDF viewer works: not a host load sequence. */
const PDF_LOADING = -1;
/** `loading` while a native page view loads (its own started / finished events). */
const NATIVE_LOADING = -2;
const TOAST_MS = 4000;
const CLOSED_TOAST_MS = 6000;
/** Strip at the bottom the native view leaves free while the toast shows. */
const TOAST_INSET = 44;
/** The freeze frame is dropped this long after the overlay left, whether or not the view reported back. */
const FREEZE_FALLBACK_MS = 800;
/** A snapshot taken early (right click outside the viewport) is reused by the cover this long. */
const SPEC_SNAPSHOT_MS = 1000;
/** Height of the strip under a page an agent drives (see BrowserControlBar). */
const CONTROL_BAR_INSET = 44;
/** The native view leaves this many px around it for the ring. */
const CONTROL_RING = 2;

/** Favicon per origin (null: none), so a site is asked once. */
const faviconCache = new Map<string, string | null>();
const faviconPending = new Set<string>();
const FAVICON_CACHE_MAX = 200;

function requestFavicon(pageId: string, url: string) {
  if (isLocalUrl(url)) return;
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return;
  }
  if (faviconCache.has(origin)) {
    setPageFavicon(pageId, faviconCache.get(origin) ?? null);
    return;
  }
  if (faviconPending.has(origin)) return;
  faviconPending.add(origin);
  void nativeView
    .favicon(url)
    .catch(() => null)
    .then((icon) => {
      faviconCache.set(origin, icon ?? null);
      // Capped: the oldest origin goes first (Map keeps insertion order).
      if (faviconCache.size > FAVICON_CACHE_MAX) faviconCache.delete(faviconCache.keys().next().value as string);
      faviconPending.delete(origin);
      for (const p of getBrowser().pages) {
        if (p.kind !== "url") continue;
        try {
          if (new URL(p.url).origin === origin) setPageFavicon(p.id, icon ?? null);
        } catch {
          /* not an address */
        }
      }
    });
}

const svg = (children: ReactNode, size?: number) => (
  <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const GlobeIcon = ({ size }: { size?: number }) =>
  svg(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </>,
    size,
  );
const BackIcon = () => svg(<path d="M15 18l-6-6 6-6" />);
const ForwardIcon = () => svg(<path d="M9 18l6-6-6-6" />);
const ReloadIcon = () =>
  svg(
    <>
      <path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" />
      <path d="M21 3v5h-5" />
    </>,
  );
const ExternalIcon = ({ size }: { size?: number }) =>
  svg(
    <>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </>,
    size,
  );
const CloseIcon = ({ size }: { size?: number }) => svg(<path d="M6 6l12 12M18 6L6 18" />, size);
const FileIcon = () =>
  svg(
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </>,
  );
const ImageIcon = () => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="1.5" /><path d="m4 18 5-5 4 4 3-3 4 4" /></>);
const PdfIcon = () =>
  svg(
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
      <path d="M8 17v-4h1.3a1.2 1.2 0 0 1 0 2.4H8M12 13v4h.8a2 2 0 0 0 0-4zM16.5 17v-4h1.8" strokeWidth="1.2" />
    </>,
  );
const AgentIcon = () => svg(<path d="M5 20c0-4 3-6 7-6s7 2 7 6M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8" />);
const MoreIcon = () => svg(<path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="2.6" />);
const CopyIcon = () =>
  svg(
    <>
      <rect x="8" y="8" width="12" height="12" rx="2" />
      <path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" />
    </>,
  );
const DevToolsIcon = () => svg(<path d="M8 9l-4 3 4 3M16 9l4 3-4 3M13 6l-2 12" />);
const TrashIcon = () => svg(<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />);
const PopupIcon = () =>
  svg(
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 9h18" />
    </>,
  );
const PlusIcon = () => svg(<path d="M12 5v14M5 12h14" />);
const ServerIcon = () =>
  svg(
    <>
      <rect x="4" y="4" width="16" height="7" rx="2" />
      <rect x="4" y="13" width="16" height="7" rx="2" />
      <path d="M8 7.5h.01M8 16.5h.01" />
    </>,
  );

/** The "how a page of another PC gets here" popover opened by itself once. */
const REMOTE_SEEN_KEY = "flowcode.browser.remoteSeen";
/** How long after the page is in: the native view may take the focus while it settles, which closes popovers. */
const REMOTE_INTRO_MS = 900;

/** The address a page really loads from, when it has one. */
const pageAddress = (page: PreviewPage): string | null => (page.kind === "url" ? page.url : page.kind === "pdf" && /^https?:\/\//i.test(page.src) ? page.src : null);

/** The address split the way the field shows it: a bold part and a muted one. A page of another PC shows that PC's address, not our end of the tunnel. */
function describePage(page: PreviewPage, remote: RemotePage | null): { bold: string; muted: string; full: string } {
  if (remote?.port === null) return { bold: basename(remote.address), muted: remote.address.includes("/") ? parentPath(remote.address) : "", full: remote.address };
  if (page.kind === "file") return { bold: basename(page.path), muted: parentPath(page.path), full: page.path };
  if (page.kind === "pdf" && !/^https?:\/\//i.test(page.src)) return { bold: basename(page.src), muted: parentPath(page.src), full: page.src };
  const url = remote?.address ?? (page.kind === "pdf" ? page.src : page.url);
  // Web build: a file of the host's tunnels shows as its path, a dev server as `localhost:<port>`.
  const shown = isWeb ? displayOf(url) : url;
  if (shown !== url && !/^https?:\/\//i.test(shown)) return { bold: basename(shown), muted: shown.includes("/") ? parentPath(shown) : "", full: url };
  try {
    const u = new URL(shown);
    return { bold: u.host, muted: u.pathname + u.search + u.hash, full: url };
  } catch {
    return { bold: url, muted: "", full: url };
  }
}

/** A page's name in the tab list: the file name, or the site plus its last path segment. */
function tabLabel(page: PreviewPage, remote: RemotePage | null): string {
  if (page.kind === "file") return basename(page.path);
  if (page.kind === "url" && page.title) return page.title;
  if (page.kind === "pdf" && !/^https?:\/\//i.test(page.src)) return basename(page.src);
  if (remote?.port === null) return basename(remote.address);
  const url = remote?.address ?? (page.kind === "pdf" ? page.src : page.url);
  if (isWeb) {
    const shown = displayOf(url);
    if (shown !== url && !/^https?:\/\//i.test(shown)) return basename(shown);
  }
  try {
    const u = new URL(url);
    const site = isLocalUrl(url) ? `localhost:${u.port}` : u.hostname.replace(/^www\./, "");
    const last = u.pathname.split("/").filter(Boolean).pop();
    return last ? `${site} · ${decodeURIComponent(last)}` : site;
  } catch {
    return url;
  }
}

/** A page's badge: the kind icon for files, a server for local addresses, the favicon of a site
 * (a lettered square until it is known). */
const TabBadge = memo(function TabBadge({ page }: { page: PreviewPage }) {
  if (page.kind === "file") return <span className="browser-tabs-badge is-icon">{isImagePath(page.path) ? <ImageIcon /> : <FileIcon />}</span>;
  const url = page.kind === "pdf" ? page.src : page.url;
  if (page.kind === "pdf" && !/^https?:\/\//i.test(url)) return <span className="browser-tabs-badge is-icon"><PdfIcon /></span>;
  if (isLocalUrl(url)) return <span className="browser-tabs-badge is-local"><ServerIcon /></span>;
  // Web build: a chat's or page's file served by the host.
  if (isWeb && frameSrc(url) !== null && !isPortPage(url)) return <span className="browser-tabs-badge is-icon"><FileIcon /></span>;
  if (page.kind === "url" && page.favicon) {
    return (
      <span className="browser-tabs-badge is-fav">
        <img src={page.favicon} alt="" draggable={false} />
      </span>
    );
  }
  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    /* keep the raw text */
  }
  let hue = 0;
  for (const c of host) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className="browser-tabs-badge" style={{ background: `hsl(${hue} 42% 64%)` }}>
      {(host[0] ?? "?").toUpperCase()}
    </span>
  );
});

/** A popover next to its button closes on a click elsewhere, on Escape, and when a page frame takes focus
 * (a click inside a frame never reaches this document, it only blurs the window). */
function usePopoverDismiss(
  open: boolean,
  close: () => void,
  popRef: RefObject<HTMLElement | null>,
  buttonRef: RefObject<HTMLElement | null>,
  /** Escape goes here first: true when it was consumed (a nested menu closed), so `close` is skipped. */
  escapeFirst?: () => boolean,
) {
  const closeRef = useRef(close);
  closeRef.current = close;
  const escapeRef = useRef(escapeFirst);
  escapeRef.current = escapeFirst;
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape also closes the panel when it is an overlay: this one is for the popover only.
      e.stopPropagation();
      if (escapeRef.current?.()) return;
      closeRef.current();
      buttonRef.current?.focus();
    };
    const onBlur = () => closeRef.current();
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, popRef, buttonRef]);
}

/** The preview panel: files, artifacts and PDFs in a sandboxed host page on its own origin
 * (`flowcode-preview://`, so the app's CSP never opens up to the web), web and localhost pages
 * in native child webviews (src/browser/nativeView.ts) that paint above the DOM. */
export function BrowserPanel({ dragging, motion = "open" }: { dragging: boolean; motion?: PresenceState }) {
  const { pages, activeId, servers } = useBrowser();
  const { artifactScripts, autoReloadArtifacts, control: controlSetting, pauseOnUser } = useBrowserSettings();
  const controlOwners = useControlOwners();
  const page = pages.find((p) => p.id === activeId) ?? null;
  // Which pages are another PC's. While that PC is away its port may have gone to a server of this one.
  const remoteEnds = useRemoteEnds();
  const hosts = useHosts();
  const remoteOf = (url: string | null): RemotePage | null => {
    const found = url === null ? null : remotePageOf(url, remoteEnds);
    const host = found && hosts.find((h) => h.id === found.hostId);
    if (!found || !host) return null;
    return host.status !== "online" && servers.some((s) => s.port === found.local) ? null : found;
  };
  const pageUrl = page ? pageAddress(page) : null;
  const remote = remoteOf(pageUrl);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const remoteRef = useRef<HTMLDivElement>(null);
  const remoteButtonRef = useRef<HTMLButtonElement>(null);

  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadSequence = useRef(0);
  const [readyHost, setReadyHost] = useState<{ url: string; source: Window } | null>(null);
  const [loading, setLoading] = useState<number | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // The typed address opens a new page instead of navigating the current one.
  const [newTab, setNewTab] = useState(false);
  const [tabsOpen, setTabsOpen] = useState(false);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  // The drawer and its scrim slide/fade out as copies (useExitGhost); tabsRef still tracks the live one.
  const scrimGhost = useExitGhost<HTMLDivElement>(DUR_OUT[3]);
  const drawerGhost = useExitGhost<HTMLDivElement>(DUR_OUT[3]);
  const drawerRef = useCallback(
    (el: HTMLDivElement | null) => {
      tabsRef.current = el;
      if (!el) return;
      const leave = drawerGhost(el);
      return () => {
        tabsRef.current = null;
        leave?.();
      };
    },
    [drawerGhost],
  );
  const tabsButtonRef = useRef<HTMLButtonElement>(null);
  const [tabsFilter, setTabsFilter] = useState<"all" | "page" | "file" | "agent">("all");
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  // The last "close several" with its way back.
  const [closedToast, setClosedToast] = useState<{ snapshot: ClosedPages; agents: number } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  // "Fai controllare all'agente": the list of agents to hand the page to is open.
  const [handOpen, setHandOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const downloadItems = useDownloads();
  const [dlOpen, setDlOpen] = useState(false);
  const dlRef = useRef<HTMLDivElement>(null);
  const dlButtonRef = useRef<HTMLButtonElement>(null);
  // The list empties (cleared): its button is gone, so the popover goes with it.
  const dlShown = dlOpen && downloadItems.length > 0;
  const viewportRef = useRef<HTMLDivElement>(null);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  // A page opened by another page's popup: the notice with the way back.
  const [toast, setToast] = useState<{ sourceId: string; host: string } | null>(null);
  // An agent was asked to look into a failed page: the notice with the way to its chat.
  const [diagToast, setDiagToast] = useState<{ agent: AgentCli; host: string; tabId: string } | null>(null);
  // "Open in the system browser" failed: the notice with the reason.
  const [openError, setOpenError] = useState<string | null>(null);
  // Pages whose address passed the PDF check (a web page is shown only after it).
  const [checked, setChecked] = useState<string[]>([]);
  const [suspended, setSuspended] = useState(false);
  // Web build: no native views, the page loads in an iframe. What it loads, a reload counter, and where it last
  // said it is (a navigation inside the page is already on screen: it must not be loaded again).
  const [webReload, setWebReload] = useState(0);
  const [webSrc, setWebSrc] = useState<string | null>(null);
  /** The page (and reload) the frame was mounted for. */
  const webMount = useRef<{ id: string; reload: number } | null>(null);
  const webFrameRef = useRef<HTMLIFrameElement>(null);
  const webAt = useRef<{ id: string; src: string } | null>(null);
  /** The snapshot standing in for the native view, and the viewport size it was taken at (kept during a resize drag). */
  const [freeze, setFreeze] = useState<{ src: string | null; width: number | null; height: number | null } | null>(null);
  const coverSeq = useRef(0);
  /** The page whose native view is hidden behind the freeze frame. */
  const suspendedFor = useRef<string | null>(null);

  const actionsOpenRef = useRef(false);
  actionsOpenRef.current = actionsOpen;
  usePopoverDismiss(tabsOpen, () => setTabsOpen(false), tabsRef, tabsButtonRef, () => {
    if (!actionsOpenRef.current) return false;
    setActionsOpen(false);
    actionsButtonRef.current?.focus();
    return true;
  });
  useEffect(() => {
    if (!tabsOpen) {
      setTabsFilter("all");
      setActionsOpen(false);
    }
  }, [tabsOpen]);
  useEffect(() => {
    if (!actionsOpen) return;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (actionsRef.current?.contains(target) || actionsButtonRef.current?.contains(target)) return;
      setActionsOpen(false);
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [actionsOpen]);
  useEffect(() => {
    if (!closedToast) return;
    const timer = setTimeout(() => setClosedToast(null), CLOSED_TOAST_MS);
    return () => clearTimeout(timer);
  }, [closedToast]);
  usePopoverDismiss(menuOpen, () => setMenuOpen(false), menuRef, menuButtonRef);
  usePopoverDismiss(remoteOpen, () => setRemoteOpen(false), remoteRef, remoteButtonRef);
  useEffect(() => setRemoteOpen(false), [activeId]);
  usePopoverDismiss(dlShown, () => setDlOpen(false), dlRef, dlButtonRef);
  useEffect(() => {
    if (!menuOpen) {
      setConfirmClear(false);
      setHandOpen(false);
    }
  }, [menuOpen]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (!openError) return;
    const timer = setTimeout(() => setOpenError(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [openError]);
  useEffect(() => {
    if (!diagToast) return;
    const timer = setTimeout(() => setDiagToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [diagToast]);

  // What the native views report. `loading` follows the page in front only.
  useEffect(() => {
    const offs = [
      onNativeNavigated(({ pageId, url }) => syncPageUrl(pageId, url)),
      onNativeTitle(({ pageId, title }) => setPageTitle(pageId, title)),
      onNativeLoad(({ pageId, state, url }) => {
        if (state === "finished") {
          requestFavicon(pageId, url);
          pageLoadFinished(pageId);
        } else pageLoadStarted(pageId);
        if (pageId !== activeIdRef.current) return;
        setLoading((prev) => (state === "started" ? NATIVE_LOADING : prev === NATIVE_LOADING ? null : prev));
      }),
      onNativeError(({ pageId, kind, code, url }) => {
        setPageError(pageId, { kind, code, url });
        if (pageId === activeIdRef.current) setLoading((prev) => (prev === NATIVE_LOADING ? null : prev));
      }),
      onNativeNewWindow(({ pageId, url }) => {
        let host = url;
        try {
          host = new URL(url).host;
        } catch {
          /* show the raw text */
        }
        const show = (target: string) => {
          // A page opening popups in a loop is ignored (see openPopupFromPage).
          if (openPopupFromPage(pageId, target)) setToast({ sourceId: pageId, host });
        };
        // `localhost` in a page of another PC is that PC, on whatever port.
        const source = getBrowser().pages.find((p) => p.id === pageId);
        const from = source ? remotePageOf(pageAddress(source) ?? "") : null;
        const to = remotePageOf(url);
        if (to?.port) host = new URL(to.address).host;
        if (from && !to && loopbackPort(url) !== null) void tunnelUrl(from.hostId, url).then(show, () => {});
        else show(url);
      }),
    ];
    return () => offs.forEach((off) => off());
  }, []);
  const hostUrl = pluginFileUrl(convertFileSrc("host", "flowcode-preview"), page?.kind === "file" ? "artifact.html" : "index.html");
  const hostUrlRef = useRef(hostUrl);
  hostUrlRef.current = hostUrl;
  const hostReady = readyHost?.url === hostUrl && readyHost.source === frameRef.current?.contentWindow;

  // Only the host frame may read what we post: its own origin, not "*".
  const hostOrigin = (() => {
    try {
      const u = new URL(hostUrl);
      // A custom scheme (macOS / Linux: flowcode-preview://) has an opaque `origin` in the URL API but
      // a real one in the webview: scheme + host.
      return u.origin !== "null" ? u.origin : `${u.protocol}//${u.host}`;
    } catch {
      return null;
    }
  })();
  const post = (message: Record<string, unknown>) => {
    if (hostOrigin) frameRef.current?.contentWindow?.postMessage(message, hostOrigin);
  };

  // The host only talks to its parent, and so do we only to it.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const source = frameRef.current?.contentWindow;
      if (!source || e.source !== source) return;
      const message = e.data as { type?: string; sequence?: number } | null;
      const type = message?.type;
      if (type === "ready") setReadyHost({ url: hostUrlRef.current, source });
      else if (type === "loaded" && message?.sequence === loadSequence.current) setLoading(null);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // A url page's address is not part of the key: the native view moves on its own.
  const pageKey = page ? `${page.id}|${page.kind === "url" ? "" : page.kind === "pdf" ? page.src : page.path}` : "";

  useEffect(() => {
    if (!hostReady) return;
    let stale = false;
    const sequence = ++loadSequence.current;
    const current = () => !stale && sequence === loadSequence.current;
    if (!page) {
      post({ type: "clear", sequence });
      setLoading(null);
      return;
    }
    if (page.kind === "pdf" || (page.kind === "file" && isImagePath(page.path))) {
      // The viewer covers the host frame and reports its own loading.
      post({ type: "clear", sequence });
      setLoading((prev) => (prev === PDF_LOADING ? prev : null));
      return;
    }
    if (page.kind === "url") {
      // Web and localhost pages live in native views, not in the host frame.
      post({ type: "clear", sequence });
      setLoading(null);
      return;
    }
    setLoading(sequence);
    void invoke<string>("preview_register_root", { dir: parentPath(page.path) }).then(
      (token) => {
        if (!current()) return;
        const src = `${convertFileSrc("f", "flowcode-preview")}/${token}/${encodeURIComponent(basename(page.path))}`;
        post({ type: "load", sequence, url: src, sandbox: artifactScripts ? "allow-scripts" : "" });
      },
      (e) => {
        if (!current()) return;
        setLoading(null);
        // A file right in home or a drive root: its folder is too broad to serve to the page's scripts.
        // The system browser opens it instead (its own file:// rules apply there).
        if (/too broad/i.test(String(e))) invoke("open_in_system_browser", { target: page.path }).catch((err) => setOpenError(String(err)));
      },
    );
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostReady, pageKey, reloadNonce, artifactScripts]);

  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => {
      if (loading === loadSequence.current || loading === NATIVE_LOADING) setLoading(null);
    }, LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [loading]);

  // An agent rewriting the open artifact: reload when the file changes on disk.
  const filePath = page?.kind === "file" ? page.path : page?.kind === "pdf" && !/^https?:\/\//i.test(page.src) ? page.src : null;
  useEffect(() => {
    if (!hostReady || !filePath || !autoReloadArtifacts) return;
    let last: number | null | undefined;
    let busy = false;
    let stale = false;
    const timer = setInterval(async () => {
      // A minimised / hidden window has nothing to reload for.
      if (busy || document.hidden) return;
      busy = true;
      try {
        const mtime = await invoke<number | null>("preview_file_mtime", { path: filePath });
        if (stale) return;
        // A file missing mid-write says nothing: wait for it to come back.
        if (mtime == null) return;
        if (last !== undefined && mtime !== last) {
          setReloadNonce((n) => n + 1);
        }
        last = mtime;
      } catch {
        /* file momentarily missing mid-write: next tick */
      } finally {
        busy = false;
      }
    }, MTIME_POLL_MS);
    return () => {
      stale = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostReady, filePath, autoReloadArtifacts]);

  // Liveness of the servers the terminals printed, for the dot on their tab-list rows.
  const hasServers = servers.length > 0;
  const portsRef = useRef<number[]>([]);
  portsRef.current = servers.map((s) => s.port);
  useEffect(() => {
    if (!hasServers || isWeb) return;
    const probe = () => {
      for (const port of portsRef.current) {
        void invoke<boolean>("preview_probe_port", { port }).then((alive) => setServerAlive(port, alive), () => {});
      }
    };
    probe();
    const timer = setInterval(probe, PROBE_POLL_MS);
    return () => clearInterval(timer);
  }, [hasServers]);

  const reload = () => {
    if (!page) return;
    if (page.kind === "url" && isWeb) {
      webAt.current = null;
      setWebReload((n) => n + 1);
      return;
    }
    if (page.kind === "url") {
      // An error page may have no live view (evicted): retryFailedPage recreates it when the reload fails.
      if (page.error) retryFailedPage(page.id);
      else void nativeView.reload(page.id).catch(() => {});
      return;
    }
    // Reload uses the same sequence and timeout lifecycle as navigation.
    setReloadNonce((n) => n + 1);
  };

  const openExternal = () => {
    if (!page) return;
    const target = page.kind === "url" ? page.url : page.kind === "pdf" ? page.src : page.path;
    if (isWeb) return openWebExternal(target);
    invoke("open_in_system_browser", { target }).catch((e) => setOpenError(String(e)));
  };

  const info = page ? describePage(page, remote) : null;
  // What the field edits: a file of another PC has no address there, only the one it loads from here.
  const editable = remote?.port === null ? (pageUrl ?? "") : (info?.full ?? "");
  const startEditing = () => {
    setNewTab(false);
    setDraft(editable);
    setEditing(true);
  };
  const startNewTab = () => {
    setTabsOpen(false);
    setNewTab(true);
    setDraft("");
    setEditing(true);
  };
  const stopEditing = () => {
    setEditing(false);
    setNewTab(false);
  };
  const commit = () => {
    stopEditing();
    if (!newTab && draft === editable) return;
    const typed = normalizeTypedUrl(draft);
    if (!typed) return;
    const url = isLocalUrl(typed) ? normalizeLocalUrl(typed) : typed;
    // In a page of another PC `localhost` is that PC (a mirrored tab goes there by itself).
    if (!newTab && page?.kind === "url" && !page.mirror && remote && loopbackPort(url) !== null && !(remote.port === null && remotePageOf(url)?.hostId === remote.hostId)) {
      const { id } = page;
      void tunnelUrl(remote.hostId, url).then((u) => navigatePage(id, u), () => {});
      return;
    }
    // Web build: an outside site cannot be framed, it opens in a new browser tab.
    if (isWeb && frameSrc(url) === null) return openWebExternal(url);
    // Web build: the frame cannot always say where it went (a sandboxed file page), so the address moves at once.
    if (!newTab && page?.kind === "url" && !isPdfTarget(url)) (isWeb ? syncPageUrl : navigatePage)(page.id, url);
    else if (!openUrlOnMirrorHost(url)) openUrlInPreview(url);
  };

  // Detected servers not already shown as a page (same port on a local address).
  const openPorts = new Set(
    pages.flatMap((p) => {
      if (p.kind !== "url" || !isLocalUrl(p.url)) return [];
      try {
        return [Number(new URL(p.url).port)];
      } catch {
        return [];
      }
    }),
  );
  const freeServers = servers.filter((s) => !openPorts.has(s.port));

  // The tabs drawer: filters and the "close several" sets.
  const agentsOn = controlSetting !== "off";
  const isAgentPage = (p: PreviewPage) => p.kind === "url" && !!p.control;
  const hasAgentPages = agentsOn && pages.some(isAgentPage);
  // A filter whose chip is gone (its last agent page closed) falls back to all.
  const filter = tabsFilter === "agent" && !hasAgentPages ? "all" : tabsFilter;
  const shownPages = pages.filter((p) => (filter === "page" ? p.kind === "url" : filter === "file" ? p.kind !== "url" : filter === "agent" ? isAgentPage(p) : true));
  const activeIndex = pages.findIndex((p) => p.id === activeId);
  const closeSets = {
    others: pages.filter((p) => p.id !== activeId).map((p) => p.id),
    right: activeIndex < 0 ? [] : pages.slice(activeIndex + 1).map((p) => p.id),
    agents: pages.filter(isAgentPage).map((p) => p.id),
    files: pages.filter((p) => p.kind !== "url").map((p) => p.id),
    all: pages.map((p) => p.id),
  };
  const closeMany = (ids: string[]) => {
    setActionsOpen(false);
    const snapshot = closePages(ids);
    if (!snapshot) return;
    setClosedToast({ snapshot, agents: snapshot.pages.filter((e) => isAgentPage(e.page)).length });
  };

  const urlPage = page?.kind === "url" ? page : null;
  const urlId = urlPage?.id ?? null;
  const requestedUrl = urlPage?.requestedUrl ?? null;
  const webTarget = isWeb && urlPage ? frameSrc(urlPage.requestedUrl ?? urlPage.url) : null;
  // The frame is mounted once per page (and per reload) with its first address; later moves (back, forward, a typed
  // address) navigate the mounted frame, unless it is already there (a link followed inside it).
  useEffect(() => {
    if (!isWeb) return;
    const mounted = webMount.current;
    if (!webTarget || !urlId) {
      webMount.current = null;
      webAt.current = null;
      setWebSrc(null);
      return;
    }
    if (!mounted || mounted.id !== urlId || mounted.reload !== webReload) {
      webMount.current = { id: urlId, reload: webReload };
      webAt.current = null;
      setWebSrc(webTarget);
      setLoading(NATIVE_LOADING);
      return;
    }
    const at = webAt.current;
    if (at?.id === urlId && at.src === webTarget) return;
    const frame = webFrameRef.current;
    if (!frame) return;
    webAt.current = null;
    frame.src = webTarget;
    setLoading(NATIVE_LOADING);
  }, [webTarget, urlId, webReload]);
  const onWebLoad = () => {
    setLoading((prev) => (prev === NATIVE_LOADING ? null : prev));
    if (!urlId) return;
    try {
      // A dev server's page shares our origin: follow it. A file page is sandboxed (opaque) and throws here.
      const win = webFrameRef.current?.contentWindow;
      const href = win?.location.href;
      if (!win || !href || href === "about:blank") return;
      const url = pageUrlOf(href);
      const src = frameSrc(url);
      if (src) webAt.current = { id: urlId, src };
      syncPageUrl(urlId, url);
      if (win.document.title) setPageTitle(urlId, win.document.title);
    } catch {
      /* not readable from here */
    }
  };
  const checkedRef = useRef(checked);
  checkedRef.current = checked;
  const urlUrlRef = useRef<string | null>(null);
  urlUrlRef.current = urlPage?.url ?? null;
  // Forget pages that were closed (the list would only grow).
  useEffect(() => {
    setChecked((c) => {
      const next = c.filter((id) => pages.some((p) => p.id === id));
      return next.length === c.length ? c : next;
    });
  }, [pages]);

  // A web page is shown only once its address is known not to be a PDF (the PDF viewer takes those).
  useEffect(() => {
    if (!urlId || !requestedUrl) return;
    const markChecked = () => setChecked((c) => (c.includes(urlId) ? c : [...c, urlId]));
    // The web build frames only the host's own pages: no check to make (and no backend to make it).
    if (isWeb || isLocalUrl(requestedUrl)) {
      markChecked();
      return;
    }
    // The view itself moved here (a SPA pushState, a link followed inside the page): already shown, no site GET.
    if (checkedRef.current.includes(urlId) && urlUrlRef.current === requestedUrl) return;
    let stale = false;
    invoke<{ pdf: boolean }>("preview_frame_check", { url: requestedUrl }).then(
      ({ pdf }) => {
        if (stale) return;
        if (pdf) convertPageToPdf(urlId, requestedUrl);
        else markChecked();
      },
      // The check itself failing says nothing about the site: show it.
      () => !stale && markChecked(),
    );
    return () => {
      stale = true;
    };
  }, [urlId, requestedUrl]);

  // The native view is above the DOM: while an overlay covers the viewport (a menu, a dialog, this
  // panel's own popovers) a snapshot stands in for the page and the view is hidden.
  const { visible, covered, holes: scannedHoles } = useViewportCovered(viewportRef, !dragging);
  // macOS / Linux "page under the interface": the native view sits below the app's webview, so DOM
  // overlays show over the live page by themselves (useUnderlay) and nothing freezes for them.
  const underlay = useUnderlayMode();
  /** The page whose native view reported itself on screen (onShown) since it last went away. */
  const [shownId, setShownId] = useState<string | null>(null);
  // Windows: a small overlay is cut out of the native view (a hole) instead of freezing the page. The tabs
  // drawer has a full-panel scrim and keeps the freeze frame; the ⋯ menu and downloads popover are small.
  const holeCapable = document.documentElement.dataset.platform === "windows";
  // A rejected holes call (no region support) turns the holes off for this panel's life.
  const holesBroken = useRef(false);
  const [, setHolesBrokenTick] = useState(0);
  const holes = holesBroken.current ? null : scannedHoles;
  const holeMode = holeCapable && holes !== null && holes.length > 0;
  const overlayNow = !underlay && ((covered && !holeMode) || tabsOpen || (!holeCapable && (menuOpen || dlShown)));
  // A resize drag also parks the view: resized live, WebView2 stretches its last frame while the page
  // lays out again (a laggy, rubbery page). A still snapshot at its own size stands in until the drop.
  // The panel sliding out: the snapshot leaves with the card (the native view can't follow a CSS transform).
  const coverNow = overlayNow || dragging || motion === "closing";
  // Shown only after the PDF check, except pages already shown (a later navigation is checked alongside).
  const nativeUrl = urlPage && (checked.includes(urlPage.id) || isLocalUrl(urlPage.requestedUrl)) ? urlPage.requestedUrl : null;
  // A failed page is shown by us instead: the native view stays hidden until a load works again.
  // Sliding in, the native view would sit at its final place over a card still on its way: it waits for the end.
  const nativeLive = !isWeb && !!urlPage && visible && motion !== "entering" && !!nativeUrl && !urlPage.error;
  // Told to the context menu, which then opens in a popup window instead of the DOM (not needed
  // with the page under the interface: DOM menus show over it).
  useEffect(() => {
    if (!nativeLive || !urlId || underlay) return;
    setNativeViewLive(urlId, true);
    prewarmMenuPopup();
    return () => setNativeViewLive(urlId, false);
  }, [nativeLive, urlId, underlay]);
  // Hidden until the freeze frame stands in (not in underlay mode: the drawer shows over the live page).
  const drawerHeld = !underlay && tabsOpen && nativeLive && !suspended;
  // An agent drives this page: ring around the view and a bar under it (settings "off" turns the whole thing inert).
  const control = urlPage?.control && controlSetting !== "off" ? urlPage.control : null;
  const toastInset = (toast || diagToast || openError || closedToast) && urlPage ? TOAST_INSET : 0;
  const insetBottom = toastInset + (control ? CONTROL_BAR_INSET : 0);
  const watching = !!control && !control.paused && pauseOnUser && nativeLive;
  useEffect(() => {
    if (!urlId || !watching) return;
    watchControlledPage(urlId, true);
    return () => watchControlledPage(urlId, false);
  }, [urlId, watching]);

  useNativeThemeBackground();
  useNativeBrowserView({
    viewportRef,
    pageId: urlId ?? "",
    url: nativeUrl,
    active: nativeLive,
    suspended,
    currentUrl: urlPage?.url ?? null,
    insetBottom,
    ring: control ? CONTROL_RING : 0,
    // The backend refuses the app's own addresses: our blocked page says so.
    onRejected: (reason) => {
      if (urlId && nativeUrl && /reserved app host|dev server cannot be opened/i.test(reason)) setPageError(urlId, { kind: "blocked", code: "BLOCKED_LOCAL_ORIGIN", url: nativeUrl });
    },
    onShown: () => {
      setShownId(urlId);
      const release = () => {
        if (suspendedFor.current === null) setFreeze(null);
      };
      // WebKitGTK can paint one blank frame after coming back from the parking spot: keep the freeze a bit longer.
      if (document.documentElement.dataset.platform === "linux") requestAnimationFrame(() => requestAnimationFrame(() => window.setTimeout(release, 80)));
      else requestAnimationFrame(release);
    },
  });

  // Underlay: the app turns see-through over the view once it is on screen, live and not moving.
  useEffect(() => {
    if (!nativeLive || suspended) setShownId(null);
  }, [nativeLive, suspended]);
  const underlayActive = underlay && nativeLive && !suspended && !dragging && motion === "open" && !!urlId && shownId === urlId;
  useUnderlay(viewportRef, underlayActive, insetBottom, control ? CONTROL_RING : 0);

  // A right click outside the viewport usually opens a menu over it: capture the page early so the
  // snapshot is ready (and decoded) when the overlay shows up (not needed in underlay mode).
  const specSnap = useRef<{ id: string; at: number; p: Promise<string | null> } | null>(null);
  const takeSnapshot = (id: string) => {
    const hit = specSnap.current;
    if (hit && hit.id === id && Date.now() - hit.at < SPEC_SNAPSHOT_MS) return hit.p;
    const p = nativeView.snapshot(id);
    specSnap.current = { id, at: Date.now(), p };
    return p;
  };
  const takeSnapshotRef = useRef(takeSnapshot);
  takeSnapshotRef.current = takeSnapshot;
  useEffect(() => {
    if (!nativeLive || !urlId || underlay) return;
    const early = (e: Event) => {
      if (e.type === "pointerdown" && (e as PointerEvent).button !== 2) return;
      if (e.target instanceof Node && viewportRef.current?.contains(e.target)) return;
      takeSnapshotRef.current(urlId).catch(() => {});
    };
    document.addEventListener("contextmenu", early, true);
    document.addEventListener("pointerdown", early, true);
    return () => {
      document.removeEventListener("contextmenu", early, true);
      document.removeEventListener("pointerdown", early, true);
    };
  }, [nativeLive, urlId, underlay]);

  useEffect(() => {
    const mine = ++coverSeq.current;
    if (!coverNow) {
      suspendedFor.current = null;
      setSuspended(false);
      return;
    }
    // Nothing to hide, or a snapshot already stands in.
    if (!nativeLive || !urlId || suspendedFor.current === urlId) return;
    const dragOnly = (dragging || motion === "closing") && !overlayNow;
    // A stale answer (the overlay left, another page came forward) is dropped by its sequence.
    const stand = async (src: string | null) => {
      if (coverSeq.current !== mine) return;
      // No capture (not Windows): during a drag a live, lagging page beats a "paused" screen.
      if (!src && dragOnly) return;
      // The view is hidden in the same render the image mounts: decode it first or a blank frame shows.
      if (src) {
        const img = new Image();
        img.src = src;
        await img.decode().catch(() => {});
        if (coverSeq.current !== mine) return;
      }
      const box = viewportRef.current?.getBoundingClientRect();
      suspendedFor.current = urlId;
      setFreeze({ src, width: box?.width ?? null, height: box ? box.height - insetBottom : null });
      setSuspended(true);
    };
    takeSnapshotRef.current(urlId).then(stand, () => stand(null));
  }, [coverNow, overlayNow, nativeLive, urlId, dragging, motion, insetBottom]);

  // Windows holes: the shapes of the overlays are cut out of the native view. Cleared (an empty list)
  // whenever the view is frozen, mid-drag or mid-slide, not live, or the page changes.
  const holesWanted = holeMode && nativeLive && !suspended && !dragging && motion === "open" ? holes : null;
  const holesSent = useRef<{ id: string; key: string } | null>(null);
  // The viewport rect: holes are cut relative to the view, so they are sent again when it moves or resizes.
  const [viewRectKey, setViewRectKey] = useState("");
  const holesActive = !!holesWanted && holesWanted.length > 0;
  useEffect(() => {
    const el = viewportRef.current;
    if (!holesActive || !el) return;
    let raf = 0;
    const read = () => {
      raf = 0;
      const b = el.getBoundingClientRect();
      const k = `${Math.round(b.left)},${Math.round(b.top)},${Math.round(b.width)},${Math.round(b.height)}`;
      setViewRectKey((p) => (p === k ? p : k));
    };
    const kick = () => {
      if (!raf) raf = requestAnimationFrame(read);
    };
    kick();
    const ro = new ResizeObserver(kick);
    ro.observe(el);
    window.addEventListener("resize", kick);
    window.addEventListener("scroll", kick, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("resize", kick);
      window.removeEventListener("scroll", kick, true);
    };
  }, [holesActive]);
  useEffect(() => {
    if (!holeCapable || !urlId) return;
    const list = holesWanted ?? [];
    const key = list.length > 0 ? `${holesKey(list)}@${viewRectKey}` : holesKey(list);
    const prev = holesSent.current;
    if (prev?.id === urlId && prev.key === key) return;
    if (!prev && list.length === 0) return;
    holesSent.current = { id: urlId, key };
    nativeView.setHoles(urlId, list).catch(() => {
      // No region support here: back to the freeze frame for good.
      holesBroken.current = true;
      holesSent.current = null;
      setHolesBrokenTick((n) => n + 1);
    });
  }, [holesWanted, urlId, holeCapable, viewRectKey]);
  // Leaving the page (or the panel): its view must not keep stale holes.
  useEffect(() => {
    if (!holeCapable || !urlId) return;
    return () => {
      if (holesSent.current?.id === urlId && holesSent.current.key !== "") {
        holesSent.current = null;
        void nativeView.setHoles(urlId, []).catch(() => {});
      }
    };
  }, [urlId, holeCapable]);

  // The view reports back (onShown) in the normal case; this covers a view that never shows again.
  useEffect(() => {
    if (!freeze || coverNow) return;
    const timer = setTimeout(() => setFreeze(null), FREEZE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [freeze, coverNow]);

  const copyAddress = () => {
    if (info) void navigator.clipboard.writeText(isWeb ? directOf(info.full) : info.full).catch(() => {});
  };
  // The address another program of this PC can open.
  const copyLocalAddress = () => {
    if (pageUrl) void navigator.clipboard.writeText(pageUrl).catch(() => {});
  };
  // The first page of another PC ever shown explains itself.
  const introduce = !!remote && !!urlPage && !urlPage.error && !loading;
  useEffect(() => {
    if (!introduce || readBool(REMOTE_SEEN_KEY, false)) return;
    const timer = setTimeout(() => {
      writeBool(REMOTE_SEEN_KEY, true);
      setRemoteOpen(true);
    }, REMOTE_INTRO_MS);
    return () => clearTimeout(timer);
  }, [introduce]);
  const clearSession = () => {
    if (!urlId) return;
    void nativeView
      .clearData(urlId)
      .then(() => nativeView.reload(urlId))
      .catch(() => {});
  };
  // The folder of a diagnosis or a terminal opened from a failed page follows the dev server's terminal, or the tab it was opened for.
  const hintTabId = () => {
    if (!urlPage || remote) return undefined;
    const port = Number(portOfUrl(urlPage.error?.url ?? urlPage.url));
    return (isLocalUrl(urlPage.url) ? servers.find((s) => s.port === port)?.tabId : undefined) ?? urlPage.fromTabId;
  };
  const leaveErrorPage = () => {
    if (!urlPage?.error) return;
    if (urlPage.error.kind === "blocked") dismissBlockedPage(urlPage.id);
    else if (urlPage.back.length > 0) goBack(urlPage.id);
    else closePage(urlPage.id);
  };
  const diagnose = (agent: AgentCli, prompt: string, host: string) =>
    openBrowserDiagnosisChat({
      agent,
      prompt,
      label: t("browser.page.chatLabel", { host }),
      hintTabId: hintTabId(),
      onOpened: (tabId) => setDiagToast({ agent, host, tabId }),
    });
  const anyControlled = pages.some((p) => p.kind === "url" && !!p.control) && controlSetting !== "off";
  const toastSourceOpen = !!toast && pages.some((p) => p.id === toast.sourceId);

  return (
    <div className="browser-panel">
      <div className="browser-panel-header">
        <button type="button" className="icon-button sm" disabled={!urlPage || urlPage.back.length === 0} onClick={() => urlPage && goBack(urlPage.id)} title={t("browser.back")} aria-label={t("browser.back")}>
          <BackIcon />
        </button>
        <button type="button" className="icon-button sm" disabled={!urlPage || urlPage.forward.length === 0} onClick={() => urlPage && goForward(urlPage.id)} title={t("browser.forward")} aria-label={t("browser.forward")}>
          <ForwardIcon />
        </button>
        <button type="button" className="icon-button sm" disabled={!page} onClick={reload} title={t("browser.reload")} aria-label={t("browser.reload")}>
          <ReloadIcon />
        </button>
        {remote && !(editing && newTab) && (
          <RemoteChip
            remote={remote}
            open={remoteOpen}
            buttonRef={remoteButtonRef}
            onToggle={() => {
              setMenuOpen(false);
              setTabsOpen(false);
              setDlOpen(false);
              setRemoteOpen((o) => !o);
            }}
          />
        )}
        {editing ? (
          <input
            className="browser-panel-url-input"
            autoFocus
            spellCheck={false}
            value={draft}
            placeholder={t("browser.address.placeholder")}
            aria-label={t("browser.address")}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={stopEditing}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              else if (e.key === "Escape") {
                // Escape also closes the panel when it is an overlay: this one is for the field only.
                e.stopPropagation();
                stopEditing();
              }
            }}
          />
        ) : (
          <button type="button" className="browser-panel-url" onClick={startEditing} title={info?.full ?? t("browser.address")} aria-label={t("browser.address")}>
            {page?.kind === "file" ? isImagePath(page.path) ? <ImageIcon /> : <FileIcon /> : page?.kind === "pdf" ? <PdfIcon /> : remote ? (remote.port === null ? <FileIcon /> : null) : isWeb && urlPage && frameSrc(urlPage.url) !== null && !isPortPage(urlPage.url) ? <FileIcon /> : <GlobeIcon />}
            {info ? (
              <>
                <span className="browser-panel-url-host">{info.bold}</span>
                <span className="browser-panel-url-path">{info.muted}</span>
              </>
            ) : (
              <span className="browser-panel-url-path">{t("browser.address.placeholder")}</span>
            )}
          </button>
        )}
        <DownloadsButton
          items={downloadItems}
          open={dlShown}
          buttonRef={dlButtonRef}
          onToggle={() => {
            setMenuOpen(false);
            setTabsOpen(false);
            setDlOpen((o) => !o);
          }}
        />
        <button
          ref={tabsButtonRef}
          type="button"
          className={"browser-tabs-button" + (tabsOpen ? " is-open" : "") + (anyControlled ? " is-agent" : "")}
          onClick={() => {
            setMenuOpen(false);
            setDlOpen(false);
            setTabsOpen((o) => !o);
          }}
          title={t("browser.tabs")}
          aria-label={t("browser.tabs")}
          aria-haspopup="true"
          aria-expanded={tabsOpen}
        >
          <span className="browser-tabs-count">{pages.length}</span>
          {anyControlled && <span className="bctl-badge" aria-hidden="true">{"✦"}</span>}
          {freeServers.some((s) => s.alive) && <span className="browser-panel-dot is-alive browser-tabs-signal" />}
        </button>
        <button
          ref={menuButtonRef}
          type="button"
          className={"icon-button sm" + (menuOpen ? " is-open" : "")}
          disabled={!page}
          onClick={() => {
            setTabsOpen(false);
            setDlOpen(false);
            setMenuOpen((o) => !o);
          }}
          title={t("browser.more")}
          aria-label={t("browser.more")}
          aria-haspopup="true"
          aria-expanded={menuOpen}
        >
          <MoreIcon />
        </button>
        <button type="button" className="icon-button sm" onClick={() => setBrowserOpen(false)} title={t("browser.close")} aria-label={t("browser.close")}>
          <CloseIcon />
        </button>
      </div>

      <DownloadsBar items={downloadItems} />

      <div ref={viewportRef} className={"browser-panel-viewport" + (dragging ? " is-dragging" : "") + (page ? " has-page" : "") + (underlayActive ? " is-underlay" : "")}>
        {loading && <div className="browser-panel-loadbar" data-underlay-keep />}
        {!isWeb && <iframe key={hostUrl} ref={frameRef} className="browser-panel-frame" src={hostUrl} title={t("browser.title")} />}
        {isWeb && urlPage && webSrc && (
          <iframe
            key={`${urlPage.id}:${webReload}`}
            ref={webFrameRef}
            className="browser-panel-frame"
            src={webSrc}
            title={info?.full ?? t("browser.title")}
            // A dev server needs its origin (cookies, root-absolute modules: the accepted risk in headless/web.rs);
            // files of a chat or a page stay sandboxed, scripts only when the artifact setting allows them.
            sandbox={isPortPage(urlPage.requestedUrl ?? urlPage.url) ? "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-same-origin" : `${artifactScripts ? "allow-scripts " : ""}allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads`}
            allow="clipboard-read; clipboard-write; fullscreen"
            onLoad={onWebLoad}
          />
        )}
        {page?.kind === "pdf" && (
          <Suspense fallback={null}>
            <PdfViewer src={page.src} reloadNonce={reloadNonce} onLoading={(busy) => setLoading(busy ? PDF_LOADING : null)} onOpenExternal={openExternal} />
          </Suspense>
        )}
        {page?.kind === "file" && isImagePath(page.path) && (
          <Suspense fallback={null}>
            <ImageFileViewer key={page.path} path={page.path} reloadNonce={reloadNonce} onLoading={(busy) => setLoading(busy ? PDF_LOADING : null)} />
          </Suspense>
        )}
        {(!page || urlPage?.error) && (
          <BrowserStatusPage
            failure={urlPage?.error ? { pageId: urlPage.id, error: urlPage.error, retrying: !!urlPage.retrying } : null}
            servers={servers}
            remote={urlPage?.error ? remoteOf(urlPage.error.url) : null}
            onReload={reload}
            onBack={leaveErrorPage}
            onOpenExternal={openExternal}
            onOpenTerminal={(hostId) => {
              if (!hostId) return openBrowserTerminal({ hintTabId: hintTabId() });
              setActiveHost(hostId);
              remoteShortcuts.newTab(hostId);
            }}
            onReconnect={(hostId) => void connectHost(hostId)}
            onOpenUrl={(url) => openUrlInPreview(url)}
            onDiagnose={diagnose}
          />
        )}
        {control && <ControlRing paused={control.paused} bottom={insetBottom} />}
        {control && urlId && (
          <div className="bctl-bar-slot" style={{ position: "absolute", left: 0, right: 0, bottom: toastInset, height: CONTROL_BAR_INSET }}>
            <ControlBar control={control} onStop={() => releasePage(urlId)} onTakeAway={() => releasePage(urlId)} onGiveBack={() => resumePage(urlId)} />
          </div>
        )}
        {urlPage && freeze?.src && <img className="browser-panel-freeze" src={freeze.src} alt="" draggable={false} style={freeze.width && freeze.height ? { width: freeze.width, height: freeze.height } : { height: `calc(100% - ${insetBottom}px)` }} />}
        {urlPage && freeze && !freeze.src && (
          <div className="browser-panel-pause">
            <div className="browser-panel-pause-chip">
              <i />
              {t("browser.freeze.paused")}
            </div>
          </div>
        )}
        {openError && !closedToast && (
          <div className="browser-panel-toast" data-cover-ignore data-underlay-keep role="alert">
            <span>{t("browser.openExternalFailed", { error: openError })}</span>
          </div>
        )}
        {diagToast && !openError && !closedToast && (
          <div className="browser-panel-toast" data-cover-ignore data-underlay-keep role="status">
            <PopupIcon />
            <span>{t("browser.toast.diagnosing", { agent: cliName(diagToast.agent), host: diagToast.host })}</span>
            <button
              type="button"
              className="browser-panel-toast-link"
              onClick={() => {
                focusBrowserDiagnosisTab(diagToast.tabId);
                setDiagToast(null);
              }}
            >
              {t("browser.toast.openChat")}
            </button>
          </div>
        )}
        {toast && !diagToast && !openError && !closedToast && (
          <div className="browser-panel-toast" data-cover-ignore data-underlay-keep role="status">
            <PopupIcon />
            <span>{t("browser.toast.newTab", { host: toast.host })}</span>
            {toastSourceOpen && (
              <button
                type="button"
                className="browser-panel-toast-link"
                onClick={() => {
                  activatePage(toast.sourceId);
                  setToast(null);
                }}
              >
                {t("browser.toast.back")}
              </button>
            )}
          </div>
        )}
      </div>

      {menuOpen && (
        <div ref={menuRef} className="browser-tabs-pop browser-menu-pop" role="menu" aria-label={t("browser.more")}>
          <button type="button" role="menuitem" className={"browser-menu-item" + (remote ? " is-tall" : "")} onClick={() => { setMenuOpen(false); openExternal(); }}>
            <ExternalIcon />
            <span>
              {t("browser.openExternal")}
              {remote && <small>{t("browser.remote.opensAs", { address: `localhost:${remote.local}` })}</small>}
            </span>
          </button>
          {remote?.port !== null && (
            <button type="button" role="menuitem" className={"browser-menu-item" + (remote ? " is-tall" : "")} onClick={() => { setMenuOpen(false); copyAddress(); }}>
              <CopyIcon />
              <span>
                {t("browser.menu.copy")}
                {remote && <small>{remote.port === remote.local ? t("browser.remote.copySame", { host: hostNameOf(remote.hostId) }) : t("browser.remote.copyHint", { address: `localhost:${remote.port}`, host: hostNameOf(remote.hostId) })}</small>}
              </span>
            </button>
          )}
          {remote && remote.port !== remote.local && (
            <button type="button" role="menuitem" className="browser-menu-item is-tall" onClick={() => { setMenuOpen(false); copyLocalAddress(); }}>
              <CopyIcon />
              <span>
                {t("browser.remote.copyLocal")}
                <small>{t("browser.remote.copyLocalHint", { address: `localhost:${remote.local}` })}</small>
              </span>
            </button>
          )}
          {controlSetting !== "off" && !isWeb && (
            <>
              {urlPage?.control ? (
                <button type="button" role="menuitem" className="browser-menu-item" onClick={() => { setMenuOpen(false); if (urlId) releasePage(urlId); }}>
                  <AgentIcon />
                  {t("browserControl.takeAway")}
                </button>
              ) : (
                <button type="button" role="menuitem" className="browser-menu-item" disabled={!urlPage} aria-expanded={handOpen} onClick={() => setHandOpen((o) => !o)}>
                  <AgentIcon />
                  {t("browserControl.hand")}
                  <span className="browser-menu-key">{handOpen ? "▾" : "▸"}</span>
                </button>
              )}
              {handOpen && !urlPage?.control && urlPage && (
                <div className="browser-menu-sub">
                  <div className="browser-tabs-heading">{t("browserControl.hand.agents")}</div>
                  {controlOwners.length === 0 && <div className="bctl-sub-note">{t("browserControl.hand.none")}</div>}
                  {controlOwners.map((o) => (
                    <button
                      key={`${o.owner.kind}:${o.owner.id}`}
                      type="button"
                      role="menuitem"
                      className="browser-menu-item"
                      onClick={() => {
                        handOverPage(urlPage.id, o);
                        setMenuOpen(false);
                      }}
                    >
                      <span className="bctl-bar-av">{(o.agent ? cliName(o.agent) : o.label).charAt(0).toUpperCase()}</span>
                      {o.agent ? `${cliName(o.agent)} · ${o.label}` : o.label}
                    </button>
                  ))}
                  {controlOwners.length > 0 && <div className="bctl-sub-note">{t("browserControl.hand.note")}</div>}
                </div>
              )}
            </>
          )}
          {/* DevTools, hard reload and the session belong to the native view: the web build has none. */}
          {!isWeb && (
            <>
            <div className="browser-tabs-sep" />
            <button type="button" role="menuitem" className="browser-menu-item" disabled={!urlPage} onClick={() => { setMenuOpen(false); if (urlId) void nativeView.devtools(urlId).catch(() => {}); }}>
              <DevToolsIcon />
              {t("browser.menu.devtools")}
              <span className="browser-menu-key">F12</span>
            </button>
            <button type="button" role="menuitem" className="browser-menu-item" disabled={!urlPage} onClick={() => { setMenuOpen(false); if (urlId) void nativeView.reload(urlId, true).catch(() => {}); }}>
              <ReloadIcon />
              {t("browser.menu.hardReload")}
              <span className="browser-menu-key">Ctrl+Shift+R</span>
            </button>
            <div className="browser-tabs-sep" />
            <div className="browser-tabs-heading">{t("browser.menu.session")}</div>
            {confirmClear ? (
              <>
                <button type="button" role="menuitem" className="browser-menu-item is-danger is-confirm" onClick={() => { setMenuOpen(false); clearSession(); }}>
                  <TrashIcon />
                  {t("browser.menu.clearConfirm")}
                </button>
                <button type="button" role="menuitem" className="browser-menu-item is-plain" onClick={() => setConfirmClear(false)}>
                  {t("common.cancel")}
                </button>
              </>
            ) : (
              <button type="button" role="menuitem" className="browser-menu-item is-danger" disabled={!urlPage} onClick={() => setConfirmClear(true)}>
                <TrashIcon />
                {t("browser.menu.clear")}
              </button>
            )}
            <div className="browser-menu-note">{t("browser.menu.sessionNote")}</div>
            </>
          )}
        </div>
      )}

      {remoteOpen && remote && pageUrl && <RemotePopover remote={remote} url={pageUrl} popRef={remoteRef} />}

      {dlShown && <DownloadsPopover items={downloadItems} popRef={dlRef} close={() => setDlOpen(false)} />}

      {tabsOpen && (
        <>
          {/* Held (invisible, not animating) until the native view is parked: it sits above the DOM and would cover the slide-in. */}
          <div ref={scrimGhost} className={"browser-tabs-scrim" + (drawerHeld ? " is-held" : "")} onClick={() => setTabsOpen(false)} />
          <div ref={drawerRef} className={"browser-tabs-drawer" + (drawerHeld ? " is-held" : "")} role="dialog" aria-label={t("browser.tabs")}>
            <div className="browser-tabs-drawer-head">
              <span className="browser-tabs-drawer-title">{t("browser.tabs")}</span>
              <span className="browser-tabs-drawer-count">{`· ${pages.length}`}</span>
              <span className="browser-tabs-drawer-spacer" />
              <button
                ref={actionsButtonRef}
                type="button"
                className={"icon-button sm" + (actionsOpen ? " is-open" : "")}
                onClick={() => setActionsOpen((o) => !o)}
                title={t("browser.tabs.actions")}
                aria-label={t("browser.tabs.actions")}
                aria-haspopup="true"
                aria-expanded={actionsOpen}
              >
                <MoreIcon />
              </button>
              {actionsOpen && (
                <div ref={actionsRef} className="browser-tabs-pop browser-tabs-actions" role="menu" aria-label={t("browser.tabs.actions")}>
                  <button type="button" role="menuitem" className="browser-menu-item" disabled={closeSets.others.length === 0} onClick={() => closeMany(closeSets.others)}>
                    {t("browser.tabs.closeOthers")}
                    <span className="browser-menu-key">{closeSets.others.length}</span>
                  </button>
                  <button type="button" role="menuitem" className="browser-menu-item" disabled={closeSets.right.length === 0} onClick={() => closeMany(closeSets.right)}>
                    {t("browser.tabs.closeRight")}
                    <span className="browser-menu-key">{closeSets.right.length}</span>
                  </button>
                  {agentsOn && (
                    <button type="button" role="menuitem" className="browser-menu-item" disabled={closeSets.agents.length === 0} onClick={() => closeMany(closeSets.agents)}>
                      {t("browser.tabs.closeAgents")}
                      <span className="browser-menu-key">{closeSets.agents.length}</span>
                    </button>
                  )}
                  <button type="button" role="menuitem" className="browser-menu-item" disabled={closeSets.files.length === 0} onClick={() => closeMany(closeSets.files)}>
                    {t("browser.tabs.closeFiles")}
                    <span className="browser-menu-key">{closeSets.files.length}</span>
                  </button>
                  <div className="browser-tabs-sep" />
                  <button type="button" role="menuitem" className="browser-menu-item is-danger" disabled={closeSets.all.length === 0} onClick={() => closeMany(closeSets.all)}>
                    {t("browser.tabs.closeAll")}
                    <span className="browser-menu-key">{closeSets.all.length}</span>
                  </button>
                </div>
              )}
            </div>
            {pages.length > 1 && (
              <div className="browser-tabs-chips" role="group">
                {(["all", "page", "file", ...(hasAgentPages ? (["agent"] as const) : [])] as const).map((f) => (
                  <button key={f} type="button" className={"browser-tabs-chip" + (filter === f ? " is-on" : "")} aria-pressed={filter === f} onClick={() => setTabsFilter(f)}>
                    {f === "agent" && "✦ "}
                    {t(f === "all" ? "browser.tabs.filter.all" : f === "page" ? "browser.tabs.filter.pages" : f === "file" ? "browser.tabs.filter.files" : "browser.tabs.filter.agents")}
                  </button>
                ))}
              </div>
            )}
            <div className="browser-tabs-drawer-body">
              {pages.length === 0 && <div className="browser-menu-note">{t("browser.tabs.empty")}</div>}
              {shownPages.map((p) => {
                const far = remoteOf(pageAddress(p));
                const described = describePage(p, far).full;
                const full = far ? `${hostNameOf(far.hostId)} · ${described.replace(/^https?:\/\//i, "")}` : described;
                return (
                <div key={p.id} className={"browser-tabs-row" + (p.id === activeId ? " is-active" : "")}>
                  <button
                    type="button"
                    className="browser-tabs-row-main"
                    onClick={() => {
                      activatePage(p.id);
                      setTabsOpen(false);
                    }}
                    title={full}
                    aria-current={p.id === activeId ? "page" : undefined}
                  >
                    {far ? (
                      <span className="browser-tabs-badge-wrap">
                        <TabBadge page={p} />
                        <span className="browser-tabs-badge-host" aria-hidden="true"><MonitorIcon size={9} /></span>
                      </span>
                    ) : (
                      <TabBadge page={p} />
                    )}
                    <span className="browser-tabs-row-text">
                      <span className="browser-tabs-row-title">{tabLabel(p, far)}</span>
                      <span className="browser-tabs-row-sub">{full}</span>
                    </span>
                    {p.kind === "url" && p.control && controlSetting !== "off" && <span className="bctl-who">{controlAgentName(p.control, t("browserControl.anAgent"))}</span>}
                  </button>
                  <button type="button" className="browser-tabs-row-x" onClick={() => closePage(p.id)} title={t("browser.closePage")} aria-label={t("browser.closePage")}>
                    <CloseIcon size={10} />
                  </button>
                </div>
                );
              })}
              {freeServers.length > 0 && (
                <>
                  {pages.length > 0 && <div className="browser-tabs-sep" />}
                  <div className="browser-tabs-heading">{t("browser.tabs.servers")}</div>
                  {freeServers.map((s) => (
                    <div key={s.port} className="browser-tabs-row">
                      <span className="browser-tabs-row-main is-static">
                        <span className="browser-tabs-badge is-server">
                          <span className={"browser-panel-dot" + (s.alive ? " is-alive" : "")} />
                        </span>
                        <span className="browser-tabs-row-text">
                          <span className="browser-tabs-row-title">{`localhost:${s.port}`}</span>
                          <span className="browser-tabs-row-sub">{t(s.alive ? "browser.tabs.serverAlive" : "browser.tabs.serverDown")}</span>
                        </span>
                      </span>
                      <button
                        type="button"
                        className="browser-tabs-open"
                        onClick={() => {
                          openUrlInPreview(s.url);
                          setTabsOpen(false);
                        }}
                        title={s.url}
                      >
                        {t("browser.tabs.openServer")}
                      </button>
                    </div>
                  ))}
                </>
              )}
              <div className="browser-tabs-sep" />
              <button type="button" className="browser-tabs-new" onClick={startNewTab}>
                <PlusIcon />
                {t("browser.tabs.new")}
              </button>
            </div>
          </div>
        </>
      )}

      {closedToast && (
        <div className="browser-panel-toast is-over-drawer" data-cover-ignore role="status">
          <span>
            {closedToast.snapshot.pages.length === 1 ? t("browser.toast.closedOne") : t("browser.toast.closed", { n: closedToast.snapshot.pages.length })}
            {closedToast.agents > 0 && ` · ${t("browser.toast.closedAgents", { n: closedToast.agents })}`}
          </span>
          <button
            type="button"
            className="browser-panel-toast-link"
            onClick={() => {
              restorePages(closedToast.snapshot);
              setClosedToast(null);
            }}
          >
            {t("browser.toast.undo")}
          </button>
        </div>
      )}
    </div>
  );
}
