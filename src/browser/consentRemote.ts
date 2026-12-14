// The consent card of an agent's browser use, mirrored to the devices that watch its chat / terminal (a phone, another
// PC): the host (control.ts) publishes `_flowcode/browser_consent` events, the viewers fold them (`applyBrowserConsent`)
// and answer through `browserconsent`. Pure and free of Tauri, so the phone app shares it.

/** The `ext` event that opens (`{id, card, target, ...}`) or settles (`{id, resolved: true}`) a consent. */
export const BROWSER_CONSENT_METHOD = "_flowcode/browser_consent";

export type RemoteConsentCard = "access" | "interact" | "eval";
export type RemoteConsentChoice = "full" | "read" | "deny" | "once" | "site";

/** A consent card waiting for an answer on the host. */
export interface BrowserConsentInfo {
  id: string;
  card: RemoteConsentCard;
  /** localhost:5173/login, or the page's host for an eval / interact card. */
  target: string;
  code?: string;
  /** The agent's cli name. */
  agent?: string;
  /** Host clock, ms: after it the host has given up on the question. */
  expiresAt: number;
}

/** The answers each card offers, main one first. */
export const CARD_CHOICES: Record<RemoteConsentCard, readonly RemoteConsentChoice[]> = {
  access: ["full", "read", "deny"],
  eval: ["once", "site", "deny"],
  interact: ["site", "once", "deny"],
};

const CHOICES: readonly string[] = ["full", "read", "deny", "once", "site"];
export const isRemoteConsentChoice = (v: unknown): v is RemoteConsentChoice => typeof v === "string" && CHOICES.includes(v);

/** Whether `card` offers `choice` (an answer from a device must be one of its buttons). */
export const isOfferedChoice = (card: RemoteConsentCard, choice: unknown): choice is RemoteConsentChoice => isRemoteConsentChoice(choice) && CARD_CHOICES[card].includes(choice);

const MAX_CODE = 2000;

type Parsed = { open: BrowserConsentInfo } | { resolved: string } | null;

/** The params of a `_flowcode/browser_consent` event, checked. */
export function parseBrowserConsent(params: unknown): Parsed {
  if (!params || typeof params !== "object") return null;
  const p = params as Record<string, unknown>;
  if (typeof p.id !== "string" || !p.id || p.id.length > 80) return null;
  if (p.resolved === true) return { resolved: p.id };
  if (p.card !== "access" && p.card !== "interact" && p.card !== "eval") return null;
  if (typeof p.expiresAt !== "number" || !Number.isFinite(p.expiresAt)) return null;
  return {
    open: {
      id: p.id,
      card: p.card,
      target: typeof p.target === "string" ? p.target.slice(0, 300) : "",
      code: typeof p.code === "string" ? p.code.slice(0, MAX_CODE) : undefined,
      agent: typeof p.agent === "string" ? p.agent : undefined,
      expiresAt: p.expiresAt,
    },
  };
}

/** Folds one event into the list of open consents: upsert by id, remove when settled. */
export function applyBrowserConsent(list: readonly BrowserConsentInfo[], params: unknown): BrowserConsentInfo[] {
  const parsed = parseBrowserConsent(params);
  if (!parsed) return list as BrowserConsentInfo[];
  if ("resolved" in parsed) return list.some((c) => c.id === parsed.resolved) ? list.filter((c) => c.id !== parsed.resolved) : (list as BrowserConsentInfo[]);
  const at = list.findIndex((c) => c.id === parsed.open.id);
  if (at < 0) return [...list, parsed.open];
  const next = [...list];
  next[at] = parsed.open;
  return next;
}

/** The consents the host still waits on (the others timed out, or their settling event never came). */
export const liveConsents = (list: readonly BrowserConsentInfo[] | undefined, now = Date.now()): BrowserConsentInfo[] => (list ?? []).filter((c) => c.expiresAt > now);
