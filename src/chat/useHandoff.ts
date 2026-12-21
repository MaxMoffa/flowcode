import { useEffect, useRef, useState } from "react";
import { CLI_INFO, type AgentCli } from "../agents/cliInfo";
import type { AgentViewProps, SwitchInfo } from "../agentViews/types";
import { briefRequest, withoutBriefTurns, type HandoffMode } from "../../shared/handoff";
import type { ProfileEntry } from "../profiles/profiles";
import { briefOutcome, canHandOver } from "./handoffFlow";
import type { ChatItem } from "./chatModel";
import type { ChatSession } from "./useChat";

/** The agent being left has this long to write its brief. */
const BRIEF_TIMEOUT_MS = 120_000;
/** How much of a user message names the turn a divider follows (see `RotationMarker.afterUser`). */
const ANCHOR_CHARS = 120;

export type HandoffStage = "idle" | "brief" | "moving";

interface Options {
  chat: ChatSession;
  agent: AgentCli;
  items: ChatItem[];
  /** The same-agent account switch (see `useAccountRotation.pick`): it also settles the restart. */
  pickNative: (entry: ProfileEntry) => void;
  onHandoffAgent: AgentViewProps["onHandoffAgent"];
}

/**
 * The manual handoff of a chat to another account or agent. Same agent: the native account switch. Another agent: "transcript"
 * hands it the old transcript at once; "summary" first asks the agent being left (in a hidden turn) for a brief, then hands that
 * over; a timeout, a failed turn or an empty brief fall back to the transcript.
 */
export function useHandoff({ chat, agent, items, pickNative, onHandoffAgent }: Options) {
  const [stage, setStage] = useState<HandoffStage>("idle");
  const [target, setTarget] = useState<ProfileEntry | undefined>();
  const mounted = useRef(true);
  useEffect(() => () => void (mounted.current = false), []);
  const sawBusy = useRef(false);
  const infoRef = useRef<SwitchInfo | null>(null);
  const status = chat.model.status;
  const canStart = stage === "idle" && canHandOver(status, items);

  const baseInfo = (): SwitchInfo => {
    const shown = withoutBriefTurns(items);
    const lastUser = [...shown].reverse().find((i) => i.type === "user");
    return {
      reason: "manual",
      resetAt: null,
      afterUser: lastUser && lastUser.type === "user" ? lastUser.text.slice(0, ANCHOR_CHARS) : undefined,
      sessionId: chat.sessionId,
      wslDistro: chat.wslDistro,
      chatId: chat.chatId ?? undefined,
    };
  };

  const finish = (entry: ProfileEntry, info: SwitchInfo) => {
    setStage("moving");
    infoRef.current = null;
    void Promise.resolve(onHandoffAgent?.(entry, info)).then(
      () => mounted.current && (setStage("idle"), setTarget(undefined)),
      () => mounted.current && (setStage("idle"), setTarget(undefined)),
    );
  };

  /** Starts the handoff to `entry`; false when the chat can't be handed over now. */
  const start = (entry: ProfileEntry, mode: HandoffMode | "native"): boolean => {
    if (!canStart) return false;
    if (entry.cli === agent || mode === "native") {
      pickNative(entry);
      return true;
    }
    const info = baseInfo();
    setTarget(entry);
    if (mode === "transcript") {
      finish(entry, { ...info, mode: "transcript" });
      return true;
    }
    infoRef.current = { ...info, mode: "summary" };
    sawBusy.current = false;
    setStage("brief");
    chat.send(briefRequest(CLI_INFO[entry.cli].name));
    return true;
  };

  const cancel = () => {
    if (stage !== "brief") return;
    infoRef.current = null;
    setStage("idle");
    setTarget(undefined);
    chat.cancel();
  };

  // The brief turn ends: hand over with what it wrote, or with the transcript when it gave nothing.
  useEffect(() => {
    if (stage !== "brief" || !target) return;
    if (status === "busy" || status === "waiting") {
      sawBusy.current = true;
      return;
    }
    const info = infoRef.current;
    if (!info || status !== "idle") return;
    const outcome = briefOutcome(items);
    if (outcome.state === "ready") finish(target, { ...info, mode: "summary", brief: outcome.brief });
    else if (outcome.state === "error" || sawBusy.current) finish(target, { ...info, mode: "transcript" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, status, items]);
  useEffect(() => {
    if (stage !== "brief" || !target) return;
    const timer = window.setTimeout(() => {
      const info = infoRef.current;
      if (!info) return;
      chat.cancel();
      finish(target, { ...info, mode: "transcript" });
    }, BRIEF_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, target]);

  return { stage, target, canStart, start, cancel };
}

export type HandoffApi = ReturnType<typeof useHandoff>;
