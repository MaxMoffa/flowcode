import type { AgentCli } from "../../shared/agentRegistry";
import { parseProfileRef, type ProfileEntry, type ProfileInfo } from "./profiles";

/** The profile data the helpers read (the profiles state's relevant part). */
interface AccountSource {
  profiles: ProfileInfo[];
  default_entries?: ProfileEntry[];
}

/** One account of `cli` in the usage popover's list: which profile holds it and the entry itself. */
export interface AccountRow {
  /** The profile id (`undefined` = the default profile) and its name/colour (no name for the default one). */
  profileId: string | undefined;
  profile: ProfileInfo | undefined;
  entry: ProfileEntry;
}

/** Every account of `cli` across the default profile and the named ones, in profile order then entry order. */
export function accountRows(source: AccountSource, cli: AgentCli): AccountRow[] {
  const rows: AccountRow[] = [];
  for (const entry of source.default_entries ?? []) {
    if (entry.cli === cli) rows.push({ profileId: undefined, profile: undefined, entry });
  }
  for (const profile of source.profiles) {
    for (const entry of profile.entries ?? []) {
      if (entry.cli === cli) rows.push({ profileId: profile.id, profile, entry });
    }
  }
  return rows;
}

/** The account whose usage a popover starts on: the front tab's own ref when it runs `cli` (an extra account's ref names its agent;
 * a main one doesn't, so it counts when the profile has a main account of `cli`), else the first account of `cli` in the tab's profile. */
export function defaultUsageRef(tabRef: string | null | undefined, cli: AgentCli | undefined, source: AccountSource): string | undefined {
  const own = tabRef || undefined;
  if (!cli) return own;
  const parsed = parseProfileRef(tabRef);
  if (parsed.cli === cli) return own;
  const entries = (parsed.base ? source.profiles.find((p) => p.id === parsed.base)?.entries : source.default_entries) ?? [];
  const ofCli = entries.filter((e) => e.cli === cli);
  if (ofCli.length === 0) return own;
  if (!parsed.cli && ofCli.some((e) => e.account === "main")) return own;
  return ofCli[0].ref ?? undefined;
}
