import { describe, expect, it } from "vitest";
import { applyBrowserConsent, isOfferedChoice, liveConsents, parseBrowserConsent, BROWSER_CONSENT_METHOD } from "./consentRemote";
import { applyEvent, initialChat } from "../chat/chatModel";

const open = { id: "k1", card: "access", target: "localhost:5173", expiresAt: 1000 };

describe("browser consent mirror", () => {
  it("opens, upserts and settles by id", () => {
    let list = applyBrowserConsent([], open);
    expect(list).toHaveLength(1);
    list = applyBrowserConsent(list, { ...open, target: "other" });
    expect(list).toHaveLength(1);
    expect(list[0].target).toBe("other");
    expect(applyBrowserConsent(list, { id: "k1", resolved: true })).toEqual([]);
    expect(applyBrowserConsent(list, { id: "nope", resolved: true })).toBe(list);
    expect(applyBrowserConsent(list, { id: "k1", card: "bogus", expiresAt: 1 })).toBe(list);
  });
  it("filters the expired", () => {
    const list = applyBrowserConsent([], open);
    expect(liveConsents(list, 999)).toHaveLength(1);
    expect(liveConsents(list, 1000)).toHaveLength(0);
  });
  it("only accepts choices the card offers", () => {
    expect(isOfferedChoice("access", "full")).toBe(true);
    expect(isOfferedChoice("access", "once")).toBe(false);
    expect(isOfferedChoice("eval", "site")).toBe(true);
    expect(isOfferedChoice("eval", "full")).toBe(false);
    expect(isOfferedChoice("interact", "bogus")).toBe(false);
    expect(parseBrowserConsent({ id: "x".repeat(100), resolved: true })).toBeNull();
  });
  it("is folded by the chat model: open, then resolved removes it", () => {
    const ext = (seq: number, params: unknown) => ({ seq, at: 1, kind: "ext" as const, method: BROWSER_CONSENT_METHOD, params });
    let state = applyEvent(initialChat(), ext(1, open) as never);
    expect(state.browserConsents).toHaveLength(1);
    state = applyEvent(state, ext(2, { id: "k1", resolved: true }) as never);
    expect(state.browserConsents).toEqual([]);
    expect(liveConsents(applyEvent(initialChat(), ext(1, open) as never).browserConsents, 5000)).toEqual([]);
  });
});
