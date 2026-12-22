// Cargo keeps one incremental cache per crate *variant* (features, profile,
// dependency versions...) and never deletes the ones no build uses any more:
// here they reached 53 GB in 17 days. This keeps the newest few of each crate.
// Runs before `npm run tauri` and scripts/cargo-env.ps1; by hand:
// `npm run clean:incremental [-- <how many>]`. A pruned variant only costs a
// slower rebuild of that crate, never of the dependencies.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Check, test and dev builds of the same crate are three variants. */
export const KEEP = 4;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TARGETS = [join(ROOT, "src-tauri", "target"), join(ROOT, "mobile", "src-tauri", "target")];

const subdirs = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)) : []);

/** Deletes all but the `keep` most recently used caches of each crate; returns how many went. */
export function pruneIncremental(targets = TARGETS, keep = KEEP) {
  let removed = 0;
  for (const target of targets) {
    // target/<profile>/incremental, or target/<triple>/<profile>/incremental.
    const profiles = subdirs(target).flatMap((dir) => [dir, ...(existsSync(join(dir, "incremental")) ? [] : subdirs(dir))]);
    for (const profile of profiles) {
      const crates = new Map();
      for (const dir of subdirs(join(profile, "incremental"))) {
        const crate = dir.slice(0, dir.lastIndexOf("-"));
        crates.set(crate, [...(crates.get(crate) ?? []), { dir, used: statSync(dir).mtimeMs }]);
      }
      for (const variants of crates.values()) {
        for (const { dir } of variants.sort((a, b) => b.used - a.used).slice(keep)) {
          try {
            rmSync(dir, { recursive: true, force: true });
            removed++;
          } catch {
            // In use by a running build: next time.
          }
        }
      }
    }
  }
  return removed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keep = process.argv[2] === undefined ? KEEP : Number(process.argv[2]);
  if (!Number.isInteger(keep) || keep < 0) {
    console.error("Usage: prune-incremental.mjs [how many variants to keep per crate]");
    process.exit(1);
  }
  const removed = pruneIncremental(TARGETS, keep);
  if (removed > 0) console.log(`Removed ${removed} old incremental caches.`);
}
