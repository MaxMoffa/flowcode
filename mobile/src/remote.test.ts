import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, normalizeAccounts, normalizeEntries, normalizeProfiles, normalizeSettings } from "./settingsModel";

describe("normalizeSettings", () => {
  it("is null for non-objects", () => {
    for (const v of [null, undefined, 5, "x", [], true]) expect(normalizeSettings(v)).toBeNull();
  });

  it("fills an empty object with the defaults", () => {
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it("falls back to defaults for wrong types", () => {
    const s = normalizeSettings({ theme: "pink", resolvedTheme: 3, palette: 9, contrast: "high", bannerEnabled: "yes", terminalPalette: 4, notify: "x", autoResume: [] });
    expect(s).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps valid values", () => {
    const s = normalizeSettings({ theme: "light", palette: "ocean", terminalPalette: "mono", language: "it", bannerEnabled: false, notify: { done: false, exited: true }, autoResume: { enabled: true, message: "go" } });
    expect(s).toMatchObject({ theme: "light", palette: "ocean", terminalPalette: "mono", language: "it", bannerEnabled: false });
    expect(s?.notify).toEqual({ done: false, input: true, exited: true, limitReset: true });
    expect(s?.autoResume).toEqual({ enabled: true, message: "go" });
  });

  it("clamps numbers and rejects non-finite ones", () => {
    expect(normalizeSettings({ contrast: 7, glassOpacity: -2, terminalFontSize: 100 })).toMatchObject({ contrast: 1, glassOpacity: 0, terminalFontSize: 28 });
    expect(normalizeSettings({ terminalFontSize: 1 })?.terminalFontSize).toBe(9);
    expect(normalizeSettings({ contrast: NaN, terminalFontSize: Infinity })).toMatchObject({ contrast: 0.5, terminalFontSize: 14 });
  });

  it("drops malformed list entries and non-string map values", () => {
    const s = normalizeSettings({
      languages: [{ id: "en", name: "English" }, { id: "it" }, { name: "no id" }, "x"],
      palettes: [{ id: "a" }, { id: 3 }],
      colors: { bg: "#000", bad: 5 },
    });
    expect(s?.languages).toEqual([{ id: "en", name: "English" }, { id: "it", name: "it" }]);
    expect(s?.palettes).toEqual([{ id: "a", name: "a", bg: "#000000", accent: "#888888", accent2: "#888888" }]);
    expect(s?.colors).toEqual({ bg: "#000" });
  });
});

describe("normalizeProfiles", () => {
  it("is empty for non-arrays", () => {
    expect(normalizeProfiles(null)).toEqual([]);
    expect(normalizeProfiles({})).toEqual([]);
  });

  it("drops entries without a string id and fills the rest", () => {
    const out = normalizeProfiles([{ id: "w", name: "Work", color: "#112233", loggedIn: { claude: true, codex: "yes" } }, { name: "x" }, 7, { id: "p" }]);
    expect(out).toEqual([
      { id: "w", name: "Work", color: "#112233", loggedIn: { claude: true, codex: false, vibe: false, gemini: false, opencode: false, cline: false }, accounts: {} },
      { id: "p", name: "p", color: "#64748b", loggedIn: { claude: false, codex: false, vibe: false, gemini: false, opencode: false, cline: false }, accounts: {} },
    ]);
  });

  it("replaces an invalid color with the fallback", () => {
    expect(normalizeProfiles([{ id: "a", color: "red" }, { id: "b", color: "#abc" }]).map((p) => p.color)).toEqual(["#64748b", "#64748b"]);
  });

  it("keeps the accounts of a profile", () => {
    const [p] = normalizeProfiles([{ id: "w", accounts: { codex: { kind: "apiKey", label: "…a1B2", detail: null } } }]);
    expect(p.accounts).toEqual({ codex: { kind: "apiKey", label: "…a1B2", detail: null } });
  });
});

describe("normalizeAccounts", () => {
  it("is empty for non-objects", () => {
    for (const v of [null, undefined, 5, "x", []]) expect(normalizeAccounts(v)).toEqual({});
  });

  it("keeps valid entries", () => {
    expect(
      normalizeAccounts({
        claude: { kind: "account", label: "max@example.com", detail: "Personale" },
        codex: { kind: "apiKey", label: "…x9Qz", detail: null },
        vibe: { kind: "apiKey", label: null, detail: "Pro" },
      }),
    ).toEqual({
      claude: { kind: "account", label: "max@example.com", detail: "Personale" },
      codex: { kind: "apiKey", label: "…x9Qz", detail: null },
      vibe: { kind: "apiKey", label: null, detail: "Pro" },
    });
  });

  it("drops a bad kind and unknown agents", () => {
    expect(normalizeAccounts({ claude: { kind: "password", label: "x" }, codex: "yes", mistral: { kind: "apiKey", label: "…1" } })).toEqual({});
  });

  it("cuts a long label to 200 characters and blanks non-strings", () => {
    const out = normalizeAccounts({ claude: { kind: "account", label: "a".repeat(300), detail: 7 } });
    expect(out.claude?.label).toHaveLength(200);
    expect(out.claude?.detail).toBeNull();
  });

  it("drops an account without a label", () => {
    expect(normalizeAccounts({ claude: { kind: "account", label: "  ", detail: "Pro" } })).toEqual({});
    expect(normalizeAccounts({ claude: { kind: "account", detail: "Pro" } })).toEqual({});
  });
});

describe("normalizeEntries", () => {
  it("is undefined for non-arrays (older desktops)", () => {
    expect(normalizeEntries(undefined)).toBeUndefined();
    expect(normalizeEntries({})).toBeUndefined();
  });

  it("keeps well-formed entries in order and drops the rest", () => {
    const out = normalizeEntries([
      { cli: "claude", account: "main", ref: "w", rotate: true, loggedIn: true, ident: { kind: "account", label: "a@x.com", detail: null } },
      { cli: "claude", account: "a2", ref: "w@claude.a2", rotate: 1, loggedIn: false, ident: null },
      { cli: "nope", account: "main", ref: null },
      { cli: "codex", account: "../x", ref: null },
    ]);
    expect(out).toEqual([
      { cli: "claude", account: "main", ref: "w", rotate: true, loggedIn: true, ident: { kind: "account", label: "a@x.com", detail: null } },
      { cli: "claude", account: "a2", ref: "w@claude.a2", rotate: false, loggedIn: false, ident: null },
    ]);
  });
});
