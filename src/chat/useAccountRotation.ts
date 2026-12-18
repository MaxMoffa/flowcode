import { useEffect, useRef, useState } from "react";
import { autoResumeMessage } from "../agents/autoResumeSettings";
import { useAccountRotationSettings } from "../agents/accountRotationSettings";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import { useAvailableClis } from "../agents/useAvailableClis";
import type { AgentViewProps, SwitchInfo } from "../agentViews/types";
import { accountBlockedUntil, markAccountLimited } from "../notifications/limitResetWatcher";
import { baseProfileId, entriesOf, useProfiles, type ProfileEntry } from "../profiles/profiles";
import { rotationCandidates } from "../profiles/rotation";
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
  onSwitchSettled: AgentViewProps["onSwitchSettled"];
  onHandoffAgent: AgentViewProps["onHandoffAgent"];
}

/**
 * Account rotation of a chat. At a usage limit (setting on) it moves the chat to the next free account of its profile: the same
 * agent restarts under the other account on the same session, then the auto-resume text is sent once it is back; another agent
 * gets a new chat in the tab. `holdAutoResume` keeps the reset-time resume from being armed meanwhile. `pick` is the manual switch
 * of the composer's account pill.
 */
export function useAccountRotation({ chat, agent, items, limit, limitResetAt, skip, waiting, onSwitchAccount, onSwitchSettled, onHandoffAgent }: Options) {
  const { enabled } = useAccountRotationSettings();
  const profiles = useProfiles();
  const installed = useAvailableClis();
  const [stage, setStage] = useState<"idle" | "checking" | "switching" | "handoff">("idle");
  // Limits already acted on, so one never rotates twice.
  const handled = useRef(new Set<string>());
  // Limits already remembered as the account's (see `markAccountLimited`).
  const marked = useRef(new Set<string>());
  // The limit already in the history when the chat first got ready (a resumed or reopened chat, an app restart): not news, so it is neither remembered nor rotated on. Only limits that show up live count.
  const historical = useRef<Set<string> | null>(null);
  if (historical.current === null && chat.phase === "ready") historical.current = new Set(limit ? [limit.id] : []);
  const isLive = (id: string) => historical.current !== null && !historical.current.has(id);
  const sawRestart = useRef(false);
  // The switch in flight is the user's pick: no resume text goes after it.
  const manualSwitch = useRef(false);
  const mounted = useRef(true);
  useEffect(() => () => void (mounted.current = false), []);
  const switchedAtUsers = useRef<number | null>(null);
  const status = chat.model.status;

  const users = items.reduce((n, i) => n + (i.type === "user" ? 1 : 0), 0);
  const lastUser = [...items].reverse().find((i) => i.type === "user");
  const afterUser = lastUser && lastUser.type === "user" ? lastUser.text.slice(0, ANCHOR_CHARS) : undefined;
  const current = { cli: agent, ref: chat.profileId };

  const eligible =
    enabled && !!limit && !skip && !!onSwitchAccount && !!onHandoffAgent && stage === "idle" && isLive(limit.id) && !handled.current.has(limit.id) &&
    (switchedAtUsers.current === null || users > switchedAtUsers.current);
  const now = Date.now();
  const candidates = eligible
    ? rotationCandidates(
        entriesOf(profiles, baseProfileId(chat.profileId)),
        current,
        (e) => (accountBlockedUntil(CLI_INFO[e.cli].pluginId, e.ref ?? undefined) ?? 0) > now,
        (cli) => installed.includes(cli),
      )
    : [];
  const next = candidates[0];

  // Remember the account as at its limit for every chat and window (once per limit, whatever the setting).
  useEffect(() => {
    if (!limit || skip || !isLive(limit.id) || marked.current.has(limit.id)) return;
    marked.current.add(limit.id);
    markAccountLimited(CLI_INFO[agent].pluginId ?? `cli:${agent}`, chat.profileId ?? undefined, limitResetAt ?? Date.now() + UNKNOWN_RESET_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limit, skip, chat.phase]);

  const info = (reason: SwitchInfo["reason"], resetAt: number | null): SwitchInfo => ({ reason, resetAt, afterUser, sessionId: chat.sessionId, wslDistro: chat.wslDistro });

  useEffect(() => {
    if (!limit || !next || stage !== "idle" || chat.phase !== "ready" || status !== "idle" || waiting) return;
    handled.current.add(limit.id);
    switchedAtUsers.current = users;
    const details = info("limit", limitResetAt);
    const list = candidates;
    setStage("checking");
    void (async () => {
      // In order: the first account that can take the chat over (a same-agent one must hold its session).
      for (const entry of list) {
        let ok = false;
        try {
          if (entry.cli === agent) {
            sawRestart.current = false;
            manualSwitch.current = false;
            ok = (await onSwitchAccount?.(entry.ref, details)) ?? false;
            if (ok && mounted.current) setStage("switching");
          } else {
            ok = (await onHandoffAgent?.(entry, details)) ?? false;
            if (ok && mounted.current) setStage("handoff");
          }
        } catch {
          ok = false;
        }
        if (ok) return;
      }
      // None could: the chat stays as it was and the auto-resume at the reset takes over.
      if (mounted.current) setStage("idle");
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limit, next, stage, chat.phase, status, waiting]);

  // The restart may begin before the switch is confirmed as in flight (the pre-check resolves first): note it either way.
  useEffect(() => {
    if (chat.phase === "starting" && (stage === "checking" || stage === "switching")) sawRestart.current = true;
  }, [stage, chat.phase]);
  // Same agent: the tab's profile changed, so the chat restarts (phase "starting") and comes back "ready" with the session loaded. Then the continue message goes.
  useEffect(() => {
    if (stage !== "switching") return;
    if (chat.phase === "starting") sawRestart.current = true;
    else if (chat.phase === "failed") {
      setStage("idle");
      onSwitchSettled?.(false);
    } else if (chat.phase === "ready" && sawRestart.current && status === "idle") {
      sawRestart.current = false;
      setStage("idle");
      onSwitchSettled?.(true);
      if (chat.loaded && !manualSwitch.current) chat.send(autoResumeMessage());
    }
  }, [stage, chat.phase, status, chat.loaded, chat]);
  useEffect(() => {
    if (stage !== "switching") return;
    const timer = window.setTimeout(() => {
      setStage("idle");
      onSwitchSettled?.(false);
    }, RESTART_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [stage]);

  const pick = (entry: ProfileEntry) => {
    if (entry.cli !== agent) {
      void onHandoffAgent?.(entry, info("manual", null));
      return;
    }
    sawRestart.current = false;
    manualSwitch.current = true;
    setStage("checking");
    void Promise.resolve(onSwitchAccount?.(entry.ref, info("manual", null))).then(
      (ok) => mounted.current && setStage(ok ? "switching" : "idle"),
      () => mounted.current && setStage("idle"),
    );
  };

  return { holdAutoResume: stage !== "idle" || !!next, pick };
}
