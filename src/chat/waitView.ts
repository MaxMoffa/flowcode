/** What a wait looks like at a given moment: percentage, tone and the words to say, as keys each app translates. Pure. */
import type { BackgroundTerminal } from "./backgroundTerminals";
import type { ChatItem, Wait, WaitJob } from "./chatModel";

export type WaitTone = "run" | "over" | "ok" | "failed" | "cancelled";

export type WaitTextKey =
  | "jobs" | "of" | "percent"
  | "range" | "aboutMin" | "aboutMinute" | "aboutSec" | "since" | "over" | "done" | "failedAfter" | "cancelledAfter"
  | "basisRunsCi" | "basisRunsCmd" | "basisOutput" | "basisNone"
  | "many" | "more" | "progress" | "open"
  | "jobQueued" | "jobRunning" | "jobOk" | "jobFailed" | "jobSkipped";

export interface WaitText {
  key: WaitTextKey;
  params?: Record<string, string | number>;
}

export type WaitTranslate = (key: WaitTextKey, params?: Record<string, string | number>) => string;

export interface WaitView {
  /** 0..1; null when nothing says how far it is. */
  pct: number | null;
  tone: WaitTone;
  count: WaitText | null;
  eta: WaitText;
  /** Expected ms still to go (Infinity past the estimate); null when unknown or ended. */
  remaining: number | null;
  elapsed: number;
  basis: WaitText;
}

/** Characters of a command's output searched for its progress. */
const SCAN_CHARS = 2000;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\-_])/g;
/** `45%`, or `318/1284` / `318 of 1284`; glued to nothing that would make it a path, a date or a version. */
const PROGRESS_RE = /(?<![\w./\\-]|\d[:,])(?:(\d{1,3}(?:\.\d+)?)%|(\d{1,9})(\/| of )(\d{1,9})(?![\w\\/%]|[.,:-]\d))/g;
/** Words that make a small pair a count rather than a date. */
const COUNT_WORD = /^\s*(?:tests?|files?|steps?|tasks?|jobs?|crates?|modules?|packages?|suites?|specs?|passed|done|completed?|complete)\b/i;
const COUNT_BEFORE = /(?:\b(?:tests?|files?|steps?|tasks?|jobs?|building|compiling|downloading|progress|running)\b[^\d\n]{0,6}|[[(]\s*)$/i;

export interface OutputProgress {
  fraction: number;
  /** Set for `n/total`; a percentage has none. */
  n?: number;
  total?: number;
}

/** The latest progress the output shows (the last match wins, so a count that goes back is believed). */
export function outputProgress(output: string): OutputProgress | null {
  const text = output.slice(-SCAN_CHARS).replace(ANSI_RE, "").replace(/\r/g, "\n");
  let found: OutputProgress | null = null;
  for (const m of text.matchAll(PROGRESS_RE)) {
    if (m[1] !== undefined) {
      const percent = Number(m[1]);
      if (percent <= 100) found = { fraction: percent / 100 };
      continue;
    }
    const n = Number(m[2]);
    const total = Number(m[4]);
    if (total < 2 || n > total) continue;
    if (m[3] === "/") {
      // `01/05` is a date, not a count.
      if (/^0\d/.test(m[2]) || /^0\d/.test(m[4])) continue;
      // So is `12/28`, unless something around it says it counts.
      if (n >= 1 && n <= 12 && total >= 13 && total <= 31) {
        const end = (m.index ?? 0) + m[0].length;
        if (!COUNT_WORD.test(text.slice(end, end + 16)) && !COUNT_BEFORE.test(text.slice(Math.max(0, (m.index ?? 0) - 24), m.index))) continue;
      }
    }
    found = { fraction: n / total, n, total };
  }
  return found;
}

/** What a wait's command has printed so far: what a background terminal's polls read, else the call's own content. */
export function waitOutput(wait: Pick<Wait, "kind" | "toolCallId">, items: ChatItem[], terminals: Iterable<BackgroundTerminal> = []): string {
  if (wait.kind !== "command" || !wait.toolCallId) return "";
  for (const term of terminals) if (term.id === wait.toolCallId && term.output) return term.output;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.type === "tool" && item.id === wait.toolCallId) {
      return (item.call.content ?? []).map((c) => (c.type === "content" && typeof c.content.text === "string" ? c.content.text : "")).join("\n");
    }
  }
  return "";
}

/** The waits worth showing: not a background command that says nothing about its end (a dev server runs until stopped; it is in the terminals). */
export function shownWaits(waits: Wait[], items: ChatItem[], terminals: Iterable<BackgroundTerminal> = []): Wait[] {
  const list = [...terminals];
  const background = new Set(list.map((term) => term.id));
  return waits.filter((w) => w.state !== "running" || w.kind !== "command" || w.estimate !== null || !w.toolCallId || !background.has(w.toolCallId) || outputProgress(waitOutput(w, items, list)) !== null);
}

/** "40 s", "3 min 20 s", "9 min", "1 h 05 min": the same in every language the app speaks. */
export function waitDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 300) return s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

/** Time left from a rate: rough on purpose. */
function about(ms: number): WaitText {
  if (ms < 58_000) return { key: "aboutSec", params: { n: Math.max(5, Math.ceil(ms / 5000) * 5) } };
  if (ms < 90_000) return { key: "aboutMinute" };
  return { key: "aboutMin", params: { n: Math.round(ms / 60_000) } };
}

/** Time left from the past runs' middle half, in whole minutes, never "0 min". */
function range(low: number, high: number): WaitText {
  const b = Math.ceil(high / 60_000);
  if (b <= 1) return { key: "aboutMinute" };
  const a = Math.max(1, Math.round(low / 60_000));
  return a >= b ? { key: "aboutMin", params: { n: b } } : { key: "range", params: { a, b } };
}

