import { invoke } from "@tauri-apps/api/core";

export type DiagFile = { name: string; kind: "log" | "dump" | "crash" | "report"; bytes: number; modifiedMs: number };
export type DiagEvent = { kind: "hang"; atMs: number; durationS: number | null; dump: string | null; detail: string };
export type DiagSummary = {
  dir: string;
  files: DiagFile[];
  totalBytes: number;
  logCount: number;
  dumpCount: number;
  crashCount: number;
  recent: DiagEvent | null;
};
export type DiagPackage = { path: string; name: string; bytes: number };
export type ReportKind = "hang" | "slow" | "bug" | "other";
export type DiagReportInfo = { kind: ReportKind; note: string; event: DiagEvent | null };
export type IssueLabel = "hang" | "performance" | "bug" | "feedback";

export const REPORT_PROBLEM_EVENT = "flowcode:report-problem";
export const REPORT_PROBLEM_CLOSED_EVENT = "flowcode:report-problem-closed";

export const diagSummary = () => invoke<DiagSummary>("diag_summary");
export const diagOpenFolder = () => invoke<void>("diag_open_folder");
export const diagBuildPackage = (includeDump: boolean, report: DiagReportInfo | null) => invoke<DiagPackage>("diag_build_package", { includeDump, report });
export const diagMarkReported = (upToMs: number) => invoke<void>("diag_mark_reported", { upToMs });
export const diagReveal = (path: string) => invoke<void>("diag_reveal", { path });
export const diagIssueUrl = (title: string, body: string, label: IssueLabel) => invoke<string>("diag_issue_url", { title, body, label });

/** Opens the "Report a problem" dialog (mounted once in App). */
export function openReportProblem(event?: DiagEvent | null): void {
  window.dispatchEvent(new CustomEvent<DiagEvent | null>(REPORT_PROBLEM_EVENT, { detail: event ?? null }));
}

export function kindLabel(kind: ReportKind): IssueLabel {
  switch (kind) {
    case "hang":
      return "hang";
    case "slow":
      return "performance";
    case "bug":
      return "bug";
    default:
      return "feedback";
  }
}

const PREFIX: Record<ReportKind, string> = { hang: "Hang", slow: "Slow", bug: "Bug", other: "Feedback" };
const DEFAULT_TITLE: Record<ReportKind, string> = {
  hang: "Flowcode stopped responding",
  slow: "Flowcode is slow",
  bug: "Something is not working",
  other: "Feedback",
};

const TITLE_MAX = 80;

export function issueTitle(kind: ReportKind, note: string): string {
  const first = note.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const text = first ? (first.length > TITLE_MAX ? first.slice(0, TITLE_MAX).trimEnd() : first) : DEFAULT_TITLE[kind];
  return `[${PREFIX[kind]}] ${text}`;
}

/** "2026-12-02 23:43 UTC" */
function utcStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function issueBody(p: { kind: ReportKind; note: string; event: DiagEvent | null; packageName: string; version: string }): string {
  const lines: string[] = ["### What happened", "", p.note.trim() || "_No description_", ""];
  if (p.event) {
    lines.push("### Detected event", "");
    lines.push(`- Time: ${utcStamp(p.event.atMs)}`);
    if (p.event.durationS === null) lines.push("- Duration: did not recover, app closed");
    else lines.push(`- Duration: ${Math.max(1, Math.round(p.event.durationS / 60))} min (${p.event.durationS} s)`);
    if (p.event.dump) lines.push(`- Dump: \`${p.event.dump}\``);
    lines.push("");
  }
  lines.push("### Environment", "", `- Flowcode ${p.version}`, "");
  lines.push("### Attachments", "", `Diagnostic package: \`${p.packageName}\` — drag it into this issue.`);
  return lines.join("\n");
}
