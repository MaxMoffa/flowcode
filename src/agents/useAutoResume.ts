import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { TabAgent } from "./agentSessions";
import type { TermTab } from "../tabs/types";
import type { TerminalHandle } from "../terminal/Terminal";
import { t } from "../i18n";
import { accountBlockedLookup, accountBlockedUntil, markAccountLimited, UNKNOWN_RESET_MS } from "../notifications/limitResetWatcher";
import { baseProfileId, entriesOf, useProfiles, type ProfileEntry } from "../profiles/profiles";
import { rotationCandidates } from "../profiles/rotation";
import { getAccountRotationSettings } from "./accountRotationSettings";
import { useAvailableClis } from "./useAvailableClis";
import { limitVerdict } from "./terminalRotation";
import type { AgentCli } from "../../shared/agentRegistry";
import { detectLimit } from "./limitText";
import { CLI_INFO, cliName } from "./cliInfo";
import { hasCap } from "../../shared/agentRegistry";
import { autoResumeMessage, getAutoResumeSettings } from "./autoResumeSettings";
import { shouldArmReset } from "./autoResumeDecision";

// Kept here for the importers that predate limitText.
export { detectLimit };

const CHECK_MS = 30_000;
/** Let the account's own usage refresh catch up before typing: the reset
 * time on screen is rounded to the minute. */
const GRACE_MS = 60_000;
/** A reset that passed this long ago is the leftover of an old session. */
const LATE_MS = 15 * 60_000;
const SCREEN_LINES = 20;

/** Codex's status line / notice for a goal (/goal) it paused at the limit. */
const GOAL_PAUSED_RE = /goal[^\n]{0,40}paused|paused[^\n]{0,40}\/goal/i;


/** What to type at the reset: a Codex goal paused by the limit is resumed with
 * its own command, anything else gets the "continue" message. */
export function wakeText(cli: string, screen: string, message: string): string {
  return cli === "codex" && GOAL_PAUSED_RE.test(screen) ? "/goal resume" : message;
}

interface Deps {
  getTab: (id: string) => TermTab | undefined;
  getTerm: (id: string) => TerminalHandle | undefined;
  /** When the user last pressed Enter in that tab (ms, 0 if never). */
  lastSubmitAt: (id: string) => number;
  /** The agent session in that tab (its id decides whether rotation can resume it). */
  hasSession?: (id: string) => boolean;
  /** Moves the tab's agent to another account of its profile (see `rotateTerminalAccount`): false when it couldn't. */
  rotate?: (id: string, entry: ProfileEntry, resetAt: number | null) => Promise<boolean>;
}

