import type { AgentCli } from "../../shared/agentRegistry";
import { parseProfileRef, type ProfileEntry } from "./profiles";

/** Whether `entry` is the account `current` (a chat's agent and profile ref) runs under: a main account's ref is the base id, an extra one names its own entry. */
export function isCurrentEntry(entry: ProfileEntry, current: { cli: AgentCli; ref: string | null | undefined }): boolean {
  if (entry.cli !== current.cli) return false;
  const parsed = parseProfileRef(current.ref);
  const account = parsed.cli === current.cli ? parsed.account : "main";
  return entry.account === account;
}

/** The entry rotation moves to when `current` is at its limit: the ordered list is walked from the one after it (wrapping around), skipping the current one, entries out of rotation, signed out, blocked or whose CLI isn't installed. */
export function nextRotationEntry(
  entries: ProfileEntry[],
  current: { cli: AgentCli; ref: string | null | undefined },
  isBlocked: (entry: ProfileEntry) => boolean,
  isInstalled: (cli: AgentCli) => boolean,
): ProfileEntry | undefined {
  const at = entries.findIndex((e) => isCurrentEntry(e, current));
  const n = entries.length;
  for (let step = 1; step <= n; step++) {
    // Not in the list: start from the top.
    const entry = entries[at < 0 ? step - 1 : (at + step) % n];
    if (isCurrentEntry(entry, current)) continue;
    if (entry.rotate === false || !entry.logged_in || isBlocked(entry) || !isInstalled(entry.cli)) continue;
    return entry;
  }
  return undefined;
}
