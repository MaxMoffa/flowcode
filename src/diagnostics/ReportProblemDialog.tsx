import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { openUrl } from "@tauri-apps/plugin-opener";
import pkg from "../../package.json";
import { useExitGhost } from "../hooks/useExitGhost";
import { useI18n } from "../i18n";
import "../dialog/modal.css";
import "../crash/crash-dialog.css";
import "./report-problem.css";
import {
  REPORT_PROBLEM_CLOSED_EVENT,
  REPORT_PROBLEM_EVENT,
  diagBuildPackage,
  diagIssueUrl,
  diagMarkReported,
  diagReveal,
  diagSummary,
  issueBody,
  issueTitle,
  kindLabel,
  type DiagEvent,
  type DiagPackage,
  type DiagSummary,
  type ReportKind,
} from "./diagnostics";
import { eventDay, eventTime } from "./eventWhen";

/** Shown in the editable text until the real zip exists. */
const PLACEHOLDER_ZIP = "flowcode-report.zip";

const KINDS: ReportKind[] = ["hang", "slow", "bug", "other"];

const svg = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, "aria-hidden": true };

function KindIcon({ kind }: { kind: ReportKind }) {
  switch (kind) {
    case "hang":
      return (
        <svg {...svg}>
          <circle cx="12" cy="12" r="9" />
          <path d="M10 9v6M14 9v6" />
        </svg>
      );
    case "slow":
      return (
        <svg {...svg}>
          <path d="M4 18a8 8 0 1 1 16 0" />
          <path d="m12 18-3-6" />
        </svg>
      );
    case "bug":
      return (
        <svg {...svg}>
          <rect x="7" y="8" width="10" height="12" rx="5" />
          <path d="M12 8V5M9 5l1.5 2M15 5l-1.5 2M3 13h4M17 13h4M4 19l3-2M20 19l-3-2M4 7l3 2M20 7l-3 2" />
        </svg>
      );
    default:
      return (
        <svg {...svg}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18M8 13h5" />
        </svg>
      );
  }
}

type Done = { pkg: DiagPackage; viaGithub: boolean };

/** "Report a problem": kind + note + diagnostic package, sent as a prefilled
 * GitHub issue or just as a zip. Opened with `openReportProblem()`. */
