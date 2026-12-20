// Copying a project folder to another computer (ProjectMoveDialog.tsx): the request store the entry points write to,
// the backend commands (src-tauri/src/remote_client/project_move.rs) and the pure helpers around them.
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { basename } from "../lib/path";
import { LOCAL_HOST, type HostInfo } from "./remoteHosts";

/** The backend's name for this PC. */
export const LOCAL_END = "local";

/** The folder a project move starts from: `source` is `"local"` or a host id. */
export interface ProjectMoveRequest {
  source: string;
  path: string;
}

export interface MoveEstimate {
  files: number;
  bytes: number;
  hasGit: boolean;
  dirty: boolean;
  symlinkIssues: string[];
  nameIssues: string[];
  excludedFiles: number;
}

export type MovePhase = "estimate" | "prepare" | "copy" | "verify";

export interface MoveProgress {
  transferId: string;
  bytes: number;
  totalBytes: number;
  files: number;
  totalFiles: number;
  phase: MovePhase;
}

export interface MoveDone {
  transferId: string;
  destPath: string;
  target: string;
  files: number;
  bytes: number;
}

export interface MoveFailed {
  transferId: string;
  message: string;
  cancelled: boolean;
}

// ---- the request store -------------------------------------------------------------------------------------

let current: ProjectMoveRequest | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Opens the copy dialog for `request` (the dialog is mounted once, in the shell). */
export function openProjectMove(request: ProjectMoveRequest) {
  current = request;
  emit();
}

export function closeProjectMove() {
  current = null;
  emit();
}

export function useProjectMoveRequest(): ProjectMoveRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

// ---- backend ------------------------------------------------------------------------------------------------

export const estimateProject = (source: string, path: string, exclude: boolean, target: string) => invoke<MoveEstimate>("remote_project_estimate", { source, path, exclude, target });

/** Starts the copy; the caller picks `transferId` so it can listen to the events first. */
export const copyProject = (source: string, path: string, target: string, destName: string, exclude: boolean, transferId: string) =>
  invoke<string>("remote_project_copy", { source, path, target, destName, exclude, transferId });

export const cancelProject = (transferId: string) => invoke("remote_project_cancel", { transferId }).catch(() => {});

/** Follows one transfer's events; returns the function that stops listening. */
export async function followProject(
  transferId: string,
  on: { progress: (p: MoveProgress) => void; done: (d: MoveDone) => void; error: (e: MoveFailed) => void },
): Promise<() => void> {
  const stops = await Promise.all([
    listen<MoveProgress>("remote-project://progress", (e) => e.payload.transferId === transferId && on.progress(e.payload)),
    listen<MoveDone>("remote-project://done", (e) => e.payload.transferId === transferId && on.done(e.payload)),
    listen<MoveFailed>("remote-project://error", (e) => e.payload.transferId === transferId && on.error(e.payload)),
  ]);
  return () => stops.forEach((stop) => stop());
}

// ---- helpers ------------------------------------------------------------------------------------------------

/** `1.4 GB`, `820 KB`... (binary units, one decimal from MB up). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i >= 2 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export interface MoveTarget {
  /** `"local"` or a host id. */
  id: string;
  name: string;
}

/** Where a project of `source` can go: this PC (unless it is the source) and every connected host that can take one. */
export function moveTargets(source: string, hosts: readonly Pick<HostInfo, "id" | "hostName" | "status" | "caps">[], localName: string): MoveTarget[] {
  const out: MoveTarget[] = [];
  if (source !== LOCAL_END && source !== LOCAL_HOST) out.push({ id: LOCAL_END, name: localName });
  for (const h of hosts) {
    if (h.id === source || h.status !== "online" || !h.caps.includes("projectMove")) continue;
    out.push({ id: h.id, name: h.hostName });
  }
  return out;
}

/** The folder's own name, as the starting point for the new one. */
export function defaultDestName(path: string): string {
  return basename(path.replace(/[\\/]+$/, "")) || "project";
}

/** What the person typed is one folder name: not empty, no separators, nothing the other end would refuse. */
export function validDestName(name: string): boolean {
  const n = name.trim();
  return n.length > 0 && n.length <= 120 && n !== "." && n !== ".." && !/[\\/\u0000-\u001f]/.test(n) && !n.endsWith(".");
}

/** 0..100 of the copy phase, from the bytes (else the files) done. */
export function progressPercent(p: Pick<MoveProgress, "bytes" | "totalBytes" | "files" | "totalFiles">): number {
  const ratio = p.totalBytes > 0 ? p.bytes / p.totalBytes : p.totalFiles > 0 ? p.files / p.totalFiles : 0;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}
