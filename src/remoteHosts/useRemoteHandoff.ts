import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatInfo } from "../../shared/remote-types";
import type { HandoffMode } from "../../shared/handoff";
import type { AgentCli } from "../agents/cliInfo";
import type { ChatEvent, ChatStatus } from "../chat/chatTypes";
import type { ProfileEntry } from "../profiles/profiles";
import { followHandoff, forgetHandoff, onHostMessages, sendToHost, useHost } from "./remoteHosts";
import { useRemoteProfiles } from "./remoteNewTabSource";
import { asCli, markersOf } from "./remoteRotations";

/** With the chat idle this long after the request (or after its brief turn), the other PC isn't moving it. */
const GIVE_UP_MS = 20_000;
const NOTICE_MS = 8000;
const HISTORY_TIMEOUT_MS = 15_000;

/** Handing a chat of another PC over to another agent or account of that PC, which does the work: this side asks, shows the
 * wait, and reads the chats earlier handoffs left behind. */
export function useRemoteHandoff(hostId: string, info: ChatInfo | undefined, status: ChatStatus) {
  const host = useHost(hostId);
  const caps = host?.caps ?? [];
  const online = host?.status === "online";
  const { state, agents } = useRemoteProfiles(hostId, info?.profile);
  const source = useMemo(() => ({ profiles: state, installed: agents }), [state, agents]);
  const supported = caps.includes("chatHandoff") && caps.includes("profileAccounts");
  const [target, setTarget] = useState<AgentCli | null>(null);
  const [sawTurn, setSawTurn] = useState(false);
  const [failed, setFailed] = useState(false);
  const chatId = info?.chatId;

  const rotations = info?.rotations;
  const markers = useMemo(() => markersOf(rotations, asCli(info?.agent, "claude"), info?.cwd ?? ""), [rotations, info?.agent, info?.cwd]);

  const start = useCallback(
    (entry: ProfileEntry, mode: HandoffMode | "native") => {
      if (!chatId) return;
      const fail = () => {
        forgetHandoff(hostId, chatId);
        setTarget(null);
        setFailed(true);
      };
      setFailed(false);
      setSawTurn(false);
      setTarget(entry.cli);
      followHandoff(hostId, chatId, entry.cli);
      void sendToHost(hostId, { t: "chathandoff", chatId, cli: entry.cli, profile: entry.ref ?? null, mode }).then((ok) => ok || fail());
    },
    [hostId, chatId],
  );

  // An account switch keeps the chat: its new divider is the sign that it happened (or failed, which the divider says).
  const known = useRef(rotations?.length ?? 0);
  useEffect(() => {
    const count = rotations?.length ?? 0;
    if (count > known.current && target) {
      if (chatId) forgetHandoff(hostId, chatId);
      setTarget(null);
    }
    known.current = count;
  }, [rotations, target, hostId, chatId]);

  useEffect(() => {
    if (!target || !chatId) return;
    if (status === "busy") setSawTurn(true);
    if (status !== "idle" || !online) return;
    const id = setTimeout(() => {
      forgetHandoff(hostId, chatId);
      setTarget(null);
      setFailed(true);
    }, GIVE_UP_MS);
    return () => clearTimeout(id);
  }, [target, status, online, hostId, chatId]);

  useEffect(() => {
    if (!failed) return;
    const id = setTimeout(() => setFailed(false), NOTICE_MS);
    return () => clearTimeout(id);
  }, [failed]);

  const loadPrior = useCallback(
    (sessionId: string) =>
      new Promise<ChatEvent[] | null>((resolve, reject) => {
        if (!online) return reject(new Error("offline"));
        const finish = (done: () => void) => {
          clearTimeout(timer);
          stop();
          done();
        };
        const stop = onHostMessages(hostId, (msgs) => {
          for (const m of msgs) {
            if (m.t !== "chathandoffhistory" || m.sessionId !== sessionId) continue;
            finish(() => resolve(m.events as ChatEvent[] | null));
            return;
          }
        });
        const timer = setTimeout(() => finish(() => reject(new Error("timeout"))), HISTORY_TIMEOUT_MS);
        void sendToHost(hostId, { t: "chathandoffhistory", sessionId }).then((ok) => ok || finish(() => reject(new Error("offline"))));
      }),
    [hostId, online],
  );

  return {
    supported,
    available: supported && online && !!info?.sessionId && status !== "exited",
    source,
    /** `moving`: the brief is written, the new agent is starting. */
    pending: target ? { to: target, moving: sawTurn && status !== "busy" && status !== "waiting" } : null,
    failed,
    start,
    rotations: markers,
    loadPrior,
  };
}
