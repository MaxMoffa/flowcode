import { describe, expect, it } from "vitest";
import { markersOf } from "./remoteRotations";

describe("markersOf", () => {
  it("keeps the other PC's account names and the chat left behind", () => {
    const [m] = markersOf([{ at: 1, reason: "manual", from: "Claude", to: "Codex", fromCli: "claude", toCli: "codex", prevSession: { cli: "claude", sessionId: "s1" } }], "codex", "/p")!;
    expect(m).toMatchObject({ fromCli: "claude", toCli: "codex", names: { from: "Claude", to: "Codex" }, prevSession: { cli: "claude", sessionId: "s1", cwd: "/p" } });
  });
  it("falls back to the chat's agent when an older PC names none", () => {
    expect(markersOf([{ at: 1, reason: "limit", from: "a", to: "b" }], "gemini", "/p")![0]).toMatchObject({ fromCli: "gemini", toCli: "gemini" });
  });
});
