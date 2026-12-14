import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseCodexLimits } from "./codexStatus";

// The agent canary (scripts/canary, .github/workflows/agent-canary.yml) downloads the /status snapshots of the
// latest upstream codex release and points CODEX_SNAPSHOT_DIR at them. Skipped in a normal `npm test`.
const dir = process.env.CODEX_SNAPSHOT_DIR;

describe.skipIf(!dir)("parseCodexLimits against upstream codex /status snapshots", () => {
  it("reads every limit line of every snapshot", () => {
    const files = readdirSync(dir!).filter((f) => f.endsWith(".snap"));
    let total = 0;
    for (const file of files) {
      const content = readFileSync(path.join(dir!, file), "utf8");
      const expected = content.split("\n").filter((l) => /\d{1,3}%\s*left\s*\(resets/i.test(l)).length;
      total += expected;
      expect(parseCodexLimits(content).length, `${file}: ${expected} limit line(s) upstream`).toBe(expected);
    }
    expect(total, "no limit line in any upstream snapshot").toBeGreaterThan(0);
  });
});
