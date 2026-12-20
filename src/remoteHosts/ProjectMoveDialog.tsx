import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useExitGhost } from "../hooks/useExitGhost";
import { t, useI18n } from "../i18n";
import { setActiveHost, useHosts, useHostState } from "./remoteHosts";
import { startOnHost } from "./remoteNewTabSource";
import {
  cancelProject,
  closeProjectMove,
  copyProject,
  defaultDestName,
  deleteSourceFolder,
  estimateProject,
  followProject,
  formatBytes,
  LOCAL_END,
  moveBlocker,
  moveTargets,
  progressPercent,
  releaseSource,
  tabsInFolder,
  useProjectMoveRequest,
  validDestName,
  type MoveDone,
  type MoveEstimate,
  type MoveProgress,
  type OpenTab,
  type ProjectMoveRequest,
} from "./projectMove";
import { relocateBookmarks } from "./projectMoveBookmarks";
import "../dialog/modal.css";
import "../settings/settings-page.css";
import "./project-move.css";

type Step = "target" | "options" | "running" | "confirm" | "deleting" | "done" | "failed";
/** How a run ended: a plain copy, a move whose original is gone, or a move whose original stayed. */
type Outcome = "copied" | "moved" | "kept";
type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; estimate: MoveEstimate };

const errorText = (e: unknown) => String((e as { message?: string })?.message ?? e ?? "");

/** Mounted once in the desktop shell: shows the copy dialog while an entry point (explorer menu, project card) asks for it. */
export function ProjectMoveHost({ onOpenLocal, localTabs }: { onOpenLocal: (path: string) => void; localTabs: readonly OpenTab[] }) {
  const request = useProjectMoveRequest();
  return request ? <ProjectMoveDialog request={request} onClose={closeProjectMove} onOpenLocal={onOpenLocal} localTabs={localTabs} /> : null;
}

