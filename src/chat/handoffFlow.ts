import { briefReply, isBriefRequest } from "../../shared/handoff";
import type { RotationMarker } from "../tabs/types";
import type { ChatItem } from "./chatModel";

/** How the brief turn stands: no answer yet, the brief, or an error after the request. */
export type BriefOutcome = { state: "pending" } | { state: "ready"; brief: string } | { state: "error" };

/** The result of the last brief request in `items`: what the agent being left wrote after it, or that the turn failed. */
export function briefOutcome(items: ChatItem[]): BriefOutcome {
  const brief = briefReply(items);
  if (brief) return { state: "ready", brief };
  let at = -1;
  items.forEach((i, k) => {
    if (i.type === "user" && isBriefRequest(i.text)) at = k;
  });
  if (at >= 0 && items.slice(at + 1).some((i) => i.type === "error")) return { state: "error" };
  return { state: "pending" };
}

/** The markers whose chat was left behind by a handoff, oldest first: each one is a segment shown above the current chat. */
export function priorMarkers(rotations: RotationMarker[] | undefined): Array<RotationMarker & { prevSession: NonNullable<RotationMarker["prevSession"]> }> {
  const out: Array<RotationMarker & { prevSession: NonNullable<RotationMarker["prevSession"]> }> = [];
  for (const m of rotations ?? []) if (m.prevSession) out.push(m as RotationMarker & { prevSession: NonNullable<RotationMarker["prevSession"]> });
  return out.sort((a, b) => a.at - b.at);
}

/** Whether a chat can be handed over now: no turn running and nothing waiting for an answer. */
export function canHandOver(status: string, items: ChatItem[]): boolean {
  if (status === "busy" || status === "waiting" || status === "starting") return false;
  return !items.some((i) => (i.type === "permission" || i.type === "ask") && i.resolved === undefined);
}
