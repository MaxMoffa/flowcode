import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { t } from "../i18n";
import { CLI_INFO, cliOfPlugin } from "../agents/cliInfo";
import { hasCap } from "../../shared/agentRegistry";
import { readJson, writeJson } from "../lib/storage";
import type { UsageInfo } from "../plugins/usage";
import { onUsageFetched } from "../plugins/useUsageState";
import { getNotificationSettings } from "./notificationSettings";
import { parseResetTimeGuarded } from "../agents/limitText";
import { baseProfileId } from "../profiles/profiles";

export { parseResetTimeGuarded };

/** Account -> when its blocking limit lifts (ms); see `pendingKey` for what
 * identifies an account. In storage, so a reset still gets its notification
 * after the app restarts - and every window shares it (notify_once keeps that
 * to a single notification). */
type Pending = Record<string, number>;

const KEY = "flowcode.limitResets";
const CHECK_MS = 30_000;
/** A reset that passed this long ago (the app was closed, the computer
 * asleep) isn't news anymore. */
const LATE_MS = 15 * 60_000;

/** The default account is the bare plugin id (what older versions stored);
 * an account profile's is `<plugin id>\u0000<profile id>`. */
function pendingKey(pluginId: string, profile?: string): string {
  return profile ? `${pluginId}\u0000${profile}` : pluginId;
}

function splitKey(key: string): [string, string | undefined] {
  const [pluginId, profile] = key.split("\u0000");
  return [pluginId, profile];
}

/** A profile's display name, its id when it can't be read any more. */
async function profileName(profile: string): Promise<string> {
  try {
    const state = await invoke<{ profiles: { id: string; name: string }[] }>("profiles_list");
    return state.profiles.find((p) => p.id === baseProfileId(profile))?.name ?? profile;
  } catch {
    return profile;
  }
}

/** The CLIs whose usage limit is watched (Vibe is pay-per-use: no limit). */
function watchedName(pluginId: string): string | undefined {
  const cli = cliOfPlugin(pluginId);
  return hasCap(cli, "usageLimit") ? CLI_INFO[cli].name : undefined;
}

function readPending(): Pending {
  return readJson(KEY, (v): v is Pending => !!v && typeof v === "object", {});
}

function writePending(pending: Pending) {
  writeJson(KEY, pending);
}

/** Limits a chat ran into, same keys as `Pending`. Unlike the usage-derived pending resets they are never cleared by usage
 * polling (an agent without a usage reading still gets remembered) and never notify; they only expire. */
const HITS_KEY = "flowcode.chatLimitHits";

function readHits(): Pending {
  const hits = readJson(HITS_KEY, (v): v is Pending => !!v && typeof v === "object", {});
  const now = Date.now();
  return Object.fromEntries(Object.entries(hits).filter(([, until]) => typeof until === "number" && until > now));
}

/** Remembers that this account hit a limit lifting at `until` (ms); the later of two values is kept. */
export function markAccountLimited(pluginId: string, profile: string | undefined, until: number) {
  const key = pendingKey(pluginId, profile);
  const hits = readHits();
  if ((hits[key] ?? 0) >= until) return;
  hits[key] = until;
  writeJson(HITS_KEY, hits);
}

/** When this account's blocking limit lifts (ms), if it is blocked: the later of the usage-derived reset and a limit a chat hit. */
export function accountBlockedUntil(pluginId: string, profile?: string): number | undefined {
  const key = pendingKey(pluginId, profile);
  const pending = readPending()[key];
  const hit = readHits()[key];
  if (pending === undefined) return hit;
  return hit === undefined ? pending : Math.max(pending, hit);
}

/** How long an account that hit a limit with no known reset stays out of rotation. */
export const UNKNOWN_RESET_MS = 60 * 60_000;

/** `accountBlockedUntil` for many accounts at once: reads the stored maps a single time. */
export function accountBlockedLookup(): (pluginId: string, profile?: string) => number | undefined {
  const pending = readPending();
  const hits = readHits();
  return (pluginId, profile) => {
    const key = pendingKey(pluginId, profile);
    const p = pending[key];
    const h = hits[key];
    if (p === undefined) return h;
    return h === undefined ? p : Math.max(p, h);
  };
}

/** A non-default account is named after the agent: "Claude Code (Work)". */
async function notifyReset(key: string, at: number) {
  if (!getNotificationSettings().limitReset) return;
  const [pluginId, profile] = splitKey(key);
  const name = watchedName(pluginId) ?? pluginId;
  const agent = profile ? `${name} (${await profileName(profile)})` : name;
  void invoke("notify_once", {
    key: `${key}:${at}`,
    label: getCurrentWindow().label,
    title: agent,
    body: t("notifications.body.limitReset", { agent }),
  }).catch(() => {});
}

/** When the account is blocked: the latest reset among the limits it has
 * used up (a spent weekly or monthly limit outlasts the 5-hour one). */
function blockedUntil(usage: UsageInfo): number | null {
  const resets = usage.metrics
    .filter((m) => (m.kind === "session" || m.kind === "week" || m.kind === "month") &&(m.percent ?? 0) >= 1 && m.resets)
    .map((m) => parseResetTimeGuarded(m.resets!))
    .filter((at): at is number => at !== null);
  return resets.length ? Math.max(...resets) : null;
}

function onUsage(pluginId: string, usage: UsageInfo, profile?: string) {
  if (!usage.ok || !watchedName(pluginId)) return;
  const key = pendingKey(pluginId, profile);
  const pending = readPending();
  const until = blockedUntil(usage);
  if (until !== null) {
    if (pending[key] === until) return;
    pending[key] = until;
  } else if (key in pending) {
    // Free again: right on time is the reset itself (the poll beat the
    // timer); well before it, the limit lifted some other way.
    if (pending[key] <= Date.now() + 60_000) void notifyReset(key, pending[key]);
    delete pending[key];
  } else {
    return;
  }
  writePending(pending);
}

function check() {
  const pending = readPending();
  const now = Date.now();
  let changed = false;
  for (const [key, at] of Object.entries(pending)) {
    if (now < at) continue;
    if (now - at < LATE_MS) void notifyReset(key, at);
    delete pending[key];
    changed = true;
  }
  if (changed) writePending(pending);
}

/** Notifies when an account that hit its Claude Code / Codex usage limit can
 * work again. Rides on the usage the shortcut bar already fetches (see
 * useUsageState.ts) - nothing is probed just for this. A polled clock rather
 * than one timer per reset: a timer can oversleep a suspended computer. */
export function watchLimitResets(): () => void {
  const stopListening = onUsageFetched(onUsage);
  check();
  const timer = setInterval(check, CHECK_MS);
  return () => {
    stopListening();
    clearInterval(timer);
  };
}
