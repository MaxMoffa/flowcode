import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useOpenContextMenu, type ContextMenuItem } from "../context-menu/ContextMenuContext";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { useFavorites } from "../favorites/favoritesContext";
import { FileTypeIcon } from "./fileIcons";
import { FileInfoDialog } from "./FileInfoDialog";
import type { ExplorerLinkMode } from "../settings/modes";
import { isRootPath, parentPath, separatorOf, trimTrailingSeparators, truncatePath } from "../lib/path";
import { readBool, usePersistentState, writeBool } from "../lib/storage";
import { useI18n } from "../i18n";
import { useTerminalSettings } from "../terminal/TerminalSettingsContext";
import { openProjectMove } from "../remoteHosts/projectMove";
import { iconSvg, MenuIcons } from "../context-menu/menuIcons";
import type { GitDecor } from "../git/gitDecor";
import { isPreviewableFile, openFileInPreview } from "../browser/browserStore";
import { useFsBackend, type FsEntry } from "./fsBackend";
import { isDeniedOpenPath } from "../lib/filePaths";

/** A rejection as text: a Tauri command rejects with a string, a remote request with an Error. */
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const Icons = {
  open: iconSvg(<><rect x="4" y="6" width="16" height="13" rx="1.6" /><path d="M4 9h16" /></>),
  reveal: iconSvg(<><path d="M3.5 6.5a1 1 0 0 1 1-1H9l2 2h8.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /></>),
  openContaining: iconSvg(
    <>
      <path d="M3.5 6.5a1 1 0 0 1 1-1H9l2 2h8.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />
      <path d="M9.5 15.5 12.5 12.5 9.5 9.5" />
    </>,
  ),
  rename: iconSvg(<><path d="M16.5 3.5 20.5 7.5 8 20 3.5 20.5 4 16z" /></>),
  duplicate: iconSvg(<><rect x="8.5" y="8.5" width="11" height="11" rx="1.6" /><path d="M15.5 8.5V5.6A1.6 1.6 0 0 0 13.9 4H5.6A1.6 1.6 0 0 0 4 5.6v8.3A1.6 1.6 0 0 0 5.6 15.5H8.5" /></>),
  copy: iconSvg(<><rect x="7" y="3.5" width="9" height="4" rx="1" /><path d="M15.5 5.5H18a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19V7A1.5 1.5 0 0 1 6 5.5h2.5" /><line x1="8.5" y1="12" x2="15.5" y2="12" /><line x1="8.5" y1="16" x2="13.5" y2="16" /></>),
  newFile: iconSvg(<><path d="M6 3.5h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-16a1 1 0 0 1 1-1z" /><line x1="9" y1="14" x2="15" y2="14" /><line x1="12" y1="11" x2="12" y2="17" /></>),
  newFolder: iconSvg(<><path d="M3.5 6.5a1 1 0 0 1 1-1H9l2 2h8.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /><line x1="9.5" y1="10.5" x2="9.5" y2="15.5" /><line x1="7" y1="13" x2="12" y2="13" /></>),
  delete: iconSvg(<><path d="M5 7.5h14" /><path d="M9.5 7.5V5.6c0-.6.4-1 1-1h3c.6 0 1 .4 1 1v1.9" /><path d="M7 7.5 7.7 19a1.3 1.3 0 0 0 1.3 1.3h6a1.3 1.3 0 0 0 1.3-1.3l.7-11.5" /></>),
  info: iconSvg(<><circle cx="12" cy="12" r="8.7" /><line x1="12" y1="11" x2="12" y2="16.5" /><circle cx="12" cy="8" r="0.15" fill="currentColor" stroke="currentColor" strokeWidth="1.8" /></>),
  back: iconSvg(<><line x1="19" y1="12" x2="5" y2="12" /><polyline points="11 6 5 12 11 18" /></>),
  home: iconSvg(<><path d="M4 11.5 12 4.5l8 7" /><path d="M6 10.5V19a1 1 0 0 0 1 1h3.5v-5h3v5H17a1 1 0 0 0 1-1v-8.5" /></>),
  terminal: iconSvg(<><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><polyline points="7 9.5 10.5 12.5 7 15.5" /><line x1="12.5" y1="15.5" x2="16.5" y2="15.5" /></>),
  eye: iconSvg(<><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.6" /></>),
  refresh: iconSvg(<><path d="M4 12a8 8 0 0 1 13.66-5.66L20 8.5" /><path d="M20 4v4.5h-4.5" /><path d="M20 12a8 8 0 0 1-13.66 5.66L4 15.5" /><path d="M4 20v-4.5h4.5" /></>),
  search: iconSvg(<><circle cx="10.5" cy="10.5" r="6.5" /><line x1="15.3" y1="15.3" x2="20.5" y2="20.5" /></>),
  link: iconSvg(<><path d="M9.5 14.5 14.5 9.5" /><path d="M11 7.5 13 5.5a3 3 0 0 1 4.24 4.24l-2 2" /><path d="M13 16.5 11 18.5a3 3 0 0 1-4.24-4.24l2-2" /></>),
  star: iconSvg(<path d="M12 3.8l2.35 4.9 5.35.68-3.9 3.75.98 5.37L12 15.9l-4.78 2.6.98-5.37-3.9-3.75 5.35-.68z" />),
  kebab: (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" stroke="none">
      <circle cx="12" cy="5.5" r="1.9" />
      <circle cx="12" cy="12" r="1.9" />
      <circle cx="12" cy="18.5" r="1.9" />
    </svg>
  ),
  smallCopy: (
    <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" width="12" height="12" fill="none" stroke="currentColor">
      <rect x="7" y="3.5" width="9" height="4" rx="1" />
      <path d="M15.5 5.5H18a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 19V7A1.5 1.5 0 0 1 6 5.5h2.5" />
    </svg>
  ),
  smallCheck: (
    <svg viewBox="0 0 24 24" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" width="12" height="12" fill="none" stroke="currentColor">
      <polyline points="5 12.5 10 17.5 19 7" />
    </svg>
  ),
};

async function copyToClipboard(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    try {
      document.execCommand("copy");
    } catch {
      /* clipboard unavailable */
    }
    document.body.removeChild(el);
  }
}

function FolderGlyph() {
  return (
    <span className="file-tree-icon ft-folder">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" stroke="none">
        <path d="M3.5 6.5a1 1 0 0 1 1-1H9l2 2h8.5a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" />
      </svg>
    </span>
  );
}

function EntryIcon({ entry }: { entry: FsEntry }) {
  return entry.is_dir ? <FolderGlyph /> : <FileTypeIcon name={entry.name} />;
}

function sameEntries(a: FsEntry[], b: FsEntry[]): boolean {
  return a.length === b.length && a.every((e, i) => e.path === b[i].path && e.is_dir === b[i].is_dir);
}

/** Exported so Settings → Informazioni's "Ripristina terminale" can clear it
 * as part of a full reset, without duplicating the key string. */
export const SHOW_HIDDEN_KEY = "flowcode.showHiddenFiles";
const readHiddenFlag = (key: string) => readBool(key, false);

interface InlineEditRowProps {
  icon: React.ReactNode;
  initialValue: string;
  allowUnchanged?: boolean;
  onCommit: (value: string) => void;
  onCancel: () => void;
}

function InlineEditRow({ icon, initialValue, allowUnchanged, onCommit, onCancel }: InlineEditRowProps) {
  const [value, setValue] = useState(initialValue);
  const ref = useRef<HTMLInputElement>(null);
  // Enter commits, and the blur that follows (the row unmounting, or the
  // user clicking away while the rename is still in flight) must not commit
  // a second time - that second rename would fail against the old path.
  const doneRef = useRef(false);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  function commit() {
    if (doneRef.current) return;
    doneRef.current = true;
    const trimmed = value.trim();
    if (!trimmed || (!allowUnchanged && trimmed === initialValue)) {
      onCancel();
      return;
    }
    onCommit(trimmed);
  }

  function cancel() {
    doneRef.current = true;
    onCancel();
  }

  return (
    <div className="file-tree-row is-editing">
      <span className="file-tree-chevron-spacer" />
      {icon}
      <input
        ref={ref}
        className="file-tree-rename-input"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") cancel();
        }}
      />
    </div>
  );
}