export function ReportProblemDialog() {
  const exitRef = useExitGhost<HTMLDivElement>();
  const { t, language } = useI18n();
  const [open, setOpen] = useState(false);
  const [passed, setPassed] = useState<DiagEvent | null>(null);
  const [summary, setSummary] = useState<DiagSummary | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [kind, setKind] = useState<ReportKind>("bug");
  const [note, setNote] = useState("");
  const [includeDump, setIncludeDump] = useState(false);
  const [details, setDetails] = useState(false);
  const [body, setBody] = useState("");
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const ev = (e as CustomEvent<DiagEvent | null>).detail ?? null;
      setPassed(ev);
      setSummary(null);
      setConfirmed(false);
      setKind(ev ? "hang" : "bug");
      setNote("");
      setIncludeDump(false);
      setDetails(false);
      setBody("");
      setEdited(false);
      setBusy(false);
      setError(null);
      setDone(null);
      setCopied(false);
      setOpen(true);
    };
    window.addEventListener(REPORT_PROBLEM_EVENT, onOpen);
    return () => window.removeEventListener(REPORT_PROBLEM_EVENT, onOpen);
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    diagSummary().then(
      (s) => !cancelled && setSummary(s),
      (err: unknown) => console.warn("diag_summary failed", err),
    );
    return () => {
      cancelled = true;
    };
  }, [open]);

  const detected = passed ?? summary?.recent ?? null;
  const attached = passed ?? (confirmed ? detected : null);
  const dumpName = attached?.dump ?? detected?.dump ?? null;
  const showDump = (summary?.dumpCount ?? 0) > 0 || !!detected?.dump;

  const generated = useMemo(
    () => issueBody({ kind, note, event: attached, packageName: PLACEHOLDER_ZIP, version: pkg.version }),
    [kind, note, attached],
  );
  // The text follows the inputs until the user edits it.
  useEffect(() => {
    if (!edited) setBody(generated);
  }, [generated, edited]);

  const close = useCallback(() => {
    if (busy) return;
    setOpen(false);
    window.dispatchEvent(new CustomEvent(REPORT_PROBLEM_CLOSED_EVENT));
  }, [busy]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, close]);

  if (!open) return null;

  const submit = async (viaGithub: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const built = await diagBuildPackage(includeDump && showDump, { kind, note, event: attached });
      if (viaGithub) {
        const text = edited ? body.split(PLACEHOLDER_ZIP).join(built.name) : issueBody({ kind, note, event: attached, packageName: built.name, version: pkg.version });
        const url = await diagIssueUrl(issueTitle(kind, note), text, kindLabel(kind));
        await openUrl(url);
      }
      await diagReveal(built.path);
      if (attached) await diagMarkReported(attached.atMs);
      setDone({ pkg: built, viaGithub });
    } catch (err) {
      console.error("diagnostic report failed", err);
      setError(String(err));
    }
    setBusy(false);
  };

  const copyPath = async () => {
    if (!done) return;
    try {
      await navigator.clipboard.writeText(done.pkg.path);
    } catch {
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const detectSub = (ev: DiagEvent) => (ev.durationS === null ? t("report.detect.subClosed") : t("report.detect.sub", { min: Math.max(1, Math.round(ev.durationS / 60)) }));

  return createPortal(
    <div className="modal-backdrop" ref={exitRef}>
      <div className="modal-panel crash-dialog" role="dialog" aria-modal="true" aria-labelledby="report-dialog-title">
        {done ? (
          <>
            <div className="crash-main">
              <div className="crash-head">
                <div className="crash-head-ico is-ok">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m5 12 5 5 9-10" />
                  </svg>
                </div>
                <div>
                  <h3 id="report-dialog-title">{t("report.done.title")}</h3>
                  <p>{done.viaGithub ? t("report.done.leadGithub") : t("report.done.leadPackage")}</p>
                </div>
              </div>
              <div className="report-done">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <rect x="4" y="3" width="16" height="18" rx="2" />
                  <path d="M11 3v2h2v2h-2v2h2v2h-2v2" />
                  <rect x="10" y="15" width="4" height="3" rx="1" />
                </svg>
                <div>
                  <span className="report-done-zip">{done.pkg.name}</span>
                  <ol>
                    {done.viaGithub ? (
                      <>
                        <li>{t("report.done.step1")}</li>
                        <li>{t("report.done.step2")}</li>
                      </>
                    ) : (
                      <li>{t("report.done.stepPackage")}</li>
                    )}
                  </ol>
                </div>
              </div>
            </div>
            <div className="crash-foot">
              <button type="button" className="crash-btn is-ghost" onClick={() => void copyPath()}>
                {copied ? t("common.copied") : t("report.done.copyPath")}
              </button>
              <span className="crash-spacer" />
              <button type="button" className="crash-btn is-ghost" onClick={() => void diagReveal(done.pkg.path).catch((e: unknown) => setError(String(e)))}>
                {t("report.done.reveal")}
              </button>
              <button type="button" className="crash-btn is-primary" onClick={close}>
                {t("report.done.close")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="crash-main">
              <div className="crash-head">
                <div className="crash-head-ico is-info">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M5 21V4" />
                    <path d="M5 4h11l-2 4 2 4H5" />
                  </svg>
                </div>
                <div>
                  <h3 id="report-dialog-title">{t("report.title")}</h3>
                  <p>{t("report.lead")}</p>
                </div>
              </div>

              {detected && (
                <div className="report-detect">
                  <KindIcon kind="hang" />
                  <div>
                    <b>{t("report.detect.title", { when: eventDay(detected.atMs, language), time: eventTime(detected.atMs, language) })}</b>
                    <small>{detectSub(detected)}</small>
                  </div>
                  {!passed && (
                    <button
                      type="button"
                      className="crash-btn is-ghost"
                      disabled={confirmed}
                      onClick={() => {
                        setConfirmed(true);
                        setKind("hang");
                      }}
                    >
                      {confirmed ? t("report.detect.attached") : t("report.detect.confirm")}
                    </button>
                  )}
                </div>
              )}

              <div className="report-seg" role="radiogroup" aria-label={t("report.kind.label")}>
                {KINDS.map((k) => (
                  <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? "is-on" : ""} onClick={() => setKind(k)}>
                    <KindIcon kind={k} />
                    {t(`report.kind.${k}` as "report.kind.hang")}
                  </button>
                ))}
              </div>

              <div className="crash-field">
                <label htmlFor="report-note">
                  {t("report.noteLabel")} <span>{t("report.recommended")}</span>
                </label>
                <textarea id="report-note" rows={3} placeholder={t("report.notePlaceholder")} value={note} onChange={(e) => setNote(e.target.value)} />
              </div>

              <div className="report-attach">
                <div className="report-attach-head">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                    <rect x="4" y="3" width="16" height="18" rx="2" />
                    <path d="M11 3v2h2v2h-2v2h2v2h-2v2" />
                    <rect x="10" y="15" width="4" height="3" rx="1" />
                  </svg>
                  <b>{t("report.pkg.title")}</b>
                </div>
                <label className="report-chk is-fixed">
                  <input type="checkbox" checked disabled readOnly />
                  <div>
                    {t("report.pkg.logs")}
                    <small>{t("report.pkg.logsSub")}</small>
                  </div>
                </label>
                <label className="report-chk is-fixed">
                  <input type="checkbox" checked disabled readOnly />
                  <div>
                    {t("report.pkg.system")}
                    <small>{t("report.pkg.systemSub")}</small>
                  </div>
                </label>
                {showDump && (
                  <label className="report-chk">
                    <input type="checkbox" checked={includeDump} onChange={(e) => setIncludeDump(e.target.checked)} />
                    <div>
                      {t("report.pkg.dump")}
                      {dumpName ? ` (${dumpName})` : ""}
                      <small className="is-warn">{t("report.pkg.dumpWarn")}</small>
                    </div>
                  </label>
                )}
              </div>

              <button type="button" className="crash-disc" aria-expanded={details} aria-controls="report-body" onClick={() => setDetails((v) => !v)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                  <path d="m9 6 6 6-6 6" />
                </svg>
                {t("crash.showDetails")}
                <span className="crash-disc-hint">{t("crash.editable")}</span>
              </button>
              {details && (
                <div className="crash-details">
                  <textarea
                    id="report-body"
                    className="crash-md"
                    rows={9}
                    value={body}
                    onChange={(e) => {
                      setBody(e.target.value);
                      setEdited(true);
                    }}
                  />
                </div>
              )}

              <div className="crash-privacy">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <rect x="4" y="11" width="16" height="10" rx="2" />
                  <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                </svg>
                <span>{t("report.privacy")}</span>
              </div>
              {busy && <p className="crash-privacy">{t("report.working")}</p>}
              {error && (
                <p className="report-error" role="alert">
                  {t("report.error", { error })}
                </p>
              )}
            </div>

            <div className="crash-foot">
              <button type="button" className="crash-btn is-ghost" disabled={busy} onClick={() => void submit(false)}>
                {t("report.packageOnly")}
              </button>
              <span className="crash-spacer" />
              <button type="button" className="crash-btn is-ghost" disabled={busy} onClick={close}>
                {t("common.cancel")}
              </button>
              <button type="button" className="crash-btn is-primary" disabled={busy} onClick={() => void submit(true)}>
                {t("report.send")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