interface Armed {
  at: number;
  cli: string;
  ptyId: string | null | undefined;
  armedAt: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** When Claude Code or Codex in a tab stops at its usage limit, types a
 * "continue" message into it once the limit resets (if enabled in Settings).
 * Returns the tabs waiting for that, with their reset time, for the tab strip;
 * `cancel` gives one up. */
export function useAutoResume(
  agents: Map<string, TabAgent>,
  deps: Deps,
): { armed: ReadonlyMap<string, number>; cancel: (tabId: string) => void } {
  const armedRef = useRef(new Map<string, Armed>());
  /** The reset each tab was last woken for: the old notice stays on screen
   * after a wake and must not arm it again. */
  const lastWokenFor = useRef(new Map<string, number>());
  /** The reset each tab's user cancelled: the limit is still on screen and must not arm again at the next check. */
  const cancelledFor = useRef(new Map<string, number>());
  /** Terminal limits already seen or acted on, and the tabs observed so far (see `limitVerdict`). */
  const trackedLimits = useRef(new Set<string>());
  const seenTabs = useRef(new Set<string>());
  /** Tabs whose account rotation is in flight: no reset-time arming meanwhile. */
  const rotating = useRef(new Set<string>());
  const [armed, setArmed] = useState<ReadonlyMap<string, number>>(() => new Map());
  // The interval outlives renders, so it reads the latest of these.
  const profiles = useProfiles();
  const installed = useAvailableClis();
  const latest = useRef({ agents, deps, profiles, installed });
  latest.current = { agents, deps, profiles, installed };

  const publish = useCallback(() => {
    setArmed(new Map([...armedRef.current].map(([id, a]) => [id, a.at])));
  }, []);

  const cancel = useCallback(
    (tabId: string) => {
      const at = armedRef.current.get(tabId)?.at;
      if (at !== undefined) cancelledFor.current.set(tabId, at);
      if (armedRef.current.delete(tabId)) publish();
    },
    [publish],
  );

  const check = useCallback(() => {
    const { agents, deps, profiles, installed } = latest.current;
    const enabled = getAutoResumeSettings().enabled;
    let changed = false;
    const now = Date.now();
    const rotationOn = getAccountRotationSettings().enabled;
    // Each idle tab's screen is read and parsed once per tick, for both the rotation scan and the auto-resume arming.
    const scans = new Map<string, ReturnType<typeof detectLimit>>();
    const scan = (id: string, term: TerminalHandle) => {
      if (!scans.has(id)) scans.set(id, detectLimit(term.screenTail(SCREEN_LINES), new Date(now)));
      return scans.get(id) ?? null;
    };

    // Account rotation: a limit that shows up live in a tab's agent is remembered as the account's and moves the agent to the
    // profile's next free account. Nothing is scanned with the setting off.
    const alive = new Set<string>();
    for (const [id, agent] of rotationOn ? agents : []) {
      if (!hasCap(agent.cli, "usageLimit")) continue;
      const tab = deps.getTab(id);
      const term = deps.getTerm(id);
      const ptyId = term?.getPtyId();
      if (!tab || !term || !ptyId) continue;
      const key = `${id}|${ptyId}`;
      alive.add(key);
      // A busy agent isn't at a limit: not looked at, but the tab counts as observed (a limit that shows up after is live).
      if (agent.state === "busy") {
        seenTabs.current.add(key);
        continue;
      }
      const found = scan(id, term);
      if (limitVerdict(trackedLimits.current, seenTabs.current, key, !!found) !== "live" || !found) continue;
      const cli = agent.cli as AgentCli;
      const resetAt = found.at;
      markAccountLimited(CLI_INFO[cli].pluginId, tab.profileId ?? undefined, resetAt ?? now + UNKNOWN_RESET_MS);
      if (!deps.rotate || !deps.hasSession?.(id) || rotating.current.has(id)) continue;
      // Fresh after each mark of this scan: a tab handled just before may have spent the account this one would pick.
      const lookup = accountBlockedLookup();
      const candidates = rotationCandidates(
        entriesOf(profiles, baseProfileId(tab.profileId)),
        { cli, ref: tab.profileId },
        (e) => (lookup(CLI_INFO[e.cli].pluginId, e.ref ?? undefined) ?? 0) > now,
        (c) => installed.includes(c),
      );
      if (candidates.length === 0) continue;
      rotating.current.add(id);
      void (async () => {
        try {
          // In order: the first account that can take the session over.
          for (const entry of candidates) {
            if (await deps.rotate!(id, entry, resetAt).catch(() => false)) return;
          }
        } finally {
          rotating.current.delete(id);
        }
      })();
    }
    for (const set of [trackedLimits.current, seenTabs.current]) for (const key of [...set]) if (!alive.has(key)) set.delete(key);

    // Drop what no longer holds: the agent is gone, changed, or the user took over.
    for (const [id, a] of [...armedRef.current]) {
      const agent = agents.get(id);
      const stale =
        !enabled ||
        !deps.getTab(id) ||
        !agent ||
        agent.cli !== a.cli ||
        (deps.getTerm(id)?.getPtyId() ?? null) !== (a.ptyId ?? null) ||
        deps.lastSubmitAt(id) > a.armedAt;
      if (stale) {
        armedRef.current.delete(id);
        changed = true;
      }
    }

    // Tabs that are gone: their last wake must not outlive them.
    for (const id of [...lastWokenFor.current.keys()]) {
      if (!agents.has(id)) lastWokenFor.current.delete(id);
    }
    for (const id of [...cancelledFor.current.keys()]) {
      if (!agents.has(id)) cancelledFor.current.delete(id);
    }

    if (enabled) {
      for (const [id, agent] of agents) {
        if (armedRef.current.has(id) || rotating.current.has(id) || !hasCap(agent.cli, "usageLimit")) continue;
        if (agent.state === "busy") continue;
        const tab = deps.getTab(id);
        const term = deps.getTerm(id);
        if (!tab || !term) continue;
        const found = scan(id, term);
        if (!found) continue;
        const at = found.at ?? accountBlockedUntil(CLI_INFO[agent.cli].pluginId, tab.profileId) ?? null;
        if (at === null || at < now - LATE_MS) continue;
        if (!shouldArmReset(at, lastWokenFor.current.get(id), cancelledFor.current.get(id))) continue;
        armedRef.current.set(id, { at, cli: agent.cli, ptyId: term.getPtyId(), armedAt: now });
        changed = true;
      }
    }
    if (changed) publish();

    for (const [id, a] of [...armedRef.current]) {
      if (now < a.at + GRACE_MS) continue;
      const blocked = accountBlockedUntil(CLI_INFO[a.cli as "claude" | "codex"].pluginId, deps.getTab(id)?.profileId);
      if (blocked !== undefined && blocked > now) continue;
      const agent = agents.get(id);
      const tab = deps.getTab(id);
      const term = deps.getTerm(id);
      // Busy right now: typing would interleave with its output. Stay armed so
      // the next tick retries (the stale sweep drops it if the user takes over).
      if (agent?.state === "busy" && agent.cli === a.cli) continue;
      armedRef.current.delete(id);
      publish();
      // Re-checked at the last moment: the stale sweep above ran a tick ago.
      if (!tab || !term || !agent || agent.cli !== a.cli) continue;
      if ((term.getPtyId() ?? null) !== (a.ptyId ?? null) || deps.lastSubmitAt(id) > a.armedAt) continue;
      lastWokenFor.current.set(id, a.at);
      const screen = term.screenTail(SCREEN_LINES);
      void (async () => {
        // Esc closes the limit options menu Claude Code may be showing.
        if (a.cli === "claude") {
          term.sendInput("\x1b");
          await sleep(300);
        }
        term.sendInput(wakeText(a.cli, screen, autoResumeMessage()));
        await sleep(250);
        term.sendInput("\r");
      })();
      if (!tab.notifyMuted) {
        void invoke("notify_show", {
          label: getCurrentWindow().label,
          tabId: id,
          title: tab.label,
          body: t("autoResume.notification", { agent: cliName(a.cli) }),
        }).catch(() => {});
      }
    }
  }, [publish]);

  // The agents map is rebuilt on every tab change; only a cli/state change
  // can alter what check() decides.
  let agentsKey = "";
  for (const [id, a] of agents) agentsKey += `${id}:${a.cli}:${a.state}|`;
  useEffect(() => {
    if (!getAutoResumeSettings().enabled && !getAccountRotationSettings().enabled && armedRef.current.size === 0) return;
    check();
  }, [agentsKey, check]);

  useEffect(() => {
    const timer = setInterval(check, CHECK_MS);
    return () => clearInterval(timer);
  }, [check]);

  return { armed, cancel };
}