function gitClass(letter: string): string {
  if (letter === "!") return "git-conflict";
  return letter === "A" || letter === "U" ? "git-add" : "git-mod";
}

interface FileRowProps {
  entry: FsEntry;
  active: boolean;
  copied: boolean;
  /** Folder shown under the name for a recursive-search hit; "" otherwise. */
  dir: string;
  /** Git status letter (see gitDecor), shown after the name. */
  git?: string;
  /** A folder with changes inside: shows a dot. */
  gitDir?: boolean;
  onClick: (entry: FsEntry) => void;
  onDoubleClick: (entry: FsEntry) => void;
  onContextMenu: (e: React.MouseEvent, entry: FsEntry) => void;
  onCopy: (path: string) => void;
}

// Memoized with primitive props and stable handlers so a poll tick, a copy
// flash or a selection change re-renders only the rows that actually changed
// instead of the whole listing.
const FileRow = memo(function FileRow({ entry, active, copied, dir, git, gitDir, onClick, onDoubleClick, onContextMenu, onCopy }: FileRowProps) {
  const { t } = useI18n();
  return (
    <div
      className={"file-tree-row" + (active ? " is-active" : "") + (git ? " has-git " + gitClass(git) : "")}
      onClick={() => onClick(entry)}
      onDoubleClick={() => onDoubleClick(entry)}
      onContextMenu={(e) => onContextMenu(e, entry)}
    >
      <EntryIcon entry={entry} />
      <div className="file-tree-name-col">
        <span className="file-tree-name">{entry.name}</span>
        {dir && (
          <span className="file-tree-result-path" title={dir}>
            {dir}
          </span>
        )}
      </div>
      {git && <span className="file-tree-git">{git}</span>}
      {gitDir && <span className="file-tree-git-dot" />}
      <button
        type="button"
        className={"file-tree-copy-btn" + (copied ? " is-copied" : "")}
        aria-label={t("files.copyPathOf", { name: entry.name })}
        title={t("files.copyPath")}
        onClick={(e) => {
          e.stopPropagation();
          onCopy(entry.path);
        }}
      >
        {copied ? Icons.smallCheck : Icons.smallCopy}
      </button>
    </div>
  );
});

