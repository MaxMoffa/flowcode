// Builds the job matrix: every agent x OS whose latest version has no "canary-ok-..." cache entry yet.
// Env: FORCE ("true": test everything), GH_TOKEN + GITHUB_REPOSITORY (for `gh cache list`).
import { appendFileSync } from "node:fs";
import { run } from "./lib.mjs";
import { latestVersions } from "./versions.mjs";

const OSES = ["ubuntu-latest", "windows-latest", "macos-latest"];
const force = process.env.FORCE === "true";
const versions = await latestVersions();
console.log("latest versions:", JSON.stringify(versions));

let known = new Set();
if (!force) {
  const r = await run("gh", ["cache", "list", "--key", "canary-ok-", "--limit", "200", "--json", "key"], { timeoutMs: 60_000, shell: false });
  if (r.code === 0) {
    try {
      known = new Set(JSON.parse(r.stdout).map((e) => e.key));
    } catch (e) {
      console.log("cache list unreadable, testing everything:", String(e));
    }
  } else {
    console.log("gh cache list failed, testing everything:", r.out.slice(0, 500));
  }
}

const include = [];
for (const [agent, version] of Object.entries(versions)) {
  for (const os of OSES) {
    if (!known.has(`canary-ok-${agent}-${version}-${os}`)) include.push({ agent, version, os });
  }
}
console.log(`${include.length} job(s):`, JSON.stringify(include));
const lines = `matrix=${JSON.stringify({ include })}\nany=${include.length > 0}\n`;
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
else console.log(lines);
