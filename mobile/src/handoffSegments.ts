// Chat handoff on the phone: reading the handoff marks of a rotation and turning the old agent's saved events into the read-only segments above the chat.
import { applyEvents, initialChat, settleChat, type ChatItem } from "../../src/chat/chatModel";
import type { ChatEvent } from "../../src/chat/chatTypes";
import { withoutBriefTurns } from "../../shared/handoff";
import type { ChatRotation } from "./remote";

type Loose = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The session of the chat before a handoff (the desktop sends its id, or an object holding it). */
export function prevSessionId(r: ChatRotation): string | undefined {
  const p = (r as unknown as Loose).prevSession;
  return str(p) ?? (p && typeof p === "object" ? str((p as Loose).sessionId) : undefined);
}

/** The agents a rotation went from and to, when the desktop says (absent for an account switch of one agent). */
export function rotationClis(r: ChatRotation): { from?: string; to?: string } {
  const l = r as unknown as Loose;
  const p = l.prevSession;
  return { from: str(l.fromCli) ?? (p && typeof p === "object" ? str((p as Loose).cli) : undefined), to: str(l.toCli) };
}

/** A switch to another agent: drawn as the logo pill, with the earlier chat above it when saved. */
export function isHandoff(r: ChatRotation): boolean {
  const { from, to } = rotationClis(r);
  return !!prevSessionId(r) || (!!from && !!to && from !== to);
}

/** The items of a saved chat, settled (nothing in it is pending any more) and without brief-request turns. */
export function itemsFromEvents(events: unknown[]): ChatItem[] {
  return withoutBriefTurns(settleChat(applyEvents(initialChat(), events as ChatEvent[])).items);
}

export type TopPart = { kind: "segment"; key: string; items: ChatItem[] | null; agent?: string } | { kind: "divider"; rotation: ChatRotation };

/** What stands at the very top of the chat, oldest first: for each rotation its earlier chat (when known) then the divider.
 * `prior`: the loaded segments by session id (a missing one is still loading, null is not available). */
export function topParts(top: ChatRotation[], prior?: ReadonlyMap<string, ChatItem[] | null>): TopPart[] {
  const out: TopPart[] = [];
  for (const r of top) {
    const sid = prevSessionId(r);
    if (sid && prior?.has(sid)) out.push({ kind: "segment", key: `prior-${sid}`, items: prior.get(sid) ?? null, agent: rotationClis(r).from });
    out.push({ kind: "divider", rotation: r });
  }
  return out;
}