interface FileTreeProps {
  cwd: string;
  onNavigate: (path: string) => void;
  /** Jumps to the terminal's default start folder (home). */
  onGoHome: () => void;
  onOpenFile: (path: string) => void;
  /** Absent (another PC's explorer): no "open in terminal" item. */
  onOpenTerminal?: (path: string) => void;
  /** Folder favorites (menu items), from the favorites context. */
  favorites?: boolean;
  /** Shell id of the active terminal, stored with a favorite added here. */
  shell?: string;
  /** Both absent (another PC's explorer): no link-mode menu item. */
  linkMode?: ExplorerLinkMode;
  onSetLinkMode?: (mode: ExplorerLinkMode) => void;
  /** "Open in preview" for previewable files; this PC only. */
  openInPreview?: boolean;
  terminalBusy?: boolean;
  /** False while the explorer tab is hidden behind another sidebar tab: the
   * fallback poll then pauses, and one reload runs when it comes back. */
  visible?: boolean;
  /** Git decorations (letter on files, dot on folders with changes inside). */
  gitDecor?: GitDecor | null;
  /** Whose folders these are, for "Copy to another computer": `"local"` or a host id. Absent: no such menu item. */
  projectMoveSource?: string;
}

// Counts the backend name searches up: a newer one makes the walk of an older
// one stop (see fs.rs's `search_dir`).
let searchGeneration = 0;

