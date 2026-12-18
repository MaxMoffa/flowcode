// Optimistic UI of a chat on another PC: the sent message shows at once, before the remote echoes it.
import type { ChatAttachmentRef } from "../../shared/remote-types";
import type { ChatModelState } from "../chat/chatModel";
import type { ChatStatus } from "../chat/chatTypes";

/** A message handed to the remote whose own `user` event hasn't arrived yet. */
export type Echo = { text: string; files: ChatAttachmentRef[]; afterSeq: number; acked: boolean };

/** How long an echo may wait for the remote before it is dropped. */
export const ECHO_TIMEOUT_MS = 30_000;

/** The batch holds the message's own `user` event (newer than when it was sent, same text) or the agent's end: the echo is over. */
export function echoLanded(echo: Echo, raw: unknown[]): boolean {
  return raw.some((e) => {
    const ev = e as { kind?: unknown; seq?: unknown; text?: unknown };
    if (ev.kind === "exit") return true;
    // Another client's message (or an earlier queued one) is not ours: the text must match too.
    return ev.kind === "user" && typeof ev.seq === "number" && ev.seq > echo.afterSeq && typeof ev.text === "string" && ev.text.trim() === echo.text.trim();
  });
}

/** The real conversation already ends with the echoed message (its seq is newer than the send). */
export function echoShown(model: ChatModelState, echo: Echo): boolean {
  for (let i = model.items.length - 1; i >= 0; i--) {
    const it = model.items[i];
    if (it.type !== "user") continue;
    const m = /^user-(\d+)$/.exec(it.id);
    return it.text === echo.text && !!m && Number(m[1]) > echo.afterSeq;
  }
  return false;
}

/** The model with the echo as its last item, and the turn shown as started. */
export function withEcho(model: ChatModelState, status: ChatStatus, echo: Echo | null): ChatModelState {
  if (!echo || echoShown(model, echo)) return status === model.status ? model : { ...model, status };
  const item = { type: "user" as const, id: "user-echo", text: echo.text, pending: true, ...(echo.files.length > 0 ? { attachments: echo.files.map((f) => f.name) } : {}) };
  return { ...model, status: status === "idle" ? "busy" : status, items: [...model.items, item] };
}
