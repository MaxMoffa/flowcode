import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useI18n } from "../i18n";
import { useOutsideClose } from "../hooks/useOutsideClose";
import { basename } from "../lib/path";
import { addFavorite, isFavorite, removeFavorite, subscribeFavorites } from "../favorites/favoritesStore";
import { isNeverAsk, neverAsk, subscribeNeverAsk } from "../favorites/neverAsk";
import { FolderIcon } from "../newtab/icons";
import { realShell } from "../newtab/recentTerminals";
import "./add-folder-strip.css";

/** How long the "added" confirmation (with its Annulla) stays. */
const DONE_MS = 6000;
/** Hover delays of the "?" popover: a pass over it doesn't flash it open,
 * and the gap to the popover doesn't close it. */
const HOVER_OPEN_MS = 300;
const HOVER_CLOSE_MS = 150;

/** Tabs whose strip was set aside with "Non ora": gone for the rest of the session. */
const notNow = new Set<string>();

interface AddFolderStripProps {
  /** The tab this strip belongs to ("Non ora" is remembered per tab). */
  tabId?: string;
  cwd: string;
  /** Shell id the favorite is saved with (see `FavoriteFolder.shell`). */
  shell?: string;
}

/** A thin strip under an agent tab's header: the agent started in a project
 * folder that isn't a favorite yet - keep it on the New tab page? */
export function AddFolderStrip({ tabId, cwd, shell }: AddFolderStripProps) {
  const { t } = useI18n();
  const [markers, setMarkers] = useState<string[]>([]);
  const [phase, setPhase] = useState<"ask" | "added" | "gone">("ask");
  const [infoOpen, setInfoOpen] = useState(false);
  /** Opened by a click (stays) rather than by hovering (closes on leave). */
  const [pinned, setPinned] = useState(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  const [, setHiddenTick] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const favorite = useSyncExternalStore(subscribeFavorites, () => isFavorite(cwd));
  const never = useSyncExternalStore(subscribeNeverAsk, () => isNeverAsk(cwd));

  useEffect(() => {
    setMarkers([]);
    if (!tabId || !cwd || isFavorite(cwd) || isNeverAsk(cwd) || notNow.has(tabId)) return;
    let live = true;
    invoke<string[]>("project_markers", { path: cwd })
      .then((found) => live && setMarkers(found))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [tabId, cwd]);

  useEffect(() => {
    if (phase !== "added") return;
    const timer = window.setTimeout(() => setPhase("gone"), DONE_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  useOutsideClose(infoOpen, [rootRef], () => setInfoOpen(false), { escape: true });

  const clearHover = () => window.clearTimeout(hoverTimer.current);
  useEffect(() => clearHover, []);
  const hoverIn = () => {
    clearHover();
    if (!infoOpen) hoverTimer.current = window.setTimeout(() => setInfoOpen(true), HOVER_OPEN_MS);
  };
  const hoverOut = () => {
    clearHover();
    if (!pinned) hoverTimer.current = window.setTimeout(() => setInfoOpen(false), HOVER_CLOSE_MS);
  };

  const name = basename(cwd) || cwd;
  if (phase === "added") {
    return (
      <div className="add-folder-strip" role="status">
        <span className="add-folder-done">{t("addFolder.added", { name })}</span>
        <button
          type="button"
          className="add-folder-link"
          onClick={() => {
            removeFavorite(cwd);
            setPhase("gone");
          }}
        >
          {t("addFolder.undo")}
        </button>
      </div>
    );
  }
  if (phase === "gone" || markers.length === 0 || favorite || never || (tabId && notNow.has(tabId))) return null;

  return (
    <div className="add-folder-strip" ref={rootRef}>
      <span className="add-folder-ic" aria-hidden="true">
        <FolderIcon size={14} />
      </span>
      <span className="add-folder-text">
        <b>{t("addFolder.title", { name })}</b>
        <span className="add-folder-files">
          {markers.map((m) => (
            <span key={m}>{m}</span>
          ))}
        </span>
      </span>
      <span className="add-folder-info-anchor" onMouseEnter={hoverIn} onMouseLeave={hoverOut}>
        <button
          type="button"
          className={"add-folder-info" + (infoOpen ? " is-on" : "")}
          title={infoOpen ? undefined : t("addFolder.infoTitle")}
          aria-label={t("addFolder.infoTitle")}
          aria-expanded={infoOpen}
          onClick={() => {
            clearHover();
            // Opened by hover: the click pins it instead of closing it.
            if (infoOpen && !pinned) setPinned(true);
            else {
              setPinned(!infoOpen);
              setInfoOpen(!infoOpen);
            }
          }}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M9.6 9.4a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.1-2.4 3.6" />
            <circle cx="12" cy="17" r="1.1" fill="currentColor" stroke="none" />
          </svg>
        </button>
        {infoOpen && (
          <div className="add-folder-pop" role="dialog">
            <b>{t("addFolder.infoHeading")}</b>
            <p>
              {t("addFolder.infoBody1a")} <span className="is-strong">{t("addFolder.infoBody1b")}</span>
              {t("addFolder.infoBody1c")}
            </p>
            <p>{t("addFolder.infoBody2")}</p>
          </div>
        )}
      </span>
      <span className="add-folder-actions">
        <button
          type="button"
          className="add-folder-btn is-primary"
          onClick={() => {
            addFavorite(cwd, realShell(shell));
            setInfoOpen(false);
            setPinned(false);
            setPhase("added");
          }}
        >
          {t("addFolder.add")}
        </button>
        <button
          type="button"
          className="add-folder-btn is-ghost"
          onClick={() => {
            if (tabId) notNow.add(tabId);
            setHiddenTick((n) => n + 1);
          }}
        >
          {t("addFolder.notNow")}
        </button>
      </span>
      <button type="button" className="add-folder-x" title={t("addFolder.never")} aria-label={t("addFolder.never")} onClick={() => neverAsk(cwd)}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}
