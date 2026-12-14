import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(() => Promise.resolve());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => ({ label: "main", listen: () => Promise.resolve(() => {}) }) }));

const { askConsent, answerConsentRemotely } = await import("./control");

const info = { owner: { kind: "chat" as const, id: "c1" }, hostId: "c1", agent: "claude", label: "x" };
const published = () => invoke.mock.calls.filter((c) => (c as unknown[])[0] === "browser_control_consent").map((c) => (c as unknown as [string, { consent: Record<string, unknown> }])[1].consent);

describe("remote answer to a consent card", () => {
  beforeEach(() => invoke.mockClear());

  it("publishes the card, takes an offered choice once, and publishes that it settled", async () => {
    const done = askConsent(info, "access", "localhost:3000");
    const [opened] = published();
    expect(opened.card).toBe("access");
    expect(String(opened.id)).not.toMatch(/^consent-/);
    expect(answerConsentRemotely(opened.id, "full")).toBe(true);
    await expect(done).resolves.toBe("full");
    expect(published().some((c) => c.id === opened.id && c.resolved === true)).toBe(true);
    // Already settled: a second answer is ignored.
    expect(answerConsentRemotely(opened.id, "deny")).toBe(false);
  });

  it("ignores a choice the card does not offer, an unknown id and junk", async () => {
    const done = askConsent(info, "eval", "a.com", "1+1", "d");
    const [opened] = published();
    expect(answerConsentRemotely(opened.id, "full")).toBe(false);
    expect(answerConsentRemotely(opened.id, "bogus")).toBe(false);
    expect(answerConsentRemotely("unknown", "once")).toBe(false);
    expect(answerConsentRemotely(5, "once")).toBe(false);
    expect(answerConsentRemotely(opened.id, "once")).toBe(true);
    await expect(done).resolves.toBe("once");
  });
});
