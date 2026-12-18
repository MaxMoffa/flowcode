// Profile refs on the phone (cap "profileAccounts"): `<base>` is a profile's main account, `<base>@<cli>.aN` an extra
// account of it, `@<cli>.aN` an extra account of the default profile. Mirrors parseProfileRef in src/profiles/profiles.ts.
import type { ProfileCli, ProfileEntryWire, ProfileInfo } from "../../shared/remote-types";
import { t } from "./i18n";

const CLIS: readonly string[] = ["claude", "codex", "vibe", "gemini", "opencode", "cline"];

export function parseRef(ref?: string | null): { base: string; cli?: ProfileCli; account?: string } {
  if (!ref) return { base: "" };
  const at = ref.lastIndexOf("@");
  if (at >= 0) {
    const suffix = ref.slice(at + 1);
    const dot = suffix.indexOf(".");
    if (dot >= 0) {
      const cli = suffix.slice(0, dot);
      const account = suffix.slice(dot + 1);
      if (CLIS.includes(cli) && /^a\d{1,3}$/.test(account)) return { base: ref.slice(0, at), cli: cli as ProfileCli, account };
    }
  }
  return { base: ref };
}

/** The profile id behind a ref ("" = the default profile). */
export const baseOf = (ref?: string | null): string => parseRef(ref).base;

/** The ordered accounts of the profile `base` ("" = the default one); empty when the desktop sends none. */
export function entriesFor(profiles: ProfileInfo[] | null, defaultEntries: ProfileEntryWire[] | null, base: string): ProfileEntryWire[] {
  return (base ? profiles?.find((p) => p.id === base)?.entries : defaultEntries) ?? [];
}

/** One line for an account: the email (plus detail when asked), or "API key · …a1B2". Null when there is nothing to show. */
export function identText(ident: ProfileEntryWire["ident"], withDetail = false): string | null {
  if (!ident) return null;
  if (ident.kind === "account") return ident.label ? (withDetail && ident.detail ? `${ident.label} · ${ident.detail}` : ident.label) : null;
  return [t("profileApiKey"), ident.label, withDetail ? ident.detail : null].filter(Boolean).join(" · ");
}

/** A readable name for a profile ref: the profile's name, plus the account for an extra one. */
export function refLabel(profiles: ProfileInfo[] | null, defaultEntries: ProfileEntryWire[] | null, ref: string | null | undefined): string {
  const { base, cli, account } = parseRef(ref);
  const name = base ? (profiles?.find((p) => p.id === base)?.name ?? base) : t("defaultProfile");
  if (!cli) return name;
  const text = identText(entriesFor(profiles, defaultEntries, base).find((e) => e.cli === cli && e.account === account)?.ident ?? null);
  return text ? `${name} · ${text}` : name;
}
