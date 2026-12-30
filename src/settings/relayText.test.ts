import { describe, expect, it } from "vitest";
import { t } from "../i18n";
import { relayAddress, relayErrorText } from "./relayText";

describe("relay text", () => {
  it("has a sentence for every error of the relay commands", () => {
    expect(relayErrorText("denied")).toBe(t("settings.remote.relay.error.denied"));
    expect(relayErrorText("unreachable")).toBe(t("settings.remote.relay.error.unreachable"));
    expect(relayErrorText("boom")).toBe(t("settings.remote.relay.error.other", { error: "boom" }));
  });
  it("shows the address without scheme and slash", () => {
    expect(relayAddress("https://relay.example.org./")).toBe("relay.example.org.");
    expect(relayAddress("relay.example.org")).toBe("relay.example.org");
  });
});