/** A time-based bar slows down near the end instead of reaching it. */
const soften = (r: number) => (r < 0.9 ? Math.max(0, r) : 0.9 + 0.08 * (1 - Math.exp(-(r - 0.9) * 3)));

const finished = (job: WaitJob) => job.state !== "queued" && job.state !== "running";

/** How full a job's segment is; null while it runs with nothing to measure it by. */
export function jobFraction(job: WaitJob, now: number): number | null {
  if (finished(job)) return 1;
  if (job.state === "queued") return 0;
  if (job.expectedMs && job.expectedMs > 0 && job.startedAt !== null) return soften((now - job.startedAt) / job.expectedMs);
  return job.stepsTotal > 0 ? Math.min(0.95, job.stepsDone / job.stepsTotal) : null;
}

/** How long the slowest unfinished job still needs by its usual time; null when none has one. */
function slowestLeft(jobs: WaitJob[], now: number): number | null {
  let left: number | null = null;
  for (const job of jobs) {
    if (finished(job) || !job.expectedMs || job.expectedMs <= 0) continue;
    const ran = job.state === "running" && job.startedAt !== null ? now - job.startedAt : 0;
    left = Math.max(left ?? 0, job.expectedMs - ran);
  }
  return left;
}

export function waitView(wait: Wait, now: number, output = ""): WaitView {
  const running = wait.state === "running";
  const elapsed = Math.max(0, (running ? now : (wait.endedAt ?? now)) - wait.startedAt);
  const read = wait.kind === "command" ? outputProgress(output) : null;
  const est = wait.estimate;
  const jobs = wait.jobs?.length ? wait.jobs : null;
  const count: WaitText | null = jobs
    ? { key: "jobs", params: { n: jobs.filter(finished).length, total: jobs.length } }
    : read
      ? read.total !== undefined
        ? { key: "of", params: { n: read.n!, total: read.total } }
        : { key: "percent", params: { n: Math.floor(read.fraction * 100) } }
      : null;
  const basis: WaitText = est
    ? { key: wait.kind === "ci" ? "basisRunsCi" : "basisRunsCmd", params: { n: est.runs } }
    : { key: read ? "basisOutput" : "basisNone" };
  const view = { count, basis, elapsed };

  if (!running) {
    const key = wait.state === "ok" ? "done" : wait.state === "failed" ? "failedAfter" : "cancelledAfter";
    return { ...view, pct: 1, tone: wait.state as WaitTone, eta: { key, params: { time: waitDuration(elapsed) } }, remaining: null };
  }

  const over = !!est && elapsed > est.high;
  let pct: number | null = null;
  if (wait.kind === "ci") {
    const left = jobs ? slowestLeft(jobs, now) : null;
    if (left !== null) pct = soften(elapsed / (elapsed + Math.max(0, left) || 1));
    else if (est) pct = soften(elapsed / est.mid);
  } else if (read) pct = Math.min(0.99, read.fraction);
  else if (est) pct = soften(elapsed / est.mid);

  let eta: WaitText = { key: "since", params: { time: waitDuration(elapsed) } };
  let remaining: number | null = null;
  if (over) {
    eta = { key: "over", params: { time: waitDuration(elapsed) } };
    remaining = Infinity;
  } else if (est) {
    eta = range(est.low - elapsed, est.high - elapsed);
    remaining = Math.max(0, est.mid - elapsed);
  } else if (read && read.fraction > 0.03 && read.fraction < 1 && elapsed >= 5000) {
    remaining = (elapsed * (1 - read.fraction)) / read.fraction;
    eta = about(remaining);
  }
  return { ...view, pct, tone: over ? "over" : "run", eta, remaining };
}

/** The view of the wait that will end last: the one furthest from its end among those that say, else the oldest. */
export function lastToEnd(views: WaitView[]): WaitView | null {
  let best: WaitView | null = null;
  for (const v of views) {
    if (!best) best = v;
    else if (v.remaining !== null ? best.remaining === null || v.remaining > best.remaining : best.remaining === null && v.elapsed > best.elapsed) best = v;
  }
  return best;
}

const RUNNERS = new Set(["npm", "pnpm", "yarn", "bun", "npx", "cargo", "go", "git", "docker", "make", "gh", "python", "python3", "node"]);
const LABEL_MAX = 24;

/** A few words for the strip and the pill: the workflow's name, or the start of the command. */
export function waitLabel(wait: Pick<Wait, "kind" | "title">): string {
  let label: string;
  if (wait.kind === "ci") label = wait.title.split(" · ")[0];
  else {
    // Past `cd x &&` and `VAR=1`: what is being run.
    const command = wait.title.trim().replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/, "");
    const words = command.split(/\s+/);
    while (words.length > 1 && /^\w+=/.test(words[0])) words.shift();
    const first = words[0].replace(/^.*[\\/]/, "");
    const take = !RUNNERS.has(first) ? 1 : words[1] === "run" ? 3 : 2;
    label = [first, ...words.slice(1, take)].join(" ");
  }
  return label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label;
}

/** How many jobs the card lists before "+N". */
export const JOBS_SHOWN = 6;

/** The jobs to list: all of them in order, or past the cap the failed and running ones first. */
export function listedJobs(jobs: WaitJob[]): { shown: WaitJob[]; more: number } {
  if (jobs.length <= JOBS_SHOWN) return { shown: jobs, more: 0 };
  const rank = (j: WaitJob) => (j.state === "failed" ? 0 : j.state === "running" ? 1 : 2);
  return { shown: [...jobs].sort((a, b) => rank(a) - rank(b)).slice(0, JOBS_SHOWN), more: jobs.length - JOBS_SHOWN };
}
