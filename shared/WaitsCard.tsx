import { useEffect, useState, type MouseEvent } from "react";
import type { Wait, WaitJob } from "../src/chat/chatModel";
import { jobFraction, lastToEnd, listedJobs, waitDuration, waitLabel, waitView, type WaitTone, type WaitTranslate, type WaitView } from "../src/chat/waitView";
import "./waits-card.css";

/** A 1 s clock, ticking only while something runs; kept inside the small views so the chat around them does not redraw with it. */
function useWaitClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [active]);
  return now;
}

const percent = (fraction: number) => Math.round(fraction * 100);
const RING = 2 * Math.PI * 6;

function Ring({ pct, tone }: { pct: number | null; tone: WaitTone }) {
  return (
    <svg className={`wait-ring is-${tone}${pct === null ? " is-unknown" : ""}`} viewBox="0 0 16 16" width="16" height="16" fill="none" strokeWidth="2.5" aria-hidden="true">
      <circle className="wait-ring-track" cx="8" cy="8" r="6" />
      <circle className="wait-ring-value" cx="8" cy="8" r="6" strokeLinecap="round" strokeDasharray={`${RING * (pct ?? 0.3)} ${RING}`} />
    </svg>
  );
}

/** The inside of the status strip's item and of the phone's pill: ring, a few words, the time left of the wait that ends last. With none running, the last one's outcome. */
export function WaitsSummary({ waits, outputOf, t }: { waits: Wait[]; outputOf: (wait: Wait) => string; t: WaitTranslate }) {
  const running = waits.filter((w) => w.state === "running");
  const now = useWaitClock(running.length > 0);
  if (running.length === 0) {
    const last = waits.reduce<Wait | null>((best, w) => (!best || (w.endedAt ?? 0) >= (best.endedAt ?? 0) ? w : best), null);
    if (!last) return null;
    const tone = last.state as WaitTone;
    return (
      <>
        <Ring pct={1} tone={tone} />
        <span className="wait-summary-label">{waitLabel(last)}</span>
        <b className={`wait-summary-mark is-${tone}`}>{tone === "ok" ? "✓" : tone === "failed" ? "✕" : "–"}</b>
      </>
    );
  }
  const views = running.map((w) => waitView(w, now, outputOf(w)));
  const last = lastToEnd(views)!;
  // One ring for several: the wait that ends last.
  return (
    <>
      <Ring pct={last.pct} tone={last.tone} />
      <span className="wait-summary-label">{running.length > 1 ? t("many", { n: running.length }) : waitLabel(running[0])}</span>
      <span className={`wait-summary-eta is-${last.tone}`}>{t(last.eta.key, last.eta.params)}</span>
    </>
  );
}

function JobIcon({ state, label }: { state: WaitJob["state"]; label: string }) {
  return (
    <svg className={`wait-job-icon is-${state}`} viewBox="0 0 14 14" width="14" height="14" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={label}>
      {state === "ok" ? (
        <path d="m3 7.5 2.7 2.7L11 4.5" />
      ) : state === "failed" ? (
        <path d="m4 4 6 6m0-6-6 6" />
      ) : state === "skipped" ? (
        <path d="M3.5 7h7" />
      ) : (
        <>
          <circle className="wait-ring-track" cx="7" cy="7" r="5" />
          {state === "running" && <path d="M7 2a5 5 0 0 1 5 5" />}
        </>
      )}
    </svg>
  );
}

const JOB_LABEL = { queued: "jobQueued", running: "jobRunning", ok: "jobOk", failed: "jobFailed", skipped: "jobSkipped" } as const;

function jobTime(job: WaitJob, now: number): string | null {
  if (job.startedAt === null || job.state === "queued" || job.state === "skipped") return null;
  if (job.state !== "running" && job.endedAt === null) return null;
  return waitDuration((job.endedAt ?? now) - job.startedAt);
}

function Bar({ wait, view, now, label }: { wait: Wait; view: WaitView; now: number; label: string }) {
  const aria = { role: "progressbar", "aria-label": label, "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": view.pct === null ? undefined : percent(view.pct) };
  if (wait.jobs?.length) {
    return (
      <div className="wait-segments" {...aria}>
        {wait.jobs.map((job, i) => {
          const fraction = jobFraction(job, now);
          return (
            <span key={i} className={`wait-track is-${job.state}${fraction === null ? " is-unknown" : ""}`} title={job.name}>
              <i style={fraction === null ? undefined : { width: `${fraction * 100}%` }} />
            </span>
          );
        })}
      </div>
    );
  }
  return (
    <div className={`wait-track${view.pct === null ? " is-unknown" : ""}`} {...aria}>
      <i style={view.pct === null ? undefined : { width: `${view.pct * 100}%` }} />
    </div>
  );
}

/** The running waits, one block each: title, count, time left, bar, a CI run's jobs, and what the numbers are based on. */
export function WaitsCard({ waits, outputOf, t, onOpenUrl }: { waits: Wait[]; outputOf: (wait: Wait) => string; t: WaitTranslate; onOpenUrl?: (url: string, event: MouseEvent) => void }) {
  const running = waits.filter((w) => w.state === "running");
  const now = useWaitClock(running.length > 0);
  return (
    <div className="waits-card">
      {running.map((wait) => {
        const view = waitView(wait, now, outputOf(wait));
        const jobs = listedJobs(wait.jobs ?? []);
        return (
          <section key={wait.id} className={`wait-block is-${view.tone}`}>
            <div className="wait-head">
              {wait.url && onOpenUrl ? (
                <button type="button" className="wait-title is-link" title={t("open")} onClick={(e) => onOpenUrl(wait.url!, e)}>
                  {wait.title}
                </button>
              ) : (
                <span className="wait-title" title={wait.title}>
                  {wait.title}
                </span>
              )}
              {view.count && <span className="wait-count">{t(view.count.key, view.count.params)}</span>}
              <span className="wait-eta">{t(view.eta.key, view.eta.params)}</span>
            </div>
            <Bar wait={wait} view={view} now={now} label={`${t("progress")}: ${wait.title}`} />
            {jobs.shown.length > 0 && (
              <ul className="wait-jobs">
                {jobs.shown.map((job, i) => (
                  <li key={i}>
                    <JobIcon state={job.state} label={t(JOB_LABEL[job.state])} />
                    <span className="wait-job-name">{job.name}</span>
                    <span className="wait-job-time">{jobTime(job, now) ?? t(JOB_LABEL[job.state])}</span>
                  </li>
                ))}
                {jobs.more > 0 && <li className="wait-job-more">{t("more", { n: jobs.more })}</li>}
              </ul>
            )}
            <div className="wait-basis">{t(view.basis.key, view.basis.params)}</div>
          </section>
        );
      })}
    </div>
  );
}
