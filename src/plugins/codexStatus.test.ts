import { describe, expect, it } from "vitest";
import { parseCodexLimits, unrecognizedCodexLimitLines } from "./codexStatus";

describe("unrecognizedCodexLimitLines", () => {
  it("finds no unrecognized rows in the current /status format", () => {
    const screen = [
      "  5h limit:        [███████████░░░░░░░░░] 55% left (resets 09:25)",
      "  Weekly limit:    [██████████████░░░░░░] 70% left (resets 09:55)",
      "  Context window:  100% left (2.2K used / 272K)",
    ].join("\n");
    expect(unrecognizedCodexLimitLines(screen)).toEqual([]);
    expect(parseCodexLimits(screen)).toHaveLength(2);
  });

  it("returns a limit row without the bar", () => {
    expect(unrecognizedCodexLimitLines("  5h limit: 55% left (resets 09:25)")).toEqual(["5h limit: 55% left (resets 09:25)"]);
  });
});