export function FileTree({
  cwd,
  onNavigate,
  onGoHome,
  onOpenFile,
  onOpenTerminal,
  favorites = false,
  shell,
  linkMode,
  onSetLinkMode,
  openInPreview = false,
  terminalBusy = false,
  visible = true,
  gitDecor,
  projectMoveSource,
}: FileTreeProps) {
  const { t } = useI18n();
  const fs = useFsBackend();
  const { isFavorite, add: addFavorite, remove: removeFavorite } = useFavorites();
  const { explorerDoubleClick } = useTerminalSettings();
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [creating, setCreating] = useState<"file" | "dir" | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [infoEntry, setInfoEntry] = useState<FsEntry | null>(null);
  const [showHidden, setShowHidden] = usePersistentState(SHOW_HIDDEN_KEY, readHiddenFlag, writeBool);
  const [headerRenameDraft, setHeaderRenameDraft] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FsEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const openMenu = useOpenContextMenu();
  const confirm = useConfirmDialog();
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const headerRenameInputRef = useRef<HTMLInputElement>(null);
  const pathEditDoneRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  // Re-reads when the panel is shown again; the first run is skipped because
  // the cwd effect below already loads on mount.
  const visibleMountedRef = useRef(false);
  useEffect(() => {
    if (!visibleMountedRef.current) {
      visibleMountedRef.current = true;
      return;
    }
    if (visible) reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  function toggleSearch() {
    // Side effects stay out of the state updater (StrictMode double-invokes it).
    if (searchOpen) {
      setSearchQuery("");
      setSearchResults(null);
    }
    setSearchOpen(!searchOpen);
  }

  // Recursive (subfolders included) search, debounced so a fast typist
  // doesn't fire a filesystem walk on every keystroke. `read_dir`'s own
  // flat `entries` only ever cover the current folder, so a real query
  // needs the dedicated backend walk instead of a client-side filter.
  useEffect(() => {
    const query = searchQuery.trim();
    if (!fs.search || !searchOpen || !query || !cwd) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    let cancelled = false;
    const timer = setTimeout(() => {
      fs.search?.(cwd, query, showHidden, ++searchGeneration)
        .then((result) => {
          if (!cancelled) setSearchResults(result);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [fs, searchOpen, searchQuery, cwd, showHidden]);

  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );

  function handleCopyPath(path: string) {
    copyToClipboard(path);
    setCopiedPath(path);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopiedPath(null), 1200);
    setToast(t("files.pathCopied"));
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 1600);
  }

  // Only the newest listing request may land: clicking through folders
  // quickly (or a slow WSL/network path) can resolve out of order, and an
  // older answer must not replace the folder actually being shown.
  const reloadSeqRef = useRef(0);
  const reload = useCallback(() => {
    if (!cwd) return;
    const seq = ++reloadSeqRef.current;
    fs.readDir(cwd, showHidden)
      .then((result) => {
        if (seq !== reloadSeqRef.current) return;
        // Same listing (a watcher event that changed nothing visible, a poll):
        // keep the old array so the tree doesn't re-render for nothing.
        setEntries((prev) => (prev && sameEntries(prev, result) ? prev : result));
        setError(null);
      })
      .catch((e) => {
        if (seq === reloadSeqRef.current) setError(errText(e));
      });
  }, [fs, cwd, showHidden]);

  function toggleShowHidden() {
    setShowHidden((prev) => !prev);
  }

  // The old folder's rows must not stay clickable while the new listing is
  // loading (a click would navigate relative to the wrong folder): back to the
  // "loading" state until read_dir answers.
  useEffect(() => {
    setEntries(null);
    setSelected(null);
  }, [cwd]);

  useEffect(() => {
    setCreating(null);
    setRenamingPath(null);
    reload();
  }, [reload]);

  // Follows the folder on disk: the backend watches it and says when entries
  // are created, removed or renamed (files deleted in another program, a
  // build writing output, ...). Bursts are folded into one reload. A folder
  // that can't be watched (a network/WSL share) is polled instead, while
  // the window is in view; so is a backend without a watcher (another PC).
  useEffect(() => {
    if (!cwd) return;
    let disposed = false;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    const scheduleReload = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(reload, 150);
    };
    const startPoll = (ms: number) => {
      poll = setInterval(() => {
        if (document.visibilityState === "visible" && visibleRef.current) reload();
      }, ms);
    };
    const unwatch = fs.watch?.(cwd, scheduleReload, () => {
      if (!disposed) startPoll(3000);
    });
    if (!fs.watch) startPoll(15_000);
    // Whatever changed while the window was hidden or asleep.
    const onVisible = () => {
      if (document.visibilityState === "visible") reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      unwatch?.();
      if (debounce) clearTimeout(debounce);
      if (poll) clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [fs, cwd, reload]);

  function goUp() {
    if (cwd) onNavigate(parentPath(cwd));
  }

  function startEditPath() {
    if (!cwd) return;
    pathEditDoneRef.current = false;
    setHeaderRenameDraft(cwd);
    setRenamingPath(cwd);
  }

  useEffect(() => {
    if (renamingPath === cwd && cwd) {
      headerRenameInputRef.current?.focus();
      headerRenameInputRef.current?.select();
    }
  }, [renamingPath, cwd]);

  function commitPathEdit() {
    // Enter commits and the blur from unmounting the input must not commit
    // again; Escape sets the flag too so its blur doesn't navigate.
    if (pathEditDoneRef.current) return;
    pathEditDoneRef.current = true;
    const trimmed = trimTrailingSeparators(headerRenameDraft.trim()) || "/";
    setRenamingPath(null);
    if (trimmed === cwd) return;
    onNavigate(trimmed);
  }

  // A folder is entered on a single click or a double one, per the setting;
  // either way a click selects the row, and a file only ever opens on a
  // double click.
  function handleRowClick(entry: FsEntry) {
    if (entry.is_dir && !explorerDoubleClick) onNavigate(entry.path);
    else setSelected(entry.path);
  }

  function handleRowDoubleClick(entry: FsEntry) {
    if (entry.is_dir) onNavigate(entry.path);
    else onOpenFile(entry.path);
  }

  async function handleDelete(entry: FsEntry) {
    const ok = await confirm({
      title: t("common.delete"),
      message: t(entry.is_dir ? "files.delete.folder" : "files.delete.file", { name: entry.name }),
      confirmLabel: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await fs.remove(entry.path, entry.is_dir);
      reload();
    } catch (e) {
      window.alert(t("files.error.delete", { error: errText(e) }));
    }
  }

  async function handleDuplicate(entry: FsEntry) {
    try {
      await fs.duplicate?.(entry.path);
      reload();
    } catch (e) {
      window.alert(t("files.error.duplicate", { error: errText(e) }));
    }
  }

  async function commitRename(entry: FsEntry, newName: string) {
    try {
      await fs.rename(entry.path, newName);
    } catch (e) {
      window.alert(t("files.error.rename", { error: errText(e) }));
    } finally {
      setRenamingPath(null);
      reload();
    }
  }

  async function commitCreate(kind: "file" | "dir", name: string) {
    try {
      await fs.create(cwd, name, kind);
    } catch (e) {
      window.alert(t("files.error.create", { error: errText(e) }));
    } finally {
      setCreating(null);
      reload();
    }
  }

  function entryMenuItems(entry: FsEntry): ContextMenuItem[] {
    const items: ContextMenuItem[] = [];
    if (!entry.is_dir) {
      items.push({ label: t("files.open"), icon: Icons.open, onSelect: () => onOpenFile(entry.path) });
      if (openInPreview && isPreviewableFile(entry.path)) {
        items.push({ label: t("pathLink.openInPreview"), icon: MenuIcons.globe, onSelect: () => openFileInPreview(entry.path) });
      }
      if (fs.openWith && !isDeniedOpenPath(entry.path)) {
        const openWith = fs.openWith;
        items.push({ label: t("pathLink.openWith"), icon: MenuIcons.openExternal, onSelect: () => openWith(entry.path) });
      }
    } else if (onOpenTerminal) {
      items.push({
        label: t("files.openInTerminal"),
        icon: Icons.terminal,
        onSelect: () => onOpenTerminal(entry.path),
      });
    }
    // Only meaningful for a search result - while just browsing, an entry's
    // containing folder already *is* the current cwd, so this would be a
    // no-op offered on every single row for no reason.
    if (isSearching) {
      items.push({
        label: t("files.openContaining"),
        icon: Icons.openContaining,
        onSelect: () => {
          onNavigate(parentPath(entry.path));
          setSelected(entry.path);
        },
      });
    }
    const reveal = fs.reveal;
    if (reveal) items.push({ label: t("files.reveal"), icon: Icons.reveal, onSelect: () => reveal(entry.path) });
    if (favorites && entry.is_dir) {
      const fav = isFavorite(entry.path);
      items.push({
        label: fav ? t("favorites.remove") : t("favorites.add"),
        icon: Icons.star,
        onSelect: () => (fav ? removeFavorite(entry.path) : addFavorite(entry.path, shell)),
      });
    }
    if (projectMoveSource && entry.is_dir) {
      items.push({ label: t("projectMove.menu"), onSelect: () => openProjectMove({ source: projectMoveSource, path: entry.path }) });
    }
    items.push({ separator: true, label: "sep-1" });
    items.push({ label: t("tabs.rename"), icon: Icons.rename, onSelect: () => setRenamingPath(entry.path) });
    if (fs.duplicate) items.push({ label: t("tabs.duplicate"), icon: Icons.duplicate, onSelect: () => handleDuplicate(entry) });
    items.push({ label: t("files.copyPath"), icon: Icons.copy, onSelect: () => handleCopyPath(entry.path) });
    items.push({ separator: true, label: "sep-2" });
    if (fs.info) {
      items.push({ label: t("files.info"), icon: Icons.info, onSelect: () => setInfoEntry(entry) });
      items.push({ separator: true, label: "sep-3" });
    }
    items.push({ label: t("common.delete"), icon: Icons.delete, danger: true, onSelect: () => handleDelete(entry) });
    return items;
  }

  /** Whether clicking a folder in the tree actually `cd`s the terminal - see
   * `ExplorerLinkMode`. Exposed as a two-way submenu (not a plain toggle) so
   * the always-on "disconnected" choice reads as a distinct, deliberate state
   * from "auto"'s automatic, temporary suspension while a full-screen
   * program owns the shell. */
  function linkModeItem(): ContextMenuItem[] {
    const setMode = onSetLinkMode;
    if (!linkMode || !setMode) return [];
    return [{
      label: t("files.link"),
      icon: Icons.link,
      submenu: [
        { label: t("files.link.connected"), checked: linkMode === "auto", onSelect: () => setMode("auto") },
        { label: t("files.link.disconnected"), checked: linkMode === "disconnesso", onSelect: () => setMode("disconnesso") },
      ],
    }];
  }

  function backgroundMenuItems(): ContextMenuItem[] {
    return [
      { label: t("files.newFile"), icon: Icons.newFile, onSelect: () => setCreating("file") },
      { label: t("files.newFolder"), icon: Icons.newFolder, onSelect: () => setCreating("dir") },
      ...(linkMode ? [{ separator: true, label: "sep-bg1" }, ...linkModeItem()] : []),
    ];
  }

  function headerMenuItems(): ContextMenuItem[] {
    const cwdFav = favorites && cwd ? isFavorite(cwd) : false;
    // Saving "the current folder" only makes sense while it actually
    // reflects the terminal's real cwd - once a full-screen program (Claude
    // Code, Codex, vim...) owns the shell, the explorer may be browsing
    // somewhere the shell never actually visited.
    const canFavoriteCurrent = !!cwd && !terminalBusy;
    return [
      { label: t("files.showHidden"), icon: Icons.eye, checked: showHidden, onSelect: toggleShowHidden },
      ...(favorites
        ? [
            { separator: true, label: "sep-h1" },
            {
              label: cwdFav ? t("favorites.removeCurrent") : t("favorites.addCurrent"),
              icon: Icons.star,
              disabled: !canFavoriteCurrent,
              onSelect: () => cwd && (cwdFav ? removeFavorite(cwd) : addFavorite(cwd, shell)),
            },
          ]
        : []),
      ...(linkMode ? [{ separator: true, label: "sep-h2" }, ...linkModeItem()] : []),
      { separator: true, label: "sep-h2b" },
      { label: t("files.newFile"), icon: Icons.newFile, onSelect: () => setCreating("file") },
      { label: t("files.newFolder"), icon: Icons.newFolder, onSelect: () => setCreating("dir") },
      { separator: true, label: "sep-h3" },
      { label: t("agents.refresh"), icon: Icons.refresh, onSelect: reload },
    ];
  }

  const isSearching = searchOpen && searchQuery.trim().length > 0;
  const visibleEntries = isSearching ? searchResults : entries;

  // These close over a lot of per-render state, so the memoized rows get
  // stable wrappers that always call the latest version.
  const rowHandlersRef = useRef({ click: handleRowClick, dbl: handleRowDoubleClick, menu: entryMenuItems, copy: handleCopyPath });
  rowHandlersRef.current = { click: handleRowClick, dbl: handleRowDoubleClick, menu: entryMenuItems, copy: handleCopyPath };
  const onRowClick = useCallback((entry: FsEntry) => rowHandlersRef.current.click(entry), []);
  const onRowDoubleClick = useCallback((entry: FsEntry) => rowHandlersRef.current.dbl(entry), []);
  const onRowCopy = useCallback((path: string) => rowHandlersRef.current.copy(path), []);
  const openMenuRef = useRef(openMenu);
  openMenuRef.current = openMenu;
  const onRowContextMenu = useCallback(
    (e: React.MouseEvent, entry: FsEntry) => openMenuRef.current(e, rowHandlersRef.current.menu(entry)),
    [],
  );

  /** The folder a recursive-search match sits in, relative to `cwd` - shown
   * next to the name so results from different subfolders (possibly
   * sharing a filename) stay distinguishable. Empty for a direct child. */
  function resultDir(entry: FsEntry): string {
    if (!cwd) return "";
    // `cwd`/`entry.path` come straight from Rust's `Path::to_string_lossy`
    // (see fs.rs's `read_dir`/`search_dir`), which is backslash-separated on
    // Windows - a hardcoded "/" prefix here never matched there, so this
    // path line silently never showed on Windows at all. Sniffed from `cwd`
    // itself rather than assumed from the platform, so a WSL UNC cwd
    // (`\\wsl.localhost\...`, still backslash-separated) works the same way.
    // A root ("/", "C:\") already ends in its separator.
    const base = trimTrailingSeparators(cwd);
    const cwdPrefix = /[\\/]$/.test(base) ? base : base + separatorOf(cwd);
    if (!entry.path.startsWith(cwdPrefix)) return "";
    const rel = entry.path.slice(cwdPrefix.length, entry.path.length - entry.name.length - 1);
    return rel;
  }

  return (
    <div className="file-tree">
      <div className="file-tree-header">
        <button
          type="button"
          className="file-tree-back"
          aria-label={t("files.up")}
          title={t("files.up")}
          disabled={isRootPath(cwd)}
          onClick={goUp}
        >
          {Icons.back}
        </button>
        <button
          type="button"
          className="file-tree-back"
          aria-label={t("files.home")}
          title={t("files.home")}
          onClick={onGoHome}
        >
          {Icons.home}
        </button>
        {renamingPath === cwd ? (
          <input
            ref={headerRenameInputRef}
            className="file-tree-header-rename-input"
            value={headerRenameDraft}
            onChange={(e) => setHeaderRenameDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={commitPathEdit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitPathEdit();
              if (e.key === "Escape") {
                pathEditDoneRef.current = true;
                setRenamingPath(null);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="file-tree-header-label"
            title={cwd}
            onClick={() => cwd && handleCopyPath(cwd)}
            onDoubleClick={startEditPath}
          >
            {truncatePath(cwd)}
          </button>
        )}
        {fs.search && (
          <button
            type="button"
            className={"file-tree-menu-btn" + (searchOpen ? " is-active" : "")}
            aria-label={t("files.search")}
            title={t("files.search")}
            onClick={toggleSearch}
          >
            {Icons.search}
          </button>
        )}
        <button
          type="button"
          className="file-tree-menu-btn"
          aria-label={t("files.folderOptions")}
          title={t("files.folderOptions")}
          onClick={(e) => openMenu(e, headerMenuItems())}
        >
          {Icons.kebab}
        </button>
      </div>
      {searchOpen && (
        <div className="file-tree-search">
          <span className="file-tree-search-icon">{Icons.search}</span>
          <input
            ref={searchInputRef}
            className="file-tree-search-input"
            placeholder={t("files.search.placeholder")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") toggleSearch();
            }}
          />
        </div>
      )}
      <div className="file-tree-list" onContextMenu={(e) => openMenu(e, backgroundMenuItems())}>
        {error && <div className="file-tree-loading">{error}</div>}
        {!error && !isSearching && entries === null && <div className="file-tree-loading">{t("common.loading")}</div>}
        {!error && isSearching && searching && searchResults === null && (
          <div className="file-tree-loading">{t("files.searching")}</div>
        )}
        {!error &&
          visibleEntries?.map((entry) =>
            renamingPath === entry.path ? (
              <InlineEditRow
                key={entry.path}
                icon={<EntryIcon entry={entry} />}
                initialValue={entry.name}
                onCommit={(value) => commitRename(entry, value)}
                onCancel={() => setRenamingPath(null)}
              />
            ) : (
              <FileRow
                key={entry.path}
                entry={entry}
                active={selected === entry.path}
                copied={copiedPath === entry.path}
                dir={isSearching ? resultDir(entry) : ""}
                git={entry.is_dir ? undefined : gitDecor?.file(entry.path)}
                gitDir={entry.is_dir && !!gitDecor && (gitDecor.dir(entry.path) || gitDecor.file(entry.path) !== undefined)}
                onClick={onRowClick}
                onDoubleClick={onRowDoubleClick}
                onContextMenu={onRowContextMenu}
                onCopy={onRowCopy}
              />
            ),
          )}
        {creating && (
          <InlineEditRow
            icon={creating === "dir" ? <FolderGlyph /> : <FileTypeIcon name={t("files.newFile.default")} />}
            initialValue={creating === "dir" ? t("files.newFolder.default") : t("files.newFile.default")}
            allowUnchanged
            onCommit={(value) => commitCreate(creating, value)}
            onCancel={() => setCreating(null)}
          />
        )}
        {!error && visibleEntries?.length === 0 && !creating && !(isSearching && searching && searchResults === null) && (
          <div className="file-tree-loading">{isSearching ? t("common.noResults") : t("files.empty")}</div>
        )}
      </div>
      {toast && (
        <div className="file-tree-toast">
          {Icons.smallCheck}
          {toast}
        </div>
      )}
      {infoEntry && fs.info && (
        <FileInfoDialog
          load={fs.info}
          path={infoEntry.path}
          name={infoEntry.name}
          isDir={infoEntry.is_dir}
          onClose={() => setInfoEntry(null)}
        />
      )}
    </div>
  );
}
