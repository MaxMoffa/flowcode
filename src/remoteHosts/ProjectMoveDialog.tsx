import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useExitGhost } from "../hooks/useExitGhost";
import { t, useI18n } from "../i18n";
import { setActiveHost, useHosts } from "./remoteHosts";
import { startOnHost } from "./remoteNewTabSource";
import {
  cancelProject,
  closeProjectMove,
  copyProject,
  defaultDestName,
  estimateProject,
  followProject,
  formatBytes,
  LOCAL_END,
  moveTargets,
  progressPercent,
  useProjectMoveRequest,
  validDestName,
  type MoveDone,
  type MoveEstimate,
  type MoveProgress,
  type ProjectMoveRequest,
} from "./projectMove";
import "../dialog/modal.css";
import "../settings/settings-page.css";
import "./project-move.css";

type Step = "target" | "options" | "running" | "done" | "failed";
type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; estimate: MoveEstimate };

const errorText = (e: unknown) => String((e as { message?: string })?.message ?? e ?? "");

/** Mounted once in the desktop shell: shows the copy dialog while an entry point (explorer menu, project card) asks for it. */
export function ProjectMoveHost({ onOpenLocal }: { onOpenLocal: (path: string) => void }) {
  const request = useProjectMoveRequest();
  return request ? <ProjectMoveDialog request={request} onClose={closeProjectMove} onOpenLocal={onOpenLocal} /> : null;
}

/** Copies a project folder to another computer: where to, what is sent, the new name, progress, and the result. Phase 1: copy only. */
function ProjectMoveDialog({ request, onClose, onOpenLocal }: { request: ProjectMoveRequest; onClose: () => void; onOpenLocal: (path: string) => void }) {
  useI18n();
  const { source, path } = request;
  const hosts = useHosts();
  const exitRef = useExitGhost<HTMLDivElement>();
  const sourceHost = hosts.find((h) => h.id === source);
  const sourceCan = source === LOCAL_END || !!sourceHost?.caps.includes("projectMove");
  const targets = useMemo(() => moveTargets(source, hosts, t("projectMove.thisPc")), [source, hosts]);
  const [step, setStep] = useState<Step>("target");
  const [target, setTarget] = useState<string | null>(null);
  const [exclude, setExclude] = useState(true);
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

  const close = useCallback(() => {
    // A copy in flight is cancelled with the dialog: nothing half-copied is left behind.
    if (transferRef.current && step === "running") void cancelProject(transferRef.current);
    stopRef.current?.();
    onClose();
  }, [onClose, step]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !running && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, running]);

  useEffect(() => () => stopRef.current?.(), []);

  // What would be sent, again whenever the target or the exclusions change.
  useEffect(() => {
    if (step !== "options" || !target) return;
    let live = true;
    setLoaded({ state: "loading" });
    estimateProject(source, path, exclude, target).then(
      (estimate) => live && setLoaded({ state: "ready", estimate }),
      (e) => live && setLoaded({ state: "error", message: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [step, target, exclude, source, path]);

  async function start() {
    if (!target || !validDestName(name)) return;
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
        setStep("done");
        stopRef.current?.();
      },
      error: (e) => {
        setFailure({ message: e.message, cancelled: e.cancelled });
        setStep("failed");
        stopRef.current?.();
      },
    });
    try {
      await copyProject(source, path, target, name.trim(), exclude, id);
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
          <h2 className="pm-title">{t("projectMove.toTarget", { name: folderName, target: targetName })}</h2>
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
          <label className="pm-check">
            <input type="checkbox" checked={!exclude} onChange={(e) => setExclude(!e.target.checked)} />
            <span>{t("projectMove.includeIgnored")}</span>
          </label>
          <span className="settings-field-hint">
            {exclude && ready && ready.excludedFiles > 0 ? t("projectMove.excluded", { n: ready.excludedFiles }) + " " : ""}
            {t("projectMove.includeIgnoredHint")}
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
          <label className="pm-field">
            <span>{t("projectMove.destName")}</span>
            <input className="settings-text-input" value={name} spellCheck={false} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ready && validDestName(name) && void start()} />
          </label>
          <span className="settings-field-hint">{t("projectMove.destHint")}</span>
          <div className="pm-actions">
            <button type="button" className="settings-choice" onClick={() => setStep("target")}>
              {t("projectMove.back")}
            </button>
            <span className="pm-spacer" />
            <button type="button" className="settings-choice" disabled title={t("projectMove.moveSoon")}>
              {t("projectMove.move")}
            </button>
            <button type="button" className="settings-choice is-primary" disabled={!ready || !validDestName(name)} onClick={() => void start()}>
              {t("projectMove.copy")}
            </button>
          </div>
        </>
      );
    }
    if (step === "running") {
      const pct = phase === "copy" || phase === "verify" ? (progress ? progressPercent(progress) : 0) : 0;
      return (
        <>
          <h2 className="pm-title">{t("projectMove.toTarget", { name: folderName, target: targetName })}</h2>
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
    if (step === "done" && done) {
      return (
        <>
          <h2 className="pm-title">{t("projectMove.done.title")}</h2>
          <span className="pm-muted">{t("projectMove.done.body", { files: done.files, size: formatBytes(done.bytes), target: targetName })}</span>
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
    <div ref={exitRef} className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !running && close()}>
      <div className="modal-panel pm-panel" role="dialog" aria-modal="true" aria-label={t("projectMove.title")}>
        <div className="pm-body">{body}</div>
      </div>
    </div>,
    document.body,
  );
}
