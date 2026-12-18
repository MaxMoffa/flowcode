// The settings the desktop mirrors to the phone: defaults, and the guards that
// make a cached or incoming object safe to render whatever shape it arrives in.
import type { LinkPreviewMode, MirroredSettings, ProfileAccounts, ProfileCli, ProfileEntryWire, ProfileInfo } from "../../shared/remote-types";

/** Used for any field a cached or incoming settings object lacks or gets wrong. */
/** @internal exported for tests */
export const DEFAULT_SETTINGS: MirroredSettings = {
  theme: "auto",
  resolvedTheme: "dark",
  palette: "",
  terminalPalette: null,
  contrast: 0.5,
  glassOpacity: 0.5,
  language: "system",
  resolvedLanguage: "en",
  languages: [],
  colors: {},
  terminalColors: {},
  palettes: [],
  terminalFontSize: 14,
  bannerEnabled: true,
  confirmLinkOpen: true,
  linkPreviews: "never",
  chatWebImages: false,
  chatMcpIcons: true,
  restoreSession: true,
  newTabPage: false,
  notify: { done: true, input: true, exited: false, limitReset: true },
  autoResume: { enabled: false, message: "" },
  accountRotation: false,
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const num = (v: unknown, d: number, min = -Infinity, max = Infinity) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
const oneOf = <T extends string>(v: unknown, all: readonly T[], d: T): T => (all.includes(v as T) ? (v as T) : d);

function strMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isObj(v)) for (const k in v) if (typeof v[k] === "string") out[k] = v[k] as string;
  return out;
}

/** Merges a cached or incoming settings object over the defaults, dropping anything of the wrong shape. Null when it isn't an object at all. */
/** @internal exported for tests */
export function normalizeSettings(raw: unknown): MirroredSettings | null {
  if (!isObj(raw)) return null;
  const d = DEFAULT_SETTINGS;
  const notify = isObj(raw.notify) ? raw.notify : {};
  const resume = isObj(raw.autoResume) ? raw.autoResume : {};
  const list = <T,>(v: unknown, ok: (x: Record<string, unknown>) => T | null): T[] =>
    Array.isArray(v) ? v.flatMap((x) => (isObj(x) ? (ok(x) ?? []) : [])) : [];
  return {
    theme: oneOf(raw.theme, ["auto", "light", "dark"], d.theme),
    resolvedTheme: oneOf(raw.resolvedTheme, ["light", "dark"], d.resolvedTheme),
    palette: str(raw.palette, d.palette),
    terminalPalette: typeof raw.terminalPalette === "string" ? raw.terminalPalette : null,
    contrast: num(raw.contrast, d.contrast, 0, 1),
    glassOpacity: num(raw.glassOpacity, d.glassOpacity, 0, 1),
    language: str(raw.language, d.language),
    resolvedLanguage: str(raw.resolvedLanguage, d.resolvedLanguage),
    languages: list(raw.languages, (x) => (typeof x.id === "string" ? { id: x.id, name: str(x.name, x.id) } : null)),
    colors: strMap(raw.colors),
    terminalColors: strMap(raw.terminalColors),
    palettes: list(raw.palettes, (x) =>
      typeof x.id === "string" ? { id: x.id, name: str(x.name, x.id), bg: str(x.bg, "#000000"), accent: str(x.accent, "#888888"), accent2: str(x.accent2, "#888888") } : null,
    ),
    terminalFontSize: num(raw.terminalFontSize, d.terminalFontSize, 9, 28),
    bannerEnabled: bool(raw.bannerEnabled, d.bannerEnabled),
    confirmLinkOpen: bool(raw.confirmLinkOpen, d.confirmLinkOpen),
    // "onClick" is no longer a mode (old desktops may still send it): it reads as "never".
    linkPreviews: oneOf<LinkPreviewMode>(raw.linkPreviews === "onClick" ? "never" : raw.linkPreviews, ["always", "never"], d.linkPreviews),
    chatWebImages: bool(raw.chatWebImages, false),
    chatMcpIcons: bool(raw.chatMcpIcons, true),
    restoreSession: bool(raw.restoreSession, d.restoreSession),
    newTabPage: bool(raw.newTabPage, d.newTabPage),
    notify: {
      done: bool(notify.done, d.notify.done),
      input: bool(notify.input, d.notify.input),
      exited: bool(notify.exited, d.notify.exited),
      limitReset: bool(notify.limitReset, d.notify.limitReset),
    },
    autoResume: { enabled: bool(resume.enabled, d.autoResume.enabled), message: str(resume.message, d.autoResume.message) },
    accountRotation: bool(raw.accountRotation, false),
  };
}

/** One `{claude, codex, vibe, gemini, opencode, cline}` sign-in map as sent; null when it isn't an object. */
export function normalizeLoggedIn(raw: unknown): ProfileInfo["loggedIn"] | null {
  return isObj(raw) ? { claude: bool(raw.claude, false), codex: bool(raw.codex, false), vibe: bool(raw.vibe, false), gemini: bool(raw.gemini, false), opencode: bool(raw.opencode, false), cline: bool(raw.cline, false) } : null;
}

const ACCOUNT_CLIS: ProfileCli[] = ["claude", "codex", "vibe", "gemini", "opencode", "cline"];

/** A trimmed text field capped at 200 characters; null when it isn't a string or is empty. */
function accountText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 200);
  return s === "" ? null : s;
}

/** Who each agent is signed in as, as sent: an entry is kept only when its kind is known, and an account needs a label. */
export function normalizeAccounts(raw: unknown): ProfileAccounts {
  const out: ProfileAccounts = {};
  if (!isObj(raw)) return out;
  for (const cli of ACCOUNT_CLIS) {
    const x = raw[cli];
    if (!isObj(x)) continue;
    const kind = x.kind === "account" || x.kind === "apiKey" ? x.kind : null;
    if (!kind) continue;
    const label = accountText(x.label);
    if (kind === "account" && !label) continue;
    out[cli] = { kind, label, detail: accountText(x.detail) };
  }
  return out;
}

const ACCOUNT_ID = /^(main|a\d{1,3})$/;

/** A profile's ordered accounts as sent (cap "profileAccounts"); undefined when the desktop sends none. Entries of the wrong shape are dropped. */
export function normalizeEntries(raw: unknown): ProfileEntryWire[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((x): ProfileEntryWire[] => {
    if (!isObj(x) || !ACCOUNT_CLIS.includes(x.cli as ProfileCli) || typeof x.account !== "string" || !ACCOUNT_ID.test(x.account)) return [];
    const ref = typeof x.ref === "string" && x.ref.length <= 128 ? x.ref : null;
    return [{ cli: x.cli as ProfileCli, account: x.account, ref, rotate: bool(x.rotate, false), loggedIn: bool(x.loggedIn, false), ident: normalizeAccounts({ [x.cli as string]: x.ident })[x.cli as ProfileCli] ?? null }];
  });
}

/** The profile list as sent, dropping anything of the wrong shape. */
export function normalizeProfiles(raw: unknown): ProfileInfo[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!isObj(x) || typeof x.id !== "string") return [];
    const color = typeof x.color === "string" && /^#[0-9a-fA-F]{6}$/.test(x.color) ? x.color : "#64748b";
    return [{ id: x.id, name: str(x.name, x.id), color, loggedIn: normalizeLoggedIn(x.loggedIn) ?? { claude: false, codex: false, vibe: false, gemini: false, opencode: false, cline: false }, accounts: normalizeAccounts(x.accounts), entries: normalizeEntries(x.entries) }];
  });
}
