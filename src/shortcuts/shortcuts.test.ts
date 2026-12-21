import { describe, expect, it } from "vitest";
import { webDefaults } from "./shortcuts";

describe("web build defaults", () => {
  it("moves the combos a browser keeps for itself to Alt", () => {
    expect(webDefaults(false)).toEqual({ nextTab: "Alt+PageDown", prevTab: "Alt+PageUp", newTab: "Alt+T", newTabWithProfile: "Alt+Shift+T", closeTab: "Alt+W" });
    // A Mac browser leaves Ctrl+T/W to the page, and Option+letter types a symbol.
    expect(webDefaults(true)).toEqual({ nextTab: "Alt+PageDown", prevTab: "Alt+PageUp" });
  });
});
