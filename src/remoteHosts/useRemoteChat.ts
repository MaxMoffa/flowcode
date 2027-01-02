import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { acknowledgePrompt, pauseUnconfirmedPrompt, promptRequestId, foldReplayBatch, sendBackoffMs, canDispatch, prependOlder, chatModels, chatModes, chatThought, chatStatus, emptySession, forceNeedsCancel, forceQueued, putBack, requeueRefused, takeQueued, type ChatSession as RemoteSession } from "../../shared/remoteChatSession";
import { t } from "../i18n";
import { eventsActivity } from "../chat/cacheWarning";
import { forgetCacheWarning } from "../chat/useCacheWarning";
import { applyLocalError, initialChat, isAgentBusy, normalizeDefaults } from "../chat/chatModel";
import { ECHO_TIMEOUT_MS, echoLanded, withEcho, type Echo } from "./optimisticEcho";
import { registerRemoteChatApi, registerRemoteChatClear, touchRemoteChats } from "./remoteChatHandles";
import type { ChatSession } from "../chat/useChat";
import { invoke } from "@tauri-apps/api/core";
import type { ChatAttachment, ChatEvent } from "../chat/chatTypes";
import { discardAttachment } from "../chat/attachmentRelease";
import { queuedAttachments, takeStaged, type StagedFiles } from "./queuedFiles";
import type { ChatAttachmentRef } from "../../shared/remote-types";
import { createAgentOpenTracker, routeAgentOpen } from "../browser/agentOpen";
import { agentCallOf } from "../../shared/agentOpen";
import { addCall } from "../calls/callStore";
import { useChatCalls } from "../calls/useChatCalls";
import type { ConsentChoice } from "../browser/controlPolicy";
import { cliName, type AgentCli } from "../agents/cliInfo";
import { useConfirmDialog } from "../dialog/ConfirmDialogContext";
import { chatFileUrl, loopbackPort, tunnelUrl } from "./remoteTunnel";
import { relativeToFolder } from "./RemoteLinks";
import { openUrlInPreview } from "../browser/browserStore";
import { getBrowserSettings } from "../browser/browserSettings";
import { isWeb } from "../web/isWeb";
import { newQueueId } from "../chat/useChat";
import { cancelExpectedTab, chatLike, claimBusyRefusal, abortExpectedTab, expectNewTab, onHostMessages, remoteCallTabId, sendToHost, setPromptInFlight, showRemoteNotice, useHost, useHostLink, useHostState } from "./remoteHosts";

const queueIds = new WeakMap<object, string>();
/** A list key for a queued message of the shared reducer (its items carry none): kept per item object. */
function queueIdOf(q: object): string {
  let id = queueIds.get(q);
  if (!id) queueIds.set(q, (id = newQueueId()));
  return id;
}

/** An optimistic /clear that saw no new session from the remote in this time is undone. */
const CLEAR_TIMEOUT_MS = 20_000;

/** A chat that was asked for and showed nothing for this long failed to open. */
const REPLAY_TIMEOUT_MS = 15_000;

/** What `useRemoteChat` hands the view: a chat session, plus why opening the chat failed and how to try again. */
export type RemoteChat = ChatSession & {
  /** The other PC refused to open the chat, or never answered: shown instead of the endless "loading". */
  openError: string | null;
  retryOpen: () => void;
};

/** Follows a chat of another PC and hands it to the desktop's agent views as if it ran here: the same
 * `ChatSession` `useChat` gives. The conversation is the remote's own event stream, folded by the
 * phone's reducer (shared/remoteChatSession.ts); messages typed while the agent works are queued here. */
