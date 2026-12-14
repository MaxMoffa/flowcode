// Markdown summary of the failed checks in a directory of canary-report-*.json files: node report.mjs <dir>
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const dir = process.argv[2] ?? ".";
const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = path.join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (/^canary-report-.*\.json$/.test(n)) files.push(p);
  }
})(dir);

const fence = "```";
const parts = [];
let failed = 0;
for (const f of files.sort()) {
  const r = JSON.parse(readFileSync(f, "utf8"));
  for (const c of r.results.filter((x) => x.status === "fail")) {
    failed++;
    const detail = c.detail.length > 3000 ? `${c.detail.slice(0, 3000)}\n... (truncated)` : c.detail;
    parts.push(`### ${r.agent} ${r.version ?? "?"} on ${r.os}: ${c.name}\n\n${fence}\n${detail}\n${fence}\n`);
  }
}
console.log(
  failed
    ? `${failed} failed check(s) in ${files.length} report(s).\n\n${parts.join("\n")}`
    : `No failed check in ${files.length} report(s) (a job may have failed before reporting: see the run).`,
);