/** Copies or moves a project folder to another computer: where to, what is sent, the new name, progress, the confirmation to delete the original (a move), and the result. */
function ProjectMoveDialog({ request, onClose, onOpenLocal, localTabs }: { request: ProjectMoveRequest; onClose: () => void; onOpenLocal: (path: string) => void; localTabs: readonly OpenTab[] }) {
  useI18n();
  const { source, path } = request;
  const hosts = useHosts();
  const exitRef = useExitGhost<HTMLDivElement>();
  const sourceHost = hosts.find((h) => h.id === source);
  const sourceCan = source === LOCAL_END || !!sourceHost?.caps.includes("projectMove");
  // Deleting the original and carrying the chats need the second round of the protocol on that computer.
  const sourceCanMove = source === LOCAL_END || !!sourceHost?.caps.includes("projectMoveHistory");
  const sourceName = source === LOCAL_END ? t("projectMove.thisPc") : (sourceHost?.hostName ?? "");
  const sourceState = useHostState(source);
  // A chat or terminal open in the folder on the source would be left working in a folder that is gone.
  const openTabs = useMemo(
    () => (source === LOCAL_END ? tabsInFolder(localTabs, path) : tabsInFolder([...sourceState.tabs, ...sourceState.chats], path)),
    [source, localTabs, sourceState.tabs, sourceState.chats, path],
  );
  const targets = useMemo(() => moveTargets(source, hosts, t("projectMove.thisPc")), [source, hosts]);
  const [step, setStep] = useState<Step>("target");
  const [target, setTarget] = useState<string | null>(null);
  const [exclude, setExclude] = useState(true);
  const [intent, setIntent] = useState<"copy" | "move">("copy");
  // A move deletes the original, so everything must be copied: ignored files (.env, node_modules...) included.
  const effExclude = intent === "move" ? false : exclude;
  const [withHistory, setWithHistory] = useState(true);
  const [mode, setMode] = useState<"copy" | "move">("copy");
  const [outcome, setOutcome] = useState<Outcome>("copied");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** The token of a verified move whose original is still there: released if the dialog closes without deleting. */
  const pendingRef = useRef<string | null>(null);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [name, setName] = useState(() => defaultDestName(path));
  const [progress, setProgress] = useState<MoveProgress | null>(null);
  const [done, setDone] = useState<MoveDone | null>(null);
  const [failure, setFailure] = useState<{ message: string; cancelled: boolean } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const transferRef = useRef<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);

  const running = step === "running";
  const folderName = defaultDestName(path);
  const targetName = targets.find((x) => x.id === target)?.name ?? "";

  const keepOriginal = useCallback(() => {
    const token = pendingRef.current;
    pendingRef.current = null;
    if (token) void releaseSource(source, token);
  }, [source]);

  const close = useCallback(() => {
    // A copy in flight is cancelled with the dialog: nothing half-copied is left behind.
    if (transferRef.current && step === "running") void cancelProject(transferRef.current);
    stopRef.current?.();
    keepOriginal();
    onClose();
  }, [onClose, step, keepOriginal]);

  const busy = running || step === "deleting";
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, busy]);

  useEffect(
    () => () => {
      stopRef.current?.();
      keepOriginal();
    },
    [keepOriginal],
  );

  // What would be sent, again whenever the target or the exclusions change.
  useEffect(() => {
    if (step !== "options" || !target) return;
    let live = true;
    setLoaded({ state: "loading" });
    estimateProject(source, path, effExclude, target).then(
      (estimate) => live && setLoaded({ state: "ready", estimate }),
      (e) => live && setLoaded({ state: "error", message: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [step, target, effExclude, source, path]);

  async function start(as: "copy" | "move") {
    if (!target || !validDestName(name)) return;
    setDeleteError(null);
    setMode(as);
    const id = crypto.randomUUID();
    transferRef.current = id;
    setProgress(null);
    setFailure(null);
    setCancelling(false);
    setStep("running");
    stopRef.current = await followProject(id, {
      progress: setProgress,
      done: (d) => {
        setDone(d);
        stopRef.current?.();
        if (as === "move" && d.sourceToken) {
          // Verified: now the person decides about the original.
          pendingRef.current = d.sourceToken;
          setStep("confirm");
        } else {
          setOutcome("copied");
          relocateBookmarks({ source, oldPath: path, target: d.target, newPath: d.destPath, moved: false });
          setStep("done");
        }
      },
      error: (e) => {
        setFailure({ message: e.message, cancelled: e.cancelled });
        setStep("failed");
        stopRef.current?.();
      },
    });
    try {
      await copyProject(source, path, target, name.trim(), effExclude, id, { keepSource: as === "move", withHistory });
    } catch (e) {
      stopRef.current?.();
      setFailure({ message: errorText(e), cancelled: false });
      setStep("failed");
    }
  }

  function cancel() {
    if (!transferRef.current) return;
    setCancelling(true);
    void cancelProject(transferRef.current);
  }

  /** The confirmation of a move: the original goes, if its computer finds it unchanged. */
  async function deleteOriginal() {
    const token = pendingRef.current;
    if (!token || !done) return;
    setStep("deleting");
    try {
      await deleteSourceFolder(source, token);
      pendingRef.current = null;
      setOutcome("moved");
      relocateBookmarks({ source, oldPath: path, target: done.target, newPath: done.destPath, moved: true });
    } catch (e) {
      // Refused or failed: the copy is there, and so is the original.
      pendingRef.current = null;
      void releaseSource(source, token);
      setDeleteError(errorText(e));
      setOutcome("kept");
      relocateBookmarks({ source, oldPath: path, target: done.target, newPath: done.destPath, moved: false });
    }
    setStep("done");
  }

  function keepAndFinish() {
    if (!done) return;
    keepOriginal();
    setOutcome("kept");
    relocateBookmarks({ source, oldPath: path, target: done.target, newPath: done.destPath, moved: false });
    setStep("done");
  }

  function open() {
    if (!done) return;
    if (done.target === LOCAL_END) onOpenLocal(done.destPath);
    else {
      const host = hosts.find((h) => h.id === done.target);
      setActiveHost(done.target);
      startOnHost(done.target, host?.caps ?? [], { cwd: done.destPath });
    }
    onClose();
  }

  const ready = loaded.state === "ready" ? loaded.estimate : null;
  const phase = progress?.phase ?? "estimate";
  const blocker = moveBlocker({ sourceCan: sourceCanMove, openTabs: openTabs.length, symlinkIssues: ready?.symlinkIssues.length ?? 0, nameIssues: ready?.nameIssues.length ?? 0 });
  const tabNames = openTabs.map((x) => x.label).join(", ");

  const historyLine = (h: NonNullable<MoveDone["history"]>) =>
    h.error ? t("projectMove.historyFailed", { error: h.error }) : h.sessions === 0 ? t("projectMove.historyNone") : t("projectMove.historyDone", { imported: h.imported, skipped: h.skipped });

  const body = (() => {
    if (!sourceCan) return <p className="settings-field-hint is-error">{t("projectMove.unsupportedSource")}</p>;
    if (step === "target") {
      return (
        <>
          <h2 className="pm-title">{t("projectMove.pickTarget", { name: folderName })}</h2>
          {targets.length === 0 ? (
            <p className="settings-field-hint">{t("projectMove.noTargets")}</p>
          ) : (
            <div className="pm-targets" role="radiogroup" aria-label={t("projectMove.pickTarget", { name: folderName })}>
              {targets.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  role="radio"
                  aria-checked={target === x.id}
                  className={"pm-target" + (target === x.id ? " is-selected" : "")}
                  onClick={() => setTarget(x.id)}
                  onDoubleClick={() => {
                    setTarget(x.id);
                    setStep("options");
                  }}
                >
                  <span className="pm-target-dot" aria-hidden="true" />
                  <span className="pm-target-name">{x.name}</span>
                </button>
              ))}
            </div>
          )}
          <div className="pm-actions">
            <button type="button" className="settings-choice" onClick={close}>
              {t("common.cancel")}
            </button>
            <button type="button" className="settings-choice is-primary" disabled={!target} onClick={() => setStep("options")}>
              {t("projectMove.next")}
            </button>
          </div>
        </>
      );
    }
    if (step === "options") {
      return (
        <>
          <h2 className="pm-title">{t("projectMove.optionsTitle", { name: folderName, target: targetName })}</h2>
          <div className="pm-estimate" aria-live="polite">
            {loaded.state === "loading" && <span className="pm-muted">{t("projectMove.estimating")}</span>}
            {loaded.state === "error" && <span className="settings-field-hint is-error">{t("projectMove.estimateFailed", { error: loaded.message })}</span>}
            {ready && (
              <>
                <b className="pm-size">{formatBytes(ready.bytes)}</b>
                <span className="pm-muted">{t("projectMove.files", { n: ready.files })}</span>
              </>
            )}
          </div>
          <div className="pm-actions" role="radiogroup" aria-label={t("projectMove.title")}>
            {(["copy", "move"] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={intent === k}
                className={"settings-choice" + (intent === k ? " is-active" : "")}
                disabled={k === "move" && blocker !== null}
                title={k === "move" ? (blocker ? t(`projectMove.blocked.${blocker}`) : t("projectMove.moveHint", { source: sourceName })) : undefined}
                onClick={() => setIntent(k)}
              >
                {t(k === "move" ? "projectMove.move" : "projectMove.copy")}
              </button>
            ))}
          </div>
          <label className="pm-check">
            <input type="checkbox" checked={!effExclude} disabled={intent === "move"} onChange={(e) => setExclude(!e.target.checked)} />
            <span>{t("projectMove.includeIgnored")}</span>
          </label>
          <span className="settings-field-hint">
            {intent === "move"
              ? t("projectMove.moveNeedsIgnored", { size: ready ? formatBytes(ready.bytes) : "…" })
              : (effExclude && ready && ready.excludedFiles > 0 ? t("projectMove.excluded", { n: ready.excludedFiles }) + " " : "") + t("projectMove.includeIgnoredHint")}
          </span>
          {ready?.dirty && <span className="pm-warn">{t("projectMove.dirty")}</span>}
          {ready && ready.symlinkIssues.length > 0 && (
            <span className="pm-warn" title={ready.symlinkIssues.join("\n")}>
              {t("projectMove.symlinks", { n: ready.symlinkIssues.length })}
            </span>
          )}
          {ready && ready.nameIssues.length > 0 && (
            <span className="pm-warn" title={ready.nameIssues.join("\n")}>
              {t("projectMove.names", { n: ready.nameIssues.length })}
            </span>
          )}
          <label className="pm-check">
            <input type="checkbox" checked={withHistory} onChange={(e) => setWithHistory(e.target.checked)} />
            <span>{t("projectMove.history")}</span>
          </label>
          <span className="settings-field-hint">{t("projectMove.historyHint")}</span>
          <label className="pm-field">
            <span>{t("projectMove.destName")}</span>
            <input className="settings-text-input" value={name} spellCheck={false} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ready && validDestName(name) && void start("copy")} />
          </label>
          <span className="settings-field-hint">{t("projectMove.destHint")}</span>
          {blocker === "unsupported" && <span className="pm-warn">{t("projectMove.moveUnsupported")}</span>}
          {blocker === "tabs" && (
            <span className="pm-warn" title={tabNames}>
              {t("projectMove.moveTabs", { n: openTabs.length, source: sourceName, tabs: tabNames })}
            </span>
          )}
          {blocker === "issues" && <span className="pm-warn">{t("projectMove.moveIssues")}</span>}
          <div className="pm-actions">
            <button type="button" className="settings-choice" onClick={() => setStep("target")}>
              {t("projectMove.back")}
            </button>
            <span className="pm-spacer" />
            <button type="button" className="settings-choice is-primary" disabled={!ready || !validDestName(name) || (intent === "move" && blocker !== null)} onClick={() => void start(intent)}>
              {t(intent === "move" ? "projectMove.move" : "projectMove.copy")}
            </button>
          </div>
        </>
      );
    }
    if (step === "running") {
      const pct = phase === "copy" || phase === "verify" ? (progress ? progressPercent(progress) : 0) : 0;
      return (
        <>
          <h2 className="pm-title">{t(mode === "move" ? "projectMove.toTargetMove" : "projectMove.toTarget", { name: folderName, target: targetName })}</h2>
          <div className="pm-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <i style={{ width: `${pct}%` }} className={phase === "copy" || phase === "verify" ? "" : "is-indeterminate"} />
          </div>
          <span className="pm-muted">
            {cancelling ? t("projectMove.cancelling") : t(`projectMove.phase.${phase}`)}
            {progress && phase === "copy" ? ` · ${t("projectMove.progress", { files: progress.files, totalFiles: progress.totalFiles, bytes: formatBytes(progress.bytes), total: formatBytes(progress.totalBytes) })}` : ""}
          </span>
          <div className="pm-actions">
            <span className="pm-spacer" />
            <button type="button" className="settings-choice" disabled={cancelling} onClick={cancel}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      );
    }
    if ((step === "confirm" || step === "deleting") && done) {
      const deleting = step === "deleting";
      // A chat or terminal opened in the folder meanwhile: the original is not deleted from under it.
      return (
        <>
          <h2 className="pm-title">{t("projectMove.confirm.title", { source: sourceName })}</h2>
          <span className="pm-muted">{t("projectMove.confirm.verified", { files: done.files, size: formatBytes(done.bytes), target: targetName })}</span>
          <code className="pm-path">{done.destPath}</code>
          <span className="pm-muted">{t("projectMove.confirm.body", { size: formatBytes(done.bytes), path })}</span>
          {effExclude && ready && ready.excludedFiles > 0 && <span className="pm-warn">{t("projectMove.confirm.excluded", { n: ready.excludedFiles })}</span>}
          {done.history && <span className="pm-muted">{historyLine(done.history)}</span>}
          {openTabs.length > 0 && (
            <span className="pm-warn" title={tabNames}>
              {t("projectMove.confirm.tabs", { tabs: tabNames })}
            </span>
          )}
          {deleting && <span className="pm-muted">{t("projectMove.deleting")}</span>}
          <div className="pm-actions">
            <button type="button" className="settings-choice" disabled={deleting} onClick={keepAndFinish}>
              {t("projectMove.confirm.keep")}
            </button>
            <button type="button" className="settings-choice is-danger" disabled={deleting || openTabs.length > 0} onClick={() => void deleteOriginal()}>
              {t("projectMove.confirm.delete")}
            </button>
          </div>
        </>
      );
    }
    if (step === "done" && done) {
      return (
        <>
          <h2 className="pm-title">{t(`projectMove.${outcome}.title`)}</h2>
          <span className="pm-muted">{t(`projectMove.${outcome}.body`, { files: done.files, size: formatBytes(done.bytes), target: targetName, source: sourceName })}</span>
          {deleteError && <span className="settings-field-hint is-error">{t("projectMove.deleteFailed", { error: deleteError })}</span>}
          {done.history && <span className={done.history.error ? "settings-field-hint is-error" : "pm-muted"}>{historyLine(done.history)}</span>}
          <code className="pm-path">{done.destPath}</code>
          <div className="pm-actions">
            <button type="button" className="settings-choice" onClick={onClose}>
              {t("common.close")}
            </button>
            <button type="button" className="settings-choice is-primary" onClick={open} autoFocus>
              {t("projectMove.open")}
            </button>
          </div>
        </>
      );
    }
    return (
      <>
        <h2 className="pm-title">{failure?.cancelled ? t("projectMove.cancelled") : t("projectMove.failed.title")}</h2>
        {!failure?.cancelled && <span className="settings-field-hint is-error">{failure?.message}</span>}
        <div className="pm-actions">
          <button type="button" className="settings-choice" onClick={onClose}>
            {t("common.close")}
          </button>
          <button type="button" className="settings-choice is-primary" onClick={() => setStep("options")}>
            {t("projectMove.retry")}
          </button>
        </div>
      </>
    );
  })();

  return createPortal(
    <div ref={exitRef} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && close()}>
      <div className="modal-panel pm-panel" role="dialog" aria-modal="true" aria-label={t("projectMove.title")}>
        <div className="pm-body">{body}</div>
      </div>
    </div>,
    document.body,
  );
}
