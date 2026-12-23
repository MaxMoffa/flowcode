import { useEffect, useRef } from "react";
import { cliName, type AgentCli } from "../agents/cliInfo";
import { forgetBrowserTab } from "../browser/browserStore";
import { addCall, clearTab, removeCallByKey, useCallsEnabled } from "../calls/callStore";
import { t } from "../i18n";
import { getNotificationSettings } from "../notifications/notificationSettings";
import { remoteCallTabId, type RemoteEntry } from "./remoteHosts";

/** Same settle as this PC's tabs (calls/useAgentStateCalls): an agent quiet for a moment between two steps hasn't finished. */
const DONE_SETTLE_MS = 3000;

/** What the other PC says of a tab's agent. */
export interface AgentTabState {
  key: string;
  kind: "pty" | "chat";
  agent?: string;
  label: string;
  status?: string;
  muted: boolean;
}

export function agentTabStates(entries: RemoteEntry[]): AgentTabState[] {
  return entries.map((e) =>
    e.kind === "pty"
      ? { key: e.key, kind: "pty", agent: e.tab.cli, label: e.tab.label, status: e.tab.cli ? e.tab.status : undefined, muted: e.tab.notify === false }
      : { key: e.key, kind: "chat", agent: e.chat.agent, label: e.chat.label, status: e.chat.status, muted: e.chat.notify === false },
  );
}

/** The tabs whose agent just went quiet, and the terminals whose agent waits for the user. A chat that waits raises
 * its own request, with the answers in it (calls/useChatCalls). */
export function agentTabNews(before: ReadonlyMap<string, string | undefined>, now: AgentTabState[]): { finished: AgentTabState[]; waiting: AgentTabState[] } {
  const heard = now.filter((s) => !s.muted);
  return {
    finished: heard.filter((s) => s.status === "idle" && before.get(s.key) === "busy"),
    waiting: heard.filter((s) => s.kind === "pty" && s.status === "waiting"),
  };
}

/** Bubbles for what the agents of the PC in front do in tabs out of sight: one finished its turn, one in a terminal
 * waits for the user. From the state its host reports, so tabs never opened here count too. */
export function useRemoteTabCalls(hostId: string, entries: RemoteEntry[]) {
  const before = useRef(new Map<string, string | undefined>());
  const waiting = useRef(new Set<string>());
  const settling = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const enabled = useCallsEnabled();

  useEffect(() => {
    const now = agentTabStates(entries);
    const { finished, waiting: asks } = agentTabNews(before.current, now);
    const states = new Map(now.map((s) => [s.key, s.status]));
    for (const key of before.current.keys()) {
      if (states.has(key)) continue;
      clearTab(remoteCallTabId(hostId, key));
      forgetBrowserTab(remoteCallTabId(hostId, key));
    }
    before.current = states;
    for (const [key, timer] of settling.current) {
      if (states.get(key) === "idle") continue;
      clearTimeout(timer);
      settling.current.delete(key);
    }

    const settings = getNotificationSettings();
    const callOf = (s: AgentTabState) => ({ tabId: remoteCallTabId(hostId, s.key), agent: s.agent as AgentCli | undefined, label: s.label });
    const stillWaiting = new Set<string>();
    if (enabled && settings.input) {
      for (const s of asks) {
        const call = callOf(s);
        const key = `attn:${call.tabId}`;
        stillWaiting.add(key);
        if (!waiting.current.has(key)) addCall({ ...call, key, kind: "attention", title: t("calls.title.attention", { agent: cliName(s.agent ?? "") }) });
      }
    }
    for (const key of waiting.current) if (!stillWaiting.has(key)) removeCallByKey(key);
    waiting.current = stillWaiting;

    if (!enabled || !settings.done) return;
    for (const s of finished) {
      clearTimeout(settling.current.get(s.key));
      settling.current.set(
        s.key,
        setTimeout(() => {
          settling.current.delete(s.key);
          const call = callOf(s);
          addCall({ ...call, key: `done:${call.tabId}`, kind: "done", title: t("calls.title.done", { agent: cliName(s.agent ?? "") }) });
        }, DONE_SETTLE_MS),
      );
    }
  }, [hostId, entries, enabled]);

  // The PC left the front: its state is no longer followed, so nothing here can go stale.
  useEffect(
    () => () => {
      settling.current.forEach(clearTimeout);
      settling.current.clear();
      waiting.current.forEach(removeCallByKey);
      waiting.current.clear();
    },
    [],
  );
}
