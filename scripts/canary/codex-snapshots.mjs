// Downloads the TUI /status snapshots of an upstream codex release: node codex-snapshots.mjs <version> <outDir>
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { run } from "./lib.mjs";

const [version, outDir] = process.argv.slice(2);
if (!version || !outDir) {
  console.error("usage: codex-snapshots.mjs <version> <outDir>");
  process.exit(2);
}
const tag = `rust-v${version}`;
const tree = await run("gh", ["api", `repos/openai/codex/git/trees/${tag}?recursive=1`], { timeoutMs: 120_000, shell: false });
if (tree.code !== 0) {
  console.error(`tree of ${tag}: ${tree.out.slice(0, 1000)}`);
  process.exit(1);
}
const files = JSON.parse(tree.stdout).tree
  .map((e) => e.path)
  .filter((p) => /^codex-rs\/tui\/src\/status\/snapshots\/[^/]+\.snap$/.test(p));
mkdirSync(outDir, { recursive: true });
for (const p of files) {
  const r = await run("gh", ["api", `repos/openai/codex/contents/${p}?ref=${tag}`, "-H", "Accept: application/vnd.github.raw"], { timeoutMs: 60_000, shell: false });
  if (r.code !== 0) {
    console.error(`${p}: ${r.out.slice(0, 500)}`);
    process.exit(1);
  }
  writeFileSync(path.join(outDir, path.basename(p)), r.stdout);
}
console.log(`${files.length} snapshot(s) of ${tag} in ${outDir}`);
if (files.length === 0) process.exit(1);
