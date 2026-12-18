import { useEffect, useRef, useState } from "react";
import { autoResumeMessage } from "../agents/autoResumeSettings";
import { useAccountRotationSettings } from "../agents/accountRotationSettings";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import { useAvailableClis } from "../agents/useAvailableClis";
import type { AgentViewProps, SwitchInfo } from "../agentViews/types";
import { accountBlockedUntil } from "../notifications/limitResetWatcher";
import { baseProfileId, entriesOf, useProfiles, type ProfileEntry } from "../profiles/profiles";
import { isCurrentEntry, nextRotationEntry } from "../profiles/rotation";
import type { ChatItem } from "./chatModel";
import type { ChatSession } from "./useChat";

/** How long an account that hit a limit with no known reset stays out of this chat's rotation. */
const UNKNOWN_RESET_MS = 60 * 60_000;
/** The restarted chat has this long to come back before rotation stops waiting for it. */
const RESTART_TIMEOUT_MS = 30_000;
/** How much of a user message names the turn a divider follows (see `RotationMarker.afterUser`). */
const ANCHOR_CHARS = 120;

interface Options {
  chat: ChatSession;
  agent: AgentCli;
  items: ChatItem[];
  /** The usage limit of this turn and when it lifts (see `limitOf`). */
  limit: { id: string } | null;
  limitResetAt: number | null;
  /** A subagent's view, a read-only delegate or a delegated task's chat: never rotated. */
  skip: boolean;
  /** Permission cards or a question are open: the chat isn't at rest. */
  waiting: boolean;
  onSwitchAccount: AgentViewProps["onSwitchAccount"];
  onHandoffAgent: AgentViewProps["onHandoffAgent"];
}

/**
 * Account rotation of a chat. At a usage limit (setting on) it moves the chat to the next free account of its profile: the same
 * agent restarts under the other account on the same session, then the auto-resume text is sent once it is back; another agent
 * gets a new chat in the tab. `holdAutoResume` keeps the reset-time resume from being armed meanwhile. `pick` is the manual switch
 * of the composer's account pill.
 */
export function useAccountRotation({ chat, agent, items, limit, limitResetAt, skip, waiting, onSwitchAccount, onHandoffAgent }: Options) {
  const { enabled } = useAccountRotationSettings();
  const profiles = useProfiles();
  const installed = useAvailableClis();
  const [stage, setStage] = useState<"idle" | "switching" | "handoff">("idle");
  // Limits already acted on, so one never rotates twice.
  const handled = useRef(new Set<string>());
  // Accounts that hit a limit in this chat, until when: the usage watcher may not know yet.
  const limited = useRef(new Map<string, number>());
  const sawRestart = useRef(false);
  const switchedAtUsers = useRef<number | null>(null);
  const status = chat.model.status;

  const users = items.reduce((n, i) => n + (i.type === "user" ? 1 : 0), 0);
  const lastUser = [...items].reverse().find((i) => i.type === "user");
  const afterUser = lastUser && lastUser.type === "user" ? lastUser.text.slice(0, ANCHOR_CHARS) : undefined;
  const refKey = (cli: AgentCli, ref: string | null | undefined) => `${cli}\0${ref ?? ""}`;
  const current = { cli: agent, ref: chat.profileId };

  const eligible =
    enabled && !!limit && !skip && !!onSwitchAccount && !!onHandoffAgent && stage === "idle" && !handled.current.has(limit.id) &&
    (switchedAtUsers.current === null || users > switchedAtUsers.current);
  const now = Date.now();
  const next = eligible
    ? nextRotationEntry(
        entriesOf(profiles, baseProfileId(chat.profileId)),
        current,
        (e) => (accountBlockedUntil(CLI_INFO[e.cli].pluginId, e.ref ?? undefined) ?? 0) > now || (limited.current.get(refKey(e.cli, e.ref)) ?? 0) > now,
        (cli) => installed.includes(cli),
      )
    : undefined;

  const info = (reason: SwitchInfo["reason"], resetAt: number | null): SwitchInfo => ({ reason, resetAt, afterUser, sessionId: chat.sessionId, wslDistro: chat.wslDistro });

  useEffect(() => {
    if (!limit || !next || stage !== "idle" || chat.phase !== "ready" || status !== "idle" || waiting) return;
    handled.current.add(limit.id);
    switchedAtUsers.current = users;
    const entry = entriesOf(profiles, baseProfileId(chat.profileId)).find((e) => isCurrentEntry(e, current));
    limited.current.set(refKey(agent, entry?.ref ?? chat.profileId), limitResetAt ?? Date.now() + UNKNOWN_RESET_MS);
    const details = info("limit", limitResetAt);
    if (next.cli === agent) {
      sawRestart.current = false;
      setStage("switching");
      onSwitchAccount?.(next.ref, details);
    } else {
      setStage("handoff");
      // On failure the chat stays as it was, and the auto-resume at the reset takes over.
      onHandoffAgent?.(next, details).then((ok) => ok || setStage("idle"), () => setStage("idle"));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limit, next, stage, chat.phase, status, waiting]);

  // Same agent: the tab's profile changed, so the chat restarts (phase "starting") and comes back "ready" with the session loaded. Then the continue message goes.
  useEffect(() => {
    if (stage !== "switching") return;
    if (chat.phase === "starting") sawRestart.current = true;
    else if (chat.phase === "failed") setStage("idle");
    else if (chat.phase === "ready" && sawRestart.current && status === "idle") {
      sawRestart.current = false;
      setStage("idle");
      // A resume that fell back to a fresh session has nothing to continue.
      if (chat.loaded) chat.send(autoResumeMessage());
    }
  }, [stage, chat.phase, status, chat.loaded, chat]);
  useEffect(() => {
    if (stage !== "switching") return;
    const timer = window.setTimeout(() => setStage("idle"), RESTART_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [stage]);

  const pick = (entry: ProfileEntry) => {
    if (entry.cli === agent) onSwitchAccount?.(entry.ref, info("manual", null));
    else void onHandoffAgent?.(entry, info("manual", null));
  };

  return { holdAutoResume: stage !== "idle" || !!next, pick };
}
