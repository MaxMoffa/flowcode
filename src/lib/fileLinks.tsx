import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isPreviewableFile } from "../browser/browserStore";
import { getBrowserSettings } from "../browser/browserSettings";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useContextMenu, type ContextMenuItem } from "../context-menu/ContextMenuContext";
import { iconSvg, MenuIcons } from "../context-menu/menuIcons";
import { t } from "../i18n";
import { toWindowsPath } from "../terminal/wslPath";
import { isDeniedOpenPath, isExecutablePath, type ParsedPath } from "./filePaths";
import { basename } from "./path";
import { useNearViewport } from "../../shared/useNearViewport";

/** What a path link points at, as the backend's `path_kind` reports it. */
export interface PathTarget {
  /** Absolute and normalized. */
  path: string;
  kind: "file" | "dir";
  /** A file the built-in editor can open (UTF-8 text, at most 20 MB). */
  text: boolean;
}

/** What the app can do with a path link beyond the OS (see App.tsx). */
export interface FileLinkActions {
  /** Opens a text file in an editor tab, at `line` (1-based) when given. */
  openInEditor: (path: string, line?: number) => void;
  /** Shows a folder in the explorer panel. */
  browseFolder: (path: string) => void;
  /** Shows a file (html, svg, pdf, image...) in the Browser panel. */
  openInPreview: (path: string) => void;
  /** The paths are on another PC: nothing can be opened, revealed or run through this one's OS, only viewed here. */
  remote?: boolean;
}

/** How a chat finds out what a path in it is. Absent = this PC's disk; another PC's chat brings its own. */
export const FileLinkResolverContext = createContext<((path: string, cwd: string | null) => Promise<PathTarget | null>) | null>(null);

export const FileLinkActionsContext = createContext<FileLinkActions | null>(null);

/** The folder relative paths in a chat resolve against. `null` (the
 * default) = this chat's paths are not on this PC (a remote one's): no links. */
export const FileLinkCwdContext = createContext<string | null>(null);

/** The WSL distro a chat's agent runs in: its Linux paths are mapped to Windows ones before they're checked or opened. `null` = a Windows chat. */
export const FileLinkWslContext = createContext<string | null>(null);

/** Pages the system browser renders, as BROWSER_VIEWABLE_EXT in src-tauri/src/system.rs. */
export const isBrowserPage = (path: string) => /\.(html?|xhtml|svg)$/i.test(path);

/** Whether a previewable local file may go to the system browser: pages (html, svg) count as "executable" for the default app, but the browser only renders them. */
export const opensInSystemBrowser = (path: string) => isPreviewableFile(path) && (isBrowserPage(path) || !isExecutablePath(path));

/** How long an answer is trusted: a file can be created or deleted meanwhile. */
const CHECK_TTL_MS = 60_000;
/** A negative answer is trusted only briefly: the file is often created right after. */
const MISS_TTL_MS = 4_000;
const PATH_SETTLE_MS = 275;
const CACHE_MAX = 2000;
type CacheEntry = { at: number; ttl: number; value: Promise<PathTarget | null> };
const cache = new Map<string, CacheEntry>();
const isFresh = (e: CacheEntry, now: number) => now - e.at < e.ttl;

/** Checks asked within one frame, sent to the backend as one batch. */
let batch: Array<{ path: string; cwd: string | null; resolve: (target: PathTarget | null) => void }> = [];
let batchScheduled = false;

function flushBatch() {
  batchScheduled = false;
  const queries = batch;
  batch = [];
  if (queries.length === 0) return;
  invoke<Array<PathTarget | null>>("path_kinds", { queries: queries.map(({ path, cwd }) => ({ path, cwd })) })
    .then((found) => queries.forEach((q, i) => q.resolve(found[i] ?? null)))
    .catch(() => queries.forEach((q) => q.resolve(null)));
}

function askBackend(path: string, cwd: string | null): Promise<PathTarget | null> {
  return new Promise((resolve) => {
    batch.push({ path, cwd, resolve });
    if (batchScheduled) return;
    batchScheduled = true;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(flushBatch);
    else setTimeout(flushBatch, 0);
  });
}

