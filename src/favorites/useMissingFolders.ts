import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { trimTrailingSeparators } from "../lib/path";

/** The favorites of `paths` whose folder is gone from this PC (deleted or
 * moved), checked when the list changes. Only certain absences count: a WSL
 * path seen from Windows or a folder on an unplugged disk is never flagged
 * (see `missing_dirs`). Nothing is removed by itself - the UI marks them. */
export function useMissingFolders(paths: string[], enabled = true): Set<string> {
  const [missing, setMissing] = useState<Set<string>>(() => new Set());
  const key = enabled ? paths.join("\n") : "";
  useEffect(() => {
    if (!key) {
      setMissing(new Set());
      return;
    }
    let live = true;
    invoke<string[]>("missing_dirs", { paths: key.split("\n") })
      .then((gone) => live && setMissing(new Set(gone.map(trimTrailingSeparators))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [key]);
  return missing;
}

/** Whether `path` is among the folders `useMissingFolders` found gone. */
export const isMissing = (missing: Set<string>, path: string) => missing.size > 0 && missing.has(trimTrailingSeparators(path));