export function useRemoteChat(hostId: string, chatId: string): RemoteChat {
  const [session, setSession] = useState<RemoteSession>(emptySession);
  const sessionRef = useRef(session);
  // The composer's copies of the files of queued messages, by the id the other PC stored them under (see queuedFiles).
  const stagedRef = useRef<StagedFiles>(new Map());
  useEffect(() => {
    const staged = stagedRef.current;
    return () => {
      staged.forEach(discardAttachment);
      staged.clear();
    };
  }, []);
  const hostState = useHostState(hostId);
  const info = hostState.chats.find((c) => c.chatId === chatId);
  const chatsFresh = hostState.chatsFresh;
  const link = useHostLink(hostId);
  const infoRef = useRef(info);
  infoRef.current = info;
  const host = useHost(hostId);
  const online = host?.status === "online";
  // A remote that can't switch models shows no choice.
  const promptReceipts = !!host?.caps.includes("chatPromptAck");
  const canSetModel = !!host?.caps.includes("chatModel");
  // A remote that pages its log sends only the newest page; older ones come on request.
  const chatPaging = !!host?.caps.includes("chatPaging");
  const pagingRef = useRef(chatPaging);
  pagingRef.current = chatPaging;
  // Chunks of a split replay (or older page) wait for the last one and are folded as one batch.
  const replayBuf = useRef<unknown[]>([]);
  const olderBuf = useRef<unknown[]>([]);
  // The chat's agent started a new session under the same chat (a `/clear` over there): its history began again.
  const [generation, setGeneration] = useState(0);
  const [clearCount, setClearCount] = useState(0);
  const sessionKey = info?.sessionId;
  const seenSession = useRef(sessionKey);
  // This view asked for a replay (`chatopen`) that hasn't ended: a replay batch arriving while it is false was asked for by another window (or is a resync) and only adds what is new.
  const replayPending = useRef(false);
  const replayTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  // The link for which this chat was seen in a fresh `chats` list: a chat the host no longer lists is not opened again after a reconnect.
  const [openableLink, setOpenableLink] = useState<number | null>(null);
  useEffect(() => {
    if (info && chatsFresh && openableLink !== link) setOpenableLink(link);
  }, [info, chatsFresh, link, openableLink]);
  // A send that never left backs off (1 s, 2 s, 4 s... up to 15 s) instead of retrying at once.
  const sendFailures = useRef(0);
  const blockedUntil = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pumpRef = useRef<() => void>(() => {});
  useEffect(
    () => () => {
      if (retryTimer.current) clearTimeout(retryTimer.current);
      if (replayTimer.current) clearTimeout(replayTimer.current);
    },
    [],
  );
  const onlineRef = useRef(online);
  onlineRef.current = online;
  // This view among the window's senders to the host: an `agent_busy` refusal names no chat, so it is ours only while our prompt is the window's one in flight (see `claimBusyRefusal`).
  const sender = `${chatId}#${useId()}`;
  // What the agent opens (a page, its dev server) lands in this PC's Browser panel, its localhost addresses through a tunnel.
  const confirmOpen = useConfirmDialog();
  const confirmOpenRef = useRef(confirmOpen);
  confirmOpenRef.current = confirmOpen;
  const infoCwdForOpen = info?.cwd ?? "";
  const trackOpen = useMemo(() => createAgentOpenTracker(infoCwdForOpen), [infoCwdForOpen]);
  const trackOpenRef = useRef(trackOpen);
  trackOpenRef.current = trackOpen;
  // The bubble that calls the user from this chat's tab in the strip (see CallBubble): `call_user`, permissions and questions.
  const callTab = remoteCallTabId(hostId, `chat:${chatId}`);
  const callInfoRef = useRef({ agent: info?.agent, label: info?.label });
  callInfoRef.current = { agent: info?.agent, label: info?.label };

  // The message just sent shows at once, dimmed, until the remote echoes it (see optimisticEcho).
  const echoRef = useRef<Echo | null>(null);
  const [echo, setEchoState] = useState<Echo | null>(null);
  const setEcho = useCallback((e: Echo | null) => {
    echoRef.current = e;
    setEchoState(e);
  }, []);
  // Keyed by value: an ack re-setting the same echo (acked flag) must not re-arm the timeout.
  const echoKey = echo ? `${echo.afterSeq}:${echo.text}` : null;
  useEffect(() => {
    if (echoKey === null) return;
    const timer = setTimeout(() => setEcho(null), ECHO_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [echoKey, setEcho]);
  // /clear empties the view at once; the remote's new session (or a failure) ends it.
  const clearingRef = useRef(false);
  const [clearing, setClearingState] = useState(false);
  const setClearing = useCallback((v: boolean) => {
    clearingRef.current = v;
    setClearingState(v);
  }, []);
  const emptyModel = useMemo(() => ({ ...initialChat(), status: "idle" as const }), []);

  /** Changes the session synchronously (the queue is read right after), then renders it. */
  const update = useCallback(
    (fn: (s: RemoteSession) => RemoteSession) => {
      sessionRef.current = fn(sessionRef.current);
      setPromptInFlight(hostId, sender, sessionRef.current.sentText !== null);
      setSession(sessionRef.current);
      // The message went back to the queue without landing (refused, not sent, unconfirmed): nothing to echo any more.
      if (echoRef.current && !echoRef.current.acked && sessionRef.current.sentText === null) setEcho(null);
    },
    [hostId, sender, setEcho],
  );
  useEffect(() => () => setPromptInFlight(hostId, sender, false), [hostId, sender]);

  /** Hands the next queued message to the agent when it can take one; a send that never left goes back in the queue. */
  const pump = useCallback(() => {
    const s = sessionRef.current;
    // After an optimistic /clear the old session is going away: wait for the new one (or the timeout), see the effect below.
    if (clearingRef.current) return;
    if (!onlineRef.current || !canDispatch(s, chatStatus(infoRef.current, s.model))) return;
    if (Date.now() < blockedUntil.current) return;
    const taken = takeQueued(s, promptReceipts ? promptRequestId() : null);
    if (!taken) return;
    const sentAt = taken.session.sentAtSeq ?? -1;
    update(() => taken.session);
    setEcho({ text: taken.text, files: taken.files, afterSeq: sentAt, acked: false });
    void sendToHost(hostId, { t: "chatprompt", chatId, text: taken.text, ...(taken.files.length > 0 ? { attachments: taken.files } : {}), ...(taken.session.sentRequestId ? { requestId: taken.session.sentRequestId } : {}) }).then((ok) => {
      if (!ok) {
        update((cur) => putBack(cur, taken.text, taken.files, sentAt, taken.session.deliveryVersion));
        const wait = sendBackoffMs(++sendFailures.current);
        blockedUntil.current = Date.now() + wait;
        if (retryTimer.current) clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => {
          retryTimer.current = null;
          pumpRef.current();
        }, wait);
      } else {
        sendFailures.current = 0;
        // Out of the queue for good: its files are on the other PC, the staged copies are not needed.
        takeStaged(stagedRef.current, taken.files).forEach(discardAttachment);
      }
    });
  }, [hostId, chatId, update, promptReceipts, setEcho]);
  pumpRef.current = pump;

  useEffect(() => {
    const prev = seenSession.current;
    // The id passes through undefined while the agent renews its session: remember only real ones, or the reset below is skipped.
    if (!sessionKey) return;
    seenSession.current = sessionKey;
    if (!prev || prev === sessionKey) return;
    replayBuf.current = [];
    olderBuf.current = [];
    forgetCacheWarning(chatId);
    // The agent replaced its session in place: no new tab is coming for the /clear that did it.
    cancelExpectedTab(hostId, chatId);
    // The new session is the empty chat the optimistic /clear showed.
    setEcho(null);
    setClearing(false);
    // Nothing of the old history applies, but a message still on its way must not vanish: it queues again in the fresh session.
    update((old) => {
      const inFlight = old.sentText !== null ? [{ text: old.sentText, files: old.sentFiles }] : [];
      return { ...emptySession(), queued: [...inFlight, ...old.queued], deliveryVersion: old.deliveryVersion + 1 };
    });
    setClearCount((n) => n + 1);
    setGeneration((g) => g + 1);
  }, [sessionKey, hostId, chatId, update, setEcho, setClearing]);

  // Follow the chat while this view is mounted and the link is up; a new link forgot every stream, so ask again from where we are.
  useEffect(() => {
    if (!online || openableLink !== link) return;
    // `lastSeq` starts at -1 (nothing seen yet) but the wire field is unsigned: -1 is refused as an invalid message and the chat never loads.
    replayBuf.current = [];
    olderBuf.current = [];
    update((s) => (s.older.loading ? { ...s, older: { ...s.older, loading: false } } : s));
    setOpenError(null);
    replayPending.current = true;
    if (replayTimer.current) clearTimeout(replayTimer.current);
    // No replay at all (not even an error): the other PC dropped the request; a chat already shown just waits for the next link.
    replayTimer.current = setTimeout(() => {
      replayTimer.current = null;
      if (replayPending.current && !sessionRef.current.loaded) setOpenError(t("remoteHosts.chatOpenTimeout"));
    }, REPLAY_TIMEOUT_MS);
    void sendToHost(hostId, { t: "chatopen", chatId, afterSeq: Math.max(0, sessionRef.current.model.lastSeq), ...(pagingRef.current ? { paged: true } : {}) });
    return () => {
      replayPending.current = false;
      if (replayTimer.current) clearTimeout(replayTimer.current);
      replayTimer.current = null;
      void sendToHost(hostId, { t: "chatclose", chatId });
    };
  }, [hostId, chatId, online, link, openableLink, update, generation, retryTick]);

  useEffect(
    () =>
      onHostMessages(hostId, (msgs) => {
        for (const m of msgs) {
          if (m.t === "chatpromptack" && m.chatId === chatId) {
            // Refused: the echo goes. Taken: it stays (marked, so `update` keeps it) until the `user` event arrives.
            if (echoRef.current && sessionRef.current.sentRequestId === m.requestId) setEcho(m.message ? null : { ...echoRef.current, acked: true });
            update((s) => acknowledgePrompt(s, m.requestId, m.message));
            continue;
          }
          // The remote refused our prompt because its agent was still working: back to the queue, sent after the turn.
          // Other errors are shown by the window's notice (remoteHosts.ts `onRemoteNotice`), not here.
          if (m.t === "error" && !promptReceipts && isAgentBusy(m.message) && claimBusyRefusal(hostId, sender)) {
            update((s) => requeueRefused(s) ?? s);
            continue;
          }
          // The host refused to follow the chat (too many open, not found...): nothing will load, so say so (with a retry) instead of waiting.
          if (m.t === "error" && !m.fatal && m.chatId === chatId && !sessionRef.current.loaded) {
            replayPending.current = false;
            if (replayTimer.current) clearTimeout(replayTimer.current);
            replayTimer.current = null;
            setOpenError(m.message);
            continue;
          }
          if (m.t === "chatolder" && m.chatId === chatId) {
            olderBuf.current = [...olderBuf.current, ...m.events];
            if (m.partial) continue;
            const page = olderBuf.current;
            olderBuf.current = [];
            update((s) => prependOlder(s, page, { hasMore: m.hasMore, firstSeq: m.firstSeq }));
            continue;
          }
          if (m.t !== "chatevents" || m.chatId !== chatId) continue;
          if (echoRef.current && echoLanded(echoRef.current, m.events)) setEcho(null);
          const status = infoRef.current?.status;
          const busy = status === "busy" || status === "waiting";
          // A replay this view didn't ask for (another window opened the chat, or a resync): only what is new, and the paging stays as it is.
          if (m.replay && !replayPending.current) {
            update((s) => foldReplayBatch(s, m.events, { requested: false, busy }));
            continue;
          }
          if (m.replay) {
            if (replayTimer.current) clearTimeout(replayTimer.current);
            replayTimer.current = null;
            setOpenError(null);
          }
          if (m.replay && m.partial) {
            replayBuf.current = [...replayBuf.current, ...m.events];
            continue;
          }
          const events = replayBuf.current.length > 0 ? [...replayBuf.current, ...m.events] : m.events;
          replayBuf.current = [];
          if (m.replay) replayPending.current = false;
          const wasUncertain = sessionRef.current.deliveryUncertain;
          const page = m.replay && m.hasMore !== undefined ? { hasMore: m.hasMore, firstSeq: m.firstSeq ?? 0 } : undefined;
          update((s) => {
            const next = foldReplayBatch(s, events, { requested: m.replay, busy, page });
            return m.replay && !promptReceipts && next.sentRequestId ? pauseUnconfirmedPrompt(next) : next;
          });
          if (!m.replay) {
            for (const ev of events) {
              // `call_user`: the agent wants the user's eyes; the bubble shows when they are looking at another tab.
              const call = agentCallOf(ev as ChatEvent);
              if (call) {
                const { agent, label } = callInfoRef.current;
                addCall({ tabId: callTab, agent: agent as AgentCli | undefined, label, key: `call:${callTab}`, kind: "custom", title: t("calls.title.call", { agent: cliName(agent ?? "") }), detail: call.message });
              }
              const open = trackOpenRef.current(ev as ChatEvent);
              if (!open) continue;
              if (!/^https?:\/\//i.test(open.target)) {
                // Files stay on that PC: a desktop shows only addresses. The web build is served by that PC, so a file
                // in the chat's folder opens in its Browser panel through the host (`/t/chat`), like an artifact.
                const rel = isWeb && (open.direct || getBrowserSettings().artifacts === "app") ? relativeToFolder(open.target, open.cwd) : null;
                if (rel) void chatFileUrl(hostId, chatId, rel).then((url) => openUrlInPreview(url, callTab), () => {});
                continue;
              }
              // The web build keeps `localhost:<port>` (still a local address for the settings): its panel maps it to the host's tunnel.
              const shown = !isWeb && loopbackPort(open.target) !== null ? tunnelUrl(hostId, open.target) : Promise.resolve(open.target);
              void shown.then((target) => routeAgentOpen({ ...open, target }, null, confirmOpenRef.current, callTab), () => {});
            }
          }
          const pending = sessionRef.current;
          if (m.replay && promptReceipts && pending.sentText !== null && pending.sentRequestId) {
            void sendToHost(hostId, { t: "chatprompt", chatId, text: pending.sentText, ...(pending.sentFiles.length > 0 ? { attachments: pending.sentFiles } : {}), requestId: pending.sentRequestId });
          }
          if (pending.deliveryUncertain && !wasUncertain) update((s) => ({ ...s, model: applyLocalError(s.model, t("chat.deliveryUncertain")) }));
        }
        pump();
      }),
    [hostId, chatId, sender, update, pump, promptReceipts, callTab, setEcho],
  );

  // The remote's status changed (a turn ended, the link came back): the queue may be able to move.
  useEffect(pump, [pump, info?.status, online, session.queued.length, clearing]);

  const status = chatStatus(info, session.model);
  // The echoed message and its started turn are only shown: the session (`pump`, `canDispatch`) keeps the remote's own status.
  const model = useMemo(() => (clearing ? emptyModel : withEcho(session.model, status, echo)), [clearing, emptyModel, session.model, status, echo]);
  const modes = useMemo(() => chatModes(info, model), [info, model]);
  const models = useMemo(() => (canSetModel ? chatModels(info, model) : null), [canSetModel, info, model]);
  const thought = useMemo(() => chatThought(info, model), [info, model]);

  // Files go to the host first (one stream each), then the message with their ids joins the queue. Messages typed meanwhile wait behind them.
  const canAttach = !!host?.caps.includes("chatAttach");
  const uploads = useRef({ pending: 0, tail: Promise.resolve() });
  const send = useCallback(
    (text: string, attachments: ChatAttachment[] = []) => {
      const trimmed = text.trim();
      if (!trimmed && attachments.length === 0) return;
      const enqueue = (files: ChatAttachmentRef[]) => {
        update((s) => ({ ...s, queued: [...s.queued, { text: trimmed, files }] }));
        pump();
      };
      const lane = uploads.current;
      if (attachments.length === 0 && lane.pending === 0) {
        enqueue([]);
        return;
      }
      lane.pending++;
      lane.tail = lane.tail.then(async () => {
        try {
          const files: ChatAttachmentRef[] = [];
          for (const a of attachments) {
            if (!a.upload) throw new Error(a.name);
            const id = await invoke<string>("remote_host_upload", { id: hostId, chatId, upload: a.upload, name: a.name, mime: a.mime });
            files.push({ id, name: a.name, mime: a.mime, ...(a.note ? { note: a.note } : {}) });
            // Kept staged while the message waits: pulled back into the composer, they are attachments again.
            stagedRef.current.set(id, a);
          }
          enqueue(files);
        } catch (e) {
          // Nothing queued: the files are not wanted any more, uploaded or not.
          attachments.forEach(discardAttachment);
          update((s) => ({ ...s, model: applyLocalError(s.model, t("remoteHosts.attachFailed", { error: String(e) })) }));
        } finally {
          lane.pending--;
        }
      });
    },
    [hostId, chatId, update, pump],
  );
  // A message that didn't leave (the link is down) says so: Stop and the answers to the agent are not queued like prompts.
  const warnNotSent = useCallback((ok: boolean) => {
    if (!ok) showRemoteNotice(t("remoteHosts.notSent"));
    return ok;
  }, []);
  const cancel = useCallback(() => void sendToHost(hostId, { t: "chatcancel", chatId }).then(warnNotSent), [hostId, chatId, warnNotSent]);
  const answerPermission = useCallback((requestId: string, optionId: string | null) => void sendToHost(hostId, { t: "chatpermission", chatId, requestId, optionId }).then(warnNotSent), [hostId, chatId, warnNotSent]);
  const answerAsk = useCallback(
    (requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>) =>
      sendToHost(hostId, { t: "chatask", chatId, requestId, action, content }).then((ok) => {
        // Rejects so the card can be answered again.
        if (!warnNotSent(ok)) throw new Error("offline");
      }),
    [hostId, chatId, warnNotSent],
  );
  // A delegate's permission or question is answered in its own chat, which the host resolves by id.
  const answerDelegatePermission = useCallback((childChatId: string, requestId: string, optionId: string | null) => void sendToHost(hostId, { t: "chatpermission", chatId: childChatId, requestId, optionId }).then(warnNotSent), [hostId, warnNotSent]);
  const answerDelegateAsk = useCallback(
    (childChatId: string, requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>) => sendToHost(hostId, { t: "chatask", chatId: childChatId, requestId, action, content }).then((ok) => void warnNotSent(ok)),
    [hostId, warnNotSent],
  );
  const setMode = useCallback((modeId: string) => void sendToHost(hostId, { t: "chatmode", chatId, modeId }), [hostId, chatId]);
  /** The remote says the outcome: its `_flowcode/model` event, or a refusal as a host error (shown as the window's notice, see `onRemoteNotice`, not in this chat). A link that refused the message gets a local error here. */
  const setModel = useCallback(
    (modelId: string) =>
      void sendToHost(hostId, { t: "chatmodel", chatId, modelId }).then((ok) => {
        if (!ok) update((s) => ({ ...s, model: applyLocalError(s.model, t("chat.model.failed", { error: t("chat.model.offline") })) }));
      }),
    [hostId, chatId, update],
  );
  /** Like `setModel`: the remote's `_flowcode/thought` event shows the outcome. */
  const setThought = useCallback(
    (value: string) =>
      void sendToHost(hostId, { t: "chatthought", chatId, value }).then((ok) => {
        if (!ok) update((s) => ({ ...s, model: applyLocalError(s.model, t("chat.thought.failed", { error: t("chat.model.offline") })) }));
      }),
    [hostId, chatId, update],
  );
  // The host keeps the defaults; its next chat list says the outcome.
  const canSetDefault = !!host?.caps.includes("chatDefaults");
  const setDefault = useCallback((kind: "model" | "mode", value: string | null) => void sendToHost(hostId, { t: "chatdefault", chatId, kind, value }).then(warnNotSent), [hostId, chatId, warnNotSent]);
  const defaults = useMemo(() => normalizeDefaults(info?.defaults), [info?.defaults]);
  // Pause, resume or clear the goal: the host runs it.
  const canGoal = !!host?.caps.includes("chatGoal");
  const goalAction = useCallback((action: "pause" | "resume" | "clear") => sendToHost(hostId, { t: "chatgoal", chatId, action }).then(() => {}), [hostId, chatId]);
  // The host arms its own chats; only editing or cancelling its scheduled resume is forwarded (when it supports that).
  const canUpdateResume = !!host?.caps.includes("chatResume");
  const updateResume = useCallback((text: string | null) => void sendToHost(hostId, { t: "chatresume", chatId, text }), [hostId, chatId]);
  // The composer takes the message back (and its staged files with it, from `queued`), or throws it away and discards them itself.
  const unqueue = useCallback(
    (index: number) => {
      takeStaged(stagedRef.current, sessionRef.current.queued[index]?.files ?? []);
      update((s) => ({ ...s, queued: s.queued.filter((_, i) => i !== index) }));
    },
    [update],
  );
  const force = useCallback(
    (index: number) => {
      const cancels = forceNeedsCancel(sessionRef.current, chatStatus(infoRef.current, sessionRef.current.model));
      update((s) => forceQueued(s, index));
      if (cancels) cancel();
      else pump();
    },
    [update, pump, cancel],
  );
  // The agent runs on the other PC: its ended session is picked up there as a new tab (`resume`), when that PC can.
  const canResume = !!host?.caps.includes("resume");
  const infoAgent = info?.agent;
  const infoCwd = info?.cwd;
  const infoProfile = info?.profile;
  const restart = useCallback(() => {
    if (!canResume || !sessionKey || !infoAgent || !infoCwd) return;
    expectNewTab(hostId, chatLike(infoAgent, infoCwd, chatId));
    void sendToHost(hostId, { t: "resume", cwd: infoCwd, sessionId: sessionKey, cli: infoAgent, ...(infoProfile ? { profile: infoProfile } : {}), view: "chat" });
  }, [hostId, canResume, sessionKey, infoAgent, infoCwd, infoProfile]);
  // A fresh conversation: "/clear" in that chat's tab, or (once it ended) a new chat of the same agent and folder.
  const canClear = !!host?.caps.includes("chatClear");
  const clear = useCallback(() => {
    sessionRef.current.queued.forEach((q) => takeStaged(stagedRef.current, q.files).forEach(discardAttachment));
    update((s) => ({ ...s, queued: [] }));
    // Most agents keep the tab and just start a new session; the others get a new chat in its place.
    if (infoAgent && infoCwd) expectNewTab(hostId, chatLike(infoAgent, infoCwd, chatId), chatId);
    setClearing(true);
    void sendToHost(hostId, { t: "chatclear", chatId }).then((ok) => {
      if (ok) return;
      setClearing(false);
      warnNotSent(false);
    });
  }, [hostId, chatId, update, infoAgent, infoCwd, setClearing, warnNotSent]);
  // The remote never started a new session: the old chat comes back, with a notice (unless the chat is gone or ended there).
  useEffect(() => {
    if (!clearing) return;
    const timer = setTimeout(() => {
      setClearing(false);
      const cur = infoRef.current;
      if (cur && cur.status !== "exited") showRemoteNotice(t("remoteHosts.clearFailed"));
    }, CLEAR_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [clearing, setClearing]);
  // The sidebar's "new session" reaches this chat's clear through the registry.
  useEffect(() => (canClear ? registerRemoteChatClear(hostId, chatId, clear) : undefined), [canClear, hostId, chatId, clear]);
  const newChat = useCallback(() => {
    if (!infoAgent || !infoCwd) return;
    // In this chat's own tab: the conversation it shows stays in the History.
    const token = expectNewTab(hostId, chatLike(infoAgent, infoCwd, chatId), undefined, chatId);
    void sendToHost(hostId, { t: "newchat", cli: infoAgent, cwd: infoCwd, ...(infoProfile != null ? { profile: infoProfile } : {}), inChat: chatId }).then((ok) => {
      if (!ok) abortExpectedTab(hostId, token);
    });
  }, [hostId, chatId, infoAgent, infoCwd, infoProfile]);
  // The cache lifetime comes from the transcript, which only the host can read.
  const canCacheInfo = !!host?.caps.includes("chatCacheInfo");
  const loadCacheInfo = useMemo(
    () =>
      canCacheInfo
        ? () =>
            new Promise<{ ttlMs: number; lastCallAt: string | null }>((resolve, reject) => {
              const finish = (done: () => void) => {
                clearTimeout(timer);
                stop();
                done();
              };
              const stop = onHostMessages(hostId, (msgs) => {
                for (const m of msgs) {
                  if (m.t !== "chatcacheinfo" || m.chatId !== chatId) continue;
                  finish(() => (typeof m.ttlMs === "number" ? resolve({ ttlMs: m.ttlMs, lastCallAt: m.lastCallAt ?? null }) : reject(new Error("unavailable"))));
                  return;
                }
              });
              const timer = setTimeout(() => finish(() => reject(new Error("timeout"))), 10_000);
              void sendToHost(hostId, { t: "chatcacheinfo", chatId }).then((ok) => ok || finish(() => reject(new Error("offline"))));
            })
        : undefined,
    [canCacheInfo, hostId, chatId],
  );
  // The connectors of the remote PC's agent (read and switched there); reopening restarts the agent on that PC.
  const canConnectors = !!host?.caps.includes("chatConnectors");
  const remoteConnectors = useMemo(
    () => (canConnectors ? { hostId, chatId, reopen: () => void sendToHost(hostId, { t: "chatreopen", chatId }).then(warnNotSent) } : undefined),
    [canConnectors, hostId, chatId, warnNotSent],
  );
  // The consent cards of the agent's browser use are the host's: shown here, answered there.
  const canBrowserConsent = !!host?.caps.includes("browserConsent");
  const browserConsents = session.model.browserConsents;
  const remoteBrowserConsent = useMemo(
    () => ({
      consents: canBrowserConsent ? (browserConsents ?? []) : [],
      answer: (consentId: string, choice: ConsentChoice) => void sendToHost(hostId, { t: "browserconsent", consentId, choice }).then(warnNotSent),
    }),
    [canBrowserConsent, browserConsents, hostId, warnNotSent],
  );
  // A message from another tab's agent is answered there too (same cap as the messages).
  const decidePeerOnHost = useCallback((messageId: string, decision: "accept" | "always" | "decline") => void sendToHost(hostId, { t: "peerdecide", messageId, decision }).then(warnNotSent), [hostId, warnNotSent]);
  // Likewise nothing runs here to close: the remote PC owns the agent.
  const close = useCallback(async () => {}, []);

  const activity = useMemo(() => eventsActivity(session.events), [session.events]);
  const olderHas = session.older.has;
  const olderLoading = session.older.loading;
  const loadOlder = useCallback(async () => {
    const s = sessionRef.current;
    if (!s.older.has || s.older.loading) return;
    update((cur) => ({ ...cur, older: { ...cur.older, loading: true } }));
    const ok = await sendToHost(hostId, { t: "chatolder", chatId, beforeSeq: s.older.firstSeq });
    if (!ok) update((cur) => ({ ...cur, older: { ...cur.older, loading: false } }));
  }, [hostId, chatId, update]);
  const older = useMemo(() => (chatPaging ? { has: olderHas, loading: olderLoading, load: loadOlder } : undefined), [chatPaging, olderHas, olderLoading, loadOlder]);

  useChatCalls((info?.agent ?? "claude") as AgentCli, info ? callTab : undefined, session.model.items, { permission: answerPermission, ask: answerAsk, peer: decidePeerOnHost }, false, { parked: false, label: info?.label });

  const retryOpen = useCallback(() => {
    setOpenError(null);
    setRetryTick((n) => n + 1);
  }, []);

  // Flow's agent (the web UI inside Flow) sends and switches through these same functions, and reads the items.
  const itemsRef = useRef(model.items);
  itemsRef.current = model.items;
  useEffect(() => registerRemoteChatApi(hostId, chatId, { send: (text) => send(text), setModel: canSetModel ? setModel : undefined, setMode, items: () => itemsRef.current }), [hostId, chatId, send, setModel, setMode, canSetModel]);
  useEffect(() => touchRemoteChats(), [model.items]);

  return {
    openError,
    retryOpen,
    model,
    phase: session.loaded ? "ready" : "starting",
    error: openError,
    modes,
    models,
    thought,
    defaults,
    setDefault: canSetDefault ? setDefault : undefined,
    // A chat on another PC: its host doesn't report the protocol version here.
    acpVersion: null,
    chatId,
    // A remote PC's agent runs on that PC, never in a WSL distro of this one.
    wslDistro: null,
    profileId: null,
    // The files are on the other PC once queued; the staged copies stay here so a message pulled back keeps them as attachments.
    queued: useMemo(() => (clearing ? [] : session.queued).map((q) => ({ id: queueIdOf(q), text: q.text, attachments: queuedAttachments(q.files, stagedRef.current) })), [session.queued, clearing]),
    canAttach,
    resumed: true,
    loaded: true,
    older,
    clearCount,
    sessionId: info?.sessionId,
    lastActivityAt: activity.at,
    usageTokens: activity.tokens,
    send,
    cancel,
    answerPermission,
    answerAsk,
    answerDelegatePermission,
    answerDelegateAsk,
    setMode,
    setModel,
    setThought,
    updateResume: canUpdateResume ? updateResume : undefined,
    unqueue,
    force,
    restart: canResume ? restart : undefined,
    clear: canClear ? clear : undefined,
    goalAction: canGoal ? goalAction : undefined,
    newChat,
    loadCacheInfo,
    remoteConnectors,
    remoteBrowserConsent,
    decidePeer: decidePeerOnHost,
    close,
  };
}