/** What `path` (relative ones against `cwd`) points at on disk, or null when
 * nothing is there. Answers are cached for a minute, so a terminal
 * hovered line by line or a chat redrawn while streaming asks only once;
 * the questions of one frame travel as one batch. */
export function checkPath(path: string, cwd?: string | null): Promise<PathTarget | null> {
  if (!path || path.includes("\0")) return Promise.resolve(null);
  const key = `${cwd ?? ""}\0${path}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && isFresh(hit, now)) return hit.value;
  if (cache.size >= CACHE_MAX) {
    for (const [k, v] of cache) if (!isFresh(v, now)) cache.delete(k);
    if (cache.size >= CACHE_MAX) cache.clear();
  }
  const value = askBackend(path, cwd || null);
  const entry: CacheEntry = { at: now, ttl: CHECK_TTL_MS, value };
  cache.set(key, entry);
  // Once known to be a miss, the entry expires soon (counted from the answer).
  void value.then((found) => {
    if (found === null) {
      entry.at = Date.now();
      entry.ttl = MISS_TTL_MS;
    }
  });
  return value;
}

export const PathIcons = {
  file: iconSvg(
    <>
      <path d="M6.5 3.5h7l4 4v12a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" />
      <path d="M13.5 3.5v4h4" />
    </>,
  ),
  folder: iconSvg(<path d="M3.5 6.5a1 1 0 0 1 1-1H9l2 2h8.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />),
  edit: iconSvg(<path d="M16.5 3.5 20.5 7.5 8 20 3.5 20.5 4 16z" />),
  explorer: iconSvg(
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="1.6" />
      <path d="M9 4.5v15" />
    </>,
  ),
  copy: iconSvg(
    <>
      <rect x="7" y="3.5" width="9" height="4" rx="1" />
      <path d="M15.5 5.5H18a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19V7A1.5 1.5 0 0 1 6 5.5h2.5" />
    </>,
  ),
};

/** The menu a click on an existing path shows. Never runs anything: a
 * program or script (by extension) gets no "open with the default app" -
 * text an agent or a program printed is not something to launch. */
function pathMenuItems(target: PathTarget, actions: FileLinkActions | null, line?: number): ContextMenuItem[] {
  const isFile = target.kind === "file";
  const items: ContextMenuItem[] = [
    {
      label: basename(target.path.replace(/[\\/]+$/, "")) || target.path,
      icon: isFile ? PathIcons.file : PathIcons.folder,
      disabled: true,
    },
    { label: "path-separator", separator: true },
  ];
  const remote = !!actions?.remote;
  if (isFile && actions && isPreviewableFile(target.path)) {
    items.push({ label: t("pathLink.openInPreview"), icon: MenuIcons.globe, onSelect: () => actions.openInPreview(target.path) });
  }
  // Pages (html, svg) count as "executable" for the default app, which could run them in whatever handles
  // the extension; the system browser only renders them (open_in_system_browser hands it a file:// URL).
  if (!remote && isFile && opensInSystemBrowser(target.path)) {
    items.push({
      label: t("pathLink.openInSystemBrowser"),
      icon: MenuIcons.openExternal,
      onSelect: () => {
        invoke("open_in_system_browser", { target: target.path }).catch(() => {});
      },
    });
  }
  if (isFile && target.text && actions) {
    items.push({ label: t("pathLink.openFile"), icon: PathIcons.edit, onSelect: () => actions.openInEditor(target.path, line) });
  }
  if (!remote && isFile && !isExecutablePath(target.path)) {
    items.push({
      label: t("pathLink.openDefault"),
      icon: MenuIcons.openExternal,
      onSelect: () => {
        invoke("open_with_default_app", { path: target.path }).catch(() => {});
      },
    });
  }
  if (!remote && isFile && !isDeniedOpenPath(target.path)) {
    items.push({
      label: t("pathLink.openWith"),
      icon: MenuIcons.openExternal,
      onSelect: () => {
        invoke("open_with_chooser", { path: target.path }).catch(() => {});
      },
    });
  }
  if (!remote && !isFile) {
    items.push({
      label: t("pathLink.openFolder"),
      icon: MenuIcons.openExternal,
      onSelect: () => {
        invoke("open_with_default_app", { path: target.path }).catch(() => {});
      },
    });
  }
  if (!isFile && actions && !remote) {
    items.push({ label: t("pathLink.openInExplorer"), icon: PathIcons.explorer, onSelect: () => actions.browseFolder(target.path) });
  }
  if (!remote) {
    items.push({
      label: t("pathLink.reveal"),
      icon: PathIcons.folder,
      onSelect: () => {
        revealItemInDir(target.path).catch(() => {});
      },
    });
  }
  items.push({
    label: t("pathLink.copy"),
    icon: PathIcons.copy,
    onSelect: () => {
      navigator.clipboard.writeText(target.path).catch(() => {});
    },
  });
  return items;
}

/** Shows the path menu at a click. */
export function useOpenPath(): (event: { clientX: number; clientY: number }, target: PathTarget, line?: number) => void {
  const { show } = useContextMenu();
  const actions = useContext(FileLinkActionsContext);
  return useCallback(
    (event, target, line) => {
      // Read at click time: a menu-less open needs no subscription.
      if (target.kind === "file" && actions && isPreviewableFile(target.path)) {
        const { artifacts } = getBrowserSettings();
        if (artifacts === "app") {
          actions.openInPreview(target.path);
          return;
        }
        if (artifacts === "system" && !actions.remote && opensInSystemBrowser(target.path)) {
          invoke("open_in_system_browser", { target: target.path }).catch(() => {});
          return;
        }
        if (artifacts === "system") { actions.openInPreview(target.path); return; }
      }
      show(event.clientX, event.clientY, pathMenuItems(target, actions, line));
    },
    [actions, show],
  );
}

/** The path menu at a right click, whatever the Browser settings say for a left click. */
export function usePathMenu(): (event: { clientX: number; clientY: number }, target: PathTarget, line?: number) => void {
  const { show } = useContextMenu();
  const actions = useContext(FileLinkActionsContext);
  return useCallback((event, target, line) => show(event.clientX, event.clientY, pathMenuItems(target, actions, line)), [actions, show]);
}

/** A path written in the chat, as a link once the disk says it exists - plain
 * text until then (and for good when it doesn't, or the chat is a remote PC's). */
export function ChatPathLink({ parsed, children }: { parsed: ParsedPath; children: ReactNode }) {
  const cwd = useContext(FileLinkCwdContext);
  const distro = useContext(FileLinkWslContext);
  const open = useOpenPath();
  const menu = usePathMenu();
  const resolver = useContext(FileLinkResolverContext);
  // A WSL agent writes Linux paths (`/mnt/c/...`): map them to the Windows ones the disk check and the opener need.
  const path = distro && parsed.path.startsWith("/") ? toWindowsPath(distro, parsed.path) : parsed.path;
  const key = `${cwd ?? ""}\0${path}`;
  const [resolved, setResolved] = useState<{ key: string; target: PathTarget | null } | null>(null);
  const target = cwd !== null && resolved?.key === key ? resolved.target : null;
  // Only links near the viewport hit the disk (a long chat has hundreds).
  const [nearRef, near] = useNearViewport<HTMLSpanElement>("400px");
  useEffect(() => {
    if (cwd === null || !near) return;
    let live = true;
    const resolve = () => {
      void (resolver ?? checkPath)(path, cwd).then((found) => {
        if (live) setResolved({ key, target: found });
      });
    };
    const hit = cache.get(key);
    // Partial paths change with each streamed chunk; cached paths stay immediate.
    const timer = hit && isFresh(hit, Date.now()) ? null : window.setTimeout(resolve, PATH_SETTLE_MS);
    if (timer === null) resolve();
    return () => {
      live = false;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [path, cwd, key, near, resolver]);
  if (!target) return near ? <>{children}</> : <span ref={nearRef}>{children}</span>;
  // A span, not a <button>: a long path must wrap with the text around it.
  return (
    <span
      role="button"
      tabIndex={0}
      className="chat-path-link"
      title={target.path}
      onClick={(e) => {
        // Inside a tool step's <summary>: the click is the link's, not a toggle.
        e.preventDefault();
        e.stopPropagation();
        open(e, target, parsed.line);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        menu(e, target, parsed.line);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        const box = e.currentTarget.getBoundingClientRect();
        open({ clientX: box.left, clientY: box.bottom }, target, parsed.line);
      }}
    >
      {children}
    </span>
  );
}
